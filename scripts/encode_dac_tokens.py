#!/usr/bin/env python3
"""Encode audio with the pinned Hugging Face DAC 44.1 kHz model."""

import argparse
import json
import math
import subprocess
from pathlib import Path

try:
    import numpy as np
    import torch
    import dac
    from audiotools import AudioSignal
except ImportError as error:
    raise SystemExit(
        "DAC encoder dependencies are missing; install them with "
        "`python -m pip install -r requirements-dac.txt`."
    ) from error

from dac_hf_model import (
    CODEBOOK_COUNT,
    CODEBOOK_SIZE,
    HOP_LENGTH,
    SAMPLE_RATE,
    load_dac_model,
)
from dac_chunking import contextual_frame_ranges

FRAME_RATE = SAMPLE_RATE // HOP_LENGTH
DEFAULT_CHUNK_SECONDS = 2
# Keep nearby audio available to the convolutional encoder at chunk boundaries.
CONTEXT_FRAMES = FRAME_RATE


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--weights", required=True, type=Path)
    parser.add_argument("--tokens-out", required=True, type=Path)
    parser.add_argument("--metadata-out", required=True, type=Path)
    parser.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    parser.add_argument("--chunk-seconds", type=int, default=DEFAULT_CHUNK_SECONDS)
    parser.add_argument("--sample-rate", type=int, choices=(16000, 44100), default=44100)
    return parser.parse_args()


def encode_44khz(args):
    if not args.input.is_file():
        raise FileNotFoundError(f"Audio input does not exist: {args.input}")
    if args.device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA was requested, but PyTorch reports that CUDA is unavailable.")
    if args.chunk_seconds < 1:
        raise ValueError("--chunk-seconds must be a positive integer.")

    model = load_dac_model(args.weights)
    model.to(args.device)
    model.eval()

    signal = AudioSignal.load_from_file_with_ffmpeg(str(args.input))
    if signal.audio_data.shape[0] != 1:
        raise ValueError("Only one input audio stream is supported.")
    channels = signal.audio_data.shape[1]
    if channels == 2:
        signal.audio_data = signal.audio_data.mean(dim=1, keepdim=True)
    elif channels != 1:
        raise ValueError(f"Expected mono or stereo input; found {channels} channels.")

    duration_micros = round(signal.signal_length * 1_000_000 / signal.sample_rate)
    signal = signal.ffmpeg_resample(SAMPLE_RATE)
    signal.normalize(-16)
    signal.ensure_max_of_audio()
    padded_sample_count = math.ceil(signal.signal_length / HOP_LENGTH) * HOP_LENGTH
    if padded_sample_count > signal.signal_length:
        signal.zero_pad_to(padded_sample_count)

    frame_count = padded_sample_count // HOP_LENGTH
    chunk_frame_count = args.chunk_seconds * FRAME_RATE
    args.tokens_out.parent.mkdir(parents=True, exist_ok=True)
    args.metadata_out.parent.mkdir(parents=True, exist_ok=True)
    with args.tokens_out.open("wb") as token_output:
        for core_start, core_end, input_start, input_end in contextual_frame_ranges(
            frame_count,
            chunk_frame_count,
            CONTEXT_FRAMES,
        ):
            input_audio = signal.audio_data[
                ...,
                input_start * HOP_LENGTH : input_end * HOP_LENGTH,
            ].to(args.device)
            with torch.inference_mode():
                encoded = model.encode(
                    input_audio,
                    n_quantizers=CODEBOOK_COUNT,
                    return_dict=True,
                )
            codes = encoded.audio_codes
            if codes.ndim != 3 or codes.shape[0] != 1 or codes.shape[1] != CODEBOOK_COUNT:
                raise RuntimeError(f"Unexpected DAC token tensor shape: {tuple(codes.shape)}.")
            if codes.shape[2] != input_end - input_start:
                raise RuntimeError("DAC encoder frame count does not match the input chunk length.")

            core_codes = codes[
                0,
                :,
                core_start - input_start : core_end - input_start,
            ].cpu().numpy()
            if core_codes.shape[1] != core_end - core_start:
                raise RuntimeError("DAC encoder returned an incomplete core frame range.")
            if np.any(core_codes < 0) or np.any(core_codes >= CODEBOOK_SIZE):
                raise RuntimeError("DAC encoder returned out-of-range token indices.")
            frame_major = np.ascontiguousarray(core_codes.transpose(1, 0), dtype=">u2")
            frame_major.tofile(token_output)
            del frame_major, core_codes, codes, encoded, input_audio

    args.metadata_out.write_text(
        json.dumps(
            {
                "sampleRate": SAMPLE_RATE,
                "frameRate": FRAME_RATE,
                "samplesPerFrame": HOP_LENGTH,
                "frameCount": frame_count,
                "codebookCount": CODEBOOK_COUNT,
                "bitsPerToken": 10,
                "durationMicros": duration_micros,
                "inputChannels": channels,
            },
            separators=(",", ":"),
        ),
        encoding="utf-8",
    )


