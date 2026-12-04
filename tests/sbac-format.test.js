import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  createSbacContainer,
  packSoundbookDacTokens,
  parseSbacContainer,
  parseSbacHeader,
  SOUNDBOOK_DAC_MODEL_SHA256,
  SOUNDBOOK_DAC_PROFILE_ID,
  SOUNDBOOK_DAC_16K_PROFILE_ID,
  resolveSbacDacProfile,
  SOUNDBOOK_DAC_SAMPLES_PER_FRAME,
  SBAC_PLAYBACK_FULL_DECODE,
  SBAC_PLAYBACK_INCREMENTAL_DECODE,
  resolveSbacPlaybackCapabilities,
  selectSbacPlaybackMode,
  unpackSoundbookDacTokens,
  unpackSoundbookDacTokenRange,
  validateSbacV1Profile,
  SBAC_HEADER_LENGTH,
} from '../src/sbac-format.js';
import {
  createSbacContainer as createPublicContainer,
  parseSbacContainer as parsePublicContainer,
} from 'murfile/soundbook';

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

const metadata = {
  frameCount: 2,
  codebookCount: 3,
  bitsPerToken: 10,
  sampleRate: 44_100,
  frameRate: 86,
  samplesPerFrame: 512,
  durationMicros: 40_000,
  modelSha256: '12'.repeat(32),
};

test('resolves profile-specific browser ONNX assets and tensor dimensions', () => {
  const profile16k = resolveSbacDacProfile({ codecProfileId: SOUNDBOOK_DAC_16K_PROFILE_ID });
  assert.equal(profile16k.manifestFile, 'dac_16k_manifest.json');
  assert.equal(profile16k.quantizerFile, 'dac_16k_quantizer.onnx');
  assert.equal(profile16k.decoderFile, 'dac_16k_decoder.onnx');
  assert.equal(profile16k.sampleRate, 16_000);
  assert.equal(profile16k.codebookCount, 12);
  assert.equal(profile16k.quantizerInputType, 'int64');
  assert.equal(profile16k.latentChannels, 1024);

  const profile44k = resolveSbacDacProfile({ codecProfileId: SOUNDBOOK_DAC_PROFILE_ID });
  assert.equal(profile44k.manifestFile, 'dac_44khz_manifest.json');
  assert.equal(profile44k.quantizerFile, 'dac_44khz_quantizer.onnx');
  assert.equal(profile44k.decoderFile, 'dac_44khz_decoder.onnx');
  assert.equal(profile44k.sampleRate, 44_100);
  assert.equal(profile44k.codebookCount, 9);
  assert.equal(profile44k.quantizerInputType, 'int32');
  assert.equal(profile44k.latentChannels, 1024);
});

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

  assert.equal(container.byteLength, parsed.headerLength + 8);
  assert.deepEqual(Array.from(container.subarray(0, 5)), [0x53, 0x42, 0x41, 0x43, 0]);
  assert.equal(parsed.format, 'SBAC');
  assert.equal(parsed.formatVersion, 1);
  assert.equal(parsed.codecProfileId, SOUNDBOOK_DAC_PROFILE_ID);
  assert.equal(parsed.samplesPerFrame, SOUNDBOOK_DAC_SAMPLES_PER_FRAME);
  assert.ok(parsed.headerLength > SBAC_HEADER_LENGTH);
  assert.equal(parseSbacHeader(container).totalLength, container.byteLength);
  assert.equal(parsed.sampleRate, 44_100);
  assert.equal(parsed.frameRate, 86);
  assert.equal(parsed.frameCount, 2);
  assert.equal(parsed.codebookCount, 3);
  assert.equal(parsed.bitsPerToken, 10);
  assert.equal(parsed.durationMicros, 40_000);
  assert.equal(parsed.modelSha256, metadata.modelSha256);
  assert.equal(parsed.payloadSha256, hash(parsed.payload));
  assert.deepEqual(unpackSoundbookDacTokens(parsed.payload, metadata), tokens);
});

test('records full and incremental playback capabilities in the SBAC header', () => {
  const container = createSbacContainer({
    ...metadata,
    playbackCapabilities: SBAC_PLAYBACK_FULL_DECODE | SBAC_PLAYBACK_INCREMENTAL_DECODE,
    tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
  });
  const parsed = parseSbacContainer(container);

  assert.equal(parsed.playbackCapabilities, 3);
  assert.equal(
    resolveSbacPlaybackCapabilities(parsed),
    SBAC_PLAYBACK_FULL_DECODE | SBAC_PLAYBACK_INCREMENTAL_DECODE,
  );
  assert.equal(
    resolveSbacPlaybackCapabilities({
      ...parsed,
      playbackCapabilities: SBAC_PLAYBACK_FULL_DECODE,
    }),
    SBAC_PLAYBACK_FULL_DECODE,
  );
  assert.equal(
    resolveSbacPlaybackCapabilities({
      ...parsed,
      playbackCapabilities: undefined,
      codecProfileId: SOUNDBOOK_DAC_PROFILE_ID,
    }),
    SBAC_PLAYBACK_FULL_DECODE | SBAC_PLAYBACK_INCREMENTAL_DECODE,
  );
  assert.equal(selectSbacPlaybackMode(parsed), 'incremental');
  assert.equal(
    selectSbacPlaybackMode({ ...parsed, playbackCapabilities: SBAC_PLAYBACK_FULL_DECODE }),
    'full',
  );
  assert.equal(selectSbacPlaybackMode(parsed, false), 'full');
  assert.throws(
    () => selectSbacPlaybackMode({ ...parsed, playbackCapabilities: 0 }),
    /does not declare a supported full-decode capability/,
  );
  assert.throws(() => createSbacContainer({
    ...metadata,
    playbackCapabilities: 4,
    tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
  }), /playbackCapabilities must declare/);
});

