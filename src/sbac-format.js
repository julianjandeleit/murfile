import { sha256 } from '@noble/hashes/sha2.js';

const MAGIC = new Uint8Array([0x53, 0x42, 0x41, 0x43, 0x00]);
const PACKING_FRAME_MAJOR_MSB_FIRST = 1;
const RESERVED_FLAGS = 0;

export const SBAC_FORMAT_VERSION = 1;
export const SBAC_HEADER_LENGTH = 104;
export const SBAC_PROFILE_EXTENSION = 1;
export const SBAC_SAMPLES_PER_FRAME_EXTENSION = 2;
export const SBAC_PLAYBACK_CAPABILITIES_EXTENSION = 3;
export const SBAC_PLAYBACK_FULL_DECODE = 1;
export const SBAC_PLAYBACK_INCREMENTAL_DECODE = 2;
export const SOUNDBOOK_DAC_MODEL_SHA256 =
  '6128ebff483a41422b0164d079a3773b0d8d82e64c4293d775994cbf8baf913a';
export const SOUNDBOOK_DAC_PROFILE_ID = 'descript-dac-hf-c1bc521-44khz-9cb';
export const SOUNDBOOK_DAC_SAMPLE_RATE = 44_100;
export const SOUNDBOOK_DAC_FRAME_RATE = 86;
export const SOUNDBOOK_DAC_SAMPLES_PER_FRAME = 512;
export const SOUNDBOOK_DAC_16K_MODEL_SHA256 =
  '95ab7176b67137d4d4c6c54b8d6ef3cea797faec228cb03ad084badcad570b4d';
export const SOUNDBOOK_DAC_16K_PROFILE_ID = 'descript-dac-0.0.5-16khz-12cb';
export const SOUNDBOOK_DAC_16K_SAMPLE_RATE = 16_000;
export const SOUNDBOOK_DAC_16K_FRAME_RATE = 50;
export const SOUNDBOOK_DAC_16K_SAMPLES_PER_FRAME = 320;


export function resolveSbacDacProfile(header) {
  const profileId = header.codecProfileId ?? SOUNDBOOK_DAC_PROFILE_ID;
  if (profileId === SOUNDBOOK_DAC_PROFILE_ID) {
    return {
      id: SOUNDBOOK_DAC_PROFILE_ID,
      model: 'descript/dac_44khz',
      release: 'c1bc521685adf9cfe247bc39a5ca58917eda1ac4',
      modelType: '44.1khz',
      manifestFile: 'dac_44khz_manifest.json',
      quantizerFile: 'dac_44khz_quantizer.onnx',
      decoderFile: 'dac_44khz_decoder.onnx',
      modelSha256: SOUNDBOOK_DAC_MODEL_SHA256,
      sampleRate: SOUNDBOOK_DAC_SAMPLE_RATE,
      frameRate: SOUNDBOOK_DAC_FRAME_RATE,
      frameRateNumerator: 44_100,
      frameRateDenominator: 512,
      samplesPerFrame: SOUNDBOOK_DAC_SAMPLES_PER_FRAME,
      codebookCount: 9,
      codebookSize: 1024,
      latentChannels: 1024,
      quantizerInputType: 'int32',
      coreFrames: 172,
      contextFrames: 20,
      webgpuWindowFrames: 212,
    };
  }
  if (profileId === SOUNDBOOK_DAC_16K_PROFILE_ID) {
    return {
      id: SOUNDBOOK_DAC_16K_PROFILE_ID,
      model: 'descript-audio-codec',
      release: '0.0.5',
      modelType: '16khz',
      manifestFile: 'dac_16k_manifest.json',
      quantizerFile: 'dac_16k_quantizer.onnx',
      decoderFile: 'dac_16k_decoder.onnx',
      modelSha256: SOUNDBOOK_DAC_16K_MODEL_SHA256,
      sampleRate: SOUNDBOOK_DAC_16K_SAMPLE_RATE,
      frameRate: SOUNDBOOK_DAC_16K_FRAME_RATE,
      frameRateNumerator: 16_000,
      frameRateDenominator: 320,
      samplesPerFrame: SOUNDBOOK_DAC_16K_SAMPLES_PER_FRAME,
      codebookCount: 12,
      codebookSize: 1024,
      latentChannels: 1024,
      quantizerInputType: 'int64',
      coreFrames: 100,
      contextFrames: 20,
      webgpuWindowFrames: 140,
    };
  }
  throw new Error(`Unsupported SBAC profile: ${profileId}.`);
}

