import { sha256 } from '@noble/hashes/sha2.js';

const MAGIC = new Uint8Array([0x53, 0x42, 0x44, 0x41, 0x43]);
const PACKING_FRAME_MAJOR_MSB_FIRST = 1;
const RESERVED_FLAGS = 0;

export const SOUNDBOOK_DAC_FORMAT_VERSION = 1;
export const SOUNDBOOK_DAC_HEADER_LENGTH = 104;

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
  const { tokenCount, bitLength, payloadLength } =
    validateTokenLayout({ frameCount, codebookCount, bitsPerToken });
  if (payload.byteLength !== payloadLength) {
    throw new RangeError('DAC token payload length does not match its declared dimensions.');
  }

  const unusedBits = payloadLength * 8 - bitLength;
  if (unusedBits > 0 && (payload[payloadLength - 1] & ((1 << unusedBits) - 1)) !== 0) {
    throw new Error('DAC token payload has non-zero padding bits.');
  }

  const tokens = new Uint16Array(tokenCount);
  for (let index = 0; index < tokenCount; index += 1) {
    const tokenBitOffset = index * bitsPerToken;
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

export function createSoundbookDacContainer({
  tokens,
  frameCount,
  codebookCount,
  bitsPerToken,
  sampleRate,
  frameRate,
  durationMicros,
  modelSha256,
}) {
  if (!isInteger(sampleRate, 1, 0xffffffff) ||
      !isInteger(frameRate, 1, 0xffffffff) ||
      !isInteger(durationMicros, 1)) {
    throw new RangeError('Invalid Soundbook DAC audio metadata.');
  }
  const modelDigest = hexToBytes(modelSha256, 32, 'modelSha256');
  const tokenLayout = { frameCount, codebookCount, bitsPerToken };
  const payload = packSoundbookDacTokens(tokens, tokenLayout);
  const output = new Uint8Array(SOUNDBOOK_DAC_HEADER_LENGTH + payload.byteLength);
  output.set(MAGIC, 0);
  output[5] = SOUNDBOOK_DAC_FORMAT_VERSION;

  const view = new DataView(output.buffer);
  view.setUint16(6, SOUNDBOOK_DAC_HEADER_LENGTH, false);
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
  output.set(payload, SOUNDBOOK_DAC_HEADER_LENGTH);
  return output;
}

export function parseSoundbookDacHeader(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('Soundbook DAC container must be a Uint8Array.');
  }
  if (bytes.byteLength < SOUNDBOOK_DAC_HEADER_LENGTH) {
    throw new Error('Truncated Soundbook DAC container header.');
  }
  if (!MAGIC.every((byte, index) => bytes[index] === byte)) {
    throw new Error('Invalid Soundbook DAC container magic.');
  }
  if (bytes[5] !== SOUNDBOOK_DAC_FORMAT_VERSION) {
    throw new Error(`Unsupported Soundbook DAC container version: ${bytes[5]}.`);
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

  if (headerLength !== SOUNDBOOK_DAC_HEADER_LENGTH ||
      packingVersion !== PACKING_FRAME_MAJOR_MSB_FIRST ||
      flags !== RESERVED_FLAGS) {
    throw new Error('Unsupported Soundbook DAC container layout.');
  }
  if (durationMicrosBig > BigInt(Number.MAX_SAFE_INTEGER) ||
      payloadLengthBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('Soundbook DAC metadata exceeds the safe integer range.');
  }
  const durationMicros = Number(durationMicrosBig);
  const payloadLength = Number(payloadLengthBig);
  if (!isInteger(sampleRate, 1, 0xffffffff) ||
      !isInteger(frameRate, 1, 0xffffffff) ||
      !isInteger(durationMicros, 1)) {
    throw new Error('Invalid Soundbook DAC audio metadata.');
  }

  const tokenLayout = { frameCount, codebookCount, bitsPerToken };
  const expected = validateTokenLayout(tokenLayout);
  if (payloadLength !== expected.payloadLength) {
    throw new Error('Soundbook DAC payload length does not match its declared dimensions.');
  }

  return {
    format: 'SOUNDBOOK-DAC',
    formatVersion: SOUNDBOOK_DAC_FORMAT_VERSION,
    sampleRate,
    frameRate,
    frameCount,
    codebookCount,
    bitsPerToken,
    durationMicros,
    modelSha256: bytesToHex(bytes.subarray(32, 64)),
    payloadLength,
    payloadSha256: bytesToHex(bytes.subarray(72, 104)),
    totalLength: SOUNDBOOK_DAC_HEADER_LENGTH + payloadLength,
  };
}

export function parseSoundbookDacContainer(bytes) {
  const header = parseSoundbookDacHeader(bytes);
  if (bytes.byteLength !== header.totalLength) {
    throw new Error('Soundbook DAC payload length does not match its declared dimensions.');
  }

  const payload = bytes.subarray(SOUNDBOOK_DAC_HEADER_LENGTH);
  const expectedPayloadSha256 = header.payloadSha256;
  const actualPayloadSha256 = bytesToHex(sha256(payload));
  if (actualPayloadSha256 !== expectedPayloadSha256) {
    throw new Error('Soundbook DAC payload SHA-256 integrity check failed.');
  }
  unpackSoundbookDacTokens(payload, header);

  return {
    ...header,
    payloadSha256: expectedPayloadSha256,
    payload: payload.slice(),
  };
}
