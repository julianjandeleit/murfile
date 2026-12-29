import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { FileEncoder } from '../src/encoder.js';
import {
  createSbacContainer,
  SOUNDBOOK_DAC_MODEL_SHA256,
  SOUNDBOOK_DAC_PROFILE_ID,
} from '../src/sbac-format.js';
import { SoundbookDecoder } from '../src/soundbook-decoder.js';
import { createCsaPageEnvelope, parseCsaPageEnvelope } from '../src/soundbook-transfer.js';
import { encodeSoundbookSbacPages } from 'murfile/soundbook/encoder';

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeCsaPage({
  objectBytes,
  pageIndex,
  chunkCapacity,
  bookId,
  durationMicros,
  mediaTypeId = 2,
}) {
  const chunkLength = Math.min(chunkCapacity, objectBytes.byteLength - pageIndex * chunkCapacity);
  const chunk = new Uint8Array(chunkCapacity);
  chunk.set(objectBytes.subarray(pageIndex * chunkCapacity, pageIndex * chunkCapacity + chunkLength));
  return createCsaPageEnvelope({
    bookId,
    pageIndex,
    pageCount: Math.ceil(objectBytes.byteLength / chunkCapacity),
    objectLength: objectBytes.byteLength,
    chunkLength,
    chunkCapacity,
    durationMicros,
    mediaTypeId,
    objectSha256: hash(objectBytes),
    chunkSha256: hash(chunk.subarray(0, chunkLength)),
    chunk,
  });
}

function encodeEnvelope(envelope) {
  const symbolSize = 64;
  assert.equal(envelope.byteLength % symbolSize, 0);
  const encoder = new FileEncoder(envelope, {
    symbolSize,
    sourceSymbols: envelope.byteLength / symbolSize,
    repairSymbols: 2,
  });
  return encoder.take(encoder.frameCount);
}

test('parses CSA pages and rejects non-zero padding', () => {
  const container = new Uint8Array([1, 2, 3]);
  const envelope = makeCsaPage({
    objectBytes: container,
    pageIndex: 0,
    chunkCapacity: 7,
    bookId: '0123456789abcdef0123456789abcdef',
    durationMicros: 1_000_000,
  });
  const parsed = parseCsaPageEnvelope(envelope);

  assert.equal(parsed.format, 'CSA');
  assert.equal(parsed.formatVersion, 1);
  assert.equal(parsed.codec, 'sbac-container');
  assert.equal(parsed.codecId, 2);
  assert.equal(parsed.audioLength, container.byteLength);
  assert.deepEqual(parsed.chunkBytes, container);
  assert.deepEqual(Array.from(envelope.subarray(0, 8)), [0x43, 0x53, 0x41, 0x31, 0, 0, 0, 0]);
  envelope[envelope.length - 1] = 9;
  assert.throws(() => parseCsaPageEnvelope(envelope), /CSA chunk padding is not zero-filled/);
  assert.equal(parseCsaPageEnvelope(new Uint8Array([0x53, 0x4e, 0x44, 0x42, 0x4f, 0x4f, 0x4b, 0x34])), undefined);
});

test('preserves unknown CSA media chunks for full reconstruction without enabling playback', async () => {
  const container = new Uint8Array([9, 8, 7, 6]);
  const envelope = makeCsaPage({
    objectBytes: container,
    pageIndex: 0,
    chunkCapacity: 7,
    bookId: '0123456789abcdef0123456789abcdef',
    durationMicros: 1_000_000,
    mediaTypeId: 9,
  });
  const decoder = new SoundbookDecoder();

  for (const frame of encodeEnvelope(envelope)) {
    const result = await decoder.add(frame);
    assert.notEqual(result.kind, 'invalid', result.message);
  }

  assert.equal(decoder.status.format, 'CSA');
  assert.equal(decoder.status.codecId, 9);
  assert.equal(decoder.status.codec, 'unregistered-9');
  assert.equal(decoder.status.audioAvailable, false);
  assert.deepEqual(decoder.result, container);
  assert.throws(() => decoder.getDacTokenFrames(0, 1), /No SBAC audio book is active/);
});

