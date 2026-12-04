#!/usr/bin/env python3
"""Decode SBAC token indices with the pinned Hugging Face DAC 44.1 kHz model."""

import argparse
from pathlib import Path
import sys

try:
    import numpy as np
    import soundfile as sf
    import torch
except ImportError as error:
    raise SystemExit(
        "DAC decoder dependencies are missing; install them with "
        "`python -m pip install -r requirements-dac.txt`."
    ) from error

from dac_hf_model import (
    CODEBOOK_COUNT,
    CODEBOOK_SIZE,
    HOP_LENGTH,
    SAMPLE_RATE,
    load_dac_model,
)

CORE_FRAMES = 172
CONTEXT_FRAMES = 20


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--tokens", required=True, type=Path)
    parser.add_argument("--weights", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--frame-count", required=True, type=int)
    parser.add_argument("--sample-count", required=True, type=int)
    parser.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    parser.add_argument("--sample-rate", type=int, choices=(16000, 44100), required=True)
    parser.add_argument("--incremental", action="store_true")
    return parser.parse_args()


def decode_44khz(args):
    if not args.tokens.is_file():
        raise FileNotFoundError(f"SBAC token data does not exist: {args.tokens}")
    if args.device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA was requested, but PyTorch reports that CUDA is unavailable.")
    if args.frame_count < 1 or args.sample_count < 1:
        raise ValueError("SBAC frame and sample counts must be positive.")
    if not (args.frame_count - 1) * HOP_LENGTH < args.sample_count <= args.frame_count * HOP_LENGTH:
        raise ValueError("SBAC duration does not match the samples represented by its DAC frames.")

    token_values = np.fromfile(args.tokens, dtype=">u2")
    if token_values.size != args.frame_count * CODEBOOK_COUNT:
        raise ValueError("SBAC token data length does not match its frame count.")
    if np.any(token_values >= CODEBOOK_SIZE):
        raise ValueError("SBAC token data contains an out-of-range DAC code.")
    model = load_dac_model(args.weights)
    model.to(args.device)
    model.eval()

    if args.incremental:
        token_frames = token_values.reshape(args.frame_count, CODEBOOK_COUNT)
        for core_start in range(0, args.frame_count, CORE_FRAMES):
            core_end = min(core_start + CORE_FRAMES, args.frame_count)
            input_start = max(0, core_start - CONTEXT_FRAMES)
            input_end = min(args.frame_count, core_end + CONTEXT_FRAMES)
            left_context = core_start - input_start
            left_padding = CONTEXT_FRAMES - left_context
            window_frame_count = CONTEXT_FRAMES + core_end - core_start + CONTEXT_FRAMES
            window = np.zeros((window_frame_count, CODEBOOK_COUNT), dtype=np.int64)
            window[left_padding : left_padding + input_end - input_start] = token_frames[input_start:input_end]
            codes = torch.from_numpy(window.transpose().copy()).unsqueeze(0).to(args.device)

            with torch.inference_mode():
                decoded = model.decode(audio_codes=codes, return_dict=True).audio_values[0]
            crop_start = CONTEXT_FRAMES * HOP_LENGTH
            crop_end = crop_start + (core_end - core_start) * HOP_LENGTH
            core_audio = decoded[crop_start:crop_end]
            remaining_samples = args.sample_count - core_start * HOP_LENGTH
            output_samples = min(core_audio.shape[0], remaining_samples)
            if output_samples < 1:
                raise RuntimeError("DAC decoder produced no samples for an encoded frame range.")
            audio = core_audio[:output_samples].cpu().numpy().astype("<f4", copy=False)
            sys.stdout.buffer.write(audio.tobytes())
            sys.stdout.buffer.flush()
            del audio, core_audio, decoded, codes, window
    else:
        codes = torch.from_numpy(
            token_values.reshape(args.frame_count, CODEBOOK_COUNT)
            .transpose()
            .astype(np.int64, copy=True)
        ).unsqueeze(0).to(args.device)
        with torch.inference_mode():
            decoded = model.decode(audio_codes=codes, return_dict=True).audio_values[0]
            audio = decoded[:args.sample_count].cpu().numpy()

        args.output.parent.mkdir(parents=True, exist_ok=True)
        sf.write(args.output, audio, SAMPLE_RATE, format="WAV", subtype="FLOAT")


def decode_16khz(args):
    from dac.model import DAC

    sample_rate = 16_000
    hop_length = 320
    codebook_count = 12
    codebook_size = 1024
    core_frames = 100
    context_frames = 20

    if not args.tokens.is_file():
        raise FileNotFoundError(f"SBAC token data does not exist: {args.tokens}")
    if args.device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA was requested, but PyTorch reports that CUDA is unavailable.")
    if args.frame_count < 1 or args.sample_count < 1:
        raise ValueError("SBAC frame and sample counts must be positive.")
    if not (args.frame_count - 1) * hop_length < args.sample_count <= args.frame_count * hop_length:
        raise ValueError("SBAC duration does not match the samples represented by its DAC frames.")

    token_values = np.fromfile(args.tokens, dtype=">u2")
    if token_values.size != args.frame_count * codebook_count:
        raise ValueError("SBAC token data length does not match its frame count.")
    if np.any(token_values >= codebook_size):
        raise ValueError("SBAC token data contains an out-of-range DAC code.")

    model = DAC.load(str(args.weights)).to(args.device).eval()
    if args.incremental:
        token_frames = token_values.reshape(args.frame_count, codebook_count)
        for core_start in range(0, args.frame_count, core_frames):
            core_end = min(core_start + core_frames, args.frame_count)
            input_start = max(0, core_start - context_frames)
            input_end = min(args.frame_count, core_end + context_frames)
            left_context = core_start - input_start
            left_padding = context_frames - left_context
            window_frame_count = context_frames + core_end - core_start + context_frames
            window = np.zeros((window_frame_count, codebook_count), dtype=np.int64)
            window[left_padding : left_padding + input_end - input_start] = token_frames[input_start:input_end]
            codes = torch.from_numpy(window.transpose().copy()).unsqueeze(0).to(args.device)

            with torch.inference_mode():
                z, _, _ = model.quantizer.from_codes(codes)
                decoded = model.decode(z)["audio"].squeeze()
            crop_start = context_frames * hop_length
            crop_end = crop_start + (core_end - core_start) * hop_length
            core_audio = decoded[crop_start:crop_end]
            remaining_samples = args.sample_count - core_start * hop_length
            output_samples = min(core_audio.shape[0], remaining_samples)
            if output_samples < 1:
                raise RuntimeError("DAC decoder produced no samples for an encoded frame range.")
            audio = core_audio[:output_samples].cpu().numpy().astype("<f4", copy=False)
            sys.stdout.buffer.write(audio.tobytes())
            sys.stdout.buffer.flush()
            del audio, core_audio, decoded, z, codes, window
    else:
        codes = torch.from_numpy(
            token_values.reshape(args.frame_count, codebook_count)
            .transpose()
            .astype(np.int64, copy=True)
        ).unsqueeze(0).to(args.device)
        with torch.inference_mode():
            z, _, _ = model.quantizer.from_codes(codes)
            decoded = model.decode(z)["audio"].squeeze()
            audio = decoded[:args.sample_count].cpu().numpy().astype("<f4", copy=False)

        args.output.parent.mkdir(parents=True, exist_ok=True)
        sf.write(args.output, audio, sample_rate, format="WAV", subtype="FLOAT")


def main():
    args = parse_args()
    if args.sample_rate == 16_000:
        decode_16khz(args)
    else:
        decode_44khz(args)


if __name__ == "__main__":
    main()
