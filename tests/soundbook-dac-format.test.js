import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createSoundbookDacContainer,
  packSoundbookDacTokens,
  parseSoundbookDacContainer,
  parseSoundbookDacHeader,
  unpackSoundbookDacTokens,
  SOUNDBOOK_DAC_HEADER_LENGTH,
} from '../src/soundbook-dac-format.js';
import {
  createSoundbookDacContainer as createPublicContainer,
  parseSoundbookDacContainer as parsePublicContainer,
} from 'murfile/soundbook';

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

const metadata = {
  frameCount: 2,
  codebookCount: 3,
  bitsPerToken: 10,
  sampleRate: 16_000,
  frameRate: 50,
  durationMicros: 40_000,
  modelSha256: '12'.repeat(32),
};

test('packs and unpacks frame-major 10-bit tokens across byte boundaries', () => {
  const tokens = new Uint16Array([0, 1, 1023, 682, 42, 512]);
  const packed = packSoundbookDacTokens(tokens, metadata);

  assert.equal(packed.byteLength, 8);
  assert.deepEqual(unpackSoundbookDacTokens(packed, metadata), tokens);
});

test('creates and parses a versioned container with public Soundbook exports', () => {
  const tokens = new Uint16Array([0, 1, 1023, 682, 42, 512]);
  const container = createPublicContainer({ ...metadata, tokens });
  const parsed = parsePublicContainer(container);

  assert.equal(container.byteLength, SOUNDBOOK_DAC_HEADER_LENGTH + 8);
  assert.equal(parsed.format, 'SOUNDBOOK-DAC');
  assert.equal(parsed.formatVersion, 1);
  assert.equal(parseSoundbookDacHeader(container).totalLength, container.byteLength);
  assert.equal(parsed.sampleRate, 16_000);
  assert.equal(parsed.frameRate, 50);
  assert.equal(parsed.frameCount, 2);
  assert.equal(parsed.codebookCount, 3);
  assert.equal(parsed.bitsPerToken, 10);
  assert.equal(parsed.durationMicros, 40_000);
  assert.equal(parsed.modelSha256, metadata.modelSha256);
  assert.equal(parsed.payloadSha256, hash(parsed.payload));
  assert.deepEqual(unpackSoundbookDacTokens(parsed.payload, metadata), tokens);
});

test('rejects payload corruption and unsupported container versions', () => {
  const container = createSoundbookDacContainer({
    ...metadata,
    tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
  });
  container[container.length - 1] ^= 1;
  assert.throws(() => parseSoundbookDacContainer(container), /payload SHA-256 integrity check failed/);

  container[5] = 2;
  assert.throws(() => parseSoundbookDacContainer(container), /Unsupported Soundbook DAC container version/);
});

test('rejects non-canonical trailing bits when the payload hash matches', () => {
  const container = createSoundbookDacContainer({
    ...metadata,
    tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
  });
  container[container.length - 1] |= 1;
  const payload = container.subarray(SOUNDBOOK_DAC_HEADER_LENGTH);
  container.set(
    new Uint8Array(createHash('sha256').update(payload).digest()),
    72,
  );

  assert.throws(() => parseSoundbookDacContainer(container), /non-zero padding bits/);
});

test('rejects token dimensions, out-of-range values, and mismatched payload lengths', () => {
  assert.throws(() => packSoundbookDacTokens(
    new Uint16Array([0, 1, 1024]),
    { frameCount: 1, codebookCount: 3, bitsPerToken: 10 },
  ), /exceeds the 10-bit codebook range/);

  assert.throws(() => createSoundbookDacContainer({
    ...metadata,
    tokens: new Uint16Array([1, 2]),
  }), /token count does not match/);

  const container = createSoundbookDacContainer({
    ...metadata,
    tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
  });
  container[16] = 0;
  container[17] = 0;
  container[18] = 0;
  container[19] = 1;
  assert.throws(() => parseSoundbookDacContainer(container), /payload length does not match/);
});
