import { sha256 } from '@noble/hashes/sha2.js';
import { FileEncoder } from './encoder.js';
import {
  chooseSymbolSize,
  composeGridPage,
  qrModulesForFragment,
  renderQrFragment,
} from './qr-grid.js';
import {
  createCsaPageEnvelope,
  CSA_HEADER_LENGTH,
  CSA_MEDIA_TYPE_SBAC,
  MAX_CSA_PAGES,
} from './soundbook-transfer.js';
import {
  parseSbacContainer,
  resolveSbacPlaybackCapabilities,
  SBAC_PLAYBACK_FULL_DECODE,
  SBAC_PLAYBACK_INCREMENTAL_DECODE,
} from './sbac-format.js';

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

function createTransportPlan(objectBytes, options) {
  const {
    bookId,
    objectSha256,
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
  } = options;
  if (!(objectBytes instanceof Uint8Array) || objectBytes.byteLength === 0) {
    throw new TypeError('objectBytes must be a non-empty Uint8Array.');
  }
  if (!Number.isSafeInteger(columns) || columns < 1 ||
      !Number.isSafeInteger(rows) || rows < 1 ||
      !Number.isSafeInteger(size) || size < 1 ||
      !Number.isSafeInteger(qrVersion) || qrVersion < 1 || qrVersion > 40 ||
      !Number.isSafeInteger(gap) || gap < 0 ||
      !Number.isSafeInteger(padding) || padding < 0 ||
      !Number.isSafeInteger(durationMicros) || durationMicros < 1) {
    throw new RangeError('Invalid CSA grid, QR, size, or duration settings.');
  }
  if (typeof bookId !== 'string' || !/^[0-9a-f]{32}$/i.test(bookId)) {
    throw new TypeError('bookId must contain exactly 32 hexadecimal characters.');
  }
  if (typeof objectSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(objectSha256)) {
    throw new TypeError('objectSha256 must contain exactly 64 hexadecimal characters.');
  }

  const framesPerPage = columns * rows;
  if (!Number.isSafeInteger(framesPerPage) || framesPerPage > 255) {
    throw new RangeError('CSA grids support at most 255 QR cells.');
  }
  const repairFramesPerPage = repairSymbolCount(framesPerPage, redundancy, requestedRepairSymbols);
  const dataFramesPerPage = framesPerPage - repairFramesPerPage;
  if (dataFramesPerPage < 2) {
    throw new Error('The CSA grid must leave at least two data frames per page.');
  }

  const symbolSize = chooseSymbolSize(correction, qrVersion);
  const blockCapacity = dataFramesPerPage * symbolSize;
  const chunkCapacity = blockCapacity - CSA_HEADER_LENGTH;
  if (chunkCapacity < 1) throw new Error('QR capacity is too small for the CSA page envelope.');
  const pageCount = Math.max(1, Math.ceil(objectBytes.byteLength / chunkCapacity));
  if (pageCount > MAX_CSA_PAGES) {
    throw new Error(`CSA page count exceeds the limit of ${MAX_CSA_PAGES}.`);
  }

  const chunkHashes = Array.from({ length: pageCount }, (_, pageIndex) => {
    const offset = pageIndex * chunkCapacity;
    const end = Math.min(offset + chunkCapacity, objectBytes.byteLength);
    return bytesToHex(sha256(objectBytes.subarray(offset, end)));
  });
  return {
    bookId,
    objectLength: objectBytes.byteLength,
    objectSha256,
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
      format: 'CSA',
      formatVersion: 1,
      transport: 'PCT1',
      bookId,
      codec: 'sbac-container',
      mediaTypeId: CSA_MEDIA_TYPE_SBAC,
      objectLength: objectBytes.byteLength,
      objectSha256,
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

/** Plan CSA pages for a validated SBAC container. */
export function createSoundbookSbacPagePlan(containerBytes, options = {}) {
  const sbac = parseSbacContainer(containerBytes);
  const playbackCapabilities = resolveSbacPlaybackCapabilities(sbac);
  const containerSha256 = bytesToHex(sha256(containerBytes));
  const basePlan = createTransportPlan(containerBytes, {
    ...options,
    objectSha256: containerSha256,
    durationMicros: sbac.durationMicros,
  });
  return {
    ...basePlan,
    containerLength: basePlan.objectLength,
    containerSha256,
    modelSha256: sbac.modelSha256,
    manifest: {
      ...basePlan.manifest,
      codec: 'sbac-container',
      mediaTypeId: CSA_MEDIA_TYPE_SBAC,
      containerLength: containerBytes.byteLength,
      containerSha256,
      modelSha256: sbac.modelSha256,
      sampleRate: sbac.sampleRate,
      frameRate: sbac.frameRate,
      frameCount: sbac.frameCount,
      codebookCount: sbac.codebookCount,
      bitsPerToken: sbac.bitsPerToken,
      playback: {
        fullDecode: (playbackCapabilities & SBAC_PLAYBACK_FULL_DECODE) !== 0,
        incrementalDecode: (playbackCapabilities & SBAC_PLAYBACK_INCREMENTAL_DECODE) !== 0,
      },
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

/** Render and RaptorQ-encode one byte range from a versioned SBAC container. */
export function encodeSoundbookSbacPage(containerBytes, plan, pageIndex) {
  if (!(containerBytes instanceof Uint8Array) ||
      containerBytes.byteLength !== plan.containerLength ||
      bytesToHex(sha256(containerBytes)) !== plan.containerSha256) {
    throw new TypeError('SBAC container does not match the Soundbook page plan.');
  }
  if (!Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= plan.pageCount) {
    throw new RangeError('CSA page index is outside the page plan.');
  }

  const offset = pageIndex * plan.chunkCapacity;
  const chunkLength = Math.min(plan.chunkCapacity, plan.containerLength - offset);
  const chunk = new Uint8Array(plan.chunkCapacity);
  chunk.set(containerBytes.subarray(offset, offset + chunkLength));
  const envelope = createCsaPageEnvelope({
    bookId: plan.bookId,
    pageIndex,
    pageCount: plan.pageCount,
    objectLength: plan.containerLength,
    chunkLength,
    chunkCapacity: plan.chunkCapacity,
    durationMicros: plan.durationMicros,
    mediaTypeId: CSA_MEDIA_TYPE_SBAC,
    objectSha256: plan.containerSha256,
    chunkSha256: plan.chunkHashes[pageIndex],
    chunk,
  });
  const pageEncoder = new FileEncoder(envelope, {
    symbolSize: plan.symbolSize,
    sourceSymbols: plan.dataFramesPerPage,
    repairSymbols: plan.repairFramesPerPage,
  });
  if (pageEncoder.pageCount !== 1) throw new Error('CSA chunk exceeded its RaptorQ page capacity.');
  const fragments = pageEncoder.take(plan.framesPerPage);
  if (fragments.length !== plan.framesPerPage) {
    throw new Error(`CSA page ${pageIndex + 1} did not produce ${plan.framesPerPage} fragments.`);
  }
  return renderSoundbookPage(fragments, plan, pageIndex);
}

/** Encode every page of a versioned SBAC container into Soundbook grids. */
export function encodeSoundbookSbacPages(containerBytes, options) {
  const plan = createSoundbookSbacPagePlan(containerBytes, options);
  const pages = Array.from({ length: plan.pageCount }, (_, index) =>
    encodeSoundbookSbacPage(containerBytes, plan, index));
  return { pages, manifest: plan.manifest };
}