test('rejects payload corruption and unsupported container versions', () => {
  const container = createSbacContainer({
    ...metadata,
    tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
  });
  container[container.length - 1] ^= 1;
  assert.throws(() => parseSbacContainer(container), /payload SHA-256 integrity check failed/);

  container[5] = 2;
  assert.throws(() => parseSbacContainer(container), /Unsupported SBAC container version/);
});

test('rejects non-canonical trailing bits when the payload hash matches', () => {
  const container = createSbacContainer({
    ...metadata,
    tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
  });
  container[container.length - 1] |= 1;
  const payload = container.subarray(parseSbacHeader(container).headerLength);
  container.set(
    new Uint8Array(createHash('sha256').update(payload).digest()),
    72,
  );

  assert.throws(() => parseSbacContainer(container), /non-zero padding bits/);
});

test('preserves optional codec extensions for unrecognized SBAC profiles', () => {
  const container = createSbacContainer({
    ...metadata,
    codecProfileId: 'future-token-model-v1',
    extensions: [{ type: 4, value: new Uint8Array([7, 8, 9]) }],
    tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
  });
  const parsed = parseSbacContainer(container);

  assert.equal(parsed.codecProfileId, 'future-token-model-v1');
  assert.deepEqual(parsed.extensions, [{ type: 4, value: new Uint8Array([7, 8, 9]) }]);
  assert.throws(() => validateSbacV1Profile(parsed), /Unsupported SBAC profile/);
});

test('rejects token dimensions, out-of-range values, and mismatched payload lengths', () => {
  assert.throws(() => packSoundbookDacTokens(
    new Uint16Array([0, 1, 1024]),
    { frameCount: 1, codebookCount: 3, bitsPerToken: 10 },
  ), /exceeds the 10-bit codebook range/);

  assert.throws(() => createSbacContainer({
    ...metadata,
    tokens: new Uint16Array([1, 2]),
  }), /token count does not match/);

  const container = createSbacContainer({
    ...metadata,
    tokens: new Uint16Array([0, 1, 1023, 682, 42, 512]),
  });
  container[16] = 0;
  container[17] = 0;
  container[18] = 0;
  container[19] = 1;
  assert.throws(() => parseSbacContainer(container), /payload length does not match/);
});

test('validates the pinned 16 kHz playback profile and final-frame duration', () => {
  const profile = {
    sampleRate: 16_000,
    frameRate: 50,
    samplesPerFrame: 320,
    frameCount: 2,
    codebookCount: 12,
    bitsPerToken: 10,
    modelSha256: '95ab7176b67137d4d4c6c54b8d6ef3cea797faec228cb03ad084badcad570b4d',
    codecProfileId: 'descript-dac-0.0.5-16khz-12cb',
    durationMicros: 40_000,
  };
  const container = createSbacContainer({
    ...profile,
    tokens: new Uint16Array(2 * profile.codebookCount),
  });
  const parsed = parseSbacContainer(container);

  assert.equal(validateSbacV1Profile(parsed), 640);
  assert.equal(parsed.samplesPerFrame, 320);
  assert.equal(parsed.codebookCount, 12);
  assert.equal(resolveSbacPlaybackCapabilities(parsed), 3);
  assert.equal(selectSbacPlaybackMode(parsed), 'incremental');
});

test('validates the pinned playback profile and final-frame duration', () => {
  const profile = {
    sampleRate: 44_100,
    frameRate: 86,
    samplesPerFrame: 512,
    frameCount: 2,
    codebookCount: 9,
    bitsPerToken: 10,
    modelSha256: SOUNDBOOK_DAC_MODEL_SHA256,
    codecProfileId: SOUNDBOOK_DAC_PROFILE_ID,
    durationMicros: 20_000,
  };
  assert.equal(validateSbacV1Profile(profile), 882);
  assert.throws(
    () => validateSbacV1Profile({ ...profile, durationMicros: 10_000 }),
    /duration does not match its DAC frame count/,
  );
  assert.throws(
    () => validateSbacV1Profile({ ...profile, modelSha256: '12'.repeat(32) }),
    /Unsupported SBAC profile/,
  );

  const container = createSbacContainer({
    ...profile,
    tokens: new Uint16Array(2 * profile.codebookCount),
  });
  const parsed = parseSbacContainer(container);
  assert.equal(parsed.samplesPerFrame, 512);
  assert.equal(validateSbacV1Profile(parsed), 882);
});

test('extracts 9-codebook frame ranges across non-byte-aligned frame boundaries', () => {
  const tokens = new Uint16Array(Array.from({ length: 5 * 9 }, (_, index) => index % 1024));
  const packed = packSoundbookDacTokens(tokens, {
    frameCount: 5,
    codebookCount: 9,
    bitsPerToken: 10,
  });
  const startFrame = 2;
  const frameCount = 2;
  const firstBit = startFrame * 9 * 10;
  const leadingBits = firstBit % 8;
  const byteStart = Math.floor(firstBit / 8);
  const byteLength = Math.ceil((leadingBits + frameCount * 9 * 10) / 8);
  const range = unpackSoundbookDacTokenRange(
    packed.subarray(byteStart, byteStart + byteLength),
    { startFrame, frameCount, codebookCount: 9, bitsPerToken: 10 },
  );

  assert.deepEqual(range, tokens.subarray(startFrame * 9, (startFrame + frameCount) * 9));
});