test('SoundbookDecoder verifies and reconstructs a SBAC container from PCT1 pages', async () => {
  const durationMicros = 40_000;
  const container = createSbacContainer({
    tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
    frameCount: 2,
    codebookCount: 3,
    bitsPerToken: 10,
    sampleRate: 16_000,
    frameRate: 50,
    durationMicros,
    modelSha256: SOUNDBOOK_DAC_MODEL_SHA256,
  });
  const chunkCapacity = 71;
  const pageCount = Math.ceil(container.byteLength / chunkCapacity);
  const bookId = '0123456789abcdef0123456789abcdef';
  const decoder = new SoundbookDecoder();

  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    const envelope = makeCsaPage({
      objectBytes: container,
      pageIndex,
      chunkCapacity,
      bookId,
      durationMicros,
    });
    for (const frame of encodeEnvelope(envelope)) {
      const result = await decoder.add(frame);
      assert.notEqual(result.kind, 'invalid', result.message);
    }

    assert.equal(decoder.status.format, 'CSA');
    assert.equal(decoder.status.audioAvailable, true);
    assert.equal(decoder.status.completedPages, pageIndex + 1);
  }

  assert.equal(decoder.complete, true);
  assert.deepEqual(decoder.result, container);
  assert.deepEqual(decoder.status.missingPages, []);
  assert.equal(decoder.status.codec, 'sbac-container');
});

test('scan grid retains all detected QR symbols after book reconstruction completes', async () => {
  const durationMicros = 40_000;
  const container = createSbacContainer({
    tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
    frameCount: 2,
    codebookCount: 3,
    bitsPerToken: 10,
    sampleRate: 16_000,
    frameRate: 50,
    durationMicros,
    modelSha256: SOUNDBOOK_DAC_MODEL_SHA256,
  });
  const chunkCapacity = 263;
  const frames = encodeEnvelope(makeCsaPage({
    objectBytes: container,
    pageIndex: 0,
    chunkCapacity,
    bookId: '2123456789abcdef0123456789abcdef',
    durationMicros,
  }));
  const decoder = new SoundbookDecoder();

  for (const frame of frames) {
    const result = await decoder.add(frame);
    assert.notEqual(result.kind, 'invalid', result.message);
  }

  assert.equal(decoder.complete, true);
  assert.equal(decoder.scanGrid.pageIndex, 0);
  assert.equal(decoder.scanGrid.receivedSymbolIds.length, frames.length);
  assert.equal(new Set(decoder.scanGrid.receivedSymbolIds).size, frames.length);

  const completedGrid = decoder.scanGrid;
  const unrelatedFrames = encodeEnvelope(makeCsaPage({
    objectBytes: container,
    pageIndex: 0,
    chunkCapacity,
    bookId: '3123456789abcdef0123456789abcdef',
    durationMicros,
  }));
  await decoder.add(unrelatedFrames[0]);
  assert.deepEqual(decoder.scanGrid, completedGrid);
});

test('SoundbookDecoder exposes only complete contiguous DAC token frames', async () => {
  const tokens = new Uint16Array(Array.from({ length: 24 * 9 }, (_, index) => index % 1024));
  const container = createSbacContainer({
    tokens,
    frameCount: 24,
    codebookCount: 9,
    bitsPerToken: 10,
    sampleRate: 44_100,
    frameRate: 86,
    samplesPerFrame: 512,
    durationMicros: 278_639,
    modelSha256: SOUNDBOOK_DAC_MODEL_SHA256,
  });
  const chunkCapacity = 199;
  const decoder = new SoundbookDecoder();
  const pageCount = Math.ceil(container.byteLength / chunkCapacity);
  const bookId = '1123456789abcdef0123456789abcdef';

  for (const fragment of encodeEnvelope(makeCsaPage({
    objectBytes: container,
    pageIndex: 2,
    chunkCapacity,
    bookId,
    durationMicros: 278_639,
  }))) {
    await decoder.add(fragment);
  }
  assert.equal(decoder.getDacTokenFrames(0, 8), undefined);

  for (const fragment of encodeEnvelope(makeCsaPage({
    objectBytes: container,
    pageIndex: 0,
    chunkCapacity,
    bookId,
    durationMicros: 278_639,
  }))) {
    await decoder.add(fragment);
  }
  const initialRange = decoder.getDacTokenFrames(0, 8);
  assert.equal(initialRange.frameCount, 3);
  assert.equal(decoder.status.chunkCapacity, chunkCapacity);
  assert.deepEqual(initialRange.tokens, tokens.subarray(0, 27));

  for (let pageIndex = 1; pageIndex < pageCount - 1; pageIndex += 1) {
    for (const fragment of encodeEnvelope(makeCsaPage({
      objectBytes: container,
      pageIndex,
      chunkCapacity,
      bookId,
      durationMicros: 278_639,
    }))) {
      await decoder.add(fragment);
    }
  }
  const remainingRange = decoder.getDacTokenFrames(5, 14);
  assert.equal(remainingRange.frameCount, 14);
  assert.equal(remainingRange.bookComplete, true);
  assert.deepEqual(remainingRange.tokens, tokens.subarray(45, 171));
});

