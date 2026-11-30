# DAC-Coded Offline Soundbooks

## 1. Decision and goals

Add a DAC-based audio profile to Soundbook while retaining the existing byte-exact Ogg Opus profile for compatibility.

Confirmed product requirements:

- The DAC audio quality is considered acceptable and has been tested on Android.
- The compressed audio data itself is carried in the MQR1 QR pages. A track URL is never required.
- The player is a network-accessible, installable PWA. It performs scanning, reconstruction, DAC decoding, and playback locally; it does not upload QR data or audio.
- After the player and its decoder models have been prepared for offline use, scanning and playback must work without a network connection.
- Host the PWA on HTTPS infrastructure that can provide the required cross-origin isolation headers. GitHub Pages does not provide the response-header configuration required by this deployment.

The initial bitrate target is 6 kbit/s: 12 RVQ codebooks, 10 bits per token, 50 frames/s. The packed token payload is approximately 166 KiB for 3:47, excluding the versioned container header. These values are format parameters to validate against the exact DAC model used by the encoder and decoder.

## 2. Versioned DAC bitstream

Version 1 uses a fixed 104-byte header followed by packed tokens. All integer metadata is big-endian. Tokens are time-major (frame first, then codebook) and packed most-significant bit first. Unused low bits in the final payload byte must be zero.

| Offset | Size | Field |
|---:|---:|---|
| 0 | 5 | ASCII magic `SBDAC` |
| 5 | 1 | Container version (`1`) |
| 6 | 2 | Header length (`104`) |
| 8 | 4 | Sample rate |
| 12 | 4 | Frame rate |
| 16 | 4 | Frame count |
| 20 | 1 | Codebook count |
| 21 | 1 | Bits per token |
| 22 | 1 | Packing version (`1`: frame-major, MSB-first) |
| 23 | 1 | Reserved flags (`0` in v1) |
| 24 | 8 | Source duration in microseconds |
| 32 | 32 | SHA-256 digest of the pinned DAC model artifact |
| 64 | 8 | Packed payload length |
| 72 | 32 | SHA-256 digest of the packed payload |
| 104 | variable | Packed token payload |

Frame count is 32-bit; a 16-bit count would limit 50 fps content to about 21 minutes. The initial profile uses 16 kHz, 50 frames/s, 12 codebooks, and 10-bit indices. Validate the codebook cardinality and tensor layout against the pinned reference model. Reject unknown versions, packing modes, non-zero reserved flags, inconsistent lengths, invalid payload hashes, and non-zero trailing padding bits.

For the initial profile, use the tested 16 kHz DAC model, 50 frames/s, 12 codebooks, and 10-bit indices. Confirm the model's actual codebook cardinality and tensor layout in the reference implementation rather than inferring them only from the bitrate calculation.

The encoder must define handling of the final partial frame and chunk boundaries. Encoding independent, non-overlapping 10-second chunks is acceptable only if reference comparisons confirm that it does not create audible boundary artifacts; otherwise encode with context overlap and specify which boundary tokens are retained.

## 3. Offline encoder and ONNX artifacts

### 3.1 Encoder

Implement `soundbook encode-dac` first as a Python reference encoder because the pinned upstream release currently exposes its inference API through PyTorch. Node remains the preferred production runtime if an ONNX export can be validated against this reference; keep the Python implementation as the golden-token path until that parity gate passes. The Node CLI owns model-hash verification, SBDAC container construction, and MQR1 page generation.

1. Validate input audio and convert it to the tested DAC input format: 16 kHz mono float32.
2. Make channel handling explicit. The initial reference encoder averages stereo channels to mono and rejects inputs with more than two channels.
3. Run the exact tested DAC model and pack its tokens using the versioned container specification.
4. Pass the complete container bytes to the existing MQR1 grid encoder. The resulting QR pages contain the audio payload, not a URL.
5. Write a manifest with container/model versions, hashes, QR/grid parameters, page count, and duration.

The pinned reference processor normalizes input to -16 dB before tokenization. SBDAC v1 does not store the original input loudness, so playback preserves the codec's normalized level rather than matching the source recording's level. If source-level matching becomes a requirement, add it in a new container version instead of changing the v1 header.

