import { SoundbookDecoder } from '../../../src/soundbook-decoder.js';
import {
  parseSbacContainer,
  unpackSoundbookDacTokens,
  validateSbacV1Profile,
  resolveSbacDacProfile,
  SOUNDBOOK_DAC_16K_PROFILE_ID,
} from '../../../src/sbac-format.js';
import { populateCameraSelect, requestCameraStream } from '../../../src/browser/camera.js';
import { DEFAULT_SCAN_WIDTH } from '../../../src/browser/adaptive-scan-resolution.js';
import './style.css';
import './card.css';
import './fallback-banner.css';
import './scanner-guidance.css';
import './scanner-guidance.css';
import { initCardUi } from './card-ui.js';
import { getStoredSongs, putStoredSong, getStoredPcmChunks, putStoredPcmChunk, deleteStoredSong } from './song-history-store.js';

const APP_BASE_PATH = '/murfile/soundbook/';
const $ = (id) => document.getElementById(id);
const elements = {
  video: $('video'),
  videoPlaceholder: $('videoPlaceholder'),
  cameraSelect: $('cameraSelect'),
  cameraResolution: $('cameraResolution'),
  scanDiagnostics: $('scanDiagnostics'),
  cameraState: $('cameraState'),
  startButton: $('startButton'),
  stopButton: $('stopButton'),
  resetButton: $('resetButton'),
  statusTitle: $('statusTitle'),
  statusDetail: $('statusDetail'),
  pageCount: $('pageCount'),
  activeCount: $('activeCount'),
  fragmentCount: $('fragmentCount'),
  qrCount: $('qrCount'),
  errorCount: $('errorCount'),
  pageList: $('pageList'),
  sessionProgress: $('sessionProgress'),
  playbackButton: $('playbackButton'),
  audioStatus: $('audioStatus'),
  downloadButton: $('downloadButton'),
  offlineButton: $('offlineButton'),
  offlineStatus: $('offlineStatus'),
  dacPrepareButton: $('dacPrepareButton'),
  dacDecoderModel: $('dacDecoderModel'),
  dacStatus: $('dacStatus'),
  dacProgressPanel: $('dacProgressPanel'),
  dacProgressLabel: $('dacProgressLabel'),
  dacProgressElapsed: $('dacProgressElapsed'),
  dacProgressTrack: $('dacProgressTrack'),
  dacProgressFill: $('dacProgressFill'),
  dacProgressHint: $('dacProgressHint'),
  sbacFileInput: $('sbacFileInput'),
  sbacStatus: $('sbacStatus'),
  uploadedPlaybackButton: $('uploadedPlaybackButton'),
  bootNote: $('bootNote'),
  bootRetryButton: $('bootRetryButton'),
  bootPrepareButton: $('bootPrepareButton'),
  nextPageValue: $('nextPageValue'),
  timelineSegments: $('timelineSegments'),
  timelinePlayhead: $('timelinePlayhead'),
  timelineElapsed: $('timelineElapsed'),
  timelineDuration: $('timelineDuration'),
  timelineStatus: $('timelineStatus'),
  previousPageButton: $('previousPageButton'),
  nextPageButton: $('nextPageButton'),
  pageNavigationStatus: $('pageNavigationStatus'),
  autoPlayAfterPages: $('autoPlayAfterPages'),
  scanNextSongButton: $('scanNextSongButton'),
  songHistoryList: $('songHistoryList'),
  scanHistoryList: $('scanHistoryList'),
  scanGridOverlay: $('scanGridOverlay'),
  scanGridPage: $('scanGridPage'),
  scanGridCount: $('scanGridCount'),
  scanGridCells: $('scanGridCells'),
};

let autoStartAfterPageThresholdTriggered = false;
let autoPlayAfterPages = 3;
const completedSongIds = new Set();
const dismissedCompletedSongIds = new Set();
const completedSongs = [];
// Completed songs are kept as direct DAC sources (header + tokens) together with every PCM chunk
// that was ever decoded for them, so switching songs or seeking back never decodes twice.
const songLibrary = new Map();
let livePcmStore;

const decoder = new SoundbookDecoder();

function readAutoPlayAfterPages() {
  try {
    const value = Number(localStorage.getItem('soundbook-auto-play-after-decoded-pages'));
    return Number.isInteger(value) && value >= 1 && value <= 10 ? value : 5;
  } catch {
    return 5;
  }
}

autoPlayAfterPages = readAutoPlayAfterPages();
elements.autoPlayAfterPages.value = String(autoPlayAfterPages);