export function resolveSbacPlaybackCapabilities(header) {
  if (header.playbackCapabilities !== undefined) return header.playbackCapabilities;
  if (header.codecProfileId === SOUNDBOOK_DAC_PROFILE_ID ||
      header.codecProfileId === SOUNDBOOK_DAC_16K_PROFILE_ID) {
    return SBAC_PLAYBACK_FULL_DECODE | SBAC_PLAYBACK_INCREMENTAL_DECODE;
  }
  return SBAC_PLAYBACK_FULL_DECODE;
}

export function selectSbacPlaybackMode(header, incrementalRequested = true) {
  const capabilities = resolveSbacPlaybackCapabilities(header);
  if (incrementalRequested &&
      (capabilities & SBAC_PLAYBACK_INCREMENTAL_DECODE) !== 0) {
    return 'incremental';
  }
  if ((capabilities & SBAC_PLAYBACK_FULL_DECODE) !== 0) return 'full';
  throw new Error('SBAC encoding does not declare a supported full-decode capability.');
}

export function validateSbacV1Profile(header) {
  const profile = resolveSbacDacProfile(header);
  if (header.sampleRate !== profile.sampleRate ||
      header.frameRate !== profile.frameRate ||
      header.samplesPerFrame !== profile.samplesPerFrame ||
      header.codebookCount !== profile.codebookCount ||
      header.bitsPerToken !== 10 ||
      header.modelSha256 !== profile.modelSha256) {
    throw new Error(`Unsupported SBAC profile for ${profile.modelType} DAC.`);
  }
  if ((header.extensions ?? []).some((extension) => (extension.type & 0x8000) !== 0)) {
    throw new Error('SBAC profile contains an unsupported required extension.');
  }
  const sampleCount = Math.round(header.durationMicros * header.sampleRate / 1_000_000);
  if (!Number.isSafeInteger(sampleCount) || sampleCount < 1 ||
      sampleCount <= (header.frameCount - 1) * profile.samplesPerFrame ||
      sampleCount > header.frameCount * profile.samplesPerFrame) {
    throw new Error('SBAC duration does not match its DAC frame count.');
  }
  return sampleCount;
}

