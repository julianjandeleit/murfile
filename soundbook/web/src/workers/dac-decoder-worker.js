import { resolveSbacDacProfile } from '../../../../src/sbac-format.js';

const APP_BASE_PATH = '/murfile/soundbook/';

let ort;

let quantizerSession;
let decoderSession;
let decoderBackend = 'wasm';
let quantizerBackend = 'wasm';
let quantizerModelBuffer;
let quantizerFallbackReason = null;
let decoderModelBuffer;
let decoderModelName = 'DAC FP32';
let decoderFallbackReason = null;
let webgpuBroken = false;

// Graph optimization level for the WebGPU session; selectable via ?gpuopt=... on the page.
let gpuGraphOptimization = 'all';
let gpuHeartbeatTimer = 0;

// ORT has no progress callback for InferenceSession.create(). A once-per-second heartbeat shows
// whether the worker stays responsive (async GPU work) or goes silent (synchronous CPU work).
function stopGpuHeartbeat() {
  if (!gpuHeartbeatTimer) return;
  clearInterval(gpuHeartbeatTimer);
  gpuHeartbeatTimer = 0;
  self.postMessage({ type: 'gpu-heartbeat', stopped: true });
}

function startGpuHeartbeat() {
  stopGpuHeartbeat();
  const startedAt = performance.now();
  let last = startedAt;
  let maxStallMs = 0;
  gpuHeartbeatTimer = setInterval(() => {
    const now = performance.now();
    maxStallMs = Math.max(maxStallMs, now - last - 1000);
    last = now;
    self.postMessage({
      type: 'gpu-heartbeat',
      elapsedMs: now - startedAt,
      maxStallMs,
    });
  }, 1000);
}

// Session creation includes the first-use compilation of the ONNX Runtime WASM and graph
// optimization, which can take several minutes on phones. The runtime download itself has its
// own stall timeout and is no longer part of this budget.
const SESSION_CREATE_TIMEOUT_MS = 2_147_483_647;
const WASM_STALL_TIMEOUT_MS = 2_147_483_647;
let prepareTimings = [];

function logPhase(label, startedAt) {
  const ms = Math.round(performance.now() - startedAt);
  prepareTimings.push({ label, ms });
  console.info(`[Soundbook] ${label}: ${ms} ms`);
}

// Downloads the ORT WASM on its own, with progress and a stall timeout, so that the later
// InferenceSession.create() finds it in the service-worker / HTTP cache instead of fetching ~30 MB
// inside the session-creation timeout.
async function prefetchRuntimeWasm() {
  const url = ort.env.wasm.wasmPaths?.wasm;
  if (!url) return;
  const startedAt = performance.now();
  postPrepareStage('Downloading ONNX Runtime (WASM)', 'The runtime is cached after the first download.');
  const controller = new AbortController();
  let stallTimer;
  const kick = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => controller.abort(), WASM_STALL_TIMEOUT_MS);
  };
  kick();
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw new Error(`ONNX Runtime WASM download failed: ${response.status}.`);
    const reader = response.body?.getReader();
    if (!reader) {
      await response.arrayBuffer();
    } else {
      let loaded = 0;
      let lastProgressAt = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        kick();
        loaded += value.byteLength;
        const now = performance.now();
        if (now - lastProgressAt >= 200) {
          self.postMessage({ type: 'model-progress', name: 'ONNX Runtime WASM', loaded, total: 0 });
          lastProgressAt = now;
        }
      }
    }
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`ONNX Runtime WASM download stalled for ${WASM_STALL_TIMEOUT_MS / 1000} seconds.`);
    }
    throw error;
  } finally {
    clearTimeout(stallTimer);
  }
  logPhase('ONNX Runtime WASM download', startedAt);
}

// Leave ~2 cores free for QR scanning and the UI: ORT's WASM threads synchronize at every
// operator, so one thread that loses its core to another busy thread stalls all the others.
const threadingAvailable = self.crossOriginIsolated && typeof SharedArrayBuffer !== 'undefined';
const availableCores = self.navigator.hardwareConcurrency || 4;
const wasmThreadCount = threadingAvailable ? Math.min(8, Math.max(2, availableCores - 2)) : 1;

