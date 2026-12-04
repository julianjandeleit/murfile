const MAGIC_CSA = new Uint8Array([0x43, 0x53, 0x41, 0x31, 0x00, 0x00, 0x00, 0x00]);
export const CSA_MEDIA_TYPE_SBAC = 2;
export const CSA_HEADER_LENGTH = 121;
export const MAX_CSA_PAGES = 100_000;

function isInteger(value, minimum = 0) {
  return Number.isSafeInteger(value) && value >= minimum;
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

/** Create one CSA v1 page for a contiguous byte range of a media object. */
export function createCsaPageEnvelope({
  bookId,
  pageIndex,
  pageCount,
  objectLength,
  chunkLength,
  chunkCapacity,
  durationMicros,
  mediaTypeId = CSA_MEDIA_TYPE_SBAC,
  objectSha256,
  chunkSha256,
  chunk,
}) {
  if (!isInteger(pageIndex) || !isInteger(pageCount, 1) ||
      pageCount > MAX_CSA_PAGES || pageIndex >= pageCount) {
    throw new RangeError('Invalid CSA page index or count.');
  }
  if (!isInteger(objectLength, 1) || !isInteger(chunkCapacity, 1) ||
      !isInteger(chunkLength, 1) || chunkLength > chunkCapacity ||
      !isInteger(durationMicros, 1) || !isInteger(mediaTypeId, 1) || mediaTypeId > 255) {
    throw new RangeError('Invalid CSA media or chunk metadata.');
  }
  if (!(chunk instanceof Uint8Array) || chunk.byteLength !== chunkCapacity) {
    throw new TypeError('chunk must be a Uint8Array with chunkCapacity bytes.');
  }
  if (pageCount !== Math.ceil(objectLength / chunkCapacity)) {
    throw new RangeError('CSA page count does not match the media object length.');
  }
  const expectedChunkLength = Math.min(chunkCapacity, objectLength - pageIndex * chunkCapacity);
  if (chunkLength !== expectedChunkLength) {
    throw new RangeError('CSA chunk length does not match its page position.');
  }

  const id = hexToBytes(bookId, 16, 'bookId');
  const objectHash = hexToBytes(objectSha256, 32, 'objectSha256');
  const chunkHash = hexToBytes(chunkSha256, 32, 'chunkSha256');
  const output = new Uint8Array(CSA_HEADER_LENGTH + chunkCapacity);
  output.set(MAGIC_CSA, 0);
  output.set(id, 8);
  const view = new DataView(output.buffer);
  view.setUint32(24, pageIndex, false);
  view.setUint32(28, pageCount, false);
  view.setBigUint64(32, BigInt(objectLength), false);
  view.setUint32(40, chunkLength, false);
  view.setUint32(44, chunkCapacity, false);
  view.setBigUint64(48, BigInt(durationMicros), false);
  output[56] = mediaTypeId;
  output.set(chunkHash, 57);
  output.set(objectHash, 89);
  output.set(chunk, CSA_HEADER_LENGTH);
  return output;
}

function hasCsaMagic(bytes) {
  return bytes.byteLength >= MAGIC_CSA.byteLength &&
    MAGIC_CSA.every((byte, index) => bytes[index] === byte);
}

/** Parse and validate a CSA v1 page, or return undefined for non-CSA payloads. */
export function parseCsaPageEnvelope(bytes) {
  if (!(bytes instanceof Uint8Array) || !hasCsaMagic(bytes)) return undefined;
  if (bytes.byteLength < CSA_HEADER_LENGTH) {
    throw new Error('Truncated CSA page envelope.');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const pageIndex = view.getUint32(24, false);
  const pageCount = view.getUint32(28, false);
  const objectLengthBig = view.getBigUint64(32, false);
  const chunkLength = view.getUint32(40, false);
  const chunkCapacity = view.getUint32(44, false);
  const durationMicrosBig = view.getBigUint64(48, false);
  const mediaTypeId = bytes[56];

  if (mediaTypeId === 0) throw new Error('CSA media type identifier must not be zero.');
  if (objectLengthBig > BigInt(Number.MAX_SAFE_INTEGER) ||
      durationMicrosBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('CSA metadata exceeds the safe integer range.');
  }
  const objectLength = Number(objectLengthBig);
  const durationMicros = Number(durationMicrosBig);
  if (pageCount < 1 || pageCount > MAX_CSA_PAGES ||
      pageIndex >= pageCount || objectLength < 1 ||
      chunkCapacity < 1 || chunkLength < 1 || chunkLength > chunkCapacity ||
      bytes.byteLength !== CSA_HEADER_LENGTH + chunkCapacity ||
      pageCount !== Math.ceil(objectLength / chunkCapacity) ||
      durationMicros < 1) {
    throw new Error('Invalid CSA page metadata.');
  }
  const expectedChunkLength = Math.min(chunkCapacity, objectLength - pageIndex * chunkCapacity);
  if (chunkLength !== expectedChunkLength) {
    throw new Error('CSA chunk length does not match its page position.');
  }

  const paddedChunk = bytes.subarray(CSA_HEADER_LENGTH);
  for (let index = chunkLength; index < paddedChunk.byteLength; index += 1) {
    if (paddedChunk[index] !== 0) throw new Error('CSA chunk padding is not zero-filled.');
  }
  return {
    format: 'CSA',
    formatVersion: 1,
    bookId: bytesToHex(bytes.subarray(8, 24)),
    pageIndex,
    pageCount,
    audioLength: objectLength,
    chunkLength,
    chunkCapacity,
    durationMicros,
    codecId: mediaTypeId,
    mediaTypeId,
    codec: mediaTypeId === CSA_MEDIA_TYPE_SBAC ? 'sbac-container' : `unregistered-${mediaTypeId}`,
    chunkSha256: bytesToHex(bytes.subarray(57, 89)),
    audioSha256: bytesToHex(bytes.subarray(89, 121)),
    chunkBytes: paddedChunk.slice(0, chunkLength),
  };
}
