#!/usr/bin/env python3
"""Encode audio with the pinned Descript DAC model and export frame-major tokens."""

import argparse
import hashlib
import json
from pathlib import Path

try:
    import numpy as np
    import torch
    from audiotools import AudioSignal
    from dac.model import DAC
    from dac.utils.encode import process as encode_signal
except ImportError as error:
    raise SystemExit(
        "DAC encoder dependencies are missing; install them with "
        "`python -m pip install -r requirements-dac.txt`."
    ) from error

SAMPLE_RATE = 16_000
HOP_LENGTH = 320
FRAME_RATE = SAMPLE_RATE // HOP_LENGTH
CODEBOOK_COUNT = 12
CODEBOOK_SIZE = 1024
WEIGHTS_SHA256 = "95ab7176b67137d4d4c6c54b8d6ef3cea797faec228cb03ad084badcad570b4d"


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True, type=Path)
    parser.add_argument("--weights", required=True, type=Path)
    parser.add_argument("--tokens-out", required=True, type=Path)
    parser.add_argument("--metadata-out", required=True, type=Path)
    parser.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    return parser.parse_args()


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def main():
    args = parse_args()
    if not args.input.is_file():
        raise FileNotFoundError(f"Audio input does not exist: {args.input}")
    if not args.weights.is_file():
        raise FileNotFoundError(f"DAC weights do not exist: {args.weights}")
    if sha256_file(args.weights) != WEIGHTS_SHA256:
        raise ValueError("DAC weights do not match official 16 kHz release 0.0.5.")
    if args.device == "cuda" and not torch.cuda.is_available():
        raise RuntimeError("CUDA was requested, but PyTorch reports that CUDA is unavailable.")

    model = DAC.load(str(args.weights.resolve()))
    if (model.sample_rate, model.hop_length, model.n_codebooks, model.codebook_size) != (
        SAMPLE_RATE,
        HOP_LENGTH,
        CODEBOOK_COUNT,
        CODEBOOK_SIZE,
    ):
        raise RuntimeError("The supplied weights do not match the pinned DAC 16 kHz profile.")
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
    encoded = encode_signal(signal, args.device, model, n_quantizers=CODEBOOK_COUNT)
    codes = encoded["codes"]
    if codes.ndim != 3 or codes.shape[0] != 1 or codes.shape[1] != CODEBOOK_COUNT:
        raise RuntimeError(f"Unexpected DAC token tensor shape: {codes.shape}.")
    if codes.shape[2] < 1 or np.any(codes < 0) or np.any(codes >= CODEBOOK_SIZE):
        raise RuntimeError("DAC encoder returned an empty or out-of-range token sequence.")

    frame_count = int(codes.shape[2])
    frame_major = np.ascontiguousarray(codes[0].transpose(1, 0), dtype=">u2")
    args.tokens_out.parent.mkdir(parents=True, exist_ok=True)
    args.metadata_out.parent.mkdir(parents=True, exist_ok=True)
    frame_major.tofile(args.tokens_out)
    args.metadata_out.write_text(
        json.dumps(
            {
                "sampleRate": SAMPLE_RATE,
                "frameRate": FRAME_RATE,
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


if __name__ == "__main__":
    main()