function renderCompletedSongHistory() {
  elements.songHistoryList.replaceChildren();
  if (completedSongs.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'muted';
    empty.textContent = 'No completed songs yet.';
    elements.songHistoryList.append(empty);
    return;
  }

  completedSongs.forEach((bookId, index) => {
    const item = document.createElement('li');
    const number = document.createElement('span');
    number.className = 'song-history-index';
    number.textContent = `${index + 1}.`;
    const entry = songLibrary.get(bookId);
    const select = document.createElement('button');
    select.type = 'button';
    select.className = 'song-history-select';
    select.disabled = !entry;
    select.textContent = entry
      ? `Song ${index + 1} · ${formatTimelineTime(entry.header.durationMicros / 1_000_000)}`
      : `Song ${index + 1}`;
    if (entry && uploadedDac === entry) select.setAttribute('aria-current', 'true');
    select.addEventListener('click', () => selectSong(bookId));
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'text-button song-history-remove';
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Remove song ${index + 1} from history`);
    remove.addEventListener('click', () => removeCompletedSong(bookId));
    item.append(number, select, remove);
    elements.songHistoryList.append(item);
  });
}

function recordCompletedSong(status) {
  if (!status.complete || status.codec !== 'sbac-container' ||
      typeof status.bookId !== 'string' || !status.bookId ||
      completedSongIds.has(status.bookId) ||
      dismissedCompletedSongIds.has(status.bookId)) return;

  completedSongIds.add(status.bookId);
  completedSongs.push(status.bookId);
  archiveCompletedSong(status);
  renderCompletedSongHistory();
}

renderCompletedSongHistory();

// Permanent (not dismissible) warning while the audio decoder runs on the CPU instead of the GPU.
void restoreCompletedSongHistory();

const cpuFallbackBanner = document.createElement('div');
cpuFallbackBanner.className = 'cpu-fallback-banner';
cpuFallbackBanner.setAttribute('role', 'alert');
cpuFallbackBanner.hidden = true;
document.body.prepend(cpuFallbackBanner);

function showCpuFallbackBanner(reason) {
  const title = document.createElement('div');
  title.textContent = '⚠ GPU decoder not in use — running on CPU (WASM). Playback will likely be too slow for real time.';
  cpuFallbackBanner.replaceChildren(title);
  if (reason) {
    const detail = document.createElement('small');
    detail.textContent = `Reason: ${reason}`;
    cpuFallbackBanner.append(detail);
  }
  cpuFallbackBanner.hidden = false;
}

function hideCpuFallbackBanner() {
  cpuFallbackBanner.hidden = true;
  cpuFallbackBanner.replaceChildren();
}
const qrWorker = new Worker(new URL('../../../web/src/workers/qr-worker.js', import.meta.url), { type: 'module' });
const dacWorker = new Worker(new URL('./workers/dac-decoder-worker.js', import.meta.url), { type: 'module' });
const FRAME_INTERVAL_MS = 500;
const PLAYBACK_SCAN_INTERVAL_MS = 1000;

let mediaStream;
let animationFrameId = 0;
let lastFrameAt = 0;
let frameId = 0;
let workerBusy = false;
let processingQrBatch = false;
let qrReadbackInProgress = false;
let frameSubmittedAt = 0;
let selectedCameraId = '';
let decodedQrCount = 0;
let playbackRequested = false;
let lastScanError = '';
let cpuPressureState = 'unavailable';
let cpuPressureObserver;
const DAC_QR_SCAN_MIN_BUFFER_SECONDS = 3.5;
const DAC_QR_SCAN_BUFFER_MARGIN_SECONDS = 0.75;
let estimatedQrWorkDurationMs = 1000;
let estimatedDacDecodeDurationMs = 3000;
let qrTaskStartedAt = 0;

function startComputePressureObserver() {
  const Observer = globalThis.PressureObserver;
  if (typeof Observer !== 'function') return;

  try {
    const observer = new Observer((records) => {
      for (const record of records) {
        if (record.source === 'cpu') cpuPressureState = record.state;
      }
    });
    cpuPressureObserver = observer;
    void observer.observe('cpu', { sampleInterval: 1000 }).catch(() => {
      observer.disconnect();
      if (cpuPressureObserver === observer) cpuPressureObserver = undefined;
    });
  } catch {
    cpuPressureObserver = undefined;
  }
}

function getPlaybackScanIntervalMs() {
  const pressureIntervalMs = cpuPressureState === 'critical' ? 2500
    : cpuPressureState === 'serious' ? 1500
      : cpuPressureState === 'fair' ? 1000
        : PLAYBACK_SCAN_INTERVAL_MS;
  // At a missing-page gap there is nothing to decode, so scan at full speed.
  return dacWaitingForMore ? FRAME_INTERVAL_MS : pressureIntervalMs;
}

function getQueuedAudioSeconds() {
  if (!dacAudioContext || dacAudioContext.state !== 'running') return 0;
  return Math.max(0, dacScheduledUntil - dacAudioContext.currentTime);
}

function getRequiredQrScanBufferSeconds() {
  return Math.max(
    DAC_QR_SCAN_MIN_BUFFER_SECONDS,
    (estimatedQrWorkDurationMs + estimatedDacDecodeDurationMs) / 1000 + DAC_QR_SCAN_BUFFER_MARGIN_SECONDS,
  );
}

function hasEnoughAudioForQrScan() {
  return dacWaitingForMore || getQueuedAudioSeconds() >= getRequiredQrScanBufferSeconds();
}

function recordQrTaskDuration() {
  if (!qrTaskStartedAt) return;
  const durationMs = performance.now() - qrTaskStartedAt;
  estimatedQrWorkDurationMs = Math.max(
    250,
    estimatedQrWorkDurationMs * 0.75 + durationMs * 0.25,
  );
  qrTaskStartedAt = 0;
}

function shouldScanBeforeNextDacDecode() {
  return Boolean(
    mediaStream && !decoder.complete && !workerBusy && !processingQrBatch &&
    performance.now() - lastFrameAt >= getPlaybackScanIntervalMs(),
  );
}

function continueDacPlayback() {
  if (!playbackRequested || dacPumpStarting) {
    return Promise.resolve();
  }
  return pumpDacPlayback();
}

startComputePressureObserver();
let dacPrepared = false;
let dacPreparing = false;
let dacPreparedProfileId = null;
let dacPreparedDecoderVariant = null;
let uploadedDac;
let dacAudioContext;
let dacNextFrame = 0;
let dacFrameTotal = 0;
let dacFinished = false;
let dacDecodeInProgress = false;
let dacPumpStarting = false;
let dacWaitingForMore = false;
let dacScheduledUntil = 0;
let dacPumpTimer;
let dacRequestId = 0;
const pendingDacDecodes = new Map();
const DAC_CORE_FRAMES = 172;
const DAC_CONTEXT_FRAMES = 20;
const DAC_SAMPLE_RATE = 44_100;
const DAC_CODEBOOK_COUNT = 9;
const DAC_SAMPLES_PER_FRAME = 512;

let dacPreparationStartedAt = 0;
let dacPreparationTimer = 0;
let timelineAnimationFrame = 0;
let gpuHeartbeat = { at: 0, elapsedMs: 0, maxStallMs: 0 };

function updateDacPreparationElapsed() {
  if (!dacPreparationStartedAt) return;
  const elapsedSeconds = Math.floor((performance.now() - dacPreparationStartedAt) / 1000);
  elements.dacProgressElapsed.textContent = `${elapsedSeconds}s elapsed`;
  if (gpuHeartbeat.at) {
    const silentSeconds = Math.floor((performance.now() - gpuHeartbeat.at) / 1000);
    if (silentSeconds >= 3) {
      elements.dacProgressHint.textContent =
        `GPU decoder: no signal from the worker for ${silentSeconds} s. It is busy with synchronous work ` +
        '(likely graph optimization or weight upload), not waiting on the GPU. ' +
        'No percentage is available from ONNX Runtime for this step.';
    }
  }
}

function setDacPreparationProgress(label, detail = '', percent = null) {
  if (!dacPreparationStartedAt) {
    dacPreparationStartedAt = performance.now();
    dacPreparationTimer = window.setInterval(updateDacPreparationElapsed, 1000);
  }

  elements.dacProgressPanel.hidden = false;
  elements.dacProgressPanel.classList.remove('is-error', 'is-complete');
  elements.dacProgressLabel.textContent = label;
  elements.dacProgressHint.textContent = detail;

  if (Number.isFinite(percent)) {
    const value = Math.max(0, Math.min(100, percent));
    elements.dacProgressTrack.classList.remove('is-indeterminate');
    elements.dacProgressTrack.setAttribute('aria-valuenow', String(value));
    elements.dacProgressFill.style.width = `${value}%`;
  } else {
    elements.dacProgressTrack.classList.add('is-indeterminate');
    elements.dacProgressTrack.removeAttribute('aria-valuenow');
    elements.dacProgressFill.style.width = '';
  }

  updateDacPreparationElapsed();
}

function startDacPreparationProgress(label, detail) {
  window.clearInterval(dacPreparationTimer);
  dacPreparationStartedAt = performance.now();
  dacPreparationTimer = window.setInterval(updateDacPreparationElapsed, 1000);
  setDacPreparationProgress(label, detail);
}

function finishDacPreparationProgress(label, detail, failed = false) {
  const elapsedSeconds = dacPreparationStartedAt
    ? Math.floor((performance.now() - dacPreparationStartedAt) / 1000)
    : 0;
  window.clearInterval(dacPreparationTimer);
  dacPreparationTimer = 0;
  dacPreparationStartedAt = 0;

  elements.dacProgressPanel.hidden = false;
  elements.dacProgressPanel.classList.toggle('is-error', failed);
  elements.dacProgressPanel.classList.toggle('is-complete', !failed);
  elements.dacProgressLabel.textContent = label;
  elements.dacProgressElapsed.textContent = `${elapsedSeconds}s total`;
  elements.dacProgressHint.textContent = detail;
  elements.dacProgressTrack.classList.remove('is-indeterminate');
  if (failed) {
    elements.dacProgressTrack.removeAttribute('aria-valuenow');
    elements.dacProgressFill.style.width = '0%';
  } else {
    elements.dacProgressTrack.setAttribute('aria-valuenow', '100');
    elements.dacProgressFill.style.width = '100%';
  }
}

function activeDacSource() {
  if (uploadedDac) {
    return {
      complete: true,
      direct: true,
      getTokenFrames(startFrame, maximumFrames) {
        if (startFrame >= uploadedDac.header.frameCount) return undefined;
        const frameCount = Math.min(maximumFrames, uploadedDac.header.frameCount - startFrame);
        const tokenStart = startFrame * uploadedDac.header.codebookCount;
        return {
          header: uploadedDac.header,
          startFrame,
          frameCount,
          tokens: uploadedDac.tokens.slice(
            tokenStart,
            tokenStart + frameCount * uploadedDac.header.codebookCount,
          ),
          bookComplete: true,
        };
      },
    };
  }
  if (isSbacStatus(decoder.status)) {
    return {
      complete: decoder.complete,
      direct: false,
      getTokenFrames: (startFrame, maximumFrames) =>
        decoder.getDacTokenFrames(startFrame, maximumFrames),
    };
  }
  return undefined;
}

function isSbacStatus(status) {
  return status.format === 'CSA' && status.codec === 'sbac-container';
}

function updateUploadedDacUi() {
  const isLoaded = Boolean(uploadedDac);
  elements.uploadedPlaybackButton.hidden = !isLoaded;
  elements.uploadedPlaybackButton.disabled = !isLoaded || !dacPrepared;
  elements.uploadedPlaybackButton.textContent = playbackRequested && uploadedDac
    ? 'Pause uploaded SBAC'
    : dacFinished ? 'Play uploaded SBAC again' : 'Play uploaded SBAC';
  if (!isLoaded) return;

  const seconds = uploadedDac.header.durationMicros / 1_000_000;
  elements.sbacStatus.textContent = dacFinished
    ? `${uploadedDac.fileName} · ${seconds.toFixed(1)} s · playback finished.`
    : playbackRequested && uploadedDac
      ? `${uploadedDac.fileName} · playing locally.`
      : `${uploadedDac.fileName} · ${seconds.toFixed(1)} s · ` +
        (dacPrepared ? 'ready to play locally.' : 'prepare the DAC decoder to play.');
}

function setCameraState(label, live = false) {
  elements.cameraState.className = `state-chip${live ? ' state-live' : ''}`;
  elements.cameraState.replaceChildren();
  const dot = document.createElement('span');
  dot.className = 'state-dot';
  const text = document.createElement('span');
  text.textContent = label;
  elements.cameraState.append(dot, text);
}

function updatePlaybackUi(status) {
  updateTimelinePlayback(status);
  renderPageNavigation(status);
  const isSbacBook = isSbacStatus(status);
  elements.dacPrepareButton.hidden = !isSbacBook && !uploadedDac;
  elements.playbackButton.hidden = false;
  elements.playbackButton.disabled = uploadedDac
    ? !dacPrepared
    : !isSbacBook || !dacPrepared || !status.audioAvailable;
  elements.playbackButton.dataset.playing = String(playbackRequested);
  elements.playbackButton.setAttribute('aria-label', playbackRequested ? 'Pause playback' : 'Play audio');
  elements.audioStatus.hidden = true;

  if (!isSbacBook) {
    if (status.format === 'CSA') {
      elements.audioStatus.textContent = status.complete
        ? 'Playback unavailable'
        : 'Reconstructing audio…';
      elements.audioStatus.hidden = false;
    }
    return;
  }

  const missingPages = Array.isArray(status.missingPages) ? status.missingPages : [];
  const firstMissing = missingPages.reduce(
    (first, page) => Number.isInteger(page) && (first === null || page < first) ? page : first,
    null,
  );
  if (dacWaitingForMore && !status.complete) {
    elements.audioStatus.textContent = Number.isInteger(firstMissing)
      ? `Waiting for page ${firstMissing + 1}`
      : 'Waiting for the next page';
    elements.audioStatus.hidden = false;
  } else if (dacDecodeInProgress) {
    elements.audioStatus.textContent = 'Preparing audio…';
    elements.audioStatus.hidden = false;
  } else if (dacFinished) {
    elements.audioStatus.textContent = 'Playback finished';
    elements.audioStatus.hidden = false;
  }
}

function formatTimelineTime(value) {
  const seconds = Math.max(0, Math.floor(value || 0));
  const minutes = Math.floor(seconds / 60);
  const remainder = String(seconds % 60).padStart(2, '0');
  if (minutes >= 60) {
    return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}:${remainder}`;
  }
  return `${minutes}:${remainder}`;
}

function animateTimelinePlayback() {
  timelineAnimationFrame = 0;
  updateTimelinePlayback(decoder.status);
}

function updateTimelinePlayback(status = decoder.status) {
  const durationMicros = uploadedDac?.header?.durationMicros ?? status.audioDurationMicros ?? 0;
  const durationSeconds = Number.isFinite(durationMicros) ? durationMicros / 1_000_000 : 0;
  const totalFrames = uploadedDac?.header?.frameCount ?? dacFrameTotal;
  const queuedSeconds = dacAudioContext
    ? Math.max(0, dacScheduledUntil - dacAudioContext.currentTime)
    : 0;
  let progress = durationSeconds > 0 && totalFrames > 0
    ? dacNextFrame / totalFrames - queuedSeconds / durationSeconds
    : 0;
  if (dacFinished) progress = 1;
  progress = Math.max(0, Math.min(1, progress));

  elements.timelinePlayhead.hidden = !(uploadedDac || status.audioAvailable) || durationSeconds <= 0 || totalFrames <= 0;
  elements.timelinePlayhead.style.left = `${progress * 100}%`;
  elements.timelineElapsed.textContent = formatTimelineTime(durationSeconds * progress);
  elements.timelineDuration.textContent = formatTimelineTime(durationSeconds);

  if (playbackRequested && getQueuedAudioSeconds() > 0.03) {
    if (!timelineAnimationFrame) {
      timelineAnimationFrame = requestAnimationFrame(animateTimelinePlayback);
    }
  } else if (timelineAnimationFrame) {
    cancelAnimationFrame(timelineAnimationFrame);
    timelineAnimationFrame = 0;
  }
}

function getPageBoundaryData(status = decoder.status) {
  if (!isSbacStatus(status) ||
      !Number.isSafeInteger(status.chunkCapacity) ||
      !Number.isInteger(status.contiguousPageCount) ||
      status.contiguousPageCount < 1) return undefined;

  const header = activeDacSource()?.getTokenFrames(0, 1)?.header;
  if (!header) return undefined;
  const bitsPerFrame = header.codebookCount * header.bitsPerToken;
  if (!Number.isFinite(bitsPerFrame) || bitsPerFrame <= 0) return undefined;

  return {
    header,
    pageLimit: Math.min(status.contiguousPageCount, status.pageCount),
    bitsPerFrame,
  };
}

function getPageBoundaryFrame(pageIndex, status, data) {
  const byteOffset = Math.max(0, pageIndex * status.chunkCapacity - data.header.headerLength);
  return Math.min(
    data.header.frameCount,
    Math.floor(byteOffset * 8 / data.bitsPerFrame),
  );
}

function findPageBoundary(status, data, currentFrame, direction) {
  let low = 0;
  let high = data.pageLimit;
  const before = (frameIndex) => direction < 0
    ? frameIndex < currentFrame - 0.5
    : frameIndex <= currentFrame + 0.5;

  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (before(getPageBoundaryFrame(middle, status, data))) low = middle + 1;
    else high = middle;
  }

  const pageIndex = direction > 0 ? low : low - 1;
  if (pageIndex < 0 || pageIndex >= data.pageLimit) return undefined;
  return {
    pageIndex,
    frameIndex: getPageBoundaryFrame(pageIndex, status, data),
  };
}

function getCurrentPlaybackFrame(header) {
  const queuedSeconds = dacAudioContext
    ? Math.max(0, dacScheduledUntil - dacAudioContext.currentTime)
    : 0;
  const queuedFrames = queuedSeconds * header.sampleRate / header.samplesPerFrame;
  return Math.max(0, Math.min(header.frameCount, dacNextFrame - queuedFrames));
}

function renderPageNavigation(liveStatus = decoder.status) {
  const status = uploadedDac?.navStatus ?? liveStatus;
  const data = getPageBoundaryData(status);
  if (!data) {
    elements.previousPageButton.disabled = true;
    elements.nextPageButton.disabled = true;
    elements.pageNavigationStatus.textContent = 'Scan consecutive pages to enable navigation.';
    return;
  }

  const currentFrame = getCurrentPlaybackFrame(data.header);
  const current = findPageBoundary(status, data, currentFrame, 0);
  const previous = findPageBoundary(status, data, currentFrame, -1);
  const next = findPageBoundary(status, data, currentFrame, 1);
  elements.previousPageButton.disabled = !previous;
  elements.nextPageButton.disabled = !next;
  elements.pageNavigationStatus.textContent =
    `Page ${(current?.pageIndex ?? 0) + 1} · ${status.contiguousPageCount} / ${status.pageCount} loaded`;
}

