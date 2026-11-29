
Implementation Specification: Real-Time Neural Audio Streaming for Physical Soundbooks


1. System Overview

This specification defines the production pipeline for compressing acoustic music tracks into ~166 KiB binary files (6.0 kbps) and decoding them in real time (1.2x+ real-time, buffer-free live play) inside modern mobile and desktop web browsers (Android Chrome, iOS/iPadOS 18+ Safari, Desktop Chromium) using Descript Audio Codec (DAC, 16 kHz) and ONNX Runtime Web.
• Target Hardware: Modern smartphones, tablets, and desktops supporting WebGPU and ≥ 4 GB RAM.
• Audio Fidelity: Warm, artifact-free reproduction of acoustic steel-string guitar and piano at 16 kHz (upsampled cleanly to 48 kHz for playback).

2. Offline Encoding & Model Export Pipeline


2.1 Audio Preprocessing & Bitstream Packing (encode_dac_16k.py)

1. Channel & Frequency Preparation (ffmpeg):
	• Extract a single clean channel (pan=mono|c0=c0) to prevent stereo-to-mono phase cancellation (comb-filtering) on acoustic instruments.
	• Apply a sub-bass filter (highpass=f=40) without dynamic compression or loudness normalization (loudnorm), preserving original track dynamics.
	• Resample to 16,000 Hz, mono, float32 PCM.
2. Neural Quantization:
	• Load descript-audio-codec (model_type="16khz", 50 frames/sec, 320 samples/frame).
	• Encode audio in non-overlapping 10-second chunks (500 frames) with n_quantizers=12 (12 RVQ codebooks × 10 bits per token = 6.0 kbps).
3. Binary Container Format (.bin):
	• Byte 0 (uint8): Number of codebooks (12).
	• Bytes 1–2 (uint16, Little-Endian): Total frame count (num_frames).
	• Bytes 3+: Time-major 10-bit packed bitstream ((num_frames * 12 * 10 + 7) // 8 bytes, ~166 KiB for a 3:47 track).

2.2 Split ONNX Model Export (export_dac_16k_split.py)

Strip all PyTorch weight_norm hooks (torch.nn.utils.remove_weight_norm) prior to export and split the model into two separate FP32 ONNX graphs (opset_version=17):

Model Artifact	Size	Execution Target	Input Tensor	Output Tensor	Purpose
dac_16k_quantizer.onnx	~2 MB	CPU (wasm)	codes: int64 [1, 12, frames]	z: float32 [1, 1024, frames]	Codebook table lookup (from_codes)
dac_16k_decoder.onnx	~88 MB	GPU (webgpu)	z: float32 [1, 1024, frames]	audio: float32 [1, 1, samples]	Transposed convolutions & Snake activations


3. Client-Side Runtime & Mandatory Engineering Fixes

To achieve real-time throughput and distortion-free audio on mobile GPUs without pre-buffering, five architectural rules must be enforced in the Web Worker and Audio Engine:
1. Hybrid CPU/GPU Execution Split:
	• Mobile GPUs (such as ARM Mali-G715) fail on INT64 indexing operations inside WebGPU compute shaders, corrupting tensor reads and producing distorted audio.
	• Execute dac_16k_quantizer.onnx exclusively on the WASM CPU backend (< 1 ms per chunk) and feed the resulting float32 latent tensor z into dac_16k_decoder.onnx on the WebGPU backend.
2. Strict FP32 Model Precision:
	• Keep both ONNX models in FP32. FP16 causes numerical overflow (NaN) in the Snake activation reciprocals (x + sin²(x)) on mobile GPUs, while INT8 dynamic quantization degrades high-frequency oscillations.
3. Fixed-Shape Tensor Padding & Warmup:
	• Pad every inference chunk to a constant length of FIXED_WIN_FRAMES = 140.
	• Execute one dummy inference pass ([1, 1024, 140]) during Web Worker initialization so WebGPU compiles and caches all shaders once, preventing per-chunk shader compilation stalls.
4. Bidirectional Context Cropping (400 ms Overlap):
	• Decode CORE_FRAMES = 100 (2.0s) per playback step surrounded by PAD_FRAMES = 20 (400 ms) of real past and future token context (20 + 100 + 20 = 140 frames).
	• Discard the outer 20 frames (6,400 samples) on both ends after inference to eliminate ConvTranspose1d zero-padding boundary artifacts.
5. Explicit 16 kHz → 48 kHz Upsampling:
	• Initialize AudioContext({ sampleRate: 48000 }) to match native mobile hardware output rates.
	• Upsample each cropped 16 kHz PCM buffer (32,000 samples) to 48 kHz (96,000 samples) via 3x linear interpolation before scheduling AudioBufferSourceNode playback, preventing OS-level resampling glitches.

4. Progressive Streaming Data Flow

Code ausblenden
Diagramm-SVG herunterladen
ASCII
[QR Code Scan: https://<domain>/?track=Track3_dac16.bin]
       │
       ▼
[Main Thread: dac16Engine.js]
  ├─ Progressive fetch() stream reader
  ├─ Unpacks 10-bit tokens on the fly into allTokens[]
  └─ Triggers first decode once 120 frames (100 core + 20 right pad) arrive:
       │
       ▼
[Worker Thread: dac16Worker.js]
  ├─ Pads window [winStart..winEnd] to fixed shape [1, 12, 140]
  ├─ Step 1 (WASM CPU): quantizerSession.run({ codes }) -> z [1, 1024, 140]
  ├─ Step 2 (WebGPU):   decoderSession.run({ z })     -> audio [1, 1, 44800]
  └─ Transfers Float32Array PCM back to Main Thread
       │
       ▼
[Main Thread: WebAudio API @ 48 kHz]
  ├─ Crops outer 20-frame context margins -> 32,000 samples (2.0s @ 16 kHz)
  ├─ 3x linear upsample -> 96,000 samples (2.0s @ 48 kHz)
  └─ Schedules seamless gapless playback via nextPlayTime
Verwende Code mit Vorsicht.

5. Production Deployment Checklist

1. HTTPS & Cross-Origin Isolation Headers:
Serve the application strictly over https:// with the following HTTP response headers (via _headers on Cloudflare Pages / Netlify or web server config) to enable SharedArrayBuffer and WebGPU:text
/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
Verwende Code mit Vorsicht.
2. Static Public Assets (public/):
	• /dac_16k_quantizer.onnx (~2 MB)
	• /dac_16k_decoder.onnx (~88 MB)
	• /tracks/Track1_dac16.bin, /tracks/Track2_dac16.bin, /tracks/Track3_dac16.bin (~166 KiB each)
3. Browser Caching (Service Worker):
Cache both .onnx files in browser CacheStorage upon first QR scan so subsequent track scans start immediately with zero model download overhead.