let activeProfile = null;
function wasmSessionOptions() {
  return { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
}

function postPrepareStage(label, detail = '') {
  self.postMessage({ type: 'prepare-stage', label, detail });
}

async function loadOrtRuntime(useWebGpu) {
  ort = useWebGpu
    ? await import('onnxruntime-web/all')
    : await import('onnxruntime-web/wasm');

  ort.env.wasm.numThreads = wasmThreadCount;

  const runtimeBase = new URL(
    `${APP_BASE_PATH}wasm/onnxruntime-web-1.31.1/`,
    self.location.origin,
  );
  const runtimeFiles = useWebGpu
    ? {
      mjs: 'ort-wasm-simd-threaded.jsep.mjs',
      wasm: 'ort-wasm-simd-threaded.jsep.wasm',
    }
    : {
      mjs: 'ort-wasm-simd-threaded.mjs',
      wasm: 'ort-wasm-simd-threaded.wasm',
    };

  ort.env.wasm.wasmPaths = {
    mjs: new URL(runtimeFiles.mjs, runtimeBase).href,
    wasm: new URL(runtimeFiles.wasm, runtimeBase).href,
  };
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

async function downloadModelAsset(url, expectedHash, name) {
  postPrepareStage(`Connecting to ${name}`, 'Requesting the model artifact from storage…');
  const connectController = new AbortController();
  const connectTimer = setTimeout(() => connectController.abort(), 2_147_483_647);
  let response;
  try {
    response = await fetch(url, { signal: connectController.signal });
  } catch (error) {
    if (connectController.signal.aborted) {
      throw new Error(`${name}: no response from storage after 90 seconds.`);
    }
    throw error;
  } finally {
    clearTimeout(connectTimer);
  }
  if (!response.ok) throw new Error(`Could not download ${name}: ${response.status}.`);

  const contentLengthHeader = response.headers.get('content-length');
  const declaredLength = contentLengthHeader === null ? null : Number(contentLengthHeader);
  const maximumLength = 512 * 1024 * 1024;
  if (declaredLength !== null &&
      (!Number.isSafeInteger(declaredLength) || declaredLength < 1 || declaredLength > maximumLength)) {
    throw new Error(`${name} response has an invalid Content-Length.`);
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error(`${name} response does not support streamed downloads.`);

  let bytes = new Uint8Array(declaredLength ?? 1024 * 1024);
  let loaded = 0;
  let lastProgressAt = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.byteLength > maximumLength) {
      throw new Error(`${name} exceeds the 512 MiB download limit.`);
    }
    if (declaredLength !== null && loaded + value.byteLength > declaredLength) {
      throw new Error(`${name} exceeded its declared Content-Length.`);
    }

    const requiredLength = loaded + value.byteLength;
    if (requiredLength > bytes.length) {
      const capacity = Math.min(
        maximumLength,
        Math.max(requiredLength, bytes.length * 2),
      );
      const expanded = new Uint8Array(capacity);
      expanded.set(bytes.subarray(0, loaded));
      bytes = expanded;
    }

    bytes.set(value, loaded);
    loaded = requiredLength;

    const now = performance.now();
    if (now - lastProgressAt >= 200 ||
        (declaredLength !== null && loaded === declaredLength)) {
      self.postMessage({
        type: 'model-progress',
        name,
        loaded,
        total: declaredLength ?? 0,
      });
      lastProgressAt = now;
    }
  }

  if (loaded < 1) throw new Error(`${name} download is empty.`);
  if (declaredLength !== null && loaded !== declaredLength) {
    throw new Error(`${name} download ended before completion.`);
  }

  const result = bytes.subarray(0, loaded);
  const actualHash = await crypto.subtle.digest('SHA-256', result).then((digest) =>
    Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(''),
  );
  if (actualHash !== expectedHash.toLowerCase()) {
    try {
      const modelCache = await caches.open('soundbook-models-v1');
      await modelCache.delete(url);
    } catch {}
    throw new Error(`${name} SHA-256 integrity check failed.`);
  }

  return result.byteOffset === 0 && result.byteLength === result.buffer.byteLength
    ? result.buffer
    : result.slice().buffer;
}

function tensorFromCodes(codes, frameCount, tensorFrameCount, profile) {
  if (!Array.isArray(codes) && !(codes instanceof Uint16Array)) {
    throw new TypeError('DAC codes must be a frame-major Uint16Array or nested array.');
  }
  const flat = codes instanceof Uint16Array
    ? codes
    : new Uint16Array(codes.flat());
  if (!Number.isSafeInteger(frameCount) || frameCount < 1 ||
      !Number.isSafeInteger(tensorFrameCount) || tensorFrameCount < frameCount) {
    throw new RangeError('DAC tensor frame counts are invalid.');
  }
  const expectedTokens = profile.codebookCount * frameCount;
  if (flat.length !== expectedTokens) {
    throw new RangeError(
      `DAC code count is ${flat.length}, expected ${expectedTokens}.`,
    );
  }

  const int64 = profile.quantizerInputType === 'int64';
  const codebookMajor = int64
    ? new BigInt64Array(profile.codebookCount * tensorFrameCount)
    : new Int32Array(profile.codebookCount * tensorFrameCount);

  for (let frame = 0; frame < frameCount; frame += 1) {
    for (let codebook = 0; codebook < profile.codebookCount; codebook += 1) {
      const value = flat[frame * profile.codebookCount + codebook];
      codebookMajor[codebook * tensorFrameCount + frame] = int64 ? BigInt(value) : value;
    }
  }

  return new ort.Tensor(
    profile.quantizerInputType,
    codebookMajor,
    [1, profile.codebookCount, tensorFrameCount],
  );
}

const DISABLE_ALL_TIMEOUTS = true;

function withTimeout(promise, timeoutMs, operation, cleanupLateResult) {
  // All timeouts are disabled: operations may run as long as they need.
  if (DISABLE_ALL_TIMEOUTS) return Promise.resolve(promise);
  // Cold WebGPU shader compilation on a fresh origin can take minutes on phones; a 45 s limit
  // abandons a compile that would have succeeded and drops to the much slower WASM decoder.
  if (operation === 'WebGPU decoder initialization') {
    timeoutMs = Math.max(timeoutMs, 600_000);
  }
  let timedOut = false;
  let timeoutId;
  const task = Promise.resolve(promise);

  task.then((result) => {
    if (timedOut && cleanupLateResult) {
      Promise.resolve(cleanupLateResult(result)).catch(() => {});
    }
  }, () => {});

  return new Promise((resolve, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      reject(new Error(`${operation} timed out after ${timeoutMs / 1000} seconds.`));
    }, timeoutMs);

    task.then((result) => {
      if (timedOut) return;
      clearTimeout(timeoutId);
      resolve(result);
    }, (error) => {
      if (timedOut) return;
      clearTimeout(timeoutId);
      reject(error);
    });
  });
}

