import { FileDecoder, isPctCandidate } from './decoder.js';
import { parsePctFrame } from './pct-protocol.js';
import {
  parseSbacContainer,
  parseSbacHeader,
  unpackSoundbookDacTokenRange,
  validateSbacV1Profile,
  SBAC_HEADER_LENGTH,
} from './sbac-format.js';
import { parseCsaPageEnvelope } from './soundbook-transfer.js';

function sameBookMetadata(a, b) {
  return a.bookId === b.bookId &&
    a.format === b.format &&
    a.pageCount === b.pageCount &&
    a.audioLength === b.audioLength &&
    a.chunkCapacity === b.chunkCapacity &&
    a.durationMicros === b.durationMicros &&
    a.codec === b.codec &&
    a.codecId === b.codecId &&
    a.audioSha256 === b.audioSha256;
}

function sameBytes(a, b) {
  return a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]);
}

async function sha256Hex(bytes) {
  if (!globalThis.crypto?.subtle) {
    throw new Error('This environment does not provide Web Crypto for Soundbook integrity checks.');
  }
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Reconstructs a Soundbook from independent RaptorQ-coded PCT1 pages. */
export class SoundbookDecoder {
  #sessions = new Map();
  #completedTransfers = new Set();
  #seenFrames = new Set();
  #pages = new Map();
  #bookMetadata;
  #audioBytes;
  #dacHeader;
  #latestScanGrid;
  #scanGrids = new Map();

  constructor() {
    this.reset();
  }

  reset() {
    for (const session of this.#sessions.values()) session.decoder.reset();
    this.#sessions.clear();
    this.#completedTransfers.clear();
    this.#seenFrames.clear();
    this.#pages.clear();
    this.#latestScanGrid = undefined;
    this.#scanGrids.clear();
    this.#bookMetadata = undefined;
    this.#audioBytes = undefined;
    this.#dacHeader = undefined;
    this.fragmentsReceived = 0;
    this.duplicatesIgnored = 0;
    this.redundantFragments = 0;
    this.invalidFrames = 0;
  }

  get complete() {
    return this.#audioBytes !== undefined;
  }

  beginBatch() {
    for (const grid of this.#scanGrids.values()) grid.currentSymbolIds?.clear();
  }

  // Read only by the UI after a completed QR batch, never in the camera-frame loop.
  get scanGrid() {
    const grid = this.#latestScanGrid;
    if (!grid) return undefined;
    return {
      pageIndex: grid.pageIndex,
      sourceSymbols: grid.sourceSymbols,
      repairSymbols: grid.repairSymbols,
      receivedSymbolIds: [...grid.receivedSymbolIds],
      currentSymbolIds: [...(grid.currentSymbolIds ?? [])],
    };
  }

  get result() {
    return this.#audioBytes === undefined ? undefined : new Uint8Array(this.#audioBytes);
  }

  getDacTokenFrames(startFrame, maximumFrames) {
    if (this.#bookMetadata?.format !== 'CSA' ||
        this.#bookMetadata.codec !== 'sbac-container') {
      throw new Error('No SBAC audio book is active.');
    }
    if (!Number.isSafeInteger(startFrame) || startFrame < 0 ||
        !Number.isSafeInteger(maximumFrames) || maximumFrames < 1) {
      throw new RangeError('DAC frame range must use a non-negative start and positive length.');
    }

    if (!this.#dacHeader) {
      const fixedHeader = this.#copyContiguousDacBytes(0, SBAC_HEADER_LENGTH);
      if (!fixedHeader) return undefined;
      const headerLength = new DataView(fixedHeader.buffer).getUint16(6, false);
      const headerBytes = this.#copyContiguousDacBytes(0, headerLength);
      if (!headerBytes) return undefined;
      this.#dacHeader = parseSbacHeader(headerBytes);
    }
    const header = this.#dacHeader;
    validateSbacV1Profile(header);
    const frameBits = header.codebookCount * header.bitsPerToken;
    const contiguousBytes = this.#contiguousDacByteLength();
    const availableFrames = Math.min(
      header.frameCount,
      Math.floor(Math.max(0, contiguousBytes - header.headerLength) * 8 / frameBits),
    );
    if (startFrame >= availableFrames) return undefined;

    const frameCount = Math.min(maximumFrames, availableFrames - startFrame);
    const firstBit = startFrame * frameBits;
    const byteOffset = Math.floor(firstBit / 8);
    const leadingBits = firstBit % 8;
    const byteLength = Math.ceil((leadingBits + frameCount * frameBits) / 8);
    const payload = this.#copyContiguousDacBytes(
      header.headerLength + byteOffset,
      byteLength,
    );
    if (!payload) return undefined;
    return {
      header: { ...header },
      startFrame,
      frameCount,
      tokens: unpackSoundbookDacTokenRange(payload, {
        startFrame,
        frameCount,
        codebookCount: header.codebookCount,
        bitsPerToken: header.bitsPerToken,
      }),
      bookComplete: this.complete,
    };
  }

  #contiguousDacByteLength() {
    const metadata = this.#bookMetadata;
    let length = 0;
    for (let index = 0; index < metadata.pageCount; index += 1) {
      const chunk = this.#pages.get(index);
      if (!chunk) break;
      length += chunk.byteLength;
      if (chunk.byteLength < metadata.chunkCapacity) break;
    }
    return Math.min(length, metadata.audioLength);
  }

  #copyContiguousDacBytes(offset, length) {
    const metadata = this.#bookMetadata;
    if (offset + length > this.#contiguousDacByteLength()) return undefined;
    const bytes = new Uint8Array(length);
    let written = 0;
    while (written < length) {
      const absoluteOffset = offset + written;
      const pageIndex = Math.floor(absoluteOffset / metadata.chunkCapacity);
      const pageOffset = absoluteOffset % metadata.chunkCapacity;
      const chunk = this.#pages.get(pageIndex);
      if (!chunk || pageOffset >= chunk.byteLength) return undefined;
      const count = Math.min(length - written, chunk.byteLength - pageOffset);
      bytes.set(chunk.subarray(pageOffset, pageOffset + count), written);
      written += count;
    }
    return bytes;
  }

  get status() {
    const metadata = this.#bookMetadata;
    const missingPages = metadata
      ? Array.from({ length: metadata.pageCount }, (_, index) => index)
        .filter((index) => !this.#pages.has(index))
      : [];
    let contiguousPageCount = 0;
    while (this.#pages.has(contiguousPageCount)) contiguousPageCount += 1;
    const activeSessions = [...this.#sessions.entries()].map(([key, session]) => ({
      key,
      progress: session.decoder.progress,
      fragmentsReceived: session.decoder.status.fragmentsReceived,
    }));
    return {
      format: metadata?.format ?? null,
      codec: metadata?.codec ?? null,
      codecId: metadata?.codecId ?? null,
      bookId: metadata?.bookId ?? null,
      pageCount: metadata?.pageCount ?? null,
      completedPages: this.#pages.size,
      contiguousPageCount,
      chunkCapacity: metadata?.chunkCapacity ?? null,
      missingPages,
      availablePages: [...this.#pages.keys()].sort((a, b) => a - b),
      activeSessions,
      fragmentsReceived: this.fragmentsReceived,
      duplicatesIgnored: this.duplicatesIgnored,
      redundantFragments: this.redundantFragments,
      invalidFrames: this.invalidFrames,
      audioAvailable: metadata?.format === 'CSA' &&
        metadata?.codec === 'sbac-container' &&
        this.#pages.size > 0,
      audioDurationMicros: metadata?.durationMicros ?? null,
      audioBytes: this.complete ? this.#audioBytes.byteLength : null,
      complete: this.complete,
    };
  }

  async #acceptChunk(page) {
    if (page.format !== 'CSA') {
      throw new Error('PCT1 payload is not a CSA page.');
    }
    if (!this.#bookMetadata) {
      this.#bookMetadata = {
        format: page.format,
        bookId: page.bookId,
        pageCount: page.pageCount,
        audioLength: page.audioLength,
        chunkCapacity: page.chunkCapacity,
        durationMicros: page.durationMicros,
        codec: page.codec,
        codecId: page.codecId,
        audioSha256: page.audioSha256,
      };
    } else if (!sameBookMetadata(this.#bookMetadata, page)) {
      throw new Error('Page belongs to a different or inconsistent Soundbook.');
    }

    const existing = this.#pages.get(page.pageIndex);
    if (existing) {
      if (!sameBytes(existing, page.chunkBytes)) {
        throw new Error(`Conflicting data received for Soundbook page ${page.pageIndex + 1}.`);
      }
      this.duplicatesIgnored += 1;
      return { kind: 'duplicate-page', pageIndex: page.pageIndex, status: this.status };
    }

    if (await sha256Hex(page.chunkBytes) !== page.chunkSha256) {
      throw new Error(`Soundbook page ${page.pageIndex + 1} chunk SHA-256 integrity check failed.`);
    }

    if (this.#pages.size + 1 === page.pageCount) {
      const chunks = Array.from({ length: page.pageCount }, (_, index) =>
        index === page.pageIndex ? page.chunkBytes : this.#pages.get(index));
      if (chunks.some((chunk) => !chunk) ||
          chunks.reduce((total, chunk) => total + chunk.byteLength, 0) !== page.audioLength) {
        throw new Error('Soundbook chunks do not match the declared book length.');
      }
      const audio = new Uint8Array(page.audioLength);
      let offset = 0;
      for (const chunk of chunks) {
        audio.set(chunk, offset);
        offset += chunk.byteLength;
      }
      if (await sha256Hex(audio) !== page.audioSha256) {
        throw new Error('Soundbook audio SHA-256 integrity check failed; reset and scan the pages again.');
      }
      if (page.format === 'CSA' && page.codec === 'sbac-container') {
        const container = parseSbacContainer(audio);
        if (container.durationMicros !== page.durationMicros) {
          throw new Error('Soundbook DAC duration does not match its page metadata.');
        }
      }
      this.#pages.set(page.pageIndex, page.chunkBytes);
      this.#audioBytes = audio;
      return {
        kind: 'book-complete',
        audioBytes: this.result,
        chunkBytes: page.chunkBytes.slice(),
        playbackPageIndex: page.pageIndex,
        playbackPageCount: page.pageCount,
        pageIndex: page.pageIndex,
        status: this.status,
      };
    }

    this.#pages.set(page.pageIndex, page.chunkBytes);
    return {
      kind: 'page-complete',
      pageIndex: page.pageIndex,
      pageCount: page.pageCount,
      chunkBytes: page.chunkBytes.slice(),
      playbackPageIndex: page.pageIndex,
      playbackPageCount: page.pageCount,
      status: this.status,
    };
  }

  async add(fragment) {
    const text = String(fragment ?? '').replace(/\r?\n$/, '');
    if (!isPctCandidate(text)) {
      this.invalidFrames += 1;
      return { kind: 'invalid', message: 'Soundbook requires an PCT1 frame.', status: this.status };
    }
    try {
      const frame = parsePctFrame(text);
      const transferId = frame.transferId;
      // A completed book can still have additional QR symbols in the current camera batch.
      // Accept remaining symbols from already reconstructed transfers so the grid reaches its
      // actual detected count, without starting unrelated transfers after book completion.
      if (this.complete && !this.#completedTransfers.has(transferId)) {
        return { kind: 'book-complete', audioBytes: this.result, status: this.status };
      }
      let scanGrid = this.#scanGrids.get(transferId);
      if (!scanGrid) {
        scanGrid = {
          pageIndex: null,
          sourceSymbols: frame.sourceSymbols,
          repairSymbols: frame.repairSymbols,
          receivedSymbolIds: new Set(),
        };
        this.#scanGrids.set(transferId, scanGrid);
      }

      // Always select the grid belonging to the QR currently being seen. Its Set
      // retains symbols from earlier camera frames and even completed scan sessions.
      this.#latestScanGrid = scanGrid;
      (scanGrid.currentSymbolIds ??= new Set()).add(frame.encodingSymbolId);

      if (this.#seenFrames.has(text)) {
        this.duplicatesIgnored += 1;
        return { kind: 'duplicate', status: this.status };
      }
      this.#seenFrames.add(text);

      if (this.#completedTransfers.has(transferId)) {
        scanGrid.receivedSymbolIds.add(frame.encodingSymbolId);
        this.redundantFragments += 1;
        return { kind: 'redundant', status: this.status };
      }

      let session = this.#sessions.get(transferId);
      if (!session) {
        session = {
          decoder: new FileDecoder(),
          scanGrid,
        };
        this.#sessions.set(transferId, session);
      }

      const result = session.decoder.add(text);
      if (result.kind === 'invalid') {
        this.invalidFrames += 1;
        return { kind: 'invalid', message: result.message, status: this.status };
      }

      session.scanGrid.receivedSymbolIds.add(frame.encodingSymbolId);
      if (result.kind === 'duplicate' || result.kind === 'redundant') {
        this.redundantFragments += 1;
        return { kind: 'redundant', status: this.status };
      }

      this.fragmentsReceived += 1;
      if (!session.decoder.complete) return { kind: 'fragment', status: this.status };

      const payload = session.decoder.result;
      session.decoder.reset();
      this.#sessions.delete(transferId);
      this.#completedTransfers.add(transferId);
      const page = parseCsaPageEnvelope(payload);
      if (!page) throw new Error('Completed PCT1 block is not a CSA page.');
      const accepted = await this.#acceptChunk(page);
      session.scanGrid.pageIndex = page.pageIndex;
      this.#latestScanGrid = session.scanGrid;
      return accepted;
    } catch (error) {
      this.invalidFrames += 1;
      return {
        kind: 'invalid',
        message: error instanceof Error ? error.message : String(error),
        status: this.status,
      };
    }
  }
}