def probe_input_channels(input_path):
    result = subprocess.run(
        (
            "ffprobe", "-v", "error", "-select_streams", "a:0",
            "-show_entries", "stream=channels",
            "-of", "default=noprint_wrappers=1:nokey=1", str(input_path),
        ),
        capture_output=True,
        text=True,
        check=True,
    )
    try:
        channels = int(result.stdout.strip().splitlines()[0])
    except (ValueError, IndexError) as error:
        raise RuntimeError("Could not determine the input audio channel count.") from error
    if channels not in (1, 2):
        raise ValueError(f"Expected mono or stereo input; found {channels} channels.")
    return channels


def encode_16khz(args):
    if not args.input.is_file():
        raise FileNotFoundError(f"Audio input does not exist: {args.input}")
    if args.device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA was requested, but PyTorch reports that CUDA is unavailable.")
    if args.chunk_seconds < 1:
        raise ValueError("--chunk-seconds must be a positive integer.")

    sample_rate = 16_000
    hop_length = 320
    frame_rate = 50
    codebook_count = 12
    codebook_size = 1024
    input_channels = probe_input_channels(args.input)
    decoded = subprocess.run(
        (
            "ffmpeg", "-hide_banner", "-v", "error", "-i", str(args.input),
            "-map", "0:a:0", "-vn", "-af", "pan=mono|c0=c0,highpass=f=40",
            "-ar", str(sample_rate), "-ac", "1", "-f", "f32le", "-",
        ),
        capture_output=True,
        check=True,
    )
    audio = np.frombuffer(decoded.stdout, dtype="<f4").copy()
    if audio.size == 0:
        raise RuntimeError("FFmpeg produced no audio samples.")

    model = dac.model.DAC.load(str(args.weights)).to(args.device).eval()
    chunk_frames = args.chunk_seconds * frame_rate
    chunk_samples = chunk_frames * hop_length
    frame_count = 0
    args.tokens_out.parent.mkdir(parents=True, exist_ok=True)

    with args.tokens_out.open("wb") as token_output:
        with torch.inference_mode():
            for start in range(0, audio.size, chunk_samples):
                segment = audio[start : start + chunk_samples]
                waveform = torch.from_numpy(segment).unsqueeze(0).unsqueeze(0).to(args.device)
                encoded = model.encode(
                    waveform,
                    sample_rate=sample_rate,
                    n_quantizers=codebook_count,
                )
                codes = encoded["codes"]
                if codes.ndim != 3 or codes.shape[0] != 1 or codes.shape[1] != codebook_count:
                    raise RuntimeError(f"Unexpected 16 kHz DAC token tensor shape: {tuple(codes.shape)}.")
                frame_major = codes[0].transpose(0, 1).detach().cpu().numpy()
                if np.any(frame_major < 0) or np.any(frame_major >= codebook_size):
                    raise RuntimeError("DAC encoder returned out-of-range token indices.")
                frame_major = np.ascontiguousarray(frame_major, dtype=">u2")
                token_output.write(frame_major.tobytes())
                frame_count += frame_major.shape[0]
                del waveform, encoded, codes, frame_major

    if frame_count < 1 or frame_count > 0xffffffff:
        raise RuntimeError("DAC encoder returned an invalid frame count.")
    args.metadata_out.parent.mkdir(parents=True, exist_ok=True)
    args.metadata_out.write_text(
        json.dumps(
            {
                "sampleRate": sample_rate,
                "frameRate": frame_rate,
                "samplesPerFrame": hop_length,
                "frameCount": frame_count,
                "codebookCount": codebook_count,
                "bitsPerToken": 10,
                "durationMicros": round(audio.size * 1_000_000 / sample_rate),
                "inputChannels": input_channels,
            },
            separators=(",", ":"),
        ),
        encoding="utf-8",
    )


def main():
    args = parse_args()
    if args.sample_rate == 16_000:
        encode_16khz(args)
    else:
        encode_44khz(args)


if __name__ == "__main__":
    main()