function isInteger(value, minimum = 0, maximum = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function hexToBytes(value, length, label) {
  if (typeof value !== 'string' || value.length !== length * 2 || !/^[0-9a-f]+$/i.test(value)) {
    throw new TypeError(`${label} must contain exactly ${length * 2} hexadecimal characters.`);
  }
  return Uint8Array.from(value.match(/.{2}/g), (byte) => Number.parseInt(byte, 16));
}

function bytesToHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function extensionBlockLength(valueLength) {
  return Math.ceil((4 + valueLength) / 4) * 4;
}

function encodeExtensions(codecProfileId, samplesPerFrame, extensions) {
  const encoder = new TextEncoder();
  const frameSize = new Uint8Array(4);
  new DataView(frameSize.buffer).setUint32(0, samplesPerFrame, false);
  const entries = [
    { type: SBAC_PROFILE_EXTENSION, value: encoder.encode(codecProfileId) },
    { type: SBAC_SAMPLES_PER_FRAME_EXTENSION, value: frameSize },
    ...extensions,
  ];
  const seen = new Set();
  const encoded = [];
  for (const { type, value } of entries) {
    if (!isInteger(type, 1, 0xffff) ||
        !(value instanceof Uint8Array) || value.byteLength > 0xffff ||
        seen.has(type)) {
      throw new TypeError('Invalid or duplicate SBAC header extension.');
    }
    seen.add(type);
    const blockLength = extensionBlockLength(value.byteLength);
    const block = new Uint8Array(blockLength);
    const view = new DataView(block.buffer);
    view.setUint16(0, type, false);
    view.setUint16(2, value.byteLength, false);
    block.set(value, 4);
    encoded.push(block);
  }
  return concatBytes(encoded);
}

function concatBytes(chunks) {
  const output = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function parseExtensions(bytes) {
  const extensions = [];
  let codecProfileId;
  let samplesPerFrame;
  let playbackCapabilities;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const seen = new Set();
  let offset = 0;
  while (offset < bytes.byteLength) {
    if (bytes.byteLength - offset < 4) throw new Error('Truncated SBAC header extension.');
    const view = new DataView(bytes.buffer, bytes.byteOffset + offset, bytes.byteLength - offset);
    const type = view.getUint16(0, false);
    const valueLength = view.getUint16(2, false);
    const blockLength = extensionBlockLength(valueLength);
    if (type === 0 || offset + blockLength > bytes.byteLength) {
      throw new Error('Invalid SBAC header extension length or type.');
    }
    if (seen.has(type)) throw new Error('Duplicate SBAC header extension.');
    seen.add(type);
    const value = bytes.slice(offset + 4, offset + 4 + valueLength);
    for (let index = offset + 4 + valueLength; index < offset + blockLength; index += 1) {
      if (bytes[index] !== 0) throw new Error('SBAC extension padding must be zero-filled.');
    }
    if (type === SBAC_PROFILE_EXTENSION) {
      codecProfileId = decoder.decode(value);
    } else if (type === SBAC_SAMPLES_PER_FRAME_EXTENSION) {
      if (value.byteLength !== 4) {
        throw new Error('Invalid SBAC samples-per-frame extension length.');
      }
      samplesPerFrame = new DataView(value.buffer, value.byteOffset, value.byteLength)
        .getUint32(0, false);
      if (samplesPerFrame < 1) throw new Error('Invalid SBAC samples-per-frame value.');
    } else if (type === SBAC_PLAYBACK_CAPABILITIES_EXTENSION) {
      if (value.byteLength !== 1 || (value[0] & ~0x03) !== 0 || value[0] === 0) {
        throw new Error('Invalid SBAC playback capabilities extension.');
      }
      playbackCapabilities = value[0];
    } else {
      extensions.push({ type, value });
    }
    offset += blockLength;
  }
  return { codecProfileId, samplesPerFrame, playbackCapabilities, extensions };
}

function validateTokenLayout({ frameCount, codebookCount, bitsPerToken }) {
  if (!isInteger(frameCount, 1, 0xffffffff) ||
      !isInteger(codebookCount, 1, 0xff) ||
      !isInteger(bitsPerToken, 1, 16)) {
    throw new RangeError('Invalid Soundbook DAC token dimensions.');
  }

  const tokenCount = frameCount * codebookCount;
  const bitLength = tokenCount * bitsPerToken;
  if (!Number.isSafeInteger(tokenCount) || !Number.isSafeInteger(bitLength)) {
    throw new RangeError('Soundbook DAC token payload exceeds the safe integer range.');
  }
  return { tokenCount, bitLength, payloadLength: Math.ceil(bitLength / 8) };
}

export function packSoundbookDacTokens(tokens, { frameCount, codebookCount, bitsPerToken }) {
  if (!(tokens instanceof Uint16Array)) {
    throw new TypeError('DAC tokens must be provided as a Uint16Array.');
  }
  const { tokenCount, bitLength, payloadLength } =
    validateTokenLayout({ frameCount, codebookCount, bitsPerToken });
  if (tokens.length !== tokenCount) {
    throw new RangeError('DAC token count does not match the declared frame and codebook counts.');
  }

  const maxToken = 2 ** bitsPerToken;
  const packed = new Uint8Array(payloadLength);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token >= maxToken) {
      throw new RangeError(`DAC token ${index} exceeds the ${bitsPerToken}-bit codebook range.`);
    }
    const tokenBitOffset = index * bitsPerToken;
    for (let bit = 0; bit < bitsPerToken; bit += 1) {
      const sourceBit = (token >>> (bitsPerToken - bit - 1)) & 1;
      const targetBitOffset = tokenBitOffset + bit;
      packed[targetBitOffset >>> 3] |= sourceBit << (7 - (targetBitOffset & 7));
    }
  }
  if (bitLength === 0) throw new RangeError('DAC token payload must not be empty.');
  return packed;
}

export function unpackSoundbookDacTokens(payload, { frameCount, codebookCount, bitsPerToken }) {
  if (!(payload instanceof Uint8Array)) {
    throw new TypeError('DAC token payload must be a Uint8Array.');
  }
  const { bitLength, payloadLength } =
    validateTokenLayout({ frameCount, codebookCount, bitsPerToken });
  if (payload.byteLength !== payloadLength) {
    throw new RangeError('DAC token payload length does not match its declared dimensions.');
  }

  const unusedBits = payloadLength * 8 - bitLength;
  if (unusedBits > 0 && (payload[payloadLength - 1] & ((1 << unusedBits) - 1)) !== 0) {
    throw new Error('DAC token payload has non-zero padding bits.');
  }

  return unpackSoundbookDacTokenRange(payload, {
    startFrame: 0,
    frameCount,
    codebookCount,
    bitsPerToken,
  });
}