async function createWasmDecoderSession(modelBuffer, profile, modelName) {
  self.postMessage({
    type: 'decoder-initializing',
    decoderModel: modelName,
    backend: 'WASM',
  });

  let session;
  let warmupTensor;
  let warmupOutput;

  try {
    postPrepareStage(`Creating ${modelName} WASM session`, 'ONNX Runtime is loading and optimizing the model graph. This step can take time on mobile devices.');
    const createStartedAt = performance.now();
    session = await withTimeout(
      ort.InferenceSession.create(modelBuffer, wasmSessionOptions()),
      SESSION_CREATE_TIMEOUT_MS,
      `${modelName} WASM session creation`,
      (lateSession) => lateSession.release(),
    );
    logPhase(`${modelName} WASM session creation`, createStartedAt);

    postPrepareStage(`Warming up ${modelName} on WASM`, 'Running a test inference to initialize the decoder before playback…');
    warmupTensor = new ort.Tensor(
      'float32',
      new Float32Array(profile.latentChannels * profile.webgpuWindowFrames),
      [1, profile.latentChannels, profile.webgpuWindowFrames],
    );

    warmupOutput = await withTimeout(
      session.run({ z: warmupTensor }),
      SESSION_CREATE_TIMEOUT_MS,
      `${modelName} WASM warmup`,
      (lateOutput) => lateOutput?.audio?.dispose(),
    );

    return session;
  } catch (error) {
    try { await session?.release(); } catch {}
    throw error;
  } finally {
    try { warmupOutput?.audio?.dispose(); } catch {}
    try { warmupTensor?.dispose(); } catch {}
  }
}

async function createWebGpuDecoderSession(decoderBuffer, profile) {
  startGpuHeartbeat();
  try {
    return await createWebGpuDecoderSessionInner(decoderBuffer, profile);
  } finally {
    stopGpuHeartbeat();
  }
}

async function createWebGpuDecoderSessionInner(decoderBuffer, profile) {
  postPrepareStage('Creating WebGPU decoder session', 'ONNX Runtime is compiling the decoder for the GPU. This step does not report percentage progress.');
  const session = await ort.InferenceSession.create(
    decoderBuffer,
    { executionProviders: ['webgpu'], graphOptimizationLevel: gpuGraphOptimization },
  );
  const warmupTensor = new ort.Tensor(
    'float32',
    new Float32Array(profile.latentChannels * profile.webgpuWindowFrames),
    [1, profile.latentChannels, profile.webgpuWindowFrames],
  );
  let warmupOutput;
  try {
    postPrepareStage('Warming up WebGPU decoder', 'Running a test inference on the GPU…');
    warmupOutput = await session.run({ z: warmupTensor });
    if (warmupOutput?.audio && typeof warmupOutput.audio.getData === 'function') {
      await warmupOutput.audio.getData();
    }
    return session;
  } catch (error) {
    try { await session.release(); } catch {}
    throw error;
  } finally {
    try { warmupTensor?.dispose(); } catch {}
    try { warmupOutput?.audio?.dispose(); } catch {}
  }
}

