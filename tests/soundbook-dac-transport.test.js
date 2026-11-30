import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { FileEncoder } from '../src/encoder.js';
import { createSoundbookDacContainer } from '../src/soundbook-dac-format.js';
import { SoundbookDecoder } from '../src/soundbook-decoder.js';
import { createSoundbookDacChunkEnvelope, parseSoundbookPageEnvelope } from '../src/soundbook-transfer.js';
import { encodeSoundbookDacPages } from 'murfile/soundbook/encoder';

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function makeDacPage({ container, pageIndex, chunkCapacity, bookId, durationMicros }) {
  const chunkLength = Math.min(chunkCapacity, container.byteLength - pageIndex * chunkCapacity);
  const chunk = new Uint8Array(chunkCapacity);
  chunk.set(container.subarray(pageIndex * chunkCapacity, pageIndex * chunkCapacity + chunkLength));
  return createSoundbookDacChunkEnvelope({
    bookId,
    pageIndex,
    pageCount: Math.ceil(container.byteLength / chunkCapacity),
    containerLength: container.byteLength,
    chunkLength,
    chunkCapacity,
    durationMicros,
    containerSha256: hash(container),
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

test('parses the DAC page envelope and rejects non-zero padding', () => {
  const container = new Uint8Array([1, 2, 3]);
  const envelope = makeDacPage({
    container,
    pageIndex: 0,
    chunkCapacity: 7,
    bookId: '0123456789abcdef0123456789abcdef',
    durationMicros: 1_000_000,
  });
  const parsed = parseSoundbookPageEnvelope(envelope);

  assert.equal(parsed.format, 'SOUNDBOOK-5');
  assert.equal(parsed.codec, 'dac-container');
  assert.equal(parsed.audioLength, container.byteLength);
  assert.deepEqual(parsed.chunkBytes, container);
  envelope[envelope.length - 1] = 9;
  assert.throws(() => parseSoundbookPageEnvelope(envelope), /DAC chunk padding is not zero-filled/);
});

test('SoundbookDecoder verifies and reconstructs a DAC container from MQR1 pages', async () => {
  const durationMicros = 40_000;
  const container = createSoundbookDacContainer({
    tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
    frameCount: 2,
    codebookCount: 3,
    bitsPerToken: 10,
    sampleRate: 16_000,
    frameRate: 50,
    durationMicros,
    modelSha256: '12'.repeat(32),
  });
  const chunkCapacity = 71;
  const pageCount = Math.ceil(container.byteLength / chunkCapacity);
  const bookId = '0123456789abcdef0123456789abcdef';
  const decoder = new SoundbookDecoder();

  for (let pageIndex = 0; pageIndex < pageCount; pageIndex += 1) {
    const envelope = makeDacPage({
      container,
      pageIndex,
      chunkCapacity,
      bookId,
      durationMicros,
    });
    for (const frame of encodeEnvelope(envelope)) {
      const result = await decoder.add(frame);
      assert.notEqual(result.kind, 'invalid', result.message);
    }

    assert.equal(decoder.status.format, 'SOUNDBOOK-5');
    assert.equal(decoder.status.audioAvailable, true);
    assert.equal(decoder.status.completedPages, pageIndex + 1);
  }

  assert.equal(decoder.complete, true);
  assert.deepEqual(decoder.result, container);
  assert.deepEqual(decoder.status.missingPages, []);
  assert.equal(decoder.status.codec, 'dac-container');
});

test('SoundbookDecoder exposes only complete contiguous DAC token frames', async () => {
  const tokens = new Uint16Array(Array.from({ length: 16 * 12 }, (_, index) => index % 1024));
  const container = createSoundbookDacContainer({
    tokens,
    frameCount: 16,
    codebookCount: 12,
    bitsPerToken: 10,
    sampleRate: 16_000,
    frameRate: 50,
    durationMicros: 320_000,
    modelSha256: '12'.repeat(32),
  });
  const chunkCapacity = 135;
  const decoder = new SoundbookDecoder();
  const pageCount = Math.ceil(container.byteLength / chunkCapacity);
  const bookId = '1123456789abcdef0123456789abcdef';

  for (const fragment of encodeEnvelope(makeDacPage({
    container,
    pageIndex: 2,
    chunkCapacity,
    bookId,
    durationMicros: 320_000,
  }))) {
    await decoder.add(fragment);
  }
  assert.equal(decoder.getDacTokenFrames(0, 8), undefined);

  for (const fragment of encodeEnvelope(makeDacPage({
    container,
    pageIndex: 0,
    chunkCapacity,
    bookId,
    durationMicros: 320_000,
  }))) {
    await decoder.add(fragment);
  }
  const initialRange = decoder.getDacTokenFrames(0, 8);
  assert.equal(initialRange.frameCount, 2);
  assert.deepEqual(initialRange.tokens, tokens.subarray(0, 24));

  for (let pageIndex = 1; pageIndex < pageCount - 1; pageIndex += 1) {
    for (const fragment of encodeEnvelope(makeDacPage({
      container,
      pageIndex,
      chunkCapacity,
      bookId,
      durationMicros: 320_000,
    }))) {
      await decoder.add(fragment);
    }
  }
  const remainingRange = decoder.getDacTokenFrames(2, 14);
  assert.equal(remainingRange.frameCount, 14);
  assert.equal(remainingRange.bookComplete, true);
  assert.deepEqual(remainingRange.tokens, tokens.subarray(24));
});

test('Node encoder packages a DAC container into offline QR pages', async () => {
  const container = createSoundbookDacContainer({
    tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
    frameCount: 2,
    codebookCount: 3,
    bitsPerToken: 10,
    sampleRate: 16_000,
    frameRate: 50,
    durationMicros: 40_000,
    modelSha256: '12'.repeat(32),
  });
  const { pages, manifest } = encodeSoundbookDacPages(container, {
    bookId: '0123456789abcdef0123456789abcdef',
  });

  assert.equal(manifest.format, 'SOUNDBOOK-5');
  assert.equal(manifest.codec, 'dac-container');
  assert.equal(manifest.containerLength, container.byteLength);
  assert.equal(manifest.modelSha256, '12'.repeat(32));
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

test('Soundbook CLI packs an SBDAC file into reconstructable QR pages', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'soundbook-dac-cli-'));
  try {
    const container = createSoundbookDacContainer({
      tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
      frameCount: 2,
      codebookCount: 3,
      bitsPerToken: 10,
      sampleRate: 16_000,
      frameRate: 50,
      durationMicros: 40_000,
      modelSha256: '12'.repeat(32),
    });
    const inputPath = join(directory, 'audio.sbdac');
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
    assert.equal(manifest.format, 'SOUNDBOOK-5');
    assert.equal(manifest.codec, 'dac-container');
    assert.equal(manifest.containerLength, container.byteLength);
    assert.equal(manifest.originalFilename, 'audio.sbdac');

    const files = await readdir(outputDirectory);
    assert.equal(files.filter((file) => /^page-\d+\.png$/.test(file)).length, manifest.pageCount);
    const decoder = new SoundbookDecoder();
    for (const file of files.filter((entry) => /\.mqr\.txt$/.test(entry)).sort()) {
      const result = await decoder.add(await readFile(join(outputDirectory, file), 'utf8'));
      assert.notEqual(result.kind, 'invalid', result.message);
    }
    assert.equal(decoder.complete, true);
    assert.deepEqual(decoder.result, container);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('DAC browser export and worker boundary are pinned to the SBDAC profile', async () => {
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

  assert.equal(packageJson.dependencies['onnxruntime-web'], '1.31.1');
  assert.match(exportScript, /WEIGHTS_SHA256 = "95ab7176/);
  assert.match(exportScript, /dac_16k_quantizer\.onnx/);
  assert.match(exportScript, /dac_16k_decoder\.onnx/);
  assert.match(exportRunner, /for \(const component of \['quantizer', 'decoder'\]\)/);
  assert.match(exportRunner, /quantizerSha256/);
  assert.match(exportRunner, /decoderSha256/);
  assert.match(worker, /executionProviders: \['wasm'\]/);
  assert.match(worker, /executionProviders: \['webgpu'\]/);
  assert.match(worker, /WEBGPU_WINDOW_FRAMES = 140/);
  assert.match(worker, /crossOriginIsolated/);
  assert.match(worker, /ort-wasm-simd-threaded\.wasm/);
  assert.match(worker, /CODEBOOK_COUNT|12/);
  assert.match(worker, /quantizerSha256/);
  assert.match(worker, /decoderSha256/);
  assert.match(exportScript, /class LatentToAudio/);
  assert.doesNotMatch(exportScript, /"length"/);
  assert.match(decoderSource, /getDacTokenFrames/);
  assert.match(decoderSource, /#contiguousDacByteLength/);
  assert.match(playerSource, /DAC_CORE_FRAMES = 100/);
  assert.match(playerSource, /DAC_CONTEXT_FRAMES = 20/);
  assert.match(playerSource, /pumpDacPlayback/);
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

  assert.equal(manifest.start_url, '/murfile/soundbook/');
  assert.equal(manifest.scope, '/murfile/soundbook/');
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.icons.some((icon) => icon.src === '/murfile/soundbook/icon.svg'));
  assert.match(serviceWorker, /prepare-soundbook-shell/);
  assert.match(serviceWorker, /SHELL_URLS/);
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
    const weightsPath = join(directory, 'weights.pth');
    await writeFile(weightsPath, 'not the pinned DAC release');
    const cliPath = new URL('../bin/soundbook.js', import.meta.url).pathname;
    const result = spawnSync(process.execPath, [
      cliPath,
      'encode-dac',
      join(directory, 'input.wav'),
      '--weights',
      weightsPath,
      '--out',
      join(directory, 'book'),
    ], { encoding: 'utf8', timeout: 30_000 });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /do not match official 16 kHz release 0\.0\.5/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