export function unpackSoundbookDacTokenRange(
  payload,
  { startFrame, frameCount, codebookCount, bitsPerToken },
) {
  if (!(payload instanceof Uint8Array)) {
    throw new TypeError('DAC token payload must be a Uint8Array.');
  }
  if (!isInteger(startFrame) || !isInteger(frameCount, 1, 0xffffffff) ||
      !isInteger(codebookCount, 1, 0xff) || !isInteger(bitsPerToken, 1, 16)) {
    throw new RangeError('Invalid DAC token range dimensions.');
  }
  const firstBit = startFrame * codebookCount * bitsPerToken;
  const bitLength = frameCount * codebookCount * bitsPerToken;
  if (!Number.isSafeInteger(firstBit) || !Number.isSafeInteger(bitLength)) {
    throw new RangeError('DAC token range exceeds the safe integer range.');
  }
  const leadingBits = firstBit & 7;
  const expectedLength = Math.ceil((leadingBits + bitLength) / 8);
  if (payload.byteLength !== expectedLength) {
    throw new RangeError('DAC token range payload length does not match its dimensions.');
  }

  const tokenCount = frameCount * codebookCount;
  if (!Number.isSafeInteger(tokenCount)) {
    throw new RangeError('DAC token range exceeds the safe integer range.');
  }
  const tokens = new Uint16Array(tokenCount);
  for (let index = 0; index < tokenCount; index += 1) {
    const tokenBitOffset = leadingBits + index * bitsPerToken;
    let token = 0;
    for (let bit = 0; bit < bitsPerToken; bit += 1) {
      const sourceBitOffset = tokenBitOffset + bit;
      const sourceBit = (payload[sourceBitOffset >>> 3] >>> (7 - (sourceBitOffset & 7))) & 1;
      token = (token << 1) | sourceBit;
    }
    tokens[index] = token;
  }
  return tokens;
}

export function createSbacContainer({
  tokens,
  frameCount,
  codebookCount,
  bitsPerToken,
  sampleRate,
  frameRate,
  durationMicros,
  modelSha256,
  codecProfileId = SOUNDBOOK_DAC_PROFILE_ID,
  samplesPerFrame = SOUNDBOOK_DAC_SAMPLES_PER_FRAME,
  playbackCapabilities = codecProfileId === SOUNDBOOK_DAC_PROFILE_ID ||
    codecProfileId === SOUNDBOOK_DAC_16K_PROFILE_ID
    ? SBAC_PLAYBACK_FULL_DECODE | SBAC_PLAYBACK_INCREMENTAL_DECODE
    : SBAC_PLAYBACK_FULL_DECODE,
  extensions = [],
}) {
  if (!isInteger(sampleRate, 1, 0xffffffff) ||
      !isInteger(frameRate, 1, 0xffffffff) ||
      !isInteger(durationMicros, 1)) {
    throw new RangeError('Invalid Soundbook DAC audio metadata.');
  }
  const modelDigest = hexToBytes(modelSha256, 32, 'modelSha256');
  if (typeof codecProfileId !== 'string' || codecProfileId.length === 0) {
    throw new TypeError('codecProfileId must be a non-empty string.');
  }
  if (!isInteger(samplesPerFrame, 1, 0xffffffff)) {
    throw new RangeError('samplesPerFrame must be a positive 32-bit integer.');
  }
  if (playbackCapabilities !== undefined &&
      (!isInteger(playbackCapabilities, 1, 0x03) || (playbackCapabilities & ~0x03) !== 0)) {
    throw new RangeError('playbackCapabilities must declare full and/or incremental decoding.');
  }
  const resolvedExtensions = playbackCapabilities === undefined
    ? extensions
    : [
      ...extensions,
      {
        type: SBAC_PLAYBACK_CAPABILITIES_EXTENSION,
        value: new Uint8Array([playbackCapabilities]),
      },
    ];
  const extensionBytes = encodeExtensions(codecProfileId, samplesPerFrame, resolvedExtensions);
  const headerLength = SBAC_HEADER_LENGTH + extensionBytes.byteLength;
  if (headerLength > 0xffff) throw new RangeError('SBAC header extensions are too large.');
  const tokenLayout = { frameCount, codebookCount, bitsPerToken };
  const payload = packSoundbookDacTokens(tokens, tokenLayout);
  const output = new Uint8Array(headerLength + payload.byteLength);
  output.set(MAGIC, 0);
  output[5] = SBAC_FORMAT_VERSION;

  const view = new DataView(output.buffer);
  view.setUint16(6, headerLength, false);
  view.setUint32(8, sampleRate, false);
  view.setUint32(12, frameRate, false);
  view.setUint32(16, frameCount, false);
  output[20] = codebookCount;
  output[21] = bitsPerToken;
  output[22] = PACKING_FRAME_MAJOR_MSB_FIRST;
  output[23] = RESERVED_FLAGS;
  view.setBigUint64(24, BigInt(durationMicros), false);
  output.set(modelDigest, 32);
  view.setBigUint64(64, BigInt(payload.byteLength), false);
  output.set(sha256(payload), 72);
  output.set(extensionBytes, SBAC_HEADER_LENGTH);
  output.set(payload, headerLength);
  return output;
}