Use the official Descript Audio Codec 16 kHz model release 0.0.5 as the initial reference model. Install its CPU reference dependencies with `python -m pip install -r requirements-dac.txt`, then supply the official `weights_16khz.pth` file from release 0.0.5. CUDA users should install the matching PyTorch/TorchAudio CUDA wheels instead. Run it with `soundbook encode-dac input.wav --weights weights_16khz.pth --out soundbook-output`. The encoder verifies the weight SHA-256 (`95ab7176b67137d4d4c6c54b8d6ef3cea797faec228cb03ad084badcad570b4d`) before inference; that same digest is recorded in each SBDAC container. This reference path establishes golden tokens for any later Node/ONNX implementation. If the pinned model or its operators cannot run reliably in Node, keep Python/PyTorch isolated to offline encoding; do not make Python a requirement of the normal Node transport or browser player. The `soundbook pack-dac` command remains available for an already-created SBDAC v1 container.

### 3.2 Browser models

Export two ONNX graphs from the pinned DAC model. `scripts/export_dac_onnx.js` runs the quantizer and decoder exports sequentially, with a fresh Python process for each graph to reduce peak memory:

| Artifact | Initial execution target | Purpose |
|---|---|---|
| `dac_16k_quantizer.onnx` | WASM CPU | Map integer RVQ codes to latent tensor `z` |
| `dac_16k_decoder.onnx` | WebGPU where supported | Decode `z` to 16 kHz PCM |

The proposal estimates model sizes of about 2 MB and 88 MB respectively; measure and record the actual artifacts. Start with FP32 as the correctness reference. Validate any reduced precision separately against the known-good output and target devices.

The browser worker uses ONNX Runtime Web 1.31.1 with the quantizer on WASM and prefers the decoder on WebGPU. It warms the GPU decoder with a fixed 140-frame input and falls back to WASM if WebGPU setup or warmup fails. WASM uses up to four threads only when the page is cross-origin isolated. These paths and the resulting real-time performance still require validation on the supported device matrix; do not make a hardware-specific behavior such as INT64 indexing failure a universal assumption without reproducing it.

## 4. Local browser decoding and playback

Run inference in a Web Worker so QR scanning and the UI remain responsive. For a 50 fps model, the current incremental playback implementation uses a window of:

- 100 core frames = 2 seconds of output.
- 20 frames of left context and 20 frames of right context = 400 ms each.
- Fixed decoder input: 140 frames.
- At 320 samples per frame, 140 frames produce 44,800 samples. Cropping 20 frames from either side leaves the 32,000-sample, 2-second core.

At the start of a track, the implementation zero-pads left context; at an unavailable page gap or the end of the track, it zero-pads missing right context. These are provisional boundary choices and must be validated against full-track reference decoding.

Playback decodes 2-second cores from contiguous verified token ranges, schedules them through Web Audio, and waits for more pages when a gap is reached. The safety buffer and scheduling behavior still need underrun testing. Browser Web Audio resampling converts 16 kHz output to the device rate.

When a required page or token range is missing, retain later recovered pages but stop at the gap. Resume decoding and playback when the missing range arrives, preserving the existing Soundbook wait-at-missing-pages behavior.

## 5. MQR1 integration

MQR1 remains the transport and protects arbitrary binary payload bytes. Add a new Soundbook DAC envelope/profile version rather than changing the meaning of existing Ogg Opus envelope versions.

The first implementation uses `SOUNDBOOK-5` page envelopes. Each page represents a contiguous byte range of the versioned DAC container and carries the book ID, page index/count, total container length, fixed chunk capacity, exact chunk length, duration, SHA-256 of the unpadded page chunk, and SHA-256 of the complete DAC container. The envelope uses the existing 121-byte Soundbook chunk header layout with a distinct `SOUNDBOOK5` magic and DAC codec marker; the existing Ogg envelope versions remain unchanged.

RaptorQ continues to recover individual grid pages. `SoundbookDecoder` verifies each recovered chunk and, when all pages are present, verifies the complete container hash and parses the inner SBDAC header. Playback consumes only contiguous, verified token ranges.

The browser must never fetch a track from a server. The only network resources are the PWA and its pinned decoder assets. Scanned MQR1 frames, reconstructed DAC data, and audio remain on the device.

## 6. PWA and hosting

The current web apps do not yet include a PWA manifest or service worker. Add:

- A web app manifest, icons, installability metadata, and an offline application shell.
- A service worker to cache the application shell and versioned same-origin runtime assets.
- An explicit **Prepare for offline** action for the large ONNX model assets. Show download progress, verify artifact digests, handle storage/quota errors, and only report offline readiness after all required model files are present and verified.
- A storage estimate and, where supported, a request for persistent storage. Do not assume browser caches can never be evicted.
- A model-version update flow that retains the currently working model until its replacement has downloaded and passed integrity checks.

First-time installation/preparation requires network access. Once the app shell and model version have been prepared, the player should launch and decode QR-contained tracks offline. The service worker must never cache or upload scanned track contents as a substitute for the QR payload.