test('Node encoder packages a SBAC container into offline QR pages', async () => {
  const container = createSbacContainer({
    tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
    frameCount: 2,
    codebookCount: 3,
    bitsPerToken: 10,
    sampleRate: 16_000,
    frameRate: 50,
    durationMicros: 40_000,
    modelSha256: '12'.repeat(32),
  });
  const { pages, manifest } = encodeSoundbookSbacPages(container, {
    bookId: '0123456789abcdef0123456789abcdef',
  });

  assert.equal(manifest.format, 'CSA');
  assert.equal(manifest.codec, 'sbac-container');
  assert.equal(manifest.containerLength, container.byteLength);
  assert.equal(manifest.modelSha256, '12'.repeat(32));
  assert.deepEqual(manifest.playback, { fullDecode: true, incrementalDecode: true });
  assert.equal(pages.length, manifest.pageCount);
  assert.equal(pages[0].fragments.length, 16);

  const decoder = new SoundbookDecoder();
  for (const fragment of pages[0].fragments) {
    const result = await decoder.add(fragment);
    assert.notEqual(result.kind, 'invalid', result.message);
  }
  assert.equal(decoder.complete, true);
  assert.deepEqual(decoder.result, container);
});

test('Soundbook CLI packs an SBAC file into reconstructable QR pages', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'soundbook-dac-cli-'));
  try {
    const container = createSbacContainer({
      tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
      frameCount: 2,
      codebookCount: 3,
      bitsPerToken: 10,
      sampleRate: 16_000,
      frameRate: 50,
      durationMicros: 40_000,
      modelSha256: '12'.repeat(32),
    });
    const inputPath = join(directory, 'audio.sbac');
    const outputDirectory = join(directory, 'book');
    await writeFile(inputPath, container);

    const cliPath = new URL('../bin/soundbook.js', import.meta.url).pathname;
    const encoded = spawnSync(process.execPath, [
      cliPath,
      'pack-dac',
      inputPath,
      '--out',
      outputDirectory,
    ], { encoding: 'utf8', timeout: 120_000 });
    assert.equal(encoded.status, 0, encoded.stderr || encoded.stdout);

    const manifest = JSON.parse(await readFile(join(outputDirectory, 'manifest.json'), 'utf8'));
    assert.equal(manifest.format, 'CSA');
    assert.equal(manifest.codec, 'sbac-container');
    assert.equal(manifest.containerLength, container.byteLength);
    assert.equal(manifest.originalFilename, 'audio.sbac');
    assert.deepEqual(
      [manifest.qr.version, manifest.qr.correction, manifest.grid.columns, manifest.grid.rows],
      [21, 'medium', 3, 3],
    );

    const files = await readdir(outputDirectory);
    assert.equal(files.filter((file) => /^page-\d+\.png$/.test(file)).length, manifest.pageCount);
    const decoder = new SoundbookDecoder();
    for (const file of files.filter((entry) => /\.pct\.txt$/.test(entry)).sort()) {
      const result = await decoder.add(await readFile(join(outputDirectory, file), 'utf8'));
      assert.notEqual(result.kind, 'invalid', result.message);
    }
    assert.equal(decoder.complete, true);
    assert.deepEqual(decoder.result, container);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Soundbook DAC CLI documents container encoding separately from QR packaging', async () => {
  const cliPath = new URL('../bin/soundbook.js', import.meta.url).pathname;
  const result = spawnSync(process.execPath, [cliPath, '--help'], {
    encoding: 'utf8',
    timeout: 30_000,
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /encode-dac <audio-file>.*--out <container\.sbac>/);
  assert.match(result.stdout, /pack-dac <container\.sbac> --out <directory>/);
  assert.match(result.stdout, /play-dac <container\.sbac> \[--weights/);
  assert.match(result.stdout, /--chunk-seconds <seconds>.*lower for less RAM/);
  assert.match(result.stdout, /--sample-rate <rate>.*16000 \(default\).*44100/);
  assert.match(result.stdout, /--incremental.*default/);
  assert.match(result.stdout, /--no-incremental.*all-at-once full-track/);
  assert.match(result.stdout, /run pack-dac separately to create QR pages/);
});

test('DAC browser export and worker boundary are pinned to the SBAC profile', async () => {
  const packageJson = JSON.parse(await readFile(
    new URL('../package.json', import.meta.url),
    'utf8',
  ));
  const exportScript = await readFile(
    new URL('../scripts/export_dac_onnx.py', import.meta.url),
    'utf8',
  );
  const exportRunner = await readFile(
    new URL('../scripts/export_dac_onnx.js', import.meta.url),
    'utf8',
  );
  const modelLoader = await readFile(
    new URL('../scripts/dac_hf_model.py', import.meta.url),
    'utf8',
  );
  const worker = await readFile(
    new URL('../soundbook/web/src/workers/dac-decoder-worker.js', import.meta.url),
    'utf8',
  );
  const decoderSource = await readFile(
    new URL('../src/soundbook-decoder.js', import.meta.url),
    'utf8',
  );
  const playerSource = await readFile(
    new URL('../soundbook/web/src/main.js', import.meta.url),
    'utf8',
  );
  const dacWorkerSource = await readFile(
    new URL('../soundbook/web/src/workers/dac-decoder-worker.js', import.meta.url),
    'utf8',
  );
  const readerHtml = await readFile(
    new URL('../soundbook/web/index.html', import.meta.url),
    'utf8',
  );
  const formatDocumentation = await readFile(
    new URL('../SBAC-FORMAT.md', import.meta.url),
    'utf8',
  );
  const csaDocumentation = await readFile(
    new URL('../CSA-FORMAT.md', import.meta.url),
    'utf8',
  );
  const pctDocumentation = await readFile(
    new URL('../PCT1-FORMAT.md', import.meta.url),
    'utf8',
  );

  assert.equal(packageJson.dependencies['onnxruntime-web'], '1.31.1');
  assert.match(modelLoader, /MODEL_REPOSITORY = "descript\/dac_44khz"/);
  assert.match(modelLoader, /WEIGHTS_SHA256 = "6128ebff/);
  assert.match(modelLoader, /transformers import DacModel/);
  assert.match(exportScript, /prefix = "dac_44khz"/);
  assert.match(exportScript, /f"\{prefix\}_quantizer\.onnx"/);
  assert.match(exportScript, /f"\{prefix\}_decoder\.onnx"/);
  assert.match(exportRunner, /for \(const component of \['quantizer', 'decoder'\]\)/);
  assert.match(exportRunner, /quantizerSha256/);
  assert.match(exportRunner, /decoderSha256/);
  assert.match(worker, /executionProviders: \['wasm'\]/);
  assert.match(worker, /executionProviders: \['webgpu'\]/);
  assert.match(worker, /profile\.webgpuWindowFrames/);
  assert.match(worker, /crossOriginIsolated/);
  assert.match(worker, /ort-wasm-simd-threaded\.wasm/);
  assert.match(worker, /profile\.codebookCount/);
  assert.match(worker, /quantizerSha256/);
  assert.match(worker, /decoderSha256/);
  assert.match(exportScript, /class LatentToAudio/);
  assert.doesNotMatch(exportScript, /"length"/);
  assert.match(decoderSource, /getDacTokenFrames/);
  assert.match(decoderSource, /#contiguousDacByteLength/);
  assert.match(playerSource, /DAC_CORE_FRAMES = 172/);
  assert.match(playerSource, /DAC_CONTEXT_FRAMES = 20/);
  assert.match(playerSource, /pumpDacPlayback/);
  assert.match(playerSource, /parseSbacContainer/);
  assert.match(playerSource, /validateSbacV1Profile/);
  assert.doesNotMatch(playerSource, /audio\/ogg|audio\/opus|SOUNDBOOK-[1-4]/i);
  assert.doesNotMatch(readerHtml, /\b(?:Ogg|Opus)\b|audio\/(?:ogg|opus)|\.ogg\b|\.opus\b/i);
  assert.match(readerHtml, /id="sbacFileInput"/);
  assert.match(readerHtml, /id="uploadedPlaybackButton"/);
  assert.match(dacWorkerSource, /manifest\.weightsSha256 !== profile\.modelSha256/);
  assert.match(formatDocumentation, /Offset \| Size \| Field/);
  assert.match(formatDocumentation, /Payload SHA-256/);
  assert.match(formatDocumentation, /exact unsigned\s+32-bit sample count per codec frame/);
  assert.match(formatDocumentation, /90 bits/);
  assert.match(formatDocumentation, /Incremental decoding is available/);
  assert.match(csaDocumentation, /Full-object and incremental operation/);
  assert.match(csaDocumentation, /Unknown IDs/);
  assert.match(pctDocumentation, /Page and full-object semantics/);
  assert.match(pctDocumentation, /Carrier separation/);
});

test('Soundbook PWA includes install metadata and an offline shell worker', async () => {
  const manifest = JSON.parse(await readFile(
    new URL('../soundbook/web/public/manifest.webmanifest', import.meta.url),
    'utf8',
  ));
  const serviceWorker = await readFile(
    new URL('../soundbook/web/public/sw.js', import.meta.url),
    'utf8',
  );
  const viteConfig = await readFile(
    new URL('../soundbook/vite.config.js', import.meta.url),
    'utf8',
  );
  const cloudflareWorker = await readFile(
    new URL('../soundbook/worker.js', import.meta.url),
    'utf8',
  );
  const deploymentConfig = await readFile(
    new URL('../wrangler.toml', import.meta.url),
    'utf8',
  );
  const readerHtml = await readFile(
    new URL('../soundbook/web/index.html', import.meta.url),
    'utf8',
  );
  const siteIndex = await readFile(
    new URL('../site/index.html', import.meta.url),
    'utf8',
  );

  assert.equal(manifest.start_url, '/murfile/soundbook/');
  assert.equal(manifest.scope, '/murfile/soundbook/');
  assert.equal(manifest.display, 'standalone');
  assert.match(viteConfig, /base: '\/murfile\/soundbook\/'/);
  assert.match(cloudflareWorker, /const APP_BASE_PATH = "\/murfile\/soundbook\/"/);
  assert.match(cloudflareWorker, /assetUrl\.pathname = assetPath/);
  assert.match(cloudflareWorker, /const WASM_PREFIX = `\$\{APP_BASE_PATH\}wasm/);
  assert.match(cloudflareWorker, /const MODEL_PREFIX = `\$\{APP_BASE_PATH\}models/);
  assert.match(deploymentConfig, /run_worker_first = \["\/", "\/murfile\/soundbook", "\/murfile\/soundbook\/\*"\]/);
  assert.match(serviceWorker, /const APP_BASE_PATH = '\/murfile\/soundbook\/'/);
  assert.doesNotMatch(readerHtml, /href="\.\.\/murfile\/"/);
  assert.match(siteIndex, /window\.location\.replace\('\/murfile\/soundbook\/'\)/);
  assert.doesNotMatch(siteIndex, /Murfile/);
  assert.ok(manifest.icons.some((icon) => icon.src === '/murfile/soundbook/icon.svg'));
  assert.match(serviceWorker, /prepare-soundbook-shell/);
  assert.match(serviceWorker, /SHELL_URLS/);
  assert.match(serviceWorker, /soundbook-shell-v2/);
  assert.match(serviceWorker, /isHtmlWasmResponse/);
  assert.match(serviceWorker, /expected WebAssembly, received HTML/);
  const headers = await readFile(
    new URL('../soundbook/web/public/_headers', import.meta.url),
    'utf8',
  );
  assert.match(headers, /Cross-Origin-Opener-Policy: same-origin/);
  assert.match(headers, /Cross-Origin-Embedder-Policy: require-corp/);
});

test('Soundbook CLI rejects non-pinned DAC model weights before inference', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'soundbook-dac-model-'));
  try {
    const weightsPath = join(directory, 'huggingface-model');
    await mkdir(weightsPath);
    await writeFile(join(weightsPath, 'model.safetensors'), 'not the pinned DAC model');
    const cliPath = new URL('../bin/soundbook.js', import.meta.url).pathname;
    const result = spawnSync(process.execPath, [
      cliPath,
      'encode-dac',
      join(directory, 'input.wav'),
      '--sample-rate',
      '44100',
      '--weights',
      weightsPath,
      '--out',
      join(directory, 'book'),
    ], { encoding: 'utf8', timeout: 30_000 });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /do not match the pinned Hugging Face 44\.1 kHz model/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Soundbook play-dac hashes the weights file inside the model directory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'soundbook-play-dac-model-'));
  try {
    const weightsPath = join(directory, 'huggingface-model');
    await mkdir(weightsPath);
    await writeFile(join(weightsPath, 'model.safetensors'), 'test model file');
    const container = createSbacContainer({
      tokens: new Uint16Array(9),
      frameCount: 1,
      codebookCount: 9,
      bitsPerToken: 10,
      sampleRate: 44_100,
      frameRate: 86,
      samplesPerFrame: 512,
      durationMicros: 10_000,
      modelSha256: SOUNDBOOK_DAC_MODEL_SHA256,
      codecProfileId: SOUNDBOOK_DAC_PROFILE_ID,
    });
    const containerPath = join(directory, 'audio.sbac');
    await writeFile(containerPath, container);
    const cliPath = new URL('../bin/soundbook.js', import.meta.url).pathname;
    const result = spawnSync(process.execPath, [
      cliPath,
      'play-dac',
      containerPath,
      '--weights',
      weightsPath,
    ], { encoding: 'utf8', timeout: 30_000 });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /weights do not match the model digest recorded in the SBAC container/);
    assert.doesNotMatch(result.stderr, /EISDIR/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