async function _removedProbeWebGpuMemory(adapter, modelBuffer) {
  let device;
  const buffers = [];
  try {
    device = await adapter.requestDevice();
    const maxBufferSize = device.limits.maxBufferSize;
    const maxStorageSize = device.limits.maxStorageBufferBindingSize;
    const chunkSize = Math.min(64 * 1024 * 1024, maxBufferSize, maxStorageSize);
    const requiredBytes = modelBuffer.byteLength * 2;

    if (!Number.isSafeInteger(requiredBytes) || chunkSize < 4) {
      return { ok: false, reason: 'GPU memory limits are insufficient for the decoder.' };
    }

    device.pushErrorScope('out-of-memory');
    let remaining = requiredBytes;
    while (remaining > 0) {
      const size = Math.min(remaining, chunkSize);
      buffers.push(device.createBuffer({
        size: Math.ceil(size / 4) * 4,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      }));
      remaining -= size;
    }

    const allocationError = await device.popErrorScope();
    if (allocationError) {
      return { ok: false, reason: `GPU memory preflight failed: ${allocationError.message}` };
    }
    return { ok: true };
  } catch (error) {
    try {
      await device?.popErrorScope();
    } catch {}
    return {
      ok: false,
      reason: `GPU memory preflight failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    for (const buffer of buffers) buffer.destroy();
    device?.destroy();
  }
}

async function createDecoderSession(fp16DecoderBuffer, decoderBuffer, profile, adapter, initialWebGpuFailure, decoderVariant = 'auto', loadFp32Decoder = null) {
  if (decoderVariant !== 'auto') {
    const useFp16 = decoderVariant === 'fp16-mixed' || decoderVariant === 'fp16-mixed-ort';
    const modelBuffer = useFp16 ? fp16DecoderBuffer : decoderBuffer;
    const modelName = useFp16
      ? decoderVariant === 'fp16-mixed-ort' ? 'DAC FP16 mixed ORT' : 'DAC FP16 mixed'
      : 'DAC FP32';
    if (!modelBuffer) {
      throw new Error(`The selected ${modelName} decoder is not available.`);
    }

    let webgpuFailure = initialWebGpuFailure;
    const gpuCandidate = useFp16
      ? (adapter?.features?.has('shader-f16')
        ? { buffer: modelBuffer, modelName, backend: 'webgpu-fp16-mixed' }
        : null)
      : { buffer: modelBuffer, modelName, backend: 'webgpu-fp32' };

    if (adapter && gpuCandidate) {
      self.postMessage({ type: 'decoder-initializing', decoderModel: modelName, backend: 'WebGPU' });
      try {
        const session = await withTimeout(
          createWebGpuDecoderSession(gpuCandidate.buffer, profile),
          45_000,
          'WebGPU decoder initialization',
          (lateSession) => lateSession.release(),
        );
        decoderBackend = gpuCandidate.backend;
        decoderFallbackReason = null;
        return { session, fallbackReason: null };
      } catch (error) {
        webgpuBroken = true;
        webgpuFailure = `${modelName} WebGPU failed: ${error instanceof Error ? error.message : String(error)}`;
        console.warn('[Soundbook] WebGPU failed; falling back to CPU (WASM):', webgpuFailure);
      }
    }

    if (useFp16 && adapter && !adapter.features.has('shader-f16')) {
      webgpuFailure ??= 'No shader-f16 support on this GPU/browser.';
    }
    webgpuFailure ??= 'WebGPU decoder is unavailable.';
    self.postMessage({
      type: 'decoder-fallback',
      decoderModel: modelName,
      reason: webgpuFailure,
      wasmThreads: wasmThreadCount,
    });

    let session;
    try {
      session = await createWasmDecoderSession(modelBuffer, profile, modelName);
      decoderBackend = useFp16 ? 'wasm-fp16' : 'wasm';
    } catch (error) {
      if (useFp16) {
        throw new Error(`The selected FP16 mixed decoder failed on WASM; no FP32 fallback was downloaded (WebGPU: ${webgpuFailure}): ${error instanceof Error ? error.message : String(error)}`);
      }
      throw error;
    }

    decoderFallbackReason = webgpuFailure;
    return { session, fallbackReason: webgpuFailure };
  }

  let webgpuFailure = initialWebGpuFailure;
  // Profiles that ship an FP16 decoder use WebGPU only via FP16 (needs shader-f16)
  // and otherwise run on CPU. FP32 on WebGPU is only used for profiles without FP16.
  const gpuCandidate = fp16DecoderBuffer
    ? (adapter?.features?.has('shader-f16')
      ? { buffer: fp16DecoderBuffer, modelName: 'DAC FP16 mixed', backend: 'webgpu-fp16-mixed' }
      : null)
    : { buffer: decoderBuffer, modelName: 'DAC FP32', backend: 'webgpu-fp32' };

  if (adapter && gpuCandidate) {
    self.postMessage({ type: 'decoder-initializing', decoderModel: gpuCandidate.modelName, backend: 'WebGPU' });
    try {
      // A lost or out-of-memory GPU device can leave ORT promises pending forever,
      // so the attempt (session creation + warmup) is time-bounded.
      const session = await withTimeout(
        createWebGpuDecoderSession(gpuCandidate.buffer, profile),
        45_000,
        'WebGPU decoder initialization',
        (lateSession) => lateSession.release(),
      );
      decoderBackend = gpuCandidate.backend;
      decoderFallbackReason = null;
      return { session, fallbackReason: null };
    } catch (error) {
      webgpuBroken = true;
      webgpuFailure = `${gpuCandidate.modelName} WebGPU failed: ${error instanceof Error ? error.message : String(error)}`;
      console.warn('[Soundbook] WebGPU failed; falling back to CPU (WASM):', webgpuFailure);
    }
  }

  webgpuFailure ??= 'WebGPU decoder is unavailable.';
  self.postMessage({
    type: 'decoder-fallback',
    decoderModel: fp16DecoderBuffer ? 'DAC FP16 mixed' : 'DAC FP32',
    reason: webgpuFailure,
    wasmThreads: wasmThreadCount,
  });
  let session;
  if (fp16DecoderBuffer) {
    try {
      session = await createWasmDecoderSession(
        fp16DecoderBuffer,
        profile,
        'DAC FP16 mixed',
      );
      decoderBackend = 'wasm-fp16';
    } catch (error) {
      console.warn(
        '[Soundbook] FP16 on WASM failed, using FP32 WASM:',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  if (!session) {
    if (!decoderBuffer && loadFp32Decoder) {
      decoderBuffer = await loadFp32Decoder();
    }
    if (!decoderBuffer) {
      throw new Error('The DAC FP32 fallback decoder is unavailable.');
    }
    session = await createWasmDecoderSession(
      decoderBuffer,
      profile,
      'DAC FP32',
    );
    decoderBackend = 'wasm';
  }
  decoderFallbackReason = webgpuFailure;
  return { session, fallbackReason: webgpuFailure };
}

async function prepare(baseUrl, profileId, decoderVariant = 'auto') {
  if (!['auto', 'fp16-mixed', 'fp16-mixed-ort', 'fp32'].includes(decoderVariant)) {
    throw new Error(`Unsupported DAC decoder variant: ${decoderVariant}.`);
  }
  if (quantizerSession) await quantizerSession.release();
  if (decoderSession) await decoderSession.release();
  quantizerSession = undefined;
  decoderSession = undefined;
  decoderModelBuffer = undefined;
  decoderFallbackReason = null;
  quantizerModelBuffer = undefined;
  quantizerBackend = 'wasm';
  quantizerFallbackReason = null;
  activeProfile = null;

  prepareTimings = [];
  const profile = resolveSbacDacProfile({ codecProfileId: profileId });
  const origin = new URL(baseUrl, self.location.origin);
  if (origin.origin !== self.location.origin || !origin.pathname.endsWith('/')) {
    throw new Error('DAC model assets must use a same-origin directory URL.');
  }

  postPrepareStage('Checking DAC model manifest', 'Fetching and validating model metadata…');
  const manifestResponse = await fetch(`${origin.href}${profile.manifestFile}`);
  if (!manifestResponse.ok) throw new Error(`The DAC model manifest is not available: ${profile.manifestFile}.`);
  const manifest = await manifestResponse.json();
  if (manifest.model !== profile.model ||
      manifest.release !== profile.release ||
      manifest.modelType !== profile.modelType ||
      manifest.sampleRate !== profile.sampleRate ||
      manifest.hopLength !== profile.samplesPerFrame ||
      manifest.frameRate !== profile.frameRate ||
      manifest.frameRateNumerator !== profile.frameRateNumerator ||
      manifest.frameRateDenominator !== profile.frameRateDenominator ||
      manifest.codebookCount !== profile.codebookCount ||
      manifest.codebookSize !== profile.codebookSize ||
      manifest.latentChannels !== profile.latentChannels ||
      manifest.quantizerInputType !== profile.quantizerInputType ||
      manifest.weightsSha256 !== profile.modelSha256) {
    throw new Error(`The ${profile.modelType} DAC manifest does not match the SBAC profile.`);
  }

  if (!/^[0-9a-f]{64}$/i.test(manifest.quantizerSha256 ?? '') ||
      !/^[0-9a-f]{64}$/i.test(manifest.decoderSha256 ?? '')) {
    throw new Error('DAC model manifest is missing required artifact digests.');
  }

  const hasFp16Decoder = manifest.decoderFp16File !== undefined ||
    manifest.decoderFp16Sha256 !== undefined;
  if (hasFp16Decoder &&
      (typeof manifest.decoderFp16File !== 'string' ||
       !/^[a-zA-Z0-9_-]+\.onnx$/.test(manifest.decoderFp16File) ||
       !/^[0-9a-f]{64}$/i.test(manifest.decoderFp16Sha256 ?? ''))) {
    throw new Error('DAC manifest has invalid FP16 decoder metadata.');
  }

  const hasFp16OrtDecoder = manifest.decoderFp16OrtFile !== undefined ||
    manifest.decoderFp16OrtSha256 !== undefined;
  if (hasFp16OrtDecoder &&
      (manifest.decoderFp16OrtFile !== 'dac_16k_decoder_fp16.ort' ||
       !/^[0-9a-f]{64}$/i.test(manifest.decoderFp16OrtSha256 ?? ''))) {
    throw new Error('DAC manifest has invalid FP16 ORT decoder metadata.');
  }

  if (decoderVariant === 'fp16-mixed' && !hasFp16Decoder) {
    throw new Error('The FP16 mixed decoder is not listed in this DAC manifest.');
  }
  if (decoderVariant === 'fp16-mixed-ort' && !hasFp16OrtDecoder) {
    throw new Error('The experimental FP16 ORT decoder is not listed in this DAC manifest.');
  }
  const selectedHasFp16Decoder = decoderVariant === 'fp16-mixed-ort'
    ? hasFp16OrtDecoder
    : hasFp16Decoder;

  postPrepareStage('Checking WebGPU support', 'Requesting a GPU adapter and checking the features required by this decoder…');
  let webgpuAdapter = null;
  let webgpuFailure = null;
  if (webgpuBroken) {
    webgpuFailure = 'WebGPU disabled in this worker after a prior GPU error.';
  } else if (!self.navigator?.gpu) {
    webgpuFailure = 'WebGPU is unavailable in this browser.';
  } else {
    try {
      webgpuAdapter = await self.navigator.gpu.requestAdapter({
        powerPreference: 'high-performance',
      });
      if (!webgpuAdapter) {
        webgpuFailure = 'No high-performance WebGPU adapter is available.';
      } else if (decoderVariant !== 'fp32' && selectedHasFp16Decoder && !webgpuAdapter.features.has('shader-f16')) {
        webgpuFailure = 'No shader-f16 support on this GPU/browser; running the FP16 decoder on CPU (WASM) instead of WebGPU.';
      }
    } catch (error) {
      webgpuFailure = error instanceof Error ? error.message : String(error);
      webgpuAdapter = null;
    }
  }

  const webGpuRuntimeAvailable = Boolean(
    webgpuAdapter &&
    (
      decoderVariant === 'fp32' ||
      !selectedHasFp16Decoder ||
      webgpuAdapter.features.has('shader-f16')
    )
  );
  postPrepareStage(
    'Loading ONNX Runtime',
    webGpuRuntimeAvailable
      ? 'Loading the WebGPU-enabled runtime module…'
      : 'Loading the WASM runtime module…',
  );
  await withTimeout(
    loadOrtRuntime(webGpuRuntimeAvailable),
    45_000,
    'ONNX Runtime module loading',
  );
  await prefetchRuntimeWasm();

  const quantizerBytes = await downloadModelAsset(
    `${origin.href}${profile.quantizerFile}?sha256=${manifest.quantizerSha256}`,
    manifest.quantizerSha256,
    'DAC quantizer',
  );
  let decoderBuffer = decoderVariant === 'fp32' ||
    (decoderVariant === 'auto' && !hasFp16Decoder)
    ? await downloadModelAsset(
      `${origin.href}${profile.decoderFile}?sha256=${manifest.decoderSha256}`,
      manifest.decoderSha256,
      'DAC decoder FP32',
    )
    : null;
  const selectedFp16DecoderFile = decoderVariant === 'fp16-mixed-ort'
    ? manifest.decoderFp16OrtFile
    : manifest.decoderFp16File;
  const selectedFp16DecoderHash = decoderVariant === 'fp16-mixed-ort'
    ? manifest.decoderFp16OrtSha256
    : manifest.decoderFp16Sha256;
  const fp16DecoderBuffer = decoderVariant !== 'fp32' && selectedHasFp16Decoder
    ? await downloadModelAsset(
      `${origin.href}${selectedFp16DecoderFile}?sha256=${selectedFp16DecoderHash}`,
      selectedFp16DecoderHash,
      decoderVariant === 'fp16-mixed-ort' ? 'DAC decoder FP16 ORT' : 'DAC decoder FP16',
    )
    : null;
  const loadFp32Decoder = async () => {
    if (!decoderBuffer) {
      decoderBuffer = await downloadModelAsset(
        `${origin.href}${profile.decoderFile}?sha256=${manifest.decoderSha256}`,
        manifest.decoderSha256,
        'DAC decoder FP32',
      );
    }
    return decoderBuffer;
  };

  const decoderSetupStartedAt = performance.now();
  const decoder = await createDecoderSession(
    fp16DecoderBuffer,
    decoderBuffer,
    profile,
    webgpuAdapter,
    webgpuFailure,
    decoderVariant,
    loadFp32Decoder,
  );
  const decoderUsesFp16 = decoderBackend === 'webgpu-fp16-mixed' ||
    decoderBackend === 'wasm-fp16';
  decoderModelBuffer = decoderUsesFp16 ? fp16DecoderBuffer : decoderBuffer;
  decoderModelName = decoderUsesFp16 ? 'DAC FP16 mixed' : 'DAC FP32';
  decoderSession = decoder.session;
  decoderFallbackReason = decoder.fallbackReason;
  logPhase('Decoder setup (session creation, warmup and any fallback)', decoderSetupStartedAt);

  // Keep the quantizer on WASM for mobile GPU compatibility.
  // The audio decoder continues to use WebGPU when available.
  postPrepareStage('Creating DAC quantizer WASM session', 'Loading and optimizing the quantizer model for CPU execution…');
  const quantizerCreateStartedAt = performance.now();
  quantizerSession = await withTimeout(
    ort.InferenceSession.create(quantizerBytes, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    }),
    SESSION_CREATE_TIMEOUT_MS,
    'DAC quantizer WASM session creation',
    (lateSession) => lateSession.release(),
  );
  quantizerBackend = 'wasm';
  quantizerFallbackReason = null;
  quantizerModelBuffer = undefined;
  logPhase('Quantizer WASM session creation', quantizerCreateStartedAt);

  activeProfile = profile;
  return {
    manifest,
    quantizerBackend,
    quantizerFallbackReason,
    decoderBackend,
    fallbackReason: decoder.fallbackReason,
    wasmThreads: wasmThreadCount,
    profileId: profile.id,
    decoderVariant,
    timings: prepareTimings,
  };
}

async function runQuantizer(codeTensor) {
  try {
    return await quantizerSession.run({ codes: codeTensor });
  } catch (error) {
    if (quantizerBackend !== 'webgpu' || !quantizerModelBuffer) throw error;

    quantizerFallbackReason = error instanceof Error ? error.message : String(error);
    try {
      await quantizerSession.release();
    } catch {
      // Continue with the CPU fallback even if GPU session cleanup fails.
    }
    quantizerSession = await ort.InferenceSession.create(quantizerModelBuffer, {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    quantizerBackend = 'wasm';
    quantizerModelBuffer = undefined;
    return quantizerSession.run({ codes: codeTensor });
  }
}

async function switchDecoderToWasm(reason) {
  const previousSession = decoderSession;
  decoderSession = undefined;
  try {
    await previousSession?.release();
  } catch {
    // Continue with the CPU fallback if the failed GPU session cannot be released.
  }

  if (!decoderModelBuffer) {
    throw new Error(`The ${decoderModelName} decoder model is unavailable for the WASM fallback.`);
  }

  decoderSession = await ort.InferenceSession.create(decoderModelBuffer, wasmSessionOptions());
  decoderBackend = decoderModelName === 'DAC FP16 mixed' ? 'wasm-fp16' : 'wasm';
  decoderFallbackReason = reason;
  self.postMessage({
    type: 'decoder-fallback',
    decoderModel: decoderModelName,
    reason,
    wasmThreads: wasmThreadCount,
  });
  console.warn(
    `[Soundbook] ${reason} Falling back to the ${wasmThreadCount}-thread WASM decoder.`,
  );
}

function validateDecoderOutput(output, requiredSamples, timing) {
  const accessStartedAt = performance.now();
  let samples;
  try {
    samples = output?.audio?.data;
  } finally {
    timing.decoderDataAccessMs += performance.now() - accessStartedAt;
  }

  const validationStartedAt = performance.now();
  try {
    if (!samples || samples.length < requiredSamples) {
      throw new Error(
        `DAC decoder returned ${samples?.length ?? 0} samples; expected at least ${requiredSamples}.`,
      );
    }
    const invalidSample = samples.findIndex((sample) => !Number.isFinite(sample));
    if (invalidSample !== -1) {
      throw new Error(`DAC decoder returned a non-finite audio sample at index ${invalidSample}.`);
    }
  } finally {
    timing.decoderValidationMs += performance.now() - validationStartedAt;
  }
}

async function runDecoderWithFallback(latent, requiredSamples, timing) {
  let output;
  try {
    const runStartedAt = performance.now();
    try {
      output = await decoderSession.run({ z: latent });
    } finally {
      timing.decoderRunMs += performance.now() - runStartedAt;
    }
    validateDecoderOutput(output, requiredSamples, timing);
    return output;
  } catch (error) {
    output?.audio?.dispose();
    if (!decoderBackend.startsWith('webgpu')) throw error;

    const gpuReason = `WebGPU decoder failed during inference: ${error instanceof Error ? error.message : String(error)}.`;
    const fallbackStartedAt = performance.now();
    try {
      await switchDecoderToWasm(gpuReason);
    } finally {
      timing.decoderFallbackMs += performance.now() - fallbackStartedAt;
    }

    try {
      const fallbackRunStartedAt = performance.now();
      try {
        output = await decoderSession.run({ z: latent });
      } finally {
        timing.decoderRunMs += performance.now() - fallbackRunStartedAt;
      }
      validateDecoderOutput(output, requiredSamples, timing);
      return output;
    } catch (fallbackError) {
      output?.audio?.dispose();
      throw new Error(
        `${gpuReason} WASM fallback (${wasmThreadCount} threads) also failed: ${fallbackError instanceof Error ? fallbackError.message : String(fallbackError)}.`,
      );
    }
  }
}

async function decode(codes, frameCount, coreFrames, profileId) {
  if (!quantizerSession || !decoderSession || !activeProfile) {
    throw new Error('DAC decoder models have not been prepared.');
  }
  if (profileId !== activeProfile.id) {
    throw new Error(`Prepared DAC profile ${activeProfile.id} does not match requested profile ${profileId}.`);
  }
  if (!Number.isSafeInteger(coreFrames) || coreFrames < 1 || coreFrames > frameCount) {
    throw new RangeError('DAC core frame count is invalid.');
  }

  const profile = activeProfile;
  const startedAt = performance.now();
  const tensorFrameCount = (decoderBackend.startsWith('webgpu') || decoderBackend === 'wasm-fp16')
    ? profile.webgpuWindowFrames
    : frameCount;
  if (frameCount > tensorFrameCount) {
    throw new RangeError('DAC decode window exceeds the fixed decoder input size.');
  }

  const tensorStartedAt = performance.now();
  const codeTensor = tensorFromCodes(codes, frameCount, tensorFrameCount, profile);
  const tensorMs = performance.now() - tensorStartedAt;
  let quantizerOutput;
  let decoderOutput;
  try {
    const quantizerStartedAt = performance.now();
    quantizerOutput = await runQuantizer(codeTensor);
    const quantizerMs = performance.now() - quantizerStartedAt;

      const validSamples = frameCount * profile.samplesPerFrame;
    const requiredSamples = (profile.contextFrames + coreFrames) * profile.samplesPerFrame;
    const decoderStartedAt = performance.now();
    const decoderTiming = {
      decoderRunMs: 0,
      decoderDataAccessMs: 0,
      decoderValidationMs: 0,
      decoderFallbackMs: 0,
    };
    decoderOutput = await runDecoderWithFallback(quantizerOutput.z, requiredSamples, decoderTiming);
    const decoderMs = performance.now() - decoderStartedAt;
    let pcm;
    const pcmCopyStartedAt = performance.now();
    try {
      pcm = decoderOutput.audio.data.slice(
        0,
        Math.min(validSamples, decoderOutput.audio.data.length),
      );
    } catch (sliceError) {
      if (!decoderBackend.startsWith('webgpu')) throw sliceError;
      const gpuReason = `WebGPU buffer read failed: ${sliceError instanceof Error ? sliceError.message : String(sliceError)}.`;
      await switchDecoderToWasm(gpuReason);
      decoderOutput?.audio?.dispose();
      const fallbackRunStartedAt = performance.now();
      try {
        decoderOutput = await decoderSession.run({ z: quantizerOutput.z });
      } finally {
        decoderTiming.decoderRunMs += performance.now() - fallbackRunStartedAt;
      }
      validateDecoderOutput(decoderOutput, requiredSamples, decoderTiming);
      pcm = decoderOutput.audio.data.slice(
        0,
        Math.min(validSamples, decoderOutput.audio.data.length),
      );
    }

    const pcmCopyMs = performance.now() - pcmCopyStartedAt;
    return {
      pcm,
      decodeMs: performance.now() - startedAt,
      tensorMs,
      quantizerMs,
      decoderMs,
      decoderRunMs: decoderTiming.decoderRunMs,
      decoderDataAccessMs: decoderTiming.decoderDataAccessMs,
      decoderValidationMs: decoderTiming.decoderValidationMs,
      decoderFallbackMs: decoderTiming.decoderFallbackMs,
      pcmCopyMs,
      quantizerBackend,
      quantizerFallbackReason,
      decoderFallbackReason,
      wasmThreads: wasmThreadCount,
    };
  } finally {
    try { codeTensor?.dispose(); } catch {}
    try { quantizerOutput?.z?.dispose(); } catch {}
    try { decoderOutput?.audio?.dispose(); } catch {}
  }
}

self.addEventListener('message', (event) => {
  const message = event.data;
  if (!message?.type) return;
  if (message.type === 'prepare') {
    gpuGraphOptimization = ['disabled', 'basic', 'extended', 'all'].includes(message.gpuGraphOptimization)
      ? message.gpuGraphOptimization
      : 'all';
    prepare(message.baseUrl, message.profileId, message.decoderVariant)
      .then((result) => self.postMessage({ type: 'prepared', ...result }))
      .catch((error) => self.postMessage({
        type: 'prepare-error',
        message: error instanceof Error ? error.message : String(error),
      }));
  } else if (message.type === 'decode') {
    decode(message.codes, message.frameCount, message.coreFrames, message.profileId)
      .then((result) => {
        const {
          pcm, decodeMs, tensorMs, quantizerMs, decoderMs,
          decoderRunMs, decoderDataAccessMs, decoderValidationMs,
          decoderFallbackMs, pcmCopyMs,
          quantizerBackend, quantizerFallbackReason, decoderFallbackReason,
          wasmThreads,
        } = result;
        self.postMessage({
          type: 'decoded',
          requestId: message.requestId,
          pcm,
          decodeMs,
          tensorMs,
          quantizerMs,
          decoderMs,
          decoderRunMs,
          decoderDataAccessMs,
          decoderValidationMs,
          decoderFallbackMs,
          pcmCopyMs,
          quantizerBackend,
          quantizerFallbackReason,
          decoderBackend,
          decoderFallbackReason,
          wasmThreads,
        }, [pcm.buffer]);
      })
      .catch((error) => self.postMessage({
        type: 'decode-error',
        requestId: message.requestId,
        message: error instanceof Error ? error.message : String(error),
      }));
  }
});