Host the app, WASM runtime, and ONNX assets on the same origin where practical. Configure HTTPS and the required `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` headers for the selected WASM threading/runtime configuration. These headers are a hosting prerequisite for cross-origin isolation/SharedArrayBuffer use; verify the exact runtime requirements and ensure every loaded resource is compatible with the embedder policy. WebGPU availability is a separate capability and must be checked at runtime.

## 7. Implementation stages and acceptance gates

### Stage 1 — Freeze the bitstream and reference behavior

**Implementation status:** the versioned SBDAC v1 header, token packing, pinned model identity, and integrity checks are implemented. Golden reference token/PCM fixtures and independent parity validation remain outstanding.

- Pin the DAC model/version and record its digest.
- Specify the binary header, token packing, frame-count limits, padding, and chunk-boundary behavior.
- Produce known-good reference encodings and full-track decoded PCM fixtures.
- Confirm format-version and payload-hash validation.

**Gate:** independent implementations can parse the same fixture and recover identical token indices; ONNX export can be compared with the pinned reference.

### Stage 2 — Offline encoder and QR roundtrip

**Implementation status:** Python reference `encode-dac`, Node `pack-dac`, page envelopes, and byte-exact QR reconstruction are implemented and smoke-tested.

- Implement the DAC container writer and `soundbook pack-dac` for an existing SBDAC file; implement `soundbook encode-dac` when the selected offline inference runtime can produce the pinned model's tokens.
- Reuse the existing MQR1 page/grid encoder and manifest conventions.
- Test file sizes, page ordering, corrupted data, and RaptorQ recovery with missing QR cells/pages.

**Gate:** scanning/reconstructing all pages yields the byte-identical DAC container and passes both page and whole-container hashes.

### Stage 3 — ONNX export and device inference

**Implementation status:** sequential ONNX export orchestration, graph digest manifests, and a hybrid WASM/WebGPU worker with fixed GPU input sizing and WASM fallback are implemented. The actual graphs have not been exported in this workspace; ONNX-vs-reference parity, Android runtime validation, and performance gates remain open.

- Export the quantizer and decoder graphs and compare their output with the pinned reference.
- Validate worker-based WASM/WebGPU inference and explicit capability/error reporting against the exported graphs.
- Benchmark cold startup, model memory, warm inference, sustained decode speed, and thermally steady performance on the tested Android device.
- Test iOS Safari separately before claiming it as supported; retain a clear unsupported-device path.

**Gate:** output matches reference tolerances, and sustained decoding is at least 1.2× real time on the minimum supported device. For a 2-second core, the measured decode step should complete in at most about 1.67 seconds at the agreed percentile.

### Stage 4 — Incremental Soundbook playback

**Implementation status:** the browser now requests contiguous DAC frame ranges, decodes contextual windows, schedules PCM locally, and waits/resumes at page gaps. Boundary fidelity, audible behavior, underruns, and sustained-device playback remain unvalidated.

- Feed only contiguous, verified token ranges from the implemented SOUNDBOOK-5 reconstruction path into the DAC decoder.
- Implement context windows, boundary handling, gap waiting/resume, and continuous Web Audio scheduling.

**Gate:** playback begins after the first complete window, pauses cleanly at a missing required page, resumes when it arrives, and has no underruns in a sustained test on the minimum supported device.

### Stage 5 — PWA, offline preparation, and deployment

**Implementation status:** manifest, service worker, offline shell, model download progress, SHA-256 verification, storage estimate/persistence request, and local model caching are implemented. The model assets are not present in the repository, and offline playback, deployment headers, quota recovery, and model update/eviction flows remain unverified.

- Add the manifest, service worker, offline shell, and explicit model preparation/update UI.
- Deploy to a host supporting the required response headers and same-origin model/WASM delivery.
- Test first install online, prepared offline launch, QR-only offline playback, cache eviction/error handling, and model updates.

**Gate:** after successful offline preparation, disable networking and verify that the app launches, scans QR pages, reconstructs the DAC stream, and plays it without any track-data request.

## 8. Compatibility and deployment notes

- Preserve existing Ogg Opus Soundbooks and the current Soundbook mode during rollout.
- Ship each DAC container and model version as an explicit compatible pair; reject unknown versions with a visible message.
- Treat Android as the initial validated platform based on the existing codec test. Do not infer iOS support from Android or from WebGPU API presence alone.
- The QR payload remains self-contained, so printed/displayed Soundbook pages work offline with a prepared player; hosting the PWA does not put track data online.