function seekToPageBoundary(direction) {
  const status = uploadedDac?.navStatus ?? decoder.status;
  const data = getPageBoundaryData(status);
  if (!data) return;

  const currentFrame = getCurrentPlaybackFrame(data.header);
  const target = findPageBoundary(status, data, currentFrame, direction);
  if (!target) return;

  const resumePlayback = playbackRequested;
  playbackRequested = false;
  clearTimeout(dacPumpTimer);
  for (const source of dacSources) {
    try {
      source.stop();
    } catch {}
  }
  dacSources.clear();
  // Keep in-flight decodes: their PCM is still stored, only playback of it is skipped.
  for (const pendingDecode of pendingDacDecodes.values()) pendingDecode.stale = true;
  dacNextFrame = target.frameIndex;
  dacScheduledUntil = dacAudioContext?.currentTime ?? 0;
  dacFinished = false;
  dacWaitingForMore = false;
  playbackRequested = resumePlayback;

  updateUploadedDacUi();
  updatePlaybackUi(decoder.status);
  if (resumePlayback) void continueDacPlayback();
}

function isPageDecoded(index, status) {
  const store = uploadedDac ? uploadedDac.pcmStore : livePcmStore;
  const data = getPageBoundaryData(status);
  if (!store || !data || index >= data.pageLimit) return false;
  const start = getPageBoundaryFrame(index, status, data);
  const end = index + 1 >= status.pageCount
    ? data.header.frameCount
    : getPageBoundaryFrame(index + 1, status, data);
  for (let frame = start; frame < end; frame += 1) {
    if (!store.have[frame]) return false;
  }
  return true;
}

function renderAudioTimeline(status) {
  const pageCount = Number.isInteger(status.pageCount) ? status.pageCount : null;
  const missingPages = Array.isArray(status.missingPages) ? status.missingPages : [];
  const missingPageSet = new Set(missingPages);
  elements.timelineSegments.replaceChildren();

  if (pageCount === null) {
    elements.nextPageValue.textContent = uploadedDac ? 'FILE' : '—';
    elements.timelineStatus.textContent = uploadedDac
      ? 'Audio loaded from the local SBAC file.'
      : 'Scan the first page to establish the audio timeline.';
  } else {
    const visiblePageCount = Math.min(pageCount, 256);
    for (let index = 0; index < visiblePageCount; index += 1) {
      const received = !missingPageSet.has(index);
      const segment = document.createElement('span');
      segment.className = `timeline-segment${received ? ' is-received' : ' is-missing'}`;
      const decoded = received && isPageDecoded(index, status);
      if (received) segment.style.background = decoded ? '#3F6B4D' : '#A9D3B0';
      segment.title = `Page ${index + 1}: ${decoded ? 'decoded' : received ? 'scanned' : 'missing'}`;
      segment.setAttribute('aria-hidden', 'true');
      elements.timelineSegments.append(segment);
    }

    const firstMissing = missingPages.reduce(
      (first, page) => Number.isInteger(page) && (first === null || page < first) ? page : first,
      null,
    );
    const receivedCount = Number.isFinite(status.completedPages)
      ? status.completedPages
      : pageCount - missingPageSet.size;
    elements.nextPageValue.textContent = firstMissing === null
      ? 'DONE'
      : String(firstMissing + 1).padStart(2, '0');
    elements.timelineStatus.textContent = `${receivedCount} / ${pageCount} pages`;
    if (pageCount > visiblePageCount) {
      elements.timelineStatus.textContent += ` · first ${visiblePageCount} shown`;
    }
  }

  updateTimelinePlayback(status);
}

function renderScanGrid(scanGrid) {
  if (!scanGrid) {
    elements.scanGridOverlay.hidden = true;
    elements.scanGridCells.replaceChildren();
    return;
  }

  const { sourceSymbols, repairSymbols } = scanGrid;
  const symbolCount = sourceSymbols + repairSymbols;
  if (!Number.isSafeInteger(symbolCount) || symbolCount < 1 ||
      !Array.isArray(scanGrid.receivedSymbolIds)) return;

  if (Number.isInteger(scanGrid.pageIndex)) {
    const square = document.createElement('span');
    const cols = Math.ceil(Math.sqrt(symbolCount));
    const rowCount = Math.ceil(symbolCount / cols);
    square.style.cssText = `display:grid;place-items:center;width:${cols * 11 - 3}px;height:${rowCount * 11 - 3}px;background:#A9D3B0;border-radius:2px;color:#1F3D2B`;
    square.innerHTML = '<svg viewBox="0 0 24 24" width="60%" height="60%" fill="none" stroke="currentColor" stroke-width="2.5" aria-hidden="true"><path d="M4 12.5l5 5L20 6.5"/></svg>';
    const label = document.createElement('span');
    label.textContent = 'Page scanned, continue';
    label.style.cssText = 'color:#e4e9ef;font-size:9px';
    elements.scanGridCells.style.gridTemplateColumns = 'auto';
    elements.scanGridCells.replaceChildren(square, label);
    elements.scanGridCells.setAttribute('aria-label', 'Page scanned, continue');
    elements.scanGridPage.textContent = `PAGE ${String(scanGrid.pageIndex + 1).padStart(2, '0')}`;
    elements.scanGridCount.textContent = '';
    elements.scanGridOverlay.hidden = false;
    return;
  }

  // Reproduce the encoder's row-major interleaving of repair symbols.
  const repairPositions = new Set(
    Array.from(
      { length: repairSymbols },
      (_, index) => Math.floor(((index + 1) * symbolCount) / (repairSymbols + 1)),
    ),
  );
  const received = new Set(scanGrid.receivedSymbolIds);
  const cells = document.createDocumentFragment();
  let sourceIndex = 0;
  let repairIndex = 0;
  let scannedCount = 0;

  for (let position = 0; position < symbolCount; position += 1) {
    const symbolId = repairPositions.has(position)
      ? sourceSymbols + repairIndex++
      : sourceIndex++;
    const scanned = received.has(symbolId);
    if (scanned) scannedCount += 1;
    const cell = document.createElement('span');
    cell.className = `scan-grid-cell${scanned ? ' is-scanned' : ''}`;
    cell.setAttribute('aria-hidden', 'true');
    if (scanned) cell.style.background = '#22c55e';
    if (scanGrid.currentSymbolIds?.includes(symbolId)) cell.style.outline = '2px solid #1e3a8a';
    cells.append(cell);
  }

  const columns = Math.ceil(Math.sqrt(symbolCount));
  elements.scanGridCells.style.gridTemplateColumns = `repeat(${columns}, 8px)`;
  elements.scanGridCells.replaceChildren(cells);
  elements.scanGridCells.setAttribute(
    'aria-label',
    `${scannedCount} of ${symbolCount} QR codes scanned`,
  );
  elements.scanGridPage.textContent = Number.isInteger(scanGrid.pageIndex)
    ? `PAGE ${String(scanGrid.pageIndex + 1).padStart(2, '0')}`
    : 'PAGE · SCANNING';
  elements.scanGridCount.textContent = `${scannedCount}/${symbolCount}`;
  elements.scanGridOverlay.hidden = false;
}

function renderStatus() {
  const status = decoder.status;
  renderScanGrid(decoder.scanGrid);
  recordCompletedSong(status);
  renderAudioTimeline(status);
  const firstDacRange = activeDacSource()?.getTokenFrames(0, 1);
  const activeProfileId = firstDacRange
    ? resolveSbacDacProfile(firstDacRange.header).id
    : null;
  dacPrepared = activeProfileId !== null &&
    activeProfileId === dacPreparedProfileId &&
    dacPreparedDecoderVariant === elements.dacDecoderModel.value;
  elements.pageCount.textContent = status.pageCount === null
    ? '0 / ?'
    : `${status.completedPages} / ${status.pageCount}`;
  elements.activeCount.textContent = String(status.activeSessions.length);
  elements.fragmentCount.textContent = String(status.fragmentsReceived);
  elements.qrCount.textContent = String(decodedQrCount);
  elements.errorCount.textContent = `${status.duplicatesIgnored + status.redundantFragments} / ${status.invalidFrames}`;

  if (status.pageCount === null) {
    elements.pageList.innerHTML = '<span class="muted">Page details will appear after the first page is validated.</span>';
    elements.statusTitle.textContent = status.activeSessions.length
      ? 'Collecting fragments for a CSA page'
      : 'Waiting for Soundbook pages';
    elements.statusDetail.textContent = status.activeSessions.length
      ? 'The CSA page identity is confirmed only when its PCT1 page code reconstructs.'
      : 'Scan PCT1 frames containing CSA pages to reconstruct audio.';
    if (lastScanError) elements.statusDetail.textContent += ` Last scan issue: ${lastScanError}`;
  } else {
    elements.pageList.replaceChildren();
    const visiblePageCount = Math.min(status.pageCount, 256);
    const missingPageSet = new Set(status.missingPages);
    for (let index = 0; index < visiblePageCount; index += 1) {
      const page = document.createElement('span');
      const missing = missingPageSet.has(index);
      page.className = `page-pill${missing ? '' : ' complete'}`;
      page.textContent = `Page ${index + 1}: ${missing ? 'missing' : 'complete'}`;
      elements.pageList.append(page);
    }
    if (status.pageCount > visiblePageCount) {
      const remainder = document.createElement('span');
      remainder.className = 'muted';
      remainder.textContent = `${status.pageCount - visiblePageCount} additional pages; see missing-page count above.`;
      elements.pageList.append(remainder);
    }

    if (status.complete) {
      const description = status.codec === 'sbac-container'
        ? 'verified SBAC v1 container'
        : `verified CSA media profile ${status.codecId}`;
      elements.statusTitle.textContent = 'All CSA chunks reconstructed and verified';
      elements.statusDetail.textContent = `Book ${status.bookId} · ${status.audioBytes.toLocaleString()} ${description} · ` +
        `${(status.audioDurationMicros / 1_000_000).toFixed(1)} seconds. All chunks are verified.`;
    } else {
      elements.statusTitle.textContent = 'Receiving CSA media chunks';
      elements.statusDetail.textContent =
        `${status.completedPages} of ${status.pageCount} chunks complete. ` +
        `${status.missingPages.length} chunk(s) remain.` +
        (lastScanError ? ` Last scan issue: ${lastScanError}` : '');
    }
  }

  elements.sessionProgress.replaceChildren();
  if (status.activeSessions.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'muted';
    empty.textContent = 'No active sessions';
    elements.sessionProgress.append(empty);
  } else {
    status.activeSessions.forEach((session, index) => {
      const line = document.createElement('div');
      line.className = 'session-line';
      const label = document.createElement('span');
      label.textContent = `Session ${index + 1} · ${session.fragmentsReceived} fragments`;
      const progress = document.createElement('progress');
      progress.max = 1;
      progress.value = session.progress;
      const percent = document.createElement('span');
      percent.textContent = `${Math.round(session.progress * 100)}%`;
      line.append(label, progress, percent);
      elements.sessionProgress.append(line);
    });
  }

  elements.downloadButton.hidden = !status.complete;
  elements.downloadButton.disabled = !status.complete;
  if (status.complete) {
    elements.downloadButton.textContent = status.codec === 'sbac-container'
      ? 'Download complete SBAC container'
      : 'Download complete CSA media object';
  }
  const isDacBook = isSbacStatus(status);
  elements.dacPrepareButton.hidden = !isDacBook && !uploadedDac;
  if (isDacBook || uploadedDac) {
    elements.dacPrepareButton.disabled = dacPrepared || dacPreparing;
    elements.dacPrepareButton.textContent = dacPrepared
      ? 'DAC models ready'
      : dacPreparing
        ? 'Preparing DAC models'
        : 'Prepare DAC decoder';
  }
  updateUploadedDacUi();
  elements.scanNextSongButton.hidden = !(status.complete && isSbacStatus(status));
  updatePlaybackUi(status);
  maybeAutoStartAfterPageCount(status);
}

