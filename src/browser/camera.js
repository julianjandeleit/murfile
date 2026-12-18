export async function populateCameraSelect(select, selectedCameraId = '', { cameraLabel = 'Camera' } = {}) {
  if (!navigator.mediaDevices?.enumerateDevices) return selectedCameraId;
  const devices = await navigator.mediaDevices.enumerateDevices();
  const cameras = devices.filter((device) => device.kind === 'videoinput');
  const oldValue = selectedCameraId || select.value;
  select.replaceChildren();
  cameras.forEach((camera, index) => {
    const option = document.createElement('option');
    option.value = camera.deviceId;
    option.textContent = camera.label || `${cameraLabel} ${index + 1}`;
    select.append(option);
  });
  if (oldValue && cameras.some((camera) => camera.deviceId === oldValue)) {
    select.value = oldValue;
  } else if (cameras.length) {
    const rear = cameras.find((camera) => /back|rear|environment|rück|hinten/i.test(camera.label));
    select.value = (rear || cameras[0]).deviceId;
  }
  select.disabled = cameras.length < 2;
  return select.value;
}

// The QR scan only ever looks at DEFAULT_SCAN_WIDTH (1440 px), so a camera stream much wider than
// that costs ISP/memory bandwidth, heat and battery without adding information. 1920 px leaves
// margin for a clean downscale. ?camw=max restores the old behaviour (sensor maximum, any fps).
export const CAMERA_TARGET_WIDTH = 1920;
export const CAMERA_MAX_FRAME_RATE = 15;

export async function requestCameraStream(selectedCameraId = '', {
  unavailableMessage = 'This browser does not provide camera access through getUserMedia.',
  insecureMessage = 'Camera access requires HTTPS or localhost.',
} = {}) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error(unavailableMessage);
  }
  if (!window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
    throw new Error(insecureMessage);
  }

  // Test knobs: ?camw=max (legacy sensor maximum), ?camw=1280 (custom target width), ?camfps=10.
  const camParams = new URLSearchParams(globalThis.location?.search ?? '');
  const maxResolution = camParams.get('camw') === 'max';
  const targetWidth = maxResolution ? 3840 : Number(camParams.get('camw')) || CAMERA_TARGET_WIDTH;
  const frameRate = Number(camParams.get('camfps')) || CAMERA_MAX_FRAME_RATE;
  const sizeConstraints = maxResolution
    ? { width: { ideal: 3840 }, height: { ideal: 2160 } }
    : { width: { ideal: targetWidth } };
  const rateConstraints = maxResolution ? {} : { frameRate: { ideal: frameRate, max: frameRate } };
  const constraints = selectedCameraId
    ? { deviceId: { exact: selectedCameraId }, ...sizeConstraints, ...rateConstraints }
    : { facingMode: { ideal: 'environment' }, ...sizeConstraints, ...rateConstraints };

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: constraints });
  } catch (firstError) {
    try {
      const fallback = selectedCameraId
        ? { deviceId: { exact: selectedCameraId } }
        : { facingMode: { ideal: 'environment' } };
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: fallback });
    } catch (fallbackError) {
      throw new AggregateError(
        [firstError, fallbackError],
        `Could not start the selected camera at its best available resolution: ${fallbackError.message}`,
      );
    }
  }

  const track = stream.getVideoTracks()[0];
  if (!track) {
    stream.getTracks().forEach((item) => item.stop());
    throw new Error('The selected media source did not provide a video track.');
  }
  const capabilities = track.getCapabilities?.();
  const current = track.getSettings?.() ?? {};
  const maxWidth = capabilities?.width?.max;
  const maxHeight = capabilities?.height?.max;
  const candidates = new Map();
  const addCandidate = (width, height) => {
    const w = Math.floor(width / 2) * 2;
    const h = Math.floor(height / 2) * 2;
    if (w >= (capabilities?.width?.min ?? 1) &&
        h >= (capabilities?.height?.min ?? 1) &&
        (!Number.isFinite(maxWidth) || w <= maxWidth) &&
        (!Number.isFinite(maxHeight) || h <= maxHeight)) {
      candidates.set(`${w}x${h}`, { width: w, height: h });
    }
  };
  if (Number.isFinite(maxWidth) && Number.isFinite(maxHeight)) {
    addCandidate(maxWidth, maxHeight);
    for (const aspect of [
      current.width && current.height ? current.width / current.height : 16 / 9,
      16 / 9,
      4 / 3,
      3 / 2,
    ]) {
      const width = Math.min(maxWidth, maxHeight * aspect);
      addCandidate(width, width / aspect);
    }
    for (const [width, height] of [
      [7680, 4320], [4096, 2160], [3840, 2160], [2560, 1440],
      [1920, 1080], [1280, 720], [640, 480],
    ]) {
      addCandidate(width, height);
    }
  }

  // Only upgrade when the stream is narrower than needed, and then to the smallest size that
  // is wide enough. Legacy mode (?camw=max) still walks from the largest candidate down.
  const needsUpgrade = maxResolution || !(current.width >= targetWidth);
  const resolutionCandidates = !needsUpgrade ? [] : [...candidates.values()]
    .filter(({ width, height }) => width !== current.width || height !== current.height)
    .filter(({ width }) => maxResolution || width >= targetWidth)
    .sort((a, b) => maxResolution
      ? b.width * b.height - a.width * a.height
      : a.width * a.height - b.width * b.height);
  let resolutionWarning = '';
  if (resolutionCandidates.length && typeof track.applyConstraints !== 'function') {
    resolutionWarning = 'This browser cannot request a higher camera resolution.';
  }
  for (const candidate of resolutionCandidates) {
    if (typeof track.applyConstraints !== 'function') break;
    try {
      await track.applyConstraints({
        width: { exact: candidate.width },
        height: { exact: candidate.height },
      });
      break;
    } catch (error) {
      if (error?.name !== 'OverconstrainedError' && error?.name !== 'NotSupportedError') {
        stream.getTracks().forEach((item) => item.stop());
        throw error;
      }
      resolutionWarning = `Could not select ${candidate.width}×${candidate.height}; trying the next supported resolution.`;
    }
  }

  const settings = track.getSettings?.() ?? {};
  if (Number.isFinite(maxWidth) && Number.isFinite(maxHeight) &&
      maxResolution && settings.width < maxWidth && settings.height < maxHeight && !resolutionWarning) {
    resolutionWarning = 'The camera did not select its reported maximum resolution.';
  }
  const resolution = {
    width: settings.width ?? 0,
    height: settings.height ?? 0,
    maxWidth: Number.isFinite(maxWidth) ? maxWidth : null,
    maxHeight: Number.isFinite(maxHeight) ? maxHeight : null,
    warning: resolutionWarning,
  };
  return { stream, resolution };
}
