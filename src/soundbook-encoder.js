import { sha256 } from '@noble/hashes/sha2.js';
import { FileEncoder } from './encoder.js';
import {
  chooseSymbolSize,
  composeGridPage,
  qrModulesForFragment,
  renderQrFragment,
} from './qr-grid.js';
import {
  createSoundbookChunkEnvelope,
  createSoundbookDacChunkEnvelope,
  MAX_SOUNDBOOK_PAGES,
  SOUNDBOOK_CHUNK_HEADER_LENGTH,
} from './soundbook-transfer.js';
import { parseSoundbookDacContainer } from './soundbook-dac-format.js';

function bytesToHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function repairSymbolCount(framesPerPage, profile, requestedRepairSymbols) {
  if (requestedRepairSymbols !== undefined) {
    if (!Number.isSafeInteger(requestedRepairSymbols) ||
        requestedRepairSymbols < 1 || requestedRepairSymbols >= framesPerPage) {
      throw new RangeError('repairSymbols must be less than the number of grid cells.');
    }
    return requestedRepairSymbols;
  }
  if (profile === 'minimal') return 1;
  if (profile === 'low') return Math.max(1, Math.ceil(framesPerPage / 4));
  if (profile === 'default') return Math.max(1, Math.round(framesPerPage * 2 / 16));
  throw new Error('RaptorQ redundancy must be minimal, low or default.');
}

/** Calculate transport settings for exact, contiguous chunks of an Ogg Opus source. */
export function createSoundbookPagePlan(audioBytes, {
  bookId,
  audioSha256,
  durationMicros,
  columns = 4,
  rows = 4,
  size = 512,
  correction = 'low',
  qrVersion = 21,
  gap = 24,
  padding = 48,
  redundancy = 'default',
  repairSymbols: requestedRepairSymbols,
  chunkHashes,
} = {}) {
  if (!(audioBytes instanceof Uint8Array) || audioBytes.byteLength === 0) {
    throw new TypeError('audioBytes must be a non-empty Uint8Array.');
  }
  if (!Number.isSafeInteger(columns) || columns < 1 ||
      !Number.isSafeInteger(rows) || rows < 1 ||
      !Number.isSafeInteger(size) || size < 1 ||
      !Number.isSafeInteger(qrVersion) || qrVersion < 1 || qrVersion > 40 ||
      !Number.isSafeInteger(gap) || gap < 0 ||
      !Number.isSafeInteger(padding) || padding < 0 ||
      !Number.isSafeInteger(durationMicros) || durationMicros < 1) {
    throw new RangeError('Invalid Soundbook grid, QR, size, or duration settings.');
  }

  const framesPerPage = columns * rows;
  if (!Number.isSafeInteger(framesPerPage) || framesPerPage > 255) {
    throw new RangeError('Soundbook grids support at most 255 QR cells.');
  }
  const repairFramesPerPage = repairSymbolCount(framesPerPage, redundancy, requestedRepairSymbols);
  const dataFramesPerPage = framesPerPage - repairFramesPerPage;
  if (dataFramesPerPage < 2) {
    throw new Error('The Soundbook grid must leave at least two data frames per page.');
  }

  const symbolSize = chooseSymbolSize(correction, qrVersion);
  const blockCapacity = dataFramesPerPage * symbolSize;
  const chunkCapacity = blockCapacity - SOUNDBOOK_CHUNK_HEADER_LENGTH;
  if (chunkCapacity < 1) throw new Error('QR capacity is too small for the Soundbook page envelope.');
  const pageCount = Math.max(1, Math.ceil(audioBytes.byteLength / chunkCapacity));
  if (pageCount > MAX_SOUNDBOOK_PAGES) {
    throw new Error(`Soundbook page count exceeds the limit of ${MAX_SOUNDBOOK_PAGES}.`);
  }
  if (chunkHashes !== undefined &&
      (!Array.isArray(chunkHashes) || chunkHashes.length !== pageCount ||
        chunkHashes.some((value) => typeof value !== 'string' || !/^[0-9a-f]{64}$/i.test(value)))) {
    throw new TypeError('Each Soundbook byte chunk must have a SHA-256 hash.');
  }

  return {
    bookId,
    audioSha256,
    audioLength: audioBytes.byteLength,
    durationMicros,
    chunkHashes,
    columns,
    rows,
    size,
    correction,
    qrVersion,
    gap,
    padding,
    redundancy,
    framesPerPage,
    repairFramesPerPage,
    dataFramesPerPage,
    symbolSize,
    chunkCapacity,
    pageCount,
    manifest: {
      format: 'SOUNDBOOK-4',
      transport: 'MQR1',
      bookId,
      codec: 'ogg-opus',
      audioLength: audioBytes.byteLength,
      audioSha256,
      durationMicros,
      pageCount,
      frameCount: pageCount * framesPerPage,
      sourceSymbolCount: pageCount * dataFramesPerPage,
      symbolSize,
      pagePayloadBytes: chunkCapacity,
      byteExact: true,
      qr: { version: qrVersion, correction, size },
      grid: {
        columns,
        rows,
        framesPerPage,
        sourceSymbols: dataFramesPerPage,
        repairSymbols: repairFramesPerPage,
        pageCode: 'raptorq-rfc6330',
        recoveryModel: 'probabilistic',
        gap,
        padding,
        ordering: 'row-major',
      },
      generatedBy: 'soundbook/0.1.0',
    },
  };
}

