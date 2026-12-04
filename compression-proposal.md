# DAC-Coded Offline Soundbooks

Normative byte layouts and extension rules are in [SBAC-FORMAT.md](./SBAC-FORMAT.md),
[CSA-FORMAT.md](./CSA-FORMAT.md), and [PCT1-FORMAT.md](./PCT1-FORMAT.md).

## 1. Decision and goals

Use the DAC-based SBAC profile as Soundbook's supported audio path. Legacy raw Ogg Opus Soundbook pages are not part of this design.

Confirmed product requirements:

- The DAC audio quality is considered acceptable and has been tested on Android.
- The compressed audio data itself is carried in the PCT1 QR pages. A track URL is never required.
- The player is a network-accessible, installable PWA. It performs scanning, reconstruction, DAC decoding, and playback locally; it does not upload QR data or audio.
- The reader can also open a local SBAC v1 container directly, and a CLI playback command can decode one without hosting the web player.
- After the player and its decoder models have been prepared for offline use, scanning and playback must work without a network connection.
- Host the PWA on HTTPS infrastructure that can provide the required cross-origin isolation headers. GitHub Pages does not provide the response-header configuration required by this deployment.

The current profile uses 9 RVQ codebooks, 10 bits per token, and 44,100 samples per second with 512 samples per frame. Its exact frame rate is 44,100/512 (about 86.13 frames/s), for a nominal integer header rate of 86 and a token bitrate of about 7.75 kbit/s. The packed payload is approximately 215 KiB for 3:47, excluding the versioned container header.

## 2. SBAC v1 audio container

Version 1 uses a fixed 104-byte header, optional aligned metadata extensions, and packed tokens. All integer metadata is big-endian. Tokens are time-major (frame first, then codebook) and packed most-significant bit first. Unused low bits in the final payload byte must be zero.

| Offset | Size | Field |
|---:|---:|---|
| 0 | 5 | ASCII `SBAC` followed by a zero byte |
| 5 | 1 | Container version (`1`) |
| 6 | 2 | Header length (at least `104`, including aligned extensions) |
| 8 | 4 | Sample rate (`44100`) |
| 12 | 4 | Nominal integer frame rate (`86`); exact frame size is in the type-2 extension |
| 16 | 4 | Frame count |
| 20 | 1 | Codebook count (`9`) |
| 21 | 1 | Bits per token |
| 22 | 1 | Packing version (`1`: frame-major, MSB-first) |
| 23 | 1 | Reserved flags (`0` in v1) |
| 24 | 8 | Source duration in microseconds |
| 32 | 32 | SHA-256 digest of the pinned DAC model artifact |
| 64 | 8 | Packed payload length |
| 72 | 32 | SHA-256 digest of the packed payload |
| 104 | variable | Aligned extensions, then packed token payload at `headerLength` |

Header extension type 1 is the UTF-8 codec profile ID; type 2 is the exact unsigned 32-bit sample count per frame (`512`). The 86 frame/s field is the floor of 44,100/512, not the exact timebase. Frame count is 32-bit. Tokens are continuous frame-major 10-bit values: nine tokens occupy 90 bits per frame, so frame boundaries need not align to bytes. Incremental readers must extract ranges by bit offset. Reject unknown versions, packing modes, non-zero reserved flags, inconsistent lengths, invalid payload hashes, and non-zero trailing padding bits.

The current profile pins `descript/dac_44khz` at Hugging Face revision `c1bc521685adf9cfe247bc39a5ca58917eda1ac4`, with `model.safetensors` SHA-256 `6128ebff483a41422b0164d079a3773b0d8d82e64c4293d775994cbf8baf913a`. The reference loader validates the 44,100 Hz rate, 512-sample hop, nine codebooks, and 1024-entry codebooks from the model configuration.

The encoder must define handling of the final partial frame and chunk boundaries. Encoding independent, non-overlapping 10-second chunks is acceptable only if reference comparisons confirm that it does not create audible boundary artifacts; otherwise encode with context overlap and specify which boundary tokens are retained.

## 3. Offline encoder and ONNX artifacts

### 3.1 Encoder

Implement `soundbook encode-dac` first as a Python reference encoder because the pinned Hugging Face model exposes its inference API through PyTorch. Node remains the preferred production runtime if an ONNX export can be validated against this reference; keep the Python implementation as the golden-token path until that parity gate passes. The Node CLI owns model-hash verification, SBAC container construction, and PCT1 page generation.

1. Validate input audio and resample to 44.1 kHz mono float32.
2. Make channel handling explicit. The initial reference encoder averages stereo channels to mono and rejects inputs with more than two channels.
3. Run the exact tested DAC model and pack its tokens using the versioned container specification.
4. Persist the complete container as an `.sbac` file. Keep this codec output independent from QR/grid settings so it can be reused.
5. In a separate `pack-dac` step, pass the container bytes to the existing PCT1 grid encoder. The resulting QR pages contain the audio payload, not a URL.
6. Write a manifest with container/model versions, hashes, QR/grid parameters, page count, and duration.