async function loadSbdacFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const container = parseSbacContainer(bytes);
  validateSbacV1Profile(container);
  const tokens = unpackSoundbookDacTokens(container.payload, container);
  const profile = resolveSbacDacProfile(container);

  stopCamera();
  elements.resetButton.click();
  dacPrepared = dacPreparedProfileId === profile.id &&
    dacPreparedDecoderVariant === elements.dacDecoderModel.value;
  uploadedDac = { header: container, tokens, fileName: file.name };
  elements.sbacFileInput.value = '';
  elements.dacPrepareButton.hidden = false;
  elements.dacPrepareButton.disabled = dacPrepared;
  elements.dacPrepareButton.textContent = dacPrepared
    ? 'DAC models ready'
    : 'Prepare DAC decoder';
  renderStatus();
}

async function startCamera() {
  if (uploadedDac) elements.resetButton.click();
  const camera = await requestCameraStream(selectedCameraId);
  mediaStream = camera.stream;
  elements.video.srcObject = mediaStream;
  await elements.video.play();
  elements.videoPlaceholder.hidden = true;
  elements.startButton.disabled = true;
  elements.stopButton.disabled = false;
  elements.cameraSelect.disabled = true;
  setCameraState('Scanning', true);
  const actualWidth = camera.resolution.width || elements.video.videoWidth;
  const actualHeight = camera.resolution.height || elements.video.videoHeight;
  const maximum = camera.resolution.maxWidth && camera.resolution.maxHeight
    ? ` (max ${camera.resolution.maxWidth}×${camera.resolution.maxHeight})`
    : '';
  elements.cameraResolution.textContent =
    `Scanning at ${actualWidth}×${actualHeight}${maximum}${camera.resolution.warning ? ` — ${camera.resolution.warning}` : ''}`;
  selectedCameraId = await populateCameraSelect(elements.cameraSelect, selectedCameraId);
  elements.cameraSelect.disabled = true;
  lastFrameAt = 0;
  animationFrameId = requestAnimationFrame(scanLoop);
}

function stopCamera() {
  if (animationFrameId) cancelAnimationFrame(animationFrameId);
  animationFrameId = 0;
  if (mediaStream) {
    mediaStream.getTracks().forEach((track) => track.stop());
    mediaStream = undefined;
  }
  elements.video.pause();
  elements.video.srcObject = null;
  elements.videoPlaceholder.hidden = false;
  elements.startButton.disabled = false;
  elements.stopButton.disabled = true;
  elements.cameraSelect.disabled = false;
  setCameraState('Ready');
}