/** Plan MQR1 pages for a validated, versioned DAC container. */
export function createSoundbookDacPagePlan(containerBytes, {
  bookId,
  columns = 4,
  rows = 4,
  size = 512,
  correction = 'low',
  qrVersion = 21,
  gap = 24,
  padding = 48,
  redundancy = 'default',
  repairSymbols,
} = {}) {
  if (!(containerBytes instanceof Uint8Array) || containerBytes.byteLength === 0) {
    throw new TypeError('containerBytes must be a non-empty Uint8Array.');
  }
  if (typeof bookId !== 'string' || !/^[0-9a-f]{32}$/i.test(bookId)) {
    throw new TypeError('bookId must contain exactly 32 hexadecimal characters.');
  }

  const dac = parseSoundbookDacContainer(containerBytes);
  const containerSha256 = bytesToHex(sha256(containerBytes));
  const pageOptions = {
    bookId,
    audioSha256: containerSha256,
    durationMicros: dac.durationMicros,
    columns,
    rows,
    size,
    correction,
    qrVersion,
    gap,
    padding,
    redundancy,
    repairSymbols,
  };
  const sizingPlan = createSoundbookPagePlan(containerBytes, pageOptions);
  const chunkHashes = Array.from({ length: sizingPlan.pageCount }, (_, pageIndex) => {
    const offset = pageIndex * sizingPlan.chunkCapacity;
    const end = Math.min(offset + sizingPlan.chunkCapacity, containerBytes.byteLength);
    return bytesToHex(sha256(containerBytes.subarray(offset, end)));
  });
  const plan = createSoundbookPagePlan(containerBytes, { ...pageOptions, chunkHashes });
  const { audioLength, audioSha256, manifest, ...planFields } = plan;
  const {
    audioLength: _manifestAudioLength,
    audioSha256: _manifestAudioSha256,
    ...manifestFields
  } = manifest;

  return {
    ...planFields,
    containerLength: audioLength,
    containerSha256: audioSha256,
    modelSha256: dac.modelSha256,
    manifest: {
      ...manifestFields,
      format: 'SOUNDBOOK-5',
      codec: 'dac-container',
      containerLength: containerBytes.byteLength,
      containerSha256,
      modelSha256: dac.modelSha256,
      sampleRate: dac.sampleRate,
      frameRate: dac.frameRate,
      frameCount: dac.frameCount,
      codebookCount: dac.codebookCount,
      bitsPerToken: dac.bitsPerToken,
    },
  };
}

function renderSoundbookPage(fragments, plan, pageIndex) {
  const images = fragments.map((fragment) => {
    const modules = qrModulesForFragment(fragment, plan.correction, plan.qrVersion);
    if (modules !== 17 + 4 * plan.qrVersion) {
      throw new Error(`Soundbook fragment does not fit QR version ${plan.qrVersion}.`);
    }
    return renderQrFragment(fragment, {
      size: plan.size,
      correction: plan.correction,
      version: plan.qrVersion,
    });
  });
  const gridImage = composeGridPage(images, {
    size: plan.size,
    columns: plan.columns,
    rows: plan.rows,
    gap: plan.gap,
    padding: plan.padding,
  });
  return { pageIndex, fragments, png: gridImage.toPng() };
}

