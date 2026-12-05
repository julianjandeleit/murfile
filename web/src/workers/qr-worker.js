import { prepareZXingModule, readBarcodes } from 'zxing-wasm/reader';
import zxingReaderWasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';

prepareZXingModule({
  overrides: {
    locateFile(path, prefix) {
      return path.endsWith('.wasm') ? zxingReaderWasmUrl : prefix + path;
    },
  },
});

const scanCanvas = new OffscreenCanvas(1, 1);
const scanContext = scanCanvas.getContext('2d', { willReadFrequently: true });

self.addEventListener('message', async (event) => {
  const message = event.data;
  if (message?.type !== 'scan-frame') return;
  const workerStartedAt = performance.now();

  const bitmap = message.bitmap;
  try {
    if (!bitmap || !scanContext) {
      throw new Error('QR scanner could not access the transferred camera image.');
    }

    const width = bitmap.width;
    const height = bitmap.height;
    const prepStartedAt = performance.now();
    if (scanCanvas.width !== width || scanCanvas.height !== height) {
      scanCanvas.width = width;
      scanCanvas.height = height;
    }
    scanContext.drawImage(bitmap, 0, 0);
    const drawFinishedAt = performance.now();
    const imageData = scanContext.getImageData(0, 0, width, height);
    const prepFinishedAt = performance.now();
    const prepDurationMs = prepFinishedAt - prepStartedAt;
    const drawDurationMs = drawFinishedAt - prepStartedAt;
    const readDurationMs = prepFinishedAt - drawFinishedAt;
    const scanStartedAt = performance.now();
    const results = await readBarcodes(imageData, {
      formats: ['QRCode'],
      maxNumberOfSymbols: 9,
      textMode: 'Plain',
      tryHarder: true,
      tryRotate: false,
      tryInvert: false,
      tryDownscale: true,
    });
    const scanDurationMs = performance.now() - scanStartedAt;
    const texts = results
      .filter((result) => !result.error && typeof result.text === 'string' && result.text.length > 0)
      .map((result) => result.text);

    self.postMessage({
      type: 'scan-result',
      workerDurationMs: performance.now() - workerStartedAt,
      frameId: message.frameId,
      scanWidth: width,
      scanHeight: height,
      sourceWidth: message.sourceWidth,
      captureDurationMs: message.captureDurationMs,
      prepDurationMs,
      drawDurationMs,
      readDurationMs,
      scanDurationMs,
      totalSymbols: results.length,
      texts,
    });
  } catch (error) {
    self.postMessage({
      type: 'scan-error',
      workerDurationMs: performance.now() - workerStartedAt,
      frameId: message.frameId,
      sourceWidth: message.sourceWidth,
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    bitmap?.close();
  }
});