async function submitFrame() {
  if (workerBusy || !mediaStream ||
      elements.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
  const sourceWidth = elements.video.videoWidth;
  if (!sourceWidth || !elements.video.videoHeight) return;

  workerBusy = true;
  qrReadbackInProgress = true;
  const captureStartedAt = performance.now();
  qrTaskStartedAt = captureStartedAt;
  let bitmap;
  try {
    // Resize natively before transfer: a full 4K frame copied into the worker is very slow on phones.
    const scanWidth = Math.min(DEFAULT_SCAN_WIDTH, sourceWidth);
    const resizeOptions = scanWidth < sourceWidth
      ? {
        resizeWidth: scanWidth,
        resizeHeight: Math.round(elements.video.videoHeight * scanWidth / sourceWidth),
        resizeQuality: 'high',
      }
      : undefined;
    bitmap = await createImageBitmap(elements.video, resizeOptions);
    const captureDurationMs = performance.now() - captureStartedAt;
    if (!mediaStream) {
      bitmap.close();
      qrReadbackInProgress = false;
      workerBusy = false;
      recordQrTaskDuration();
      if (playbackRequested) void continueDacPlayback();
      return;
    }

    frameId += 1;
    frameSubmittedAt = performance.now();
    qrWorker.postMessage({
      type: 'scan-frame',
      frameId,
      bitmap,
      sourceWidth,
      captureDurationMs,
    }, [bitmap]);
  } catch (error) {
    bitmap?.close();
    qrReadbackInProgress = false;
    workerBusy = false;
    recordQrTaskDuration();
    elements.scanDiagnostics.textContent = `Frame capture failed: ${error.message}`;
    if (playbackRequested) void continueDacPlayback();
  }
}

function scanLoop(timestamp) {
  if (!mediaStream) return;
  const scanDue = playbackRequested
    ? shouldScanBeforeNextDacDecode()
    : timestamp - lastFrameAt >= FRAME_INTERVAL_MS;
  if (!decoder.complete && !workerBusy && !processingQrBatch && scanDue) {
    lastFrameAt = timestamp;
    submitFrame();
  }
  animationFrameId = requestAnimationFrame(scanLoop);
}

const MAX_SCAN_HISTORY_ENTRIES = 10;

function renderScanHistory(message, outcomes, durationMs, errorMessage = '') {
  const texts = Array.isArray(message.texts) ? message.texts : [];
  const qrCount = Number.isFinite(message.totalSymbols) ? message.totalSymbols : texts.length;
  const pct1Count = texts.filter((text) => typeof text === 'string' && text.startsWith('PCT1:')).length;
  const pct1Outcomes = outcomes.filter((outcome) => outcome.isPct1Frame);
  const newPages = pct1Outcomes.filter((outcome) => outcome.kind === 'page-complete').length;
  const completedBooks = pct1Outcomes.filter((outcome) => outcome.kind === 'book-complete').length;
  const duplicates = pct1Outcomes.filter((outcome) =>
    ['duplicate', 'duplicate-page', 'redundant'].includes(outcome.kind)).length;
  const invalid = pct1Outcomes.filter((outcome) => outcome.kind === 'invalid').length;
  const fragments = pct1Outcomes.filter((outcome) => outcome.kind === 'fragment').length;

  const results = [];
  if (completedBooks > 0) {
    results.push('Song vollständig rekonstruiert');
  } else if (newPages > 0) {
    results.push(`${newPages} ${newPages === 1 ? 'neue Seite' : 'neue Seiten'} rekonstruiert`);
  }
  if (duplicates > 0) results.push(`${duplicates} Duplikat${duplicates === 1 ? '' : 'e'}`);
  if (invalid > 0) results.push(`${invalid} ungültige PCT1-Frame${invalid === 1 ? '' : 's'}`);
  if (fragments > 0) results.push(`${fragments} Fragment${fragments === 1 ? '' : 'e'} angenommen`);
  if (errorMessage) results.push(`Scanfehler: ${errorMessage}`);
  if (results.length === 0) {
    results.push(qrCount === 0
      ? 'Kein QR-Code erkannt'
      : pct1Count === 0
        ? 'Kein PCT1-Frame erkannt'
        : 'Keine neue Seite rekonstruiert');
  }

  const item = document.createElement('li');
  item.className = 'scan-history-item';
  if (errorMessage || invalid > 0) item.dataset.result = 'warning';
  else if (newPages > 0 || completedBooks > 0) item.dataset.result = 'success';
  else if (duplicates > 0) item.dataset.result = 'duplicate';

  const meta = document.createElement('div');
  meta.className = 'scan-history-meta';
  const timestamp = new Date();
  const time = document.createElement('time');
  time.dateTime = timestamp.toISOString();
  time.textContent = timestamp.toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  const stats = document.createElement('span');
  stats.className = 'scan-history-stats';
  stats.textContent = `QR ${qrCount} · PCT1 ${pct1Count} · ${Math.round(durationMs)} ms`;
  meta.append(time, stats);

  const result = document.createElement('span');
  result.className = 'scan-history-result';
  result.textContent = results.join(' · ');
  item.append(meta, result);

  elements.scanHistoryList.querySelector('.scan-history-empty')?.remove();
  elements.scanHistoryList.prepend(item);
  while (elements.scanHistoryList.children.length > MAX_SCAN_HISTORY_ENTRIES) {
    elements.scanHistoryList.lastElementChild.remove();
  }
}

async function handleQrTexts(texts) {
  const outcomes = [];
  decoder.beginBatch();
  for (const text of texts) {
    decodedQrCount += 1;
    const isPct1Frame = typeof text === 'string' && text.startsWith('PCT1:');
    const result = await decoder.add(text);
    outcomes.push({ kind: result.kind, isPct1Frame, message: result.message });
    if (result.kind === 'invalid') {
      lastScanError = result.message;
    } else if (result.kind === 'page-complete') {
      lastScanError = '';
      elements.statusTitle.textContent = `Page ${result.pageIndex + 1} reconstructed`;
    } else if (result.kind === 'book-complete') {
      lastScanError = '';
      elements.statusTitle.textContent = 'All CSA chunks reconstructed and verified';
    }
  }
  renderStatus();
  if (playbackRequested && isSbacStatus(decoder.status)) {
    void continueDacPlayback();
  }
  return outcomes;
}

qrWorker.addEventListener('message', (event) => {
  qrReadbackInProgress = false;
  workerBusy = false;
  if (event.data?.type === 'scan-result') {
    const message = event.data;
    const roundTripMs = performance.now() - frameSubmittedAt;
    const workerDurationMs = message.workerDurationMs ?? 0;
    const workerHandoffMs = roundTripMs - workerDurationMs;
    const pctCount = (message.texts || []).filter((text) => text.startsWith('PCT1:')).length;
    elements.scanDiagnostics.textContent =
      `Scan ${message.scanWidth}×${message.scanHeight} px · ` +
      `capture ${Math.round(message.captureDurationMs)} ms · ` +
      `prep ${Math.round(message.prepDurationMs)} ms (draw ${Math.round(message.drawDurationMs ?? 0)} / read ${Math.round(message.readDurationMs ?? 0)}) · ` +
      `ZXing ${Math.round(message.scanDurationMs)} ms · ` +
      `QR worker ${Math.round(workerDurationMs)} ms · handoff ${Math.round(workerHandoffMs)} ms · ` +
      `${message.totalSymbols} QR found / ${(message.texts || []).length} decoded / ${pctCount} PCT1 · ` +
      `${Math.round(roundTripMs)} ms total`;
    processingQrBatch = true;
    const qrBatchStartedAt = performance.now();
    let scanOutcomes = [];
    void handleQrTexts(message.texts || []).then((outcomes) => {
      scanOutcomes = outcomes;
    }).catch((error) => {
      elements.statusTitle.textContent = 'Soundbook processing failed';
      elements.statusDetail.textContent = error.message;
    }).finally(() => {
      processingQrBatch = false;
      const qrBatchMs = performance.now() - qrBatchStartedAt;
      renderScanHistory(
        message,
        scanOutcomes,
        (message.captureDurationMs ?? 0) + roundTripMs + qrBatchMs,
      );
      elements.scanDiagnostics.textContent += ` · main QR batch ${Math.round(qrBatchMs)} ms`;
      recordQrTaskDuration();
      if (playbackRequested) void continueDacPlayback();
    });
  } else if (event.data?.type === 'scan-error') {
    recordQrTaskDuration();
    renderScanHistory(
      { totalSymbols: 0, texts: [] },
      [],
      performance.now() - frameSubmittedAt,
      event.data.message,
    );
    elements.scanDiagnostics.textContent = `Scan failed: ${event.data.message}`;
    elements.statusDetail.textContent = `QR recognition: ${event.data.message}`;
    window.dispatchEvent(new Event('soundbook-debug-error'));
    if (playbackRequested) void continueDacPlayback();
  }
});

qrWorker.addEventListener('error', (event) => {
  qrReadbackInProgress = false;
  workerBusy = false;
  recordQrTaskDuration();
  elements.statusTitle.textContent = 'QR scanner worker failed';
  elements.statusDetail.textContent = event.message;
  if (playbackRequested) void continueDacPlayback();
});

function ensureAudioContext() {
  if (dacAudioContext) return dacAudioContext;
  try {
    if (navigator.audioSession) navigator.audioSession.type = 'playback';
  } catch {}
  const context = new AudioContext();
  dacAudioContext = context;
  context.addEventListener('statechange', () => {
    console.info(`[Soundbook] AudioContext: ${context.state}`);
    if (context.state === 'running' && playbackRequested) {
      void continueDacPlayback();
    }
  });
  return context;
}

// Unlock audio during genuine user interaction, before playback is requested.
function unlockAudio(event) {
  if (event.target?.closest?.('#playbackButton, #uploadedPlaybackButton')) return;
  if (!playbackRequested && dacSources.size > 0) return;
  try {
    const context = ensureAudioContext();
    if (context.state !== 'running') void context.resume().catch((error) => {
      console.warn('[Soundbook] Audio unlock failed:', error);
    });
  } catch (error) {
    console.warn('[Soundbook] Audio context creation failed:', error);
  }
}

document.addEventListener('touchend', unlockAudio, true);
document.addEventListener('click', unlockAudio, true);

const dacSources = new Set();

async function pumpDacPlayback() {
  if (!playbackRequested || !dacPrepared || dacPumpStarting ||
      !activeDacSource()) return;
  dacPumpStarting = true;
  let context;
  try {
    context = ensureAudioContext();
  } catch (error) {
    dacPumpStarting = false;
    playbackRequested = false;
    elements.dacStatus.textContent = `Audio output could not start: ${error.message}`;
    updatePlaybackUi(decoder.status);
    return;
  }

  if (context.state !== 'running') {
    // Call resume synchronously in the current user gesture; never await it here.
    dacPumpStarting = false;
    elements.dacStatus.textContent = 'Enabling audio output…';
    let resumePromise;
    try {
      resumePromise = context.resume();
    } catch (error) {
      playbackRequested = false;
      elements.dacStatus.textContent = `Audio output could not start: ${error.message}`;
      updatePlaybackUi(decoder.status);
      return;
    }
    void resumePromise.catch((error) => {
      console.warn('[Soundbook] Audio resume failed:', error);
      if (!playbackRequested) return;
      playbackRequested = false;
      elements.dacStatus.textContent = `Audio output could not start: ${error.message}`;
      updatePlaybackUi(decoder.status);
    });
    return;
  }

  dacPumpStarting = false;
  const source = activeDacSource();
  if (!playbackRequested || !source) return;

  // Frames that were decoded before (earlier playback, a seek back, a song switch) are played
  // straight from the PCM store without running the decoder again.
  const cachedStore = uploadedDac ? uploadedDac.pcmStore : livePcmStore;
  if (cachedStore && dacNextFrame < cachedStore.have.length && cachedStore.have[dacNextFrame]) {
    const limit = Math.min(cachedStore.have.length, dacNextFrame + DAC_CORE_FRAMES);
    let end = dacNextFrame;
    while (end < limit && cachedStore.have[end]) end += 1;
    const spf = cachedStore.samplesPerFrame;
    dacFrameTotal = cachedStore.have.length;
    dacWaitingForMore = false;
    scheduleChunk(
      cachedStore.samples.subarray(dacNextFrame * spf, end * spf),
      cachedStore.sampleRate,
      end - dacNextFrame,
    );
    decodeAhead();
    return;
  }

  decodeAhead();
  dacWaitingForMore = !source.complete && !dacDecodeInProgress;
  updatePlaybackUi(decoder.status);
  return;

  let headerRange;
  let range;
  let profile;
  let leftContext = 0;
  try {
    headerRange = source.getTokenFrames(0, 1);
    if (headerRange) {
      profile = resolveSbacDacProfile(headerRange.header);
      leftContext = Math.min(profile.contextFrames, dacNextFrame);
      const rangeStart = dacNextFrame - leftContext;
      range = source.getTokenFrames(
        rangeStart,
        leftContext + profile.coreFrames + profile.contextFrames,
      );
    }
  } catch (error) {
    playbackRequested = false;
    elements.dacStatus.textContent = `DAC frame data is invalid: ${error.message}`;
    updatePlaybackUi(decoder.status);
    return;
  }
  if (!range) {
    dacWaitingForMore = !source.complete;
    if (source.complete && dacFrameTotal > 0 && dacNextFrame >= dacFrameTotal &&
        dacSources.size === 0) {
      playbackRequested = false;
      dacFinished = true;
    }
    updateUploadedDacUi();
    updatePlaybackUi(decoder.status);
    return;
  }

  dacFrameTotal = range.header.frameCount;
  if (dacNextFrame >= dacFrameTotal) {
    if (source.complete && dacSources.size === 0) {
      playbackRequested = false;
      dacFinished = true;
    }
    dacWaitingForMore = false;
    updateUploadedDacUi();
    updatePlaybackUi(decoder.status);
    return;
  }

  const availableCoreFrames = range.frameCount - leftContext;
  // A decode costs a full fixed-size window (webgpuWindowFrames) however few frames it covers, so
  // decoding a partial chunk every time a page arrives collapses throughput. Unless the book is
  // complete, wait until a whole chunk plus its right-hand context is available.
  const fullChunkFrames = profile.coreFrames + profile.contextFrames;
  if (availableCoreFrames < 1 ||
      (!source.complete && availableCoreFrames < fullChunkFrames)) {
    dacWaitingForMore = !source.complete;
    updatePlaybackUi(decoder.status);
    return;
  }
  const coreFrames = Math.min(profile.coreFrames, availableCoreFrames);
  const windowFrameCount = profile.contextFrames + coreFrames + profile.contextFrames;
  const windowTokens = new Uint16Array(windowFrameCount * profile.codebookCount);
  const leftPadding = profile.contextFrames - leftContext;
  windowTokens.set(range.tokens, leftPadding * profile.codebookCount);

  dacDecodeInProgress = true;
  dacWaitingForMore = false;
  const requestId = ++dacRequestId;
  pendingDacDecodes.set(requestId, {
    coreFrames,
    contextFrames: profile.contextFrames,
    samplesPerFrame: profile.samplesPerFrame,
    sampleRate: profile.sampleRate,
    profileId: profile.id,
    direct: source.direct,
    startFrame: dacNextFrame,
    totalSamples: Math.round(range.header.durationMicros * profile.sampleRate / 1_000_000),
    store: activePcmStore(range.header, profile),
    submittedAt: performance.now(),
  });
  dacWorker.postMessage({
    type: 'decode',
    requestId,
    profileId: profile.id,
    codes: windowTokens,
    frameCount: windowFrameCount,
    coreFrames,
  }, [windowTokens.buffer]);
  updateUploadedDacUi();
  updatePlaybackUi(decoder.status);
}

dacWorker.addEventListener('message', (event) => {
  if (event.data?.type === 'prepared') {
    dacPreparing = false;
    dacPrepared = true;
    dacPreparedProfileId = event.data.profileId;
    dacPreparedDecoderVariant = event.data.decoderVariant ?? 'auto';
    if (event.data.profileId === SOUNDBOOK_DAC_16K_PROFILE_ID) {
      try {
        localStorage.setItem('soundbook-dac-16k-last-successful-variant', event.data.decoderVariant ?? 'auto');
      } catch {}
    }
    if (event.data.decoderBackend === 'wasm' || event.data.decoderBackend === 'wasm-fp16') {
      showCpuFallbackBanner(event.data.fallbackReason ?? 'decoder unavailable');
    } else {
      hideCpuFallbackBanner();
    }
    elements.dacDecoderModel.disabled = false;
    elements.dacPrepareButton.disabled = true;
    elements.dacPrepareButton.textContent = 'DAC models ready';
    const quantizerLabel = `${(event.data.quantizerBackend ?? 'wasm').toUpperCase()} quantizer`;
    const decoderLabel = event.data.decoderBackend === 'wasm' || event.data.decoderBackend === 'wasm-fp16'
      ? `DAC ${event.data.decoderBackend === 'wasm-fp16' ? 'FP16 mixed' : 'FP32'} model via ${event.data.wasmThreads ?? 1}-thread WASM`
      : `${event.data.decoderBackend.toUpperCase()} decoder`;
    const wasmThreadWarning = (event.data.wasmThreads ?? 1) < 2
      ? ' Threaded WASM is unavailable because this page is not cross-origin isolated; COOP/COEP headers are required.'
      : '';
    const decoderWarning = event.data.decoderBackend === 'wasm' || event.data.decoderBackend === 'wasm-fp16'
      ? ` GPU unavailable: ${event.data.fallbackReason ?? 'decoder unavailable'}.${wasmThreadWarning}`
      : (event.data.fallbackReason ? ` ${event.data.fallbackReason}` : '');
    finishDacPreparationProgress(
      'DAC decoder ready',
      `${quantizerLabel} + ${decoderLabel}. Model sessions were created and warmed up successfully.` +
      (event.data.timings?.length
        ? ` Timings: ${event.data.timings.map((t) => `${t.label} ${(t.ms / 1000).toFixed(1)} s`).join('; ')}.`
        : ''),
    );
    elements.dacStatus.textContent =
      `Pinned DAC ${event.data.manifest.release} ${event.data.manifest.modelType} ready: ${quantizerLabel} + ${decoderLabel}.` +
      (event.data.quantizerFallbackReason
        ? ` Quantizer fallback: ${event.data.quantizerFallbackReason}`
        : '') +
      decoderWarning;
    updateUploadedDacUi();
    updatePlaybackUi(decoder.status);
    maybeAutoStartAfterPageCount(decoder.status);
    if (playbackRequested) void continueDacPlayback();
  } else if (event.data?.type === 'prepare-stage') {
    setDacPreparationProgress(
      event.data.label,
      event.data.detail || 'This operation does not expose percentage progress. Elapsed time is shown above.',
    );
    elements.dacStatus.textContent = `${event.data.label}. ${event.data.detail || ''}`;
  } else if (event.data?.type === 'model-progress') {
    const loadedMiB = (event.data.loaded / 1_048_576).toFixed(1);
    const progressPercent = event.data.total > 0
      ? Math.floor(event.data.loaded * 100 / event.data.total)
      : null;
    const progress = event.data.total > 0
      ? `${progressPercent}% (${loadedMiB} / ${(event.data.total / 1_048_576).toFixed(1)} MiB)`
      : `${loadedMiB} MiB`;
    setDacPreparationProgress(
      `Downloading ${event.data.name}`,
      progress,
      progressPercent,
    );
    elements.dacStatus.textContent = `Downloading ${event.data.name}: ${progress}.`;
  } else if (event.data?.type === 'gpu-heartbeat') {
    if (event.data.stopped) {
      gpuHeartbeat = { at: 0, elapsedMs: 0, maxStallMs: 0 };
    } else {
      gpuHeartbeat = {
        at: performance.now(),
        elapsedMs: event.data.elapsedMs,
        maxStallMs: event.data.maxStallMs,
      };
      elements.dacProgressHint.textContent =
        `GPU decoder: worker responsive (${Math.round(event.data.elapsedMs / 1000)} s in this step). ` +
        `Longest worker stall so far: ${(event.data.maxStallMs / 1000).toFixed(1)} s. ` +
        'No percentage is available from ONNX Runtime for this step.';
    }
  } else if (event.data?.type === 'decoder-initializing') {
    const label = `Initializing ${event.data.decoderModel} decoder on ${event.data.backend}`;
    setDacPreparationProgress(
      label,
      'Creating the ONNX Runtime session and preparing its execution graph. This step has no percentage indicator.',
    );
    elements.dacStatus.textContent = `${label}...`;
  } else if (event.data?.type === 'decoder-fallback') {
    setDacPreparationProgress(
      'WebGPU unavailable — switching to WASM',
      event.data.reason || 'The decoder is being moved to the CPU backend.',
    );
    const threads = event.data.wasmThreads ?? 1;
    showCpuFallbackBanner(event.data.reason);
    const threadWarning = threads < 2
      ? ' Multi-threading is unavailable because cross-origin isolation or SharedArrayBuffer is missing.'
      : '';
    elements.dacStatus.textContent =
      `GPU decoder unavailable. Using ${event.data.decoderModel ?? 'DAC FP32'} via ${threads}-thread WASM. Reason: ${event.data.reason}${threadWarning}`;
  } else if (event.data?.type === 'prepare-error') {
    dacPreparing = false;
    finishDacPreparationProgress('DAC preparation failed', event.data.message, true);
    dacPrepared = false;
    dacPreparedProfileId = null;
    dacPreparedDecoderVariant = null;
    elements.dacPrepareButton.disabled = false;
    elements.dacPrepareButton.textContent = 'Retry DAC preparation';
    elements.dacDecoderModel.disabled = false;
    elements.dacStatus.textContent = `DAC preparation failed: ${event.data.message}`;
    window.dispatchEvent(new Event('soundbook-debug-error'));
    updateUploadedDacUi();
    updatePlaybackUi(decoder.status);
  } else if (event.data?.type === 'decode-error') {
    const pending = pendingDacDecodes.get(event.data.requestId);
    pendingDacDecodes.delete(event.data.requestId);
    dacDecodeInProgress = false;
    if (!pending || pending.stale) {
      if (playbackRequested) void continueDacPlayback();
      return;
    }
    playbackRequested = false;
    clearTimeout(dacPumpTimer);
    dacWaitingForMore = false;
    elements.dacStatus.textContent = `DAC decode failed: ${event.data.message}`;
    window.dispatchEvent(new Event('soundbook-debug-error'));
    updateUploadedDacUi();
    updatePlaybackUi(decoder.status);
  } else if (event.data?.type === 'decoded') {
    const pending = pendingDacDecodes.get(event.data.requestId);
    const dacRoundTripMs = pending
      ? performance.now() - pending.submittedAt
      : 0;
    const dacOutsideWorkerMs = dacRoundTripMs - event.data.decodeMs;
    if (dacRoundTripMs > 0) {
      estimatedDacDecodeDurationMs = estimatedDacDecodeDurationMs * 0.5 + dacRoundTripMs * 0.5;
    }
    pendingDacDecodes.delete(event.data.requestId);
    dacDecodeInProgress = false;
    if (!pending) {
      if (playbackRequested) void continueDacPlayback();
      return;
    }
    storeDecodedPcm(pending, event.data);
    const seconds = pending.coreFrames * pending.samplesPerFrame / pending.sampleRate;
    elements.dacStatus.textContent = `DAC decoder: ${(seconds * 1000 / event.data.decodeMs).toFixed(2)}× real time (${pending.coreFrames} frames).`;
    renderAudioTimeline(uploadedDac?.navStatus ?? decoder.status);
    maybeAutoStartAfterPageCount(decoder.status);
    if (playbackRequested) void continueDacPlayback();
    else decodeAhead();
    return;
    if (pending.stale) {
      if (playbackRequested) void continueDacPlayback();
      return;
    }
    if (!playbackRequested || pending.direct !== Boolean(uploadedDac)) return;

    const pcm = event.data.pcm;
    const cropStart = pending.contextFrames * pending.samplesPerFrame;
    const coreSamples = Math.min(
      pending.coreFrames * pending.samplesPerFrame,
      pending.totalSamples - pending.startFrame * pending.samplesPerFrame,
    );
    if (coreSamples < 1) {
      playbackRequested = false;
      dacFinished = true;
      updateUploadedDacUi();
      updatePlaybackUi(decoder.status);
      return;
    }
    const cropEnd = cropStart + coreSamples;
    if (pcm.length < cropEnd) {
      elements.dacStatus.textContent = 'DAC decoder returned fewer samples than expected.';
      updatePlaybackUi(decoder.status);
      return;
    }
    const coreDurationSeconds = coreSamples / pending.sampleRate;
    const realtimeFactor = coreDurationSeconds / (event.data.decodeMs / 1000);
    const wasmThreadWarning = (event.data.wasmThreads ?? 1) < 2
      ? ' Threaded WASM is unavailable because this page is not cross-origin isolated; COOP/COEP headers are required.'
      : '';
    const decoderLabel = event.data.decoderBackend === 'wasm' || event.data.decoderBackend === 'wasm-fp16'
      ? `DAC ${event.data.decoderBackend === 'wasm-fp16' ? 'FP16 mixed' : 'FP32'} decoder via ${event.data.wasmThreads ?? 1}-thread WASM`
      : `${event.data.decoderBackend.toUpperCase()} decoder`;
    const decoderWarning = event.data.decoderBackend === 'wasm' || event.data.decoderBackend === 'wasm-fp16'
      ? ` GPU unavailable: ${event.data.decoderFallbackReason ?? 'decoder unavailable'}.${wasmThreadWarning}`
      : (event.data.decoderFallbackReason ? ` ${event.data.decoderFallbackReason}` : '');
    elements.dacStatus.textContent =
      `DAC ${(event.data.quantizerBackend ?? 'wasm').toUpperCase()} quantizer + ${decoderLabel}: ${realtimeFactor.toFixed(2)}× real time (${pending.coreFrames} frames). ` +
      `Tensor: ${event.data.tensorMs.toFixed(0)} ms; ` +
      `quantizer: ${event.data.quantizerMs.toFixed(0)} ms; ` +
      `decoder: ${event.data.decoderMs.toFixed(0)} ms ` +
      `(run ${event.data.decoderRunMs.toFixed(0)}, data ${event.data.decoderDataAccessMs.toFixed(0)}, ` +
      `validation ${event.data.decoderValidationMs.toFixed(0)}, fallback ${event.data.decoderFallbackMs.toFixed(0)} ms); ` +
      `PCM copy ${event.data.pcmCopyMs.toFixed(0)} ms; ` +
      `DAC round trip ${dacRoundTripMs.toFixed(0)} ms (outside worker ${dacOutsideWorkerMs.toFixed(0)} ms). ` +
      `Workload: CPU ${cpuPressureState}; QR interval ${(getPlaybackScanIntervalMs() / 1000).toFixed(1)} s.` + decoderWarning;

    scheduleChunk(pcm.subarray(cropStart, cropEnd), pending.sampleRate, pending.coreFrames);
  }
});

function decodeAhead() {
  const source = activeDacSource();
  if (!dacPrepared || dacDecodeInProgress || !source) return;
  const header = source.getTokenFrames(0, 1)?.header;
  if (!header) return;
  const profile = resolveSbacDacProfile(header);
  const store = activePcmStore(header, profile);
  let start = dacNextFrame;
  while (start < header.frameCount && store.have[start]) start += 1;
  if (start >= header.frameCount) return;
  const leftContext = Math.min(profile.contextFrames, start);
  const range = source.getTokenFrames(start - leftContext, leftContext + profile.coreFrames + profile.contextFrames);
  if (!range) return;
  const available = range.frameCount - leftContext;
  if (available < 1 || (!source.complete && available < profile.coreFrames + profile.contextFrames)) return;
  const coreFrames = Math.min(profile.coreFrames, available);
  const frameCount = coreFrames + 2 * profile.contextFrames;
  const codes = new Uint16Array(frameCount * profile.codebookCount);
  codes.set(range.tokens, (profile.contextFrames - leftContext) * profile.codebookCount);
  dacDecodeInProgress = true;
  dacWaitingForMore = false;
  dacFrameTotal = header.frameCount;
  const requestId = ++dacRequestId;
  pendingDacDecodes.set(requestId, {
    coreFrames,
    contextFrames: profile.contextFrames,
    samplesPerFrame: profile.samplesPerFrame,
    sampleRate: profile.sampleRate,
    startFrame: start,
    totalSamples: Math.round(range.header.durationMicros * profile.sampleRate / 1_000_000),
    store,
    submittedAt: performance.now(),
  });
  dacWorker.postMessage({ type: 'decode', requestId, profileId: profile.id, codes, frameCount, coreFrames }, [codes.buffer]);
}

function scheduleChunk(samples, sampleRate, coreFrames) {
  const buffer = dacAudioContext.createBuffer(1, samples.length, sampleRate);
  buffer.copyToChannel(samples, 0);
  const source = dacAudioContext.createBufferSource();
  source.buffer = buffer;
  source.connect(dacAudioContext.destination);
  const startAt = Math.max(dacAudioContext.currentTime + 0.04, dacScheduledUntil);
  dacScheduledUntil = startAt + buffer.duration;
  dacNextFrame += coreFrames;
  dacSources.add(source);
  source.addEventListener('ended', () => {
    dacSources.delete(source);
    if (activeDacSource()?.complete &&
        dacNextFrame >= dacFrameTotal &&
        dacSources.size === 0) {
      playbackRequested = false;
      dacFinished = true;
    }
    if (playbackRequested) void continueDacPlayback();
    updateUploadedDacUi();
    updatePlaybackUi(decoder.status);
  }, { once: true });
  source.start(startAt);

  if (dacScheduledUntil - dacAudioContext.currentTime < 4) {
    void continueDacPlayback();
  } else {
    clearTimeout(dacPumpTimer);
    dacPumpTimer = setTimeout(() => void continueDacPlayback(), 750);
  }
  updateUploadedDacUi();
  updatePlaybackUi(decoder.status);
}

function createPcmStore(header, profile) {
  return {
    sampleRate: profile.sampleRate,
    samplesPerFrame: profile.samplesPerFrame,
    have: new Uint8Array(header.frameCount),
    samples: new Float32Array(header.frameCount * profile.samplesPerFrame),
  };
}

function activePcmStore(header, profile) {
  if (uploadedDac) {
    uploadedDac.pcmStore ??= createPcmStore(header, profile);
    attachPcmStoreBookId(uploadedDac.pcmStore, uploadedDac.bookId);
    return uploadedDac.pcmStore;
  }

  livePcmStore ??= createPcmStore(header, profile);
  attachPcmStoreBookId(livePcmStore, decoder.status.bookId);
  return livePcmStore;
}

function persistPcmRange(store, startFrame, frameCount) {
  if (!store.bookId || dismissedCompletedSongIds.has(store.bookId) || frameCount < 1) return;

  const sampleOffset = startFrame * store.samplesPerFrame;
  const sampleEnd = Math.min(
    store.samples.length,
    sampleOffset + frameCount * store.samplesPerFrame,
  );
  if (sampleEnd <= sampleOffset) return;

  const samples = store.samples.slice(sampleOffset, sampleEnd);
  void putStoredPcmChunk({
    bookId: store.bookId,
    startFrame,
    frameCount: Math.ceil(samples.length / store.samplesPerFrame),
    sampleRate: store.sampleRate,
    samplesPerFrame: store.samplesPerFrame,
    samples,
  }).catch((error) => {
    console.warn('[Soundbook] Could not persist decoded audio:', error);
  });
}

function persistExistingPcm(store) {
  let frame = 0;
  while (frame < store.have.length) {
    if (!store.have[frame]) {
      frame += 1;
      continue;
    }

    const startFrame = frame;
    while (frame < store.have.length && store.have[frame] &&
           frame - startFrame < DAC_CORE_FRAMES) {
      frame += 1;
    }
    persistPcmRange(store, startFrame, frame - startFrame);
  }
}

function attachPcmStoreBookId(store, bookId) {
  if (!store || typeof bookId !== 'string' || !bookId || store.bookId === bookId) return;
  if (store.bookId) return;
  store.bookId = bookId;
  persistExistingPcm(store);
}

function restorePcmChunks(store, chunks) {
  for (const chunk of chunks) {
    if (chunk.sampleRate !== store.sampleRate ||
        chunk.samplesPerFrame !== store.samplesPerFrame ||
        !Number.isSafeInteger(chunk.startFrame) ||
        chunk.startFrame < 0 || chunk.startFrame >= store.have.length) {
      continue;
    }

    const samples = chunk.samples instanceof Float32Array
      ? chunk.samples
      : chunk.samples instanceof ArrayBuffer
        ? new Float32Array(chunk.samples)
        : null;
    if (!samples || samples.length === 0) continue;

    const sampleOffset = chunk.startFrame * store.samplesPerFrame;
    const sampleCount = Math.min(samples.length, store.samples.length - sampleOffset);
    if (sampleCount < 1) continue;

    store.samples.set(samples.subarray(0, sampleCount), sampleOffset);
    const frameCount = Math.min(
      store.have.length - chunk.startFrame,
      Math.ceil(sampleCount / store.samplesPerFrame),
      Number.isSafeInteger(chunk.frameCount) ? chunk.frameCount : store.have.length,
    );
    if (frameCount > 0) {
      store.have.fill(1, chunk.startFrame, chunk.startFrame + frameCount);
    }
  }
}

async function ensureSongPcmStore(entry) {
  if (entry.pcmStore) return;

  if (!entry.pcmRestorePromise) {
    entry.pcmRestorePromise = (async () => {
      const profile = resolveSbacDacProfile(entry.header);
      const store = createPcmStore(entry.header, profile);
      store.bookId = entry.bookId;

      try {
        const chunks = await getStoredPcmChunks(entry.bookId);
        chunks.sort((left, right) => left.startFrame - right.startFrame);
        restorePcmChunks(store, chunks);
      } catch (error) {
        console.warn('[Soundbook] Could not restore saved decoded audio:', error);
      }

      entry.pcmStore = store;
    })().finally(() => {
      entry.pcmRestorePromise = undefined;
    });
  }

  await entry.pcmRestorePromise;
}

function storeDecodedPcm(pending, data) {
  const store = pending.store;
  if (!store) return;
  const pcm = data.pcm;
  const spf = store.samplesPerFrame;
  const cropStart = pending.contextFrames * spf;
  const offset = pending.startFrame * spf;
  const coreSamples = Math.min(pending.coreFrames * spf, pending.totalSamples - offset);
  if (coreSamples < 1 || pcm.length < cropStart + coreSamples ||
      offset + coreSamples > store.samples.length) return;
  store.samples.set(pcm.subarray(cropStart, cropStart + coreSamples), offset);
  store.have.fill(
    1,
    pending.startFrame,
    Math.min(store.have.length, pending.startFrame + Math.ceil(coreSamples / spf)),
  );
  persistPcmRange(
    store,
    pending.startFrame,
    Math.min(store.have.length - pending.startFrame, Math.ceil(coreSamples / spf)),
  );
}

function archiveCompletedSong(status) {
  if (songLibrary.has(status.bookId)) return;
  const bytes = decoder.result;
  if (!bytes) return;
  try {
    const container = parseSbacContainer(bytes);
    validateSbacV1Profile(container);
    const tokens = unpackSoundbookDacTokens(container.payload, container);
    const profile = resolveSbacDacProfile(container);
    livePcmStore ??= createPcmStore(container, profile);
    attachPcmStoreBookId(livePcmStore, status.bookId);
    songLibrary.set(status.bookId, {
      bookId: status.bookId,
      header: container,
      tokens,
      fileName: status.bookId,
      pcmStore: livePcmStore,
      navStatus: {
        format: 'CSA',
        codec: 'sbac-container',
        chunkCapacity: status.chunkCapacity,
        contiguousPageCount: status.pageCount,
        pageCount: status.pageCount,
      },
    });

    void putStoredSong({
      bookId: status.bookId,
      bytes: new Uint8Array(bytes).slice(),
      completedAt: Date.now(),
      chunkCapacity: status.chunkCapacity,
      pageCount: status.pageCount,
    }).catch((error) => {
      console.warn('[Soundbook] Could not persist the completed song:', error);
    });
  } catch (error) {
    console.warn('[Soundbook] Could not archive the completed song:', error);
  }
}

async function restoreCompletedSongHistory() {
  if (navigator.storage?.persist) {
    void navigator.storage.persist().then((persistent) => {
      if (!persistent) {
        console.info('[Soundbook] Persistent browser storage was not granted; saved songs may be evicted.');
      }
    }).catch(() => {});
  }

  try {
    const records = await getStoredSongs();
    records.sort((left, right) => (left.completedAt ?? 0) - (right.completedAt ?? 0));

    for (const record of records) {
      if (typeof record.bookId !== 'string' || !record.bookId ||
          completedSongIds.has(record.bookId) ||
          !(record.bytes instanceof Uint8Array || record.bytes instanceof ArrayBuffer)) {
        continue;
      }

      try {
        const bytes = record.bytes instanceof Uint8Array
          ? record.bytes
          : new Uint8Array(record.bytes);
        const container = parseSbacContainer(bytes);
        validateSbacV1Profile(container);
        const tokens = unpackSoundbookDacTokens(container.payload, container);
        resolveSbacDacProfile(container);

        const pageCount = Number.isSafeInteger(record.pageCount) ? record.pageCount : 0;
        const chunkCapacity = Number.isSafeInteger(record.chunkCapacity)
          ? record.chunkCapacity
          : 0;

        completedSongIds.add(record.bookId);
        completedSongs.push(record.bookId);
        songLibrary.set(record.bookId, {
          bookId: record.bookId,
          header: container,
          tokens,
          fileName: record.bookId,
          navStatus: {
            format: 'CSA',
            codec: 'sbac-container',
            chunkCapacity,
            contiguousPageCount: pageCount,
            pageCount,
          },
        });
      } catch (error) {
        console.warn(`[Soundbook] Could not restore saved song ${record.bookId}:`, error);
        void deleteStoredSong(record.bookId).catch(() => {});
      }
    }

    renderCompletedSongHistory();
  } catch (error) {
    console.warn('[Soundbook] Could not restore completed song history:', error);
  }
}

function removeCompletedSong(bookId) {
  const entry = songLibrary.get(bookId);
  dismissedCompletedSongIds.add(bookId);

  if (entry && uploadedDac === entry) {
    playbackRequested = false;
    clearTimeout(dacPumpTimer);
    for (const source of dacSources) {
      try {
        source.stop();
      } catch {}
    }
    dacSources.clear();
    for (const pendingDecode of pendingDacDecodes.values()) pendingDecode.stale = true;
    uploadedDac = undefined;
    dacNextFrame = 0;
    dacFrameTotal = 0;
    dacFinished = false;
    dacWaitingForMore = false;
    dacScheduledUntil = dacAudioContext?.currentTime ?? 0;
    if (dacAudioContext?.state === 'running') void dacAudioContext.suspend();
  }

  completedSongIds.delete(bookId);
  const index = completedSongs.indexOf(bookId);
  if (index >= 0) completedSongs.splice(index, 1);
  songLibrary.delete(bookId);

  void deleteStoredSong(bookId).catch((error) => {
    console.warn('[Soundbook] Could not remove saved song:', error);
  });

  renderCompletedSongHistory();
  renderStatus();
}

async function selectSong(bookId) {
  const entry = songLibrary.get(bookId);
  if (!entry) return;
  if (uploadedDac === entry) {
    void toggleDacPlayback(true);
    return;
  }

  playbackRequested = false;
  clearTimeout(dacPumpTimer);
  for (const source of dacSources) {
    try {
      source.stop();
    } catch {}
  }
  dacSources.clear();
  for (const pendingDecode of pendingDacDecodes.values()) pendingDecode.stale = true;
  uploadedDac = entry;
  dacNextFrame = 0;
  dacFrameTotal = entry.header.frameCount;
  dacScheduledUntil = dacAudioContext?.currentTime ?? 0;
  dacFinished = false;
  dacWaitingForMore = false;

  renderCompletedSongHistory();
  updateUploadedDacUi();
  updatePlaybackUi(decoder.status);

  if (!entry.pcmStore) {
    elements.dacStatus.textContent = 'Restoring previously decoded audio…';
    await ensureSongPcmStore(entry);
  }
  if (uploadedDac !== entry) return;

  updateUploadedDacUi();
  updatePlaybackUi(decoder.status);
  void toggleDacPlayback(true);
}

function handleDacWorkerFailure(message) {
  dacPreparing = false;
  finishDacPreparationProgress('DAC worker failed', message, true);
  dacPrepared = false;
  dacPreparedProfileId = null;
  dacPreparedDecoderVariant = null;
  elements.dacPrepareButton.disabled = false;
  elements.dacPrepareButton.textContent = 'Retry DAC preparation';
  elements.dacDecoderModel.disabled = false;
  elements.dacStatus.textContent = `DAC decoder worker failed: ${message}`;
  window.dispatchEvent(new Event('soundbook-debug-error'));
  updateUploadedDacUi();
  updatePlaybackUi(decoder.status);
}

dacWorker.addEventListener('error', (event) => {
  handleDacWorkerFailure(event.message || 'Unknown worker error.');
});

dacWorker.addEventListener('messageerror', () => {
  handleDacWorkerFailure('Could not deserialize a worker message.');
});

async function toggleDacPlayback(expectedDirect) {
  const source = activeDacSource();
  if (!source || source.direct !== expectedDirect) return;

  if (playbackRequested) {
    playbackRequested = false;
    clearTimeout(dacPumpTimer);
    if (dacAudioContext?.state === 'running') await dacAudioContext.suspend();
  } else if (!dacPrepared) {
    elements.dacStatus.textContent =
      'Prepare the DAC decoder models before decoding this container.';
  } else if (!source.direct && !decoder.status.audioAvailable) {
    elements.dacStatus.textContent = 'Scan the first DAC page before starting playback.';
  } else {
    if (dacFinished) {
      dacNextFrame = 0;
      dacScheduledUntil = 0;
      dacFinished = false;
    }
    playbackRequested = true;
    void continueDacPlayback().catch((error) => {
      playbackRequested = false;
      elements.dacStatus.textContent = `DAC playback failed: ${error.message}`;
      updateUploadedDacUi();
      updatePlaybackUi(decoder.status);
    });
  }

  updateUploadedDacUi();
  updatePlaybackUi(decoder.status);
}

function maybeAutoStartAfterPageCount(status = decoder.status) {
  decodeAhead();
  const requiredPages = Number.isInteger(status.pageCount)
    ? Math.min(autoPlayAfterPages, status.pageCount)
    : autoPlayAfterPages;
  if (
    autoStartAfterPageThresholdTriggered ||
    playbackRequested ||
    uploadedDac ||
    !dacPrepared ||
    !isSbacStatus(status) ||
    !status.audioAvailable ||
    !Number.isInteger(status.completedPages) ||
    status.completedPages < requiredPages ||
    !activeDacSource()?.getTokenFrames(0, 1)
  ) return;

  const data = getPageBoundaryData(status);
  if (!data) return;
  const pageFrames = getPageBoundaryFrame(requiredPages, status, data);
  const target = Math.min(data.header.frameCount,
    Math.max(DAC_CORE_FRAMES, Math.floor(pageFrames / DAC_CORE_FRAMES) * DAC_CORE_FRAMES));
  for (let frame = 0; frame < target; frame += 1) {
    if (!livePcmStore?.have[frame]) return;
  }

  autoStartAfterPageThresholdTriggered = true;
  void toggleDacPlayback(false);
}

elements.autoPlayAfterPages.addEventListener('change', () => {
  const selected = Number(elements.autoPlayAfterPages.value);
  if (!Number.isInteger(selected) || selected < 1 || selected > 10) return;
  autoPlayAfterPages = selected;
  try {
    localStorage.setItem('soundbook-auto-play-after-decoded-pages', String(selected));
  } catch {}
  maybeAutoStartAfterPageCount(decoder.status);
});

elements.previousPageButton.addEventListener('click', () => seekToPageBoundary(-1));
elements.nextPageButton.addEventListener('click', () => seekToPageBoundary(1));
elements.scanNextSongButton.addEventListener('click', () => {
  if (decoder.status.complete && isSbacStatus(decoder.status)) resetCurrentSong();
});

elements.startButton.addEventListener('click', () => {
  elements.startButton.disabled = true;
  void startCamera().catch((error) => {
    stopCamera();
    setCameraState('Camera error');
    elements.statusTitle.textContent = 'Camera unavailable';
    elements.statusDetail.textContent = error.message;
  });
});
elements.stopButton.addEventListener('click', stopCamera);
elements.sbacFileInput.addEventListener('change', () => {
  const file = elements.sbacFileInput.files?.[0];
  if (!file) return;
  elements.sbacStatus.textContent = `Validating ${file.name} locally…`;
  void loadSbdacFile(file).catch((error) => {
    elements.sbacStatus.textContent = `Could not open SBAC file: ${error.message}`;
  });
});
elements.uploadedPlaybackButton.addEventListener('click', () => {
  void toggleDacPlayback(true);
});
elements.playbackButton.addEventListener('click', () => {
  void toggleDacPlayback(Boolean(uploadedDac));
});
elements.cameraSelect.addEventListener('change', () => {
  selectedCameraId = elements.cameraSelect.value;
  if (mediaStream) {
    stopCamera();
    elements.startButton.click();
  }
});
function resetCurrentSong() {
  decoder.reset();
  dismissedCompletedSongIds.clear();
  uploadedDac = undefined;
  decodedQrCount = 0;
  lastScanError = '';
  playbackRequested = false;
  autoStartAfterPageThresholdTriggered = false;
  // Completed songs keep their PCM store in songLibrary; only the live pointer is dropped.
  livePcmStore = undefined;
  clearTimeout(dacPumpTimer);
  for (const source of dacSources) {
    try {
      source.stop();
    } catch {}
  }
  dacSources.clear();
  pendingDacDecodes.clear();
  dacNextFrame = 0;
  dacFrameTotal = 0;
  dacFinished = false;
  // Keep worker-busy flags set until an already-running worker task reports back.
  dacWaitingForMore = false;
  dacScheduledUntil = 0;
  if (dacAudioContext?.state === 'running') void dacAudioContext.suspend();
  elements.dacPrepareButton.hidden = true;
  elements.dacPrepareButton.disabled = true;
  elements.dacPrepareButton.textContent = 'DAC models unavailable';
  elements.dacStatus.textContent = 'DAC decoder models have not been prepared.';
  elements.sbacFileInput.value = '';
  elements.sbacStatus.textContent = 'You can play a local .sbac file or scan its QR pages.';
  updateUploadedDacUi();
  renderStatus();
}

elements.resetButton.addEventListener('click', resetCurrentSong);
elements.downloadButton.addEventListener('click', () => {
  const bytes = decoder.result;
  if (!bytes) return;
  const url = URL.createObjectURL(new Blob([bytes], {
    type: 'application/octet-stream',
  }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = isSbacStatus(decoder.status) ? 'soundbook.sbac' : 'soundbook-media.bin';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
});
window.addEventListener('pagehide', () => {
  cpuPressureObserver?.disconnect();
  stopCamera();
  for (const source of dacSources) source.stop();
  if (dacAudioContext?.state !== 'closed') void dacAudioContext?.close();
});

async function prepareOfflineShell() {
  if (!('serviceWorker' in navigator)) {
    elements.offlineStatus.textContent =
      'This browser does not support service workers, so offline preparation is unavailable.';
    elements.offlineButton.disabled = true;
    return;
  }

  elements.offlineButton.disabled = true;
  elements.offlineStatus.textContent = 'Preparing the application shell and loaded assets…';
  const registration = await navigator.serviceWorker.ready;
  const urls = performance.getEntriesByType('resource')
    .map((entry) => entry.name)
    .filter((url) => url.startsWith(location.origin))
    .concat(location.href);
  const channel = new MessageChannel();
  const result = await new Promise((resolve, reject) => {
    channel.port1.onmessage = (event) => {
      if (event.data?.type === 'soundbook-shell-ready') resolve();
      else reject(new Error(event.data?.message || 'Offline preparation failed.'));
    };
    registration.active?.postMessage({
      type: 'prepare-soundbook-shell',
      urls,
    }, [channel.port2]);
  });
  result;
  elements.offlineButton.textContent = 'Offline app ready';
  elements.offlineStatus.textContent =
    'The application shell is prepared. Track playback data remains QR-only and is not cached.';
}

elements.dacDecoderModel.addEventListener('change', () => {  if (document.getElementById('app')?.dataset.stage === 'boot') {
    elements.dacProgressPanel.classList.remove('is-complete', 'is-error');
    elements.dacProgressPanel.hidden = true;
    $('bootContinueButton').hidden = true;
    elements.bootPrepareButton.hidden = false;
    elements.bootPrepareButton.disabled = false;
    elements.bootPrepareButton.textContent = 'Prepare selected decoder';
    elements.dacPrepareButton.hidden = true;
  }

  playbackRequested = false;
  clearTimeout(dacPumpTimer);
  for (const source of dacSources) source.stop();
  dacSources.clear();
  pendingDacDecodes.clear();
  dacDecodeInProgress = false;
  dacPumpStarting = false;
  dacWaitingForMore = false;
  dacNextFrame = 0;
  dacScheduledUntil = 0;
  dacFinished = false;
  if (dacAudioContext?.state === 'running') void dacAudioContext.suspend();
  dacPrepared = false;
  dacPreparedProfileId = null;
  dacPreparedDecoderVariant = null;
  elements.dacPrepareButton.disabled = false;
  elements.dacPrepareButton.textContent = 'Prepare DAC models';
  elements.dacStatus.textContent = 'Decoder selection changed. Prepare the DAC decoder again.';
  updateUploadedDacUi();
  updatePlaybackUi(decoder.status);
});

elements.bootPrepareButton.addEventListener('click', () => {
  if (elements.bootPrepareButton.disabled || dacPreparing || dacPrepared) return;
  elements.bootPrepareButton.disabled = true;
  elements.bootPrepareButton.hidden = true;
  elements.dacPrepareButton.hidden = false;
  elements.dacPrepareButton.disabled = false;
  elements.dacPrepareButton.click();
  elements.dacPrepareButton.hidden = true;
});

elements.dacPrepareButton.addEventListener('click', () => {
 void (async () => {
   elements.dacPrepareButton.disabled = true;
   elements.dacPrepareButton.textContent = 'Preparing DAC models';
   elements.bootPrepareButton.hidden = true;
   elements.bootPrepareButton.disabled = true;
   hideCpuFallbackBanner();
   dacPreparing = true;
   startDacPreparationProgress(
     'Preparing DAC models',
     'Checking browser storage and locating the required model artifacts…',
   );
   elements.dacDecoderModel.disabled = true;
   const storage = navigator.storage;
   let storageNote = '';
   if (storage?.estimate) {
     const estimate = await storage.estimate();
     const available = Math.max(0, (estimate.quota ?? 0) - (estimate.usage ?? 0));
     storageNote = ` Browser storage has approximately ${(available / 1_048_576).toFixed(0)} MiB available.`;
   }
   try {
     const persistRequest = storage?.persist?.();
     if (persistRequest && typeof persistRequest.catch === 'function') {
       void persistRequest.catch(() => {});
     }
   } catch {}
   const source = activeDacSource();
   const firstRange = source?.getTokenFrames(0, 1);
   const profile = firstRange
     ? resolveSbacDacProfile(firstRange.header)
     : resolveSbacDacProfile({ codecProfileId: SOUNDBOOK_DAC_16K_PROFILE_ID });
   dacPrepared = false;
   dacPreparedProfileId = null;
   dacPreparedDecoderVariant = null;
   elements.dacStatus.textContent =
     `Downloading and validating pinned ${profile.modelType} DAC ONNX artifacts…${storageNote}`;
   setDacPreparationProgress(
     'Starting DAC preparation',
     'The decoder worker is loading and validating the model artifacts…',
   );
   dacWorker.postMessage({
     type: 'prepare',
     baseUrl: `${APP_BASE_PATH}models/`,
     profileId: profile.id,
     decoderVariant: elements.dacDecoderModel.value,
     gpuGraphOptimization: new URLSearchParams(location.search).get('gpuopt') || 'all',
   });
 })().catch((error) => {
   dacPreparing = false;
   elements.dacPrepareButton.disabled = false;
   elements.dacPrepareButton.textContent = 'Retry DAC preparation';
   elements.dacStatus.textContent = `Could not prepare DAC storage: ${error.message}`;
   finishDacPreparationProgress('Could not prepare DAC storage', error.message, true);
   elements.dacDecoderModel.disabled = false;
 });
});

elements.offlineButton.addEventListener('click', () => {
  void prepareOfflineShell().catch((error) => {
    elements.offlineButton.disabled = false;
    elements.offlineButton.textContent = 'Retry offline preparation';
    elements.offlineStatus.textContent = `Offline preparation failed: ${error.message}`;
  });
});

renderStatus();

initCardUi({
  onRetry: () => elements.dacPrepareButton.click(),
});

async function getCachedModelResponse(url) {
  try {
    const cache = await caches.open('soundbook-models-v1');
    const request = new Request(new URL(url, location.origin).href);
    const response = await cache.match(request);
    return response?.ok ? response : null;
  } catch {
    return null;
  }
}

async function selectBootDecoderVariant() {
  elements.bootPrepareButton.textContent = 'Download and prepare decoder';
  const defaultVariant = 'fp16-mixed';
  const manifestResponse = await getCachedModelResponse(`${APP_BASE_PATH}models/dac_16k_manifest.json`);
  if (!manifestResponse) {
    elements.bootNote.textContent =
      'Required model files are not cached. They will be downloaded only after you start preparation.';
    return defaultVariant;
  }

  let manifest;
  try {
    manifest = await manifestResponse.json();
  } catch {
    return defaultVariant;
  }

  let previousVariant = null;
  try {
    previousVariant = localStorage.getItem('soundbook-dac-16k-last-successful-variant');
  } catch {}

  if (previousVariant === 'fp32' &&
      typeof manifest.decoderFile === 'string' &&
      /^[0-9a-f]{64}$/i.test(manifest.decoderSha256 ?? '')) {
    const fp32Url = `${APP_BASE_PATH}models/${manifest.decoderFile}?sha256=${manifest.decoderSha256}`;
    if (await getCachedModelResponse(fp32Url)) {
      elements.bootNote.textContent =
        'Your previously successful 16 kHz FP32 decoder is cached. Preparation starts when you press the button.';
      elements.bootPrepareButton.textContent = 'Prepare cached decoder';
      return 'fp32';
    }
  }

  const quantizerCached = typeof manifest.quantizerFile === 'string' &&
    /^[0-9a-f]{64}$/i.test(manifest.quantizerSha256 ?? '')
    ? Boolean(await getCachedModelResponse(
      `${APP_BASE_PATH}models/${manifest.quantizerFile}?sha256=${manifest.quantizerSha256}`,
    ))
    : false;
  const fp16Cached = typeof manifest.decoderFp16File === 'string' &&
    /^[0-9a-f]{64}$/i.test(manifest.decoderFp16Sha256 ?? '')
    ? Boolean(await getCachedModelResponse(
      `${APP_BASE_PATH}models/${manifest.decoderFp16File}?sha256=${manifest.decoderFp16Sha256}`,
    ))
    : false;

  elements.bootNote.textContent = quantizerCached && fp16Cached
    ? 'The 16 kHz quantizer and FP16 mixed decoder are cached. Preparation starts when you press the button.'
    : 'Missing model files will be downloaded only after you press the button.';
  elements.bootPrepareButton.textContent = quantizerCached && fp16Cached
    ? 'Prepare cached decoder'
    : 'Download and prepare decoder';
  return defaultVariant;
}

async function startBootPreparation() {
  const decoderVariant = await selectBootDecoderVariant();
  elements.dacDecoderModel.value = decoderVariant;
  elements.dacPrepareButton.hidden = true;
  elements.dacPrepareButton.disabled = false;
  elements.bootPrepareButton.disabled = false;
}

void startBootPreparation().catch((error) => {
  elements.bootNote.textContent = `Could not start decoder preparation: ${error.message}`;
  elements.bootRetryButton.hidden = false;
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register(`${APP_BASE_PATH}sw.js`, {
      scope: APP_BASE_PATH,
      updateViaCache: 'none',
    })
    .then((registration) => {
      void registration.update().catch((error) => {
        console.warn('[Soundbook] Service worker update check failed:', error);
      });
      return navigator.serviceWorker.ready;
    })
    .then(() => {
      elements.offlineButton.disabled = false;
      elements.offlineButton.textContent = 'Prepare offline app';
      elements.offlineStatus.textContent =
        'Prepare the application shell once, while online. QR track data is never sent or cached.';
    })
    .catch((error) => {
      elements.offlineButton.disabled = true;
      elements.offlineStatus.textContent = `Service worker unavailable: ${error.message}`;
    });
} else {
  elements.offlineButton.disabled = true;
  elements.offlineStatus.textContent = 'This browser does not support offline app preparation.';
}
