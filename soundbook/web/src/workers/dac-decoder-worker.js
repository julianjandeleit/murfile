import * as ort from 'onnxruntime-web';
import wasmSimdThreadedUrl from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url';
import wasmJsepUrl from 'onnxruntime-web/ort-wasm-simd-threaded.jsep.wasm?url';

let quantizerSession;
let decoderSession;
let decoderBackend = 'wasm';

ort.env.wasm.numThreads = self.crossOriginIsolated
  ? Math.min(4, self.navigator.hardwareConcurrency || 4)
  : 1;
ort.env.wasm.wasmPaths = {
  'ort-wasm-simd-threaded.wasm': wasmSimdThreadedUrl,
  'ort-wasm-simd-threaded.jsep.wasm': wasmJsepUrl,
};
const CODEBOOK_COUNT = 12;
const SAMPLES_PER_FRAME = 320;
const WEBGPU_WINDOW_FRAMES = 140;

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

async function downloadModelAsset(url, expectedHash, name) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Could not download ${name}: ${response.status}.`);
  const length = Number(response.headers.get('content-length'));
  if (!Number.isSafeInteger(length) || length < 1 || length > 512 * 1024 * 1024) {
    throw new Error(`${name} response has no safe Content-Length.`);
  }

  const bytes = new Uint8Array(length);
  const reader = response.body?.getReader();
  if (!reader) throw new Error(`${name} response does not support streamed downloads.`);
  let loaded = 0;
  let lastProgressAt = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (loaded + value.byteLength > length) {
      throw new Error(`${name} exceeded its declared Content-Length.`);
    }
    bytes.set(value, loaded);
    loaded += value.byteLength;
    const now = performance.now();
    if (now - lastProgressAt >= 200 || loaded === length) {
      self.postMessage({
        type: 'model-progress',
        name,
        loaded,
        total: length,
      });
      lastProgressAt = now;
    }
  }
  if (loaded !== length) throw new Error(`${name} download ended before completion.`);
  if (await sha256Hex(bytes.buffer) !== expectedHash.toLowerCase()) {
    throw new Error(`${name} SHA-256 integrity check failed.`);
  }
  return bytes.buffer;
}

function tensorFromCodes(codes, frameCount, tensorFrameCount = frameCount) {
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
  if (flat.length !== CODEBOOK_COUNT * frameCount) {
    throw new RangeError(
      `DAC code count is ${flat.length}, expected ${CODEBOOK_COUNT * frameCount}.`,
    );
  }
  const codebookMajor = new Int32Array(CODEBOOK_COUNT * tensorFrameCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    for (let codebook = 0; codebook < CODEBOOK_COUNT; codebook += 1) {
      codebookMajor[codebook * tensorFrameCount + frame] =
        flat[frame * CODEBOOK_COUNT + codebook];
    }
  }
  return new ort.Tensor(
    'int32',
    codebookMajor,
    [1, CODEBOOK_COUNT, tensorFrameCount],
  );
}

async function createDecoderSession(decoderBuffer) {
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
        const warmupLatent = new Float32Array(1024 * WEBGPU_WINDOW_FRAMES);
        await session.run({
          z: new ort.Tensor(
            'float32',
            warmupLatent,
            [1, 1024, WEBGPU_WINDOW_FRAMES],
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

async function prepare(baseUrl) {
  const origin = new URL(baseUrl, self.location.origin);
  if (origin.origin !== self.location.origin || !origin.pathname.endsWith('/')) {
    throw new Error('DAC model assets must use a same-origin directory URL.');
  }
  const manifestResponse = await fetch(`${origin.href}dac_16k_manifest.json`);
  if (!manifestResponse.ok) throw new Error('The DAC model manifest is not available.');
  const manifest = await manifestResponse.json();
  if (manifest.model !== 'descript-audio-codec' ||
      manifest.release !== '0.0.5' ||
      manifest.modelType !== '16khz' ||
      manifest.sampleRate !== 16000 ||
      manifest.frameRate !== 50 ||
      manifest.codebookCount !== 12 ||
      manifest.codebookSize !== 1024) {
    throw new Error('The DAC model manifest does not match the SBDAC v1 profile.');
  }

  if (!/^[0-9a-f]{64}$/i.test(manifest.quantizerSha256 ?? '') ||
      !/^[0-9a-f]{64}$/i.test(manifest.decoderSha256 ?? '')) {
    throw new Error('DAC model manifest is missing required artifact digests.');
  }

  const quantizerBuffer = await downloadModelAsset(
    `${origin.href}dac_16k_quantizer.onnx?sha256=${manifest.quantizerSha256}`,
    manifest.quantizerSha256,
    'DAC quantizer',
  );
  quantizerSession = await ort.InferenceSession.create(
    quantizerBuffer,
    { executionProviders: ['wasm'] },
  );
  const decoderBuffer = await downloadModelAsset(
    `${origin.href}dac_16k_decoder.onnx?sha256=${manifest.decoderSha256}`,
    manifest.decoderSha256,
    'DAC decoder',
  );
  const decoder = await createDecoderSession(decoderBuffer);
  decoderSession = decoder.session;
  return { manifest, decoderBackend, fallbackReason: decoder.fallbackReason };
}

async function decode(codes, frameCount, coreFrames) {
  if (!quantizerSession || !decoderSession) {
    throw new Error('DAC decoder models have not been prepared.');
  }
  if (!Number.isSafeInteger(coreFrames) || coreFrames < 1 ||
      coreFrames * SAMPLES_PER_FRAME > frameCount * SAMPLES_PER_FRAME) {
    throw new RangeError('DAC core frame count is invalid.');
  }
  const startedAt = performance.now();
  const tensorFrameCount = decoderBackend === 'webgpu'
    ? WEBGPU_WINDOW_FRAMES
    : frameCount;
  if (frameCount > tensorFrameCount) {
    throw new RangeError('DAC decode window exceeds the fixed decoder input size.');
  }
  const codeTensor = tensorFromCodes(codes, frameCount, tensorFrameCount);
  const quantizerOutput = await quantizerSession.run({ codes: codeTensor });
  const z = quantizerOutput.z;
  const decoderOutput = await decoderSession.run({ z });
  const validSamples = frameCount * SAMPLES_PER_FRAME;
  if (decoderOutput.audio.data.length < validSamples) {
    throw new Error(
      `DAC decoder returned ${decoderOutput.audio.data.length} samples; expected at least ${validSamples}.`,
    );
  }
  return {
    pcm: decoderOutput.audio.data.slice(0, validSamples),
    decodeMs: performance.now() - startedAt,
  };
}

self.addEventListener('message', (event) => {
  const message = event.data;
  if (!message?.type) return;
  if (message.type === 'prepare') {
    prepare(message.baseUrl)
      .then((result) => self.postMessage({ type: 'prepared', ...result }))
      .catch((error) => self.postMessage({
        type: 'prepare-error',
        message: error instanceof Error ? error.message : String(error),
      }));
  } else if (message.type === 'decode') {
    decode(message.codes, message.frameCount, message.coreFrames)
      .then(({ pcm, decodeMs }) => self.postMessage(
        { type: 'decoded', requestId: message.requestId, pcm, decodeMs, decoderBackend },
        [pcm.buffer],
      ))
      .catch((error) => self.postMessage({
        type: 'decode-error',
        requestId: message.requestId,
        message: error instanceof Error ? error.message : String(error),
      }));
  }
});
