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

Define a versioned Soundbook DAC container before implementing the CLI or browser decoder. The container describes both token packing and the exact decoder model; a token stream must not silently be interpreted with a different model revision.

Proposed fields:

- Magic and container version, for example `SBDAC` plus a version byte.
- Model identifier and model-artifact digest.
- Sample rate, frame rate, codebook count, and token packing version/bit order.
- Frame count as an unsigned 32-bit value; a 16-bit count would limit 50 fps content to about 21 minutes.
- Audio duration and any source-channel/downmix metadata needed for playback and provenance.
- Packed time-major token payload and a SHA-256 digest covering the payload.

For the initial profile, use the tested 16 kHz DAC model, 50 frames/s, 12 codebooks, and 10-bit indices. Confirm the model's actual codebook cardinality and tensor layout in the reference implementation rather than inferring them only from the bitrate calculation.

The encoder must define handling of the final partial frame and chunk boundaries. Encoding independent, non-overlapping 10-second chunks is acceptable only if reference comparisons confirm that it does not create audible boundary artifacts; otherwise encode with context overlap and specify which boundary tokens are retained.

## 3. Offline encoder and ONNX artifacts

### 3.1 Encoder

Add an offline `soundbook encode-dac` path:

1. Validate input audio and convert it to the tested DAC input format: 16 kHz mono float32.
2. Make channel handling explicit. Do not silently select only the left channel for stereo input; either apply a documented downmix policy or reject unsupported layouts.
3. Run the exact tested DAC model and pack its tokens using the versioned container specification.
4. Pass the complete container bytes to the existing MQR1 grid encoder. The resulting QR pages contain the audio payload, not a URL.
5. Write a manifest with container/model versions, hashes, QR/grid parameters, page count, and duration.

Keep the Python/PyTorch model tooling isolated to offline encoding and model export. The normal Node/browser transport and decoding paths should not require PyTorch.

### 3.2 Browser models

Export two ONNX graphs from the pinned DAC model:

| Artifact | Initial execution target | Purpose |
|---|---|---|
| `dac_16k_quantizer.onnx` | WASM CPU | Map integer RVQ codes to latent tensor `z` |
| `dac_16k_decoder.onnx` | WebGPU where supported | Decode `z` to 16 kHz PCM |

The proposal estimates model sizes of about 2 MB and 88 MB respectively; measure and record the actual artifacts. Start with FP32 as the correctness reference. Validate any reduced precision separately against the known-good output and target devices.

The hybrid WASM/WebGPU split, WASM threading, tensor shapes, and performance claims (including sub-millisecond quantizer execution) are hypotheses to verify with the exported graphs. Do not make a hardware-specific behavior such as INT64 indexing failure a universal assumption without reproducing it on the supported device matrix.

## 4. Local browser decoding and playback

Run inference in a Web Worker so QR scanning and the UI remain responsive. For a 50 fps model, the proposed streaming window is:

- 100 core frames = 2 seconds of output.
- 20 frames of left context and 20 frames of right context = 400 ms each.
- Fixed decoder input: 140 frames.
- At 320 samples per frame, 140 frames produce 44,800 samples. Cropping 20 frames from either side leaves the 32,000-sample, 2-second core.

At the start of a track, left context must use the model's defined start-boundary handling; at the end, right context must be padded according to the reference decoder. Validate these boundaries against full-track reference decoding.

Begin playback after the first complete core window and its required right context are available. Keep a small playback safety buffer and schedule chunks continuously; do not describe the design as buffer-free. Prefer browser/Web Audio resampling from 16 kHz to the output device rate, or compare a higher-quality explicit resampler. Do not require linear interpolation unless listening and measurements show it is adequate.

When a required page or token range is missing, retain later recovered pages but stop at the gap. Resume decoding and playback when the missing range arrives, preserving the existing Soundbook wait-at-missing-pages behavior.

## 5. MQR1 integration

MQR1 remains the transport and protects arbitrary binary payload bytes. Add a new Soundbook DAC envelope/profile version rather than changing the meaning of existing Ogg Opus envelope versions.

Each Soundbook page represents a contiguous byte range of the versioned DAC container and carries page identity, page count, range/length metadata, and a per-page integrity digest. The complete container also has an end-to-end digest. RaptorQ continues to recover individual grid pages; playback consumes only contiguous, verified token ranges.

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

- Pin the DAC model/version and record its digest.
- Specify the binary header, token packing, frame-count limits, padding, and chunk-boundary behavior.
- Produce known-good reference encodings and full-track decoded PCM fixtures.
- Confirm format-version and payload-hash validation.

**Gate:** independent implementations can parse the same fixture and recover identical token indices; ONNX export can be compared with the pinned reference.

### Stage 2 — Offline encoder and QR roundtrip

- Implement the DAC container writer and `soundbook encode-dac`.
- Reuse the existing MQR1 page/grid encoder and manifest conventions.
- Test file sizes, page ordering, corrupted data, and RaptorQ recovery with missing QR cells/pages.

**Gate:** scanning/reconstructing all pages yields the byte-identical DAC container and passes both page and whole-container hashes.

### Stage 3 — ONNX export and device inference

- Export the quantizer and decoder graphs and compare their output with the pinned reference.
- Implement worker-based WASM/WebGPU inference and explicit capability/error reporting.
- Benchmark cold startup, model memory, warm inference, sustained decode speed, and thermally steady performance on the tested Android device.
- Test iOS Safari separately before claiming it as supported; retain a clear unsupported-device path.

**Gate:** output matches reference tolerances, and sustained decoding is at least 1.2× real time on the minimum supported device. For a 2-second core, the measured decode step should complete in at most about 1.67 seconds at the agreed percentile.

### Stage 4 — Incremental Soundbook playback

- Add the new DAC Soundbook envelope/version and page reconstruction path.
- Feed only contiguous, verified token ranges into the decoder.
- Implement context windows, boundary handling, gap waiting/resume, and continuous Web Audio scheduling.

**Gate:** playback begins after the first complete window, pauses cleanly at a missing required page, resumes when it arrives, and has no underruns in a sustained test on the minimum supported device.

### Stage 5 — PWA, offline preparation, and deployment

- Add the manifest, service worker, offline shell, and explicit model preparation/update UI.
- Deploy to a host supporting the required response headers and same-origin model/WASM delivery.
- Test first install online, prepared offline launch, QR-only offline playback, cache eviction/error handling, and model updates.

**Gate:** after successful offline preparation, disable networking and verify that the app launches, scans QR pages, reconstructs the DAC stream, and plays it without any track-data request.

## 8. Compatibility and deployment notes

- Preserve existing Ogg Opus Soundbooks and the current Soundbook mode during rollout.
- Ship each DAC container and model version as an explicit compatible pair; reject unknown versions with a visible message.
- Treat Android as the initial validated platform based on the existing codec test. Do not infer iOS support from Android or from WebGPU API presence alone.
- The QR payload remains self-contained, so printed/displayed Soundbook pages work offline with a prepared player; hosting the PWA does not put track data online.