/** Render and RaptorQ-encode one contiguous byte chunk from the original audio. */
export function encodeSoundbookPage(audioBytes, plan, pageIndex) {
  if (!(audioBytes instanceof Uint8Array) || audioBytes.byteLength !== plan.audioLength) {
    throw new TypeError('audioBytes do not match the Soundbook page plan.');
  }
  if (!Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= plan.pageCount) {
    throw new RangeError('Soundbook page index is outside the page plan.');
  }

  if (!plan.chunkHashes) {
    throw new Error('Soundbook pages require per-chunk SHA-256 hashes.');
  }
  const offset = pageIndex * plan.chunkCapacity;
  const chunkLength = Math.min(plan.chunkCapacity, plan.audioLength - offset);
  const chunk = new Uint8Array(plan.chunkCapacity);
  chunk.set(audioBytes.subarray(offset, offset + chunkLength));
  const envelope = createSoundbookChunkEnvelope({
    bookId: plan.bookId,
    pageIndex,
    pageCount: plan.pageCount,
    audioLength: plan.audioLength,
    chunkLength,
    chunkCapacity: plan.chunkCapacity,
    durationMicros: plan.durationMicros,
    audioSha256: plan.audioSha256,
    chunkSha256: plan.chunkHashes[pageIndex],
    chunk,
  });
  const pageEncoder = new FileEncoder(envelope, {
    symbolSize: plan.symbolSize,
    sourceSymbols: plan.dataFramesPerPage,
    repairSymbols: plan.repairFramesPerPage,
  });
  if (pageEncoder.pageCount !== 1) throw new Error('Soundbook chunk exceeded its RaptorQ page capacity.');
  const fragments = pageEncoder.take(plan.framesPerPage);
  if (fragments.length !== plan.framesPerPage) {
    throw new Error(`Soundbook page ${pageIndex + 1} did not produce ${plan.framesPerPage} fragments.`);
  }
  return renderSoundbookPage(fragments, plan, pageIndex);
}

/** Render and RaptorQ-encode one byte range from a versioned DAC container. */
export function encodeSoundbookDacPage(containerBytes, plan, pageIndex) {
  if (!(containerBytes instanceof Uint8Array) ||
      containerBytes.byteLength !== plan.containerLength ||
      bytesToHex(sha256(containerBytes)) !== plan.containerSha256) {
    throw new TypeError('DAC container does not match the Soundbook page plan.');
  }
  if (!Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= plan.pageCount) {
    throw new RangeError('Soundbook DAC page index is outside the page plan.');
  }
  if (!plan.chunkHashes) {
    throw new Error('Soundbook DAC pages require per-chunk SHA-256 hashes.');
  }

  const offset = pageIndex * plan.chunkCapacity;
  const chunkLength = Math.min(plan.chunkCapacity, plan.containerLength - offset);
  const chunk = new Uint8Array(plan.chunkCapacity);
  chunk.set(containerBytes.subarray(offset, offset + chunkLength));
  const envelope = createSoundbookDacChunkEnvelope({
    bookId: plan.bookId,
    pageIndex,
    pageCount: plan.pageCount,
    containerLength: plan.containerLength,
    chunkLength,
    chunkCapacity: plan.chunkCapacity,
    durationMicros: plan.durationMicros,
    containerSha256: plan.containerSha256,
    chunkSha256: plan.chunkHashes[pageIndex],
    chunk,
  });
  const pageEncoder = new FileEncoder(envelope, {
    symbolSize: plan.symbolSize,
    sourceSymbols: plan.dataFramesPerPage,
    repairSymbols: plan.repairFramesPerPage,
  });
  if (pageEncoder.pageCount !== 1) throw new Error('Soundbook DAC chunk exceeded its RaptorQ page capacity.');
  const fragments = pageEncoder.take(plan.framesPerPage);
  if (fragments.length !== plan.framesPerPage) {
    throw new Error(`Soundbook DAC page ${pageIndex + 1} did not produce ${plan.framesPerPage} fragments.`);
  }
  return renderSoundbookPage(fragments, plan, pageIndex);
}

/** Convenience API for callers that want all rendered page data in memory. */
export function encodeSoundbookPages(audioBytes, options) {
  const plan = createSoundbookPagePlan(audioBytes, options);
  const pages = Array.from({ length: plan.pageCount }, (_, index) =>
    encodeSoundbookPage(audioBytes, plan, index));
  return { pages, manifest: plan.manifest };
}

/** Encode every page of a versioned DAC container into a Soundbook grid. */
export function encodeSoundbookDacPages(containerBytes, options) {
  const plan = createSoundbookDacPagePlan(containerBytes, options);
  const pages = Array.from({ length: plan.pageCount }, (_, index) =>
    encodeSoundbookDacPage(containerBytes, plan, index));
  return { pages, manifest: plan.manifest };
}