The pinned reference processor normalizes input to -16 dB before tokenization. SBAC v1 does not store the original input loudness, so playback preserves the codec's normalized level rather than matching the source recording's level. If source-level matching becomes a requirement, add it in a new container version instead of changing the v1 header.

Install the CPU reference dependencies with `python -m pip install -r requirements-dac.txt` and download the pinned `config.json`, `preprocessor_config.json`, and `model.safetensors` from `https://huggingface.co/descript/dac_44khz/tree/c1bc521685adf9cfe247bc39a5ca58917eda1ac4`. CUDA users should install matching PyTorch/TorchAudio CUDA wheels instead. Run `soundbook encode-dac input.wav --weights dac_44khz --out output.sbac` to create the reusable container, then `soundbook pack-dac output.sbac --out soundbook-output` to generate QR pages. The encoder verifies the Hugging Face safetensors SHA-256 before inference; that digest is recorded in each SBAC container. This reference path establishes golden tokens for any later Node/ONNX implementation. If the pinned model or its operators cannot run reliably in Node, keep Python/PyTorch isolated to offline encoding; do not make Python a requirement of the normal Node transport or browser player.

### 3.2 Browser models

Export two ONNX graphs from the pinned DAC model. `scripts/export_dac_onnx.js` runs the quantizer and decoder exports sequentially, with a fresh Python process for each graph to reduce peak memory:

| Artifact | Initial execution target | Purpose |
|---|---|---|
| `dac_44khz_quantizer.onnx` | WASM CPU | Map integer RVQ codes to latent tensor `z` |
| `dac_44khz_decoder.onnx` | WebGPU where supported | Decode `z` to 44.1 kHz PCM |

The model files are generated artifacts and are not committed; measure their actual sizes during export. Start with FP32 as the correctness reference. Validate any reduced precision separately against the known-good output and target devices.

The browser worker uses ONNX Runtime Web 1.31.1 with the quantizer on WASM and prefers the decoder on WebGPU. It warms the GPU decoder with a fixed 212-frame input and falls back to WASM if WebGPU setup or warmup fails. WASM uses up to four threads only when the page is cross-origin isolated. These paths and the resulting real-time performance still require validation on the supported device matrix; do not make a hardware-specific behavior such as INT64 indexing failure a universal assumption without reproducing it.

## 4. Local browser decoding and playback

Run inference in a Web Worker so QR scanning and the UI remain responsive. For the 44,100/512 fps profile, the current incremental playback implementation uses a window of:

- 172 core frames = approximately 2 seconds of output.
- 20 frames of left context and 20 frames of right context = approximately 232 ms each.
- Fixed decoder input: 212 frames.
- At 512 samples per frame, 212 frames produce 108,544 samples. Cropping 20 frames from either side leaves 88,064 samples (approximately 2 seconds).

At the start of a track, the implementation zero-pads left context; at an unavailable page gap or the end of the track, it zero-pads missing right context. These are provisional boundary choices and must be validated against full-track reference decoding.

Playback decodes approximately 2-second cores from contiguous verified token ranges, schedules them through Web Audio, and waits for more pages when a gap is reached. The safety buffer and scheduling behavior still need underrun testing. Browser Web Audio resampling converts 44.1 kHz output to the device rate.

When a required page or token range is missing, retain later recovered pages but stop at the gap. Resume decoding and playback when the missing range arrives, preserving the existing Soundbook wait-at-missing-pages behavior.

## 5. PCT1 and CSA integration

PCT1 (Physical Chunked Transfer v1) is the binary transfer protocol and protects arbitrary payload bytes. QR is its current physical carrier. CSA (Chunked Soundbook Audio) is the Soundbook audio-page envelope; it chunks SBAC audio containers for ordered, incremental playback. Every supported Soundbook audio path must declare its media profile within the CSA/SBAC framework.

The implementation uses CSA v1 page envelopes. Each page represents a contiguous byte range of the versioned SBAC container and carries the book ID, page index/count, total container length, fixed chunk capacity, exact chunk length, duration, SHA-256 of the unpadded page chunk, and SHA-256 of the complete SBAC container. The envelope uses a 121-byte header with an eight-byte `CSA1` magic (`CSA1` followed by four zero bytes) and an SBAC media-type marker. Legacy Soundbook page envelopes are not accepted.

The SBAC v1 type-3 playback-capabilities extension declares whether full-object and/or incremental decoding is supported. PCT1 remains content-agnostic, and CSA v1 derives playback capability from its enclosed SBAC profile rather than its fixed page header. CLI playback requests incremental decoding by default, falls back to full decoding when the container declares no incremental capability, and allows `--no-incremental` to force full decoding.

