# Soundbook

Soundbook encodes audio into portable files and QR pages for local playback, transfer, and online sharing. It uses three independent formats:

- [PCT1](./PCT1-FORMAT.md) transports arbitrary bytes. QR is its current physical carrier, not part of the logical transfer format.
- [CSA](./CSA-FORMAT.md) describes chunked media and playback capabilities, including full-buffer and incremental playback.
- [SBAC](./SBAC-FORMAT.md) stores compressed audio. Its current decoder supports the pinned DAC profile.

The formats are versioned independently. Unknown payloads and profiles can be retained or downloaded when structurally valid; playback requires a compatible decoder. SBAC declares whether full decode, incremental decode, or both are supported. PCT1 transports opaque bytes; CSA carries SBAC and its manifest reports the inner playback capabilities.

## Requirements

- Node.js 22.12 or newer.
- Python 3.10 and the pinned DAC dependencies for CLI audio encoding and playback. Download the native 16 kHz checkpoint separately as `weights_16khz.pth`; the Hugging Face 44.1 kHz checkpoint is optional.
- `ffmpeg` for CLI encoding and `ffplay` for CLI playback.
- For browser camera access: a browser with `getUserMedia`, WebAssembly, and module workers. Camera access requires HTTPS or localhost.
- Browser playback requires exported ONNX decoder files served from the Soundbook app's own origin. Python and the Hugging Face weights are not needed in the browser.

Check `node --version` in the same terminal before running npm scripts. `npm run` uses that Node runtime; Conda activation only selects Python and does not upgrade Node. If your system Node is older, invoke npm through a temporary Node 22 runtime, for example:

```bash
npx --yes --package=node@22.12.0 --call 'node --version && npm run build:soundbook'
```

The same form works for other npm commands by replacing `build:soundbook` with the desired script, such as `dev:soundbook`, `build:site`, or `test`.

## Install

```bash
npx --yes --package=node@22.12.0 --call 'npm install'
```

## Encode, package, and play audio

Create an isolated Python environment and install the pinned DAC dependencies. Download the native 16 kHz checkpoint from the pinned Descript DAC 0.0.5 release. Download the Hugging Face model files below only when using the optional 44.1 kHz encoder or its CLI playback path:

```bash
conda create -n soundbook-dac python=3.10 pip
conda activate soundbook-dac
"$CONDA_PREFIX/bin/python" -c 'import sys; assert sys.version_info[:2] == (3, 10), f"Expected Python 3.10, got {sys.version.split()[0]}"'
"$CONDA_PREFIX/bin/python" -m pip install -r requirements-dac-export.txt
curl -fL --output ./weights_16khz.pth https://github.com/descriptinc/descript-audio-codec/releases/download/0.0.5/weights_16khz.pth
"$CONDA_PREFIX/bin/python" -c 'import torch, transformers, audiotools; print("DAC runtime dependencies are available.")'

# The optional 44.1 kHz model is downloaded separately below.
```

### SBAC Encoding

Encoding and QR packaging are separate steps. The SBAC container is reusable, so QR pages can be regenerated with different grid options without repeating audio encoding:

Set the input path in the same terminal session:

```bash
INPUT_AUDIO=/path/to/your-audio-file
```

Encode directly with the native 16 kHz DAC model (the default):

```bash
npx --yes node@22.12.0 bin/soundbook.js encode-dac "$INPUT_AUDIO" \
  --out ./soundbook-16k.sbac \
  --python "$CONDA_PREFIX/bin/python"
```

### Optional: 44.1 kHz model

The default workflow above uses 16 kHz and does not need this model. To use the larger pinned Hugging Face 44.1 kHz model, download it separately:

```bash
MODEL_DIR=./dac_44khz
MODEL_REVISION=c1bc521685adf9cfe247bc39a5ca58917eda1ac4
mkdir -p "$MODEL_DIR"
for FILE in config.json preprocessor_config.json model.safetensors; do
  curl -fL --output "$MODEL_DIR/$FILE" \
    "https://huggingface.co/descript/dac_44khz/resolve/$MODEL_REVISION/$FILE"
done
echo '6128ebff483a41422b0164d079a3773b0d8d82e64c4293d775994cbf8baf913a  ./dac_44khz/model.safetensors' | sha256sum --check
```

Then encode using the 44.1 kHz profile:

```bash
npx --yes node@22.12.0 bin/soundbook.js encode-dac "$INPUT_AUDIO" \
  --sample-rate 44100 \
  --weights "$MODEL_DIR" \
  --out ./soundbook-44k.sbac \
  --python "$CONDA_PREFIX/bin/python" \
  --chunk-seconds 2
```
### QR Packaging

Package the container into QR pages. Defaults are QR version 21, a 3x3 grid, and medium (M) error correction. Use a new, empty output directory when repackaging:

```bash
npx --yes node@22.12.0 bin/soundbook.js pack-dac ./soundbook-16k.sbac \
  --out ./soundbook-16k-pages
```

Export the default 16 kHz browser decoder models using the same checkpoint as the 16 kHz encoder:

```bash
npx --yes --package=node@22.12.0 --call 'npm run export:dac-onnx -- --weights ./weights_16khz.pth \
  --out ./soundbook/web/public/models \
  --python "$CONDA_PREFIX/bin/python"'
```

To additionally support the optional 44.1 kHz profile, export its models into the same directory:

```bash
npx --yes --package=node@22.12.0 --call 'npm run export:dac-onnx -- --sample-rate 44100 --weights "$MODEL_DIR" \
  --out ./soundbook/web/public/models \
  --python "$CONDA_PREFIX/bin/python"'
```

The two exports produce separate, profile-specific quantizer, decoder, and manifest files. Both profiles can therefore coexist in `soundbook/web/public/models/`.

`soundbook-16k.sbac` and, optionally, `soundbook-44k.sbac` are standalone audio containers. `soundbook-16k-pages/` contains the manifest, QR page images, and PCT1 text frames for the default 16 kHz file. To package the optional 44.1 kHz file, run `pack-dac ./soundbook-44k.sbac --out ./soundbook-44k-pages` instead. The 16 kHz checkpoint is downloaded as `weights_16khz.pth`; the optional 44.1 kHz Hugging Face weights are downloaded separately into `dac_44khz/`. The CLI verifies the selected checkpoint against its pinned SHA-256 before use.

Use `"$CONDA_PREFIX/bin/python"` for dependency installation, encoding, playback, and export. If your prompt shows both `(soundbook-dac)` and `(.venv)`, plain `python` or `pip` may select the project virtualenv instead; the explicit Conda interpreter above avoids installing into the wrong environment. The pinned ONNX version may try to compile from source under Python 3.12, so use the documented Python 3.10 environment. `pack-dac` refuses to write into a non-empty output directory; choose a fresh output directory when repackaging.

The 44.1 kHz encoder processes two-second cores with one second of context on either side to keep model inference memory bounded. The 16 kHz encoder uses ten-second chunks by default. Adjust either with `--chunk-seconds`; the decoded or resampled source audio itself is still held in memory.

### Play locally from the CLI

CLI playback does not require the web app, ONNX exports, or a hosted server.

Play the default 16 kHz file. The CLI automatically uses `weights_16khz.pth`, so no `--weights` argument is needed:

```bash
npx --yes node@22.12.0 bin/soundbook.js play-dac ./soundbook-16k.sbac \
  --python "$CONDA_PREFIX/bin/python"
```

For the optional 44.1 kHz file, specify its model directory:

```bash
npx --yes node@22.12.0 bin/soundbook.js play-dac ./soundbook-44k.sbac \
  --weights "$MODEL_DIR" \
  --python "$CONDA_PREFIX/bin/python"
```

Incremental playback is enabled by default and streams 172-frame DAC cores (about two seconds) with 20 frames of context on each side directly to `ffplay`; it avoids building a full-track decoded audio tensor or temporary WAV. New SBAC files declare full and incremental playback support in their metadata. If an SBAC profile does not declare incremental support, the CLI warns and falls back to full decoding. Pass `--no-incremental` to force full-track decoding.

## Run and play in the browser

Start the browser reader locally:

```bash
npm run dev:soundbook -- --host --port 5174
```

Open the local URL printed by Vite. The reader can scan QR pages or open a local `.sbac` file using **Play uploaded SBAC**. Uploads are parsed and decoded in the browser; audio is not sent to a server. Browser playback requires the ONNX decoder, quantizer, and manifest matching the SBAC profile in `soundbook/web/public/models/`. The exporter defaults to 16 kHz and generates the matching 16 kHz assets. Run it again with `--sample-rate 44100` to add the optional 44.1 kHz assets. When an SBAC file is loaded or reconstructed, the player reads its codec profile and automatically selects the matching manifest and ONNX models. No manual profile selection is needed. Once the matching assets are present, use **Prepare for offline** to cache the application and decoder assets.

The reader verifies the exported model files before loading them in a Web Worker. It decodes verified contiguous frames locally and waits at missing page gaps.

### Experimental ORT decoder format and WebGPU limitation

The optional FP16 ORT-format decoder (`DAC_EXPORT_ORT_FP16=1`) is intended to move graph optimization offline and reduce model initialization time on mobile devices. However, it currently has an important limitation with the WebGPU backend in `onnxruntime-web`:

- The JSEP WebGPU implementation may not preserve the original ONNX graph's execution-provider assignments when loading a converted ORT-format model. Operators that ran on WebGPU with the original ONNX model may instead execute through WASM, causing substantial playback performance regressions even when the session requests WebGPU.
- This behavior is tracked upstream in [onnxruntime issue #24475](https://github.com/microsoft/onnxruntime/issues/24475). An ONNX Runtime maintainer confirmed that `convert_onnx_models_to_ort.py` does not currently produce equivalent WebGPU execution behavior with JSEP. WebGPU-compatible offline conversion depends on the migration to the native WebGPU execution provider.

Until that path is supported and verified with the pinned runtime and DAC model, treat the ORT decoder as experimental. Offline graph optimization does not guarantee GPU execution or real-time playback. The original FP16 ONNX decoder remains the WebGPU path, although its runtime graph optimization can make initialization very slow on mobile devices.

Camera QR scanning uses ZXing-WASM in a dedicated worker. It restricts decoding to QR codes, requests up to nine symbols per frame, and enables `tryHarder` and `tryDownscale`. Rotation and inversion retries are disabled. Camera frames are prepared using an `OffscreenCanvas` in the worker. This is the tested configuration for Soundbook's multi-QR pages.

### Playback speed and browser DevTools

Open browser DevTools (F12) are a common reason for sub-real-time playback. They can slow down WASM decoding noticeably, especially with multithreaded WebAssembly and console output from the decoder worker. Real-time playback is not possible while DevTools are open. The reader shows a large red warning banner when it detects docked DevTools. Close DevTools and reload before judging decoder speed or comparing builds.

Detection is a heuristic based on the window size. It does not detect DevTools opened in a separate window, so close those as well.

## Build and host online

Recommended: build with one script that runs the same steps locally and in Cloudflare:

```bash
bash scripts/build-soundbook.sh            # local build, keeps soundbook/web/public/models in dist
bash scripts/build-soundbook.sh --deploy   # as deployed: no models in dist (the worker proxies /models/*)
bash scripts/build-soundbook.sh --preview  # additionally serves https://localhost:4173
```

The script uses Node 22 (it re-runs itself via `npx` if the system Node is older), clears `dist/soundbook`, runs `npm run build:soundbook` (including `scripts/copy-ort-wasm.js`), and checks that no asset exceeds Cloudflare's 25 MiB limit and that `soundbook/wasm/onnxruntime-web-<version>/` matches `node_modules`. Do not call `vite build` directly and do not reuse an old `dist/`: a stale build is easy to mistake for the current one. Cloudflare build command: `bash scripts/build-soundbook.sh --deploy`. Deploy command: `npx wrangler deploy`.

To confirm that local and deployed are the same build, compare the bundle names (they contain a content hash):

```bash
curl -sk https://localhost:4173/ | grep -oE 'assets/index-[A-Za-z0-9_-]+\.js'
curl -s https://soundbook.jandeleit.org/ | grep -oE 'assets/index-[A-Za-z0-9_-]+\.js'
```

Before comparing performance, unregister the service worker (`about:serviceworkers`) and clear site data for both origins.

Manual alternative:

If browser playback is required, export the ONNX assets for each DAC profile you intend to use into `soundbook/web/public/models/` before building. The default export generates the 16 kHz assets; run the exporter with `--sample-rate 44100` to add the optional 44.1 kHz assets. The player selects the matching profile automatically. Then build the Soundbook app:

```bash
npx --yes --package=node@22.12.0 --call 'npm run build:soundbook'
```

The output is `dist/soundbook/`. Serve that directory at the base path configured in [`soundbook/vite.config.js`](./soundbook/vite.config.js). If the hosting path changes, update the Vite base path and rebuild. The existing GitHub Actions workflow builds the complete site with `npm run build:site`; a Soundbook-only deployment should instead build and publish `dist/soundbook/`.

Serve over HTTPS for camera access, and serve the app and decoder assets from the same origin.

For multithreaded WebAssembly and `SharedArrayBuffer`, the browser requires cross-origin isolation. Configure these response headers:

- `Cross-Origin-Opener-Policy: same-origin`
- `Cross-Origin-Embedder-Policy: require-corp`

The repository includes [`soundbook/web/public/_headers`](./soundbook/web/public/_headers) for hosts that support this file format, including Cloudflare Pages. Ensure the file is included at the root of the published output.

GitHub Pages does not support custom response headers. Soundbook still works there with single-threaded WebAssembly, but cannot use WASM threads or `SharedArrayBuffer`. If multithreaded decoding is required, use a host such as Cloudflare Pages that supports custom headers. WebGPU availability is checked separately. Hosts that support custom response headers can use [`soundbook/web/public/_headers`](./soundbook/web/public/_headers) to enable `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`. GitHub Pages does not configure these headers, so the app uses single-threaded WebAssembly there unless cross-origin isolation is available. WebGPU availability is checked separately.

## Validation

```bash
npx --yes --package=node@22.12.0 --call 'npm test'
npx --yes --package=node@22.12.0 --call 'npm run build:soundbook'
npx --yes --package=node@22.12.0 --call 'npm run build:site'
```

Tests cover PCT1 framing and checksums, RaptorQ reconstruction and page loss, CLI roundtrips, Soundbook byte integrity, and QR/grid rendering. Physical print and camera validation is still required for deployment.


## Deploy DAC models to Nextcloud

Requirements:
- `weights_16khz.pth` in the repository root.
- The `soundbook-dac` Python environment.
- A Nextcloud folder share with **Allow upload and editing** enabled.

Activate the Python environment and deploy:

`conda activate soundbook-dac`

`npm run deploy:dac-models -- "https://cloud.example/s/SHARE_TOKEN"`

The script exports the 16 kHz models, including the FP16 decoder, verifies their SHA-256 checksums, uploads the models, and publishes the manifest last.

For a password-protected share, set `NEXTCLOUD_SHARE_PASSWORD` before deployment. Never commit a write-enabled share token or password.