export function parseSbacHeader(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('SBAC container must be a Uint8Array.');
  }
  if (bytes.byteLength < SBAC_HEADER_LENGTH) {
    throw new Error('Truncated SBAC container header.');
  }
  if (!MAGIC.every((byte, index) => bytes[index] === byte)) {
    throw new Error('Invalid SBAC container magic.');
  }
  if (bytes[5] !== SBAC_FORMAT_VERSION) {
    throw new Error(`Unsupported SBAC container version: ${bytes[5]}.`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const headerLength = view.getUint16(6, false);
  const sampleRate = view.getUint32(8, false);
  const frameRate = view.getUint32(12, false);
  const frameCount = view.getUint32(16, false);
  const codebookCount = bytes[20];
  const bitsPerToken = bytes[21];
  const packingVersion = bytes[22];
  const flags = bytes[23];
  const durationMicrosBig = view.getBigUint64(24, false);
  const payloadLengthBig = view.getBigUint64(64, false);

  if (headerLength < SBAC_HEADER_LENGTH || headerLength % 4 !== 0 ||
      bytes.byteLength < headerLength ||
      packingVersion !== PACKING_FRAME_MAJOR_MSB_FIRST ||
      flags !== RESERVED_FLAGS) {
    throw new Error('Unsupported SBAC container layout.');
  }
  const { codecProfileId, samplesPerFrame, playbackCapabilities, extensions } =
    parseExtensions(bytes.subarray(SBAC_HEADER_LENGTH, headerLength));
  if (durationMicrosBig > BigInt(Number.MAX_SAFE_INTEGER) ||
      payloadLengthBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('SBAC metadata exceeds the safe integer range.');
  }
  const durationMicros = Number(durationMicrosBig);
  const payloadLength = Number(payloadLengthBig);
  if (!isInteger(sampleRate, 1, 0xffffffff) ||
      !isInteger(frameRate, 1, 0xffffffff) ||
      !isInteger(durationMicros, 1)) {
    throw new Error('Invalid SBAC audio metadata.');
  }

  const tokenLayout = { frameCount, codebookCount, bitsPerToken };
  const expected = validateTokenLayout(tokenLayout);
  if (payloadLength !== expected.payloadLength) {
    throw new Error('SBAC payload length does not match its declared dimensions.');
  }

  return {
    format: 'SBAC',
    formatVersion: SBAC_FORMAT_VERSION,
    headerLength,
    codecProfileId,
    samplesPerFrame,
    playbackCapabilities,
    extensions,
    sampleRate,
    frameRate,
    frameCount,
    codebookCount,
    bitsPerToken,
    durationMicros,
    modelSha256: bytesToHex(bytes.subarray(32, 64)),
    payloadLength,
    payloadSha256: bytesToHex(bytes.subarray(72, 104)),
    totalLength: headerLength + payloadLength,
  };
}

export function parseSbacContainer(bytes) {
  const header = parseSbacHeader(bytes);
  if (bytes.byteLength !== header.totalLength) {
    throw new Error('SBAC payload length does not match its declared dimensions.');
  }

  const payload = bytes.subarray(header.headerLength);
  const expectedPayloadSha256 = header.payloadSha256;
  const actualPayloadSha256 = bytesToHex(sha256(payload));
  if (actualPayloadSha256 !== expectedPayloadSha256) {
    throw new Error('SBAC payload SHA-256 integrity check failed.');
  }
  unpackSoundbookDacTokens(payload, header);

  return {
    ...header,
    payloadSha256: expectedPayloadSha256,
    payload: payload.slice(),
  };
}