RaptorQ continues to recover individual PCT1 transport pages. `SoundbookDecoder` verifies each recovered CSA chunk and, when all audio chunks are present, verifies the complete container hash and parses the inner SBAC header. Playback consumes only contiguous, verified token ranges.

The browser must never fetch a track from a server. The only network resources are the PWA and its pinned decoder assets. Scanned PCT1 frames, reconstructed DAC data, and audio remain on the device.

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

**Implementation status:** the versioned SBAC v1 header, token packing, pinned model identity, and integrity checks are implemented. Golden reference token/PCM fixtures and independent parity validation remain outstanding.

- Pin the DAC model/version and record its digest.
- Specify the binary header, token packing, frame-count limits, padding, and chunk-boundary behavior.
- Produce known-good reference encodings and full-track decoded PCM fixtures.
- Confirm format-version and payload-hash validation.

**Gate:** independent implementations can parse the same fixture and recover identical token indices; ONNX export can be compared with the pinned reference.

### Stage 2 — Offline encoder and QR roundtrip

**Implementation status:** Python reference `encode-dac` writes a reusable SBAC container; Node `pack-dac` separately creates page envelopes, and byte-exact QR reconstruction is implemented and smoke-tested.

- Implement `soundbook encode-dac` to persist a versioned SBAC container and `soundbook pack-dac` to package an existing SBAC file into QR pages.
- Reuse the existing PCT1 page/grid encoder and manifest conventions.
- Test file sizes, page ordering, corrupted data, and RaptorQ recovery with missing QR cells/pages.

**Gate:** scanning/reconstructing all pages yields the byte-identical SBAC container and passes both page and whole-container hashes.

### Stage 3 — ONNX export and device inference

**Implementation status:** sequential ONNX export orchestration, graph digest manifests, and a hybrid WASM/WebGPU worker with fixed GPU input sizing and WASM fallback are implemented. The actual graphs have not been exported in this workspace; ONNX-vs-reference parity, Android runtime validation, and performance gates remain open.

- Export the quantizer and decoder graphs and compare their output with the pinned reference.
- Validate worker-based WASM/WebGPU inference and explicit capability/error reporting against the exported graphs.
- Benchmark cold startup, model memory, warm inference, sustained decode speed, and thermally steady performance on the tested Android device.
- Test iOS Safari separately before claiming it as supported; retain a clear unsupported-device path.

**Gate:** output matches reference tolerances, and sustained decoding is at least 1.2× real time on the minimum supported device. For a 2-second core, the measured decode step should complete in at most about 1.67 seconds at the agreed percentile.

### Stage 4 — Incremental Soundbook playback

**Implementation status:** the browser now requests contiguous DAC frame ranges, decodes contextual windows, schedules PCM locally, and waits/resumes at page gaps. Direct local SBAC upload and CLI playback use the same pinned model/container profile. Boundary fidelity, audible behavior, underruns, and sustained-device playback remain unvalidated.

- Feed only contiguous, verified token ranges from the implemented CSA reconstruction path into the DAC decoder.
- Accept verified local SBAC v1 uploads and decode them locally without sending the file to a server.
- Provide CLI playback for an SBAC container without requiring the web interface.
- Implement context windows, boundary handling, gap waiting/resume, and continuous Web Audio scheduling.

**Gate:** playback begins after the first complete window, pauses cleanly at a missing required page, resumes when it arrives, and has no underruns in a sustained test on the minimum supported device.

### Stage 5 — PWA, offline preparation, and deployment

**Implementation status:** manifest, service worker, offline shell, model download progress, SHA-256 verification, storage estimate/persistence request, and local model caching are implemented. The model assets are not present in the repository, and offline playback, deployment headers, quota recovery, and model update/eviction flows remain unverified.

- Add the manifest, service worker, offline shell, and explicit model preparation/update UI.
- Deploy to a host supporting the required response headers and same-origin model/WASM delivery.
- Test first install online, prepared offline launch, QR-only offline playback, cache eviction/error handling, and model updates.

**Gate:** after successful offline preparation, disable networking and verify that the app launches, scans QR pages, reconstructs the DAC stream, and plays it without any track-data request.

## 8. Compatibility and deployment notes

- Treat legacy raw Opus pages as unsupported; any future Opus playback must be specified as a CSA media profile with a matching decoder.
- Ship each SBAC container and model version as an explicit compatible pair; reject unknown versions with a visible message.
- Treat Android as the initial validated platform based on the existing codec test. Do not infer iOS support from Android or from WebGPU API presence alone.
- The QR payload remains self-contained, so printed/displayed Soundbook pages work offline with a prepared player; hosting the PWA does not put track data online.
