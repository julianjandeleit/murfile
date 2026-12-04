import * as ort from 'onnxruntime-web';
import { resolveSbacDacProfile } from '../../../../src/sbac-format.js';
import wasmSimdThreadedUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import wasmJsepUrl from 'onnxruntime-web/ort-wasm-simd-threaded.jsep.wasm?url';
import wasmAsyncifyUrl from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import wasmJspiUrl from 'onnxruntime-web/ort-wasm-simd-threaded.jspi.wasm?url';

let quantizerSession;
let decoderSession;
let decoderBackend = 'wasm';
let quantizerBackend = 'wasm';
let quantizerModelBuffer;
let quantizerFallbackReason = null;

ort.env.wasm.numThreads = self.crossOriginIsolated
  ? Math.min(4, self.navigator.hardwareConcurrency || 4)
  : 1;
ort.env.wasm.wasmPaths = {
  'ort-wasm-simd-threaded.wasm': wasmSimdThreadedUrl,
  'ort-wasm-simd-threaded.jsep.wasm': wasmJsepUrl,
  'ort-wasm-simd-threaded.asyncify.wasm': wasmAsyncifyUrl,
  'ort-wasm-simd-threaded.jspi.wasm': wasmJspiUrl,
};
let activeProfile = null;

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

async function downloadModelAsset(url, expectedHash, name) {
  const response = await fetch(url);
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
  if (await crypto.subtle.digest('SHA-256', result).then((digest) =>
    Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(''),
  ) !== expectedHash.toLowerCase()) {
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

async function createDecoderSession(decoderBuffer, profile) {
  let webgpuFailure = 'WebGPU is unavailable in this browser.';
  if (self.navigator?.gpu) {
    let session;
    try {
      const adapter = await self.navigator.gpu.requestAdapter({
        powerPreference: 'high-performance',
      });
      if (adapter) {
        session = await ort.InferenceSession.create(
          decoderBuffer,
          { executionProviders: ['webgpu'], graphOptimizationLevel: 'all' },
        );
        const warmupLatent = new Float32Array(profile.latentChannels * profile.webgpuWindowFrames);
        await session.run({
          z: new ort.Tensor(
            'float32',
            warmupLatent,
            [1, profile.latentChannels, profile.webgpuWindowFrames],
          ),
        });
        decoderBackend = 'webgpu';
        return { session, fallbackReason: null };
      }
      webgpuFailure = 'No high-performance WebGPU adapter is available.';
    } catch (error) {
      webgpuFailure = error instanceof Error ? error.message : String(error);
    }
    if (session) {
      try {
        await session.release();
      } catch (error) {
        webgpuFailure += ` GPU session cleanup also failed: ${
          error instanceof Error ? error.message : String(error)
        }`;
      }
    }
  }

  decoderSession = await ort.InferenceSession.create(
    decoderBuffer,
    { executionProviders: ['wasm'], graphOptimizationLevel: 'all' },
  );
  decoderBackend = 'wasm';
  return { session: decoderSession, fallbackReason: webgpuFailure };
}

async function prepare(baseUrl, profileId) {
  if (quantizerSession) await quantizerSession.release();
  if (decoderSession) await decoderSession.release();
  quantizerSession = undefined;
  decoderSession = undefined;
  quantizerModelBuffer = undefined;
  quantizerBackend = 'wasm';
  quantizerFallbackReason = null;
  activeProfile = null;

  const profile = resolveSbacDacProfile({ codecProfileId: profileId });
  const origin = new URL(baseUrl, self.location.origin);
  if (origin.origin !== self.location.origin || !origin.pathname.endsWith('/')) {
    throw new Error('DAC model assets must use a same-origin directory URL.');
  }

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

  const quantizerBytes = await downloadModelAsset(
    `${origin.href}${profile.quantizerFile}?sha256=${manifest.quantizerSha256}`,
    manifest.quantizerSha256,
    'DAC quantizer',
  );
  const decoderBuffer = await downloadModelAsset(
    `${origin.href}${profile.decoderFile}?sha256=${manifest.decoderSha256}`,
    manifest.decoderSha256,
    'DAC decoder',
  );
  const decoder = await createDecoderSession(decoderBuffer, profile);
  decoderSession = decoder.session;

  // Keep the quantizer on WASM for mobile GPU compatibility.
  // The audio decoder continues to use WebGPU when available.
  quantizerSession = await ort.InferenceSession.create(quantizerBytes, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  quantizerBackend = 'wasm';
  quantizerFallbackReason = null;
  quantizerModelBuffer = undefined;

  activeProfile = profile;
  return {
    manifest,
    quantizerBackend,
    quantizerFallbackReason,
    decoderBackend,
    fallbackReason: decoder.fallbackReason,
    profileId: profile.id,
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
  const tensorFrameCount = decoderBackend === 'webgpu'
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

    const decoderStartedAt = performance.now();
    decoderOutput = await decoderSession.run({ z: quantizerOutput.z });
    const decoderMs = performance.now() - decoderStartedAt;

    const validSamples = frameCount * profile.samplesPerFrame;
    const requiredSamples = (profile.contextFrames + coreFrames) * profile.samplesPerFrame;
    if (decoderOutput.audio.data.length < requiredSamples) {
      throw new Error(
        `DAC decoder returned ${decoderOutput.audio.data.length} samples; expected at least ${requiredSamples} for the playback core.`,
      );
    }
    return {
      pcm: decoderOutput.audio.data.slice(0, Math.min(validSamples, decoderOutput.audio.data.length)),
      decodeMs: performance.now() - startedAt,
      tensorMs,
      quantizerMs,
      decoderMs,
      quantizerBackend,
      quantizerFallbackReason,
    };
  } finally {
    codeTensor.dispose();
    quantizerOutput?.z?.dispose();
    decoderOutput?.audio?.dispose();
  }
}

self.addEventListener('message', (event) => {
  const message = event.data;
  if (!message?.type) return;
  if (message.type === 'prepare') {
    prepare(message.baseUrl, message.profileId)
      .then((result) => self.postMessage({ type: 'prepared', ...result }))
      .catch((error) => self.postMessage({
        type: 'prepare-error',
        message: error instanceof Error ? error.message : String(error),
      }));
  } else if (message.type === 'decode') {
    decode(message.codes, message.frameCount, message.coreFrames, message.profileId)
      .then(({ pcm, decodeMs, tensorMs, quantizerMs, decoderMs, quantizerBackend, quantizerFallbackReason }) => self.postMessage(
        {
          type: 'decoded',
          requestId: message.requestId,
          pcm,
          decodeMs,
          tensorMs,
          quantizerMs,
          decoderMs,
          quantizerBackend,
          quantizerFallbackReason,
          decoderBackend,
        },
        [pcm.buffer],
      ))
      .catch((error) => self.postMessage({
        type: 'decode-error',
        requestId: message.requestId,
        message: error instanceof Error ? error.message : String(error),
      }));
  }
});
