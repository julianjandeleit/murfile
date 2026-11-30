#!/usr/bin/env python3
"""Export the pinned DAC 16 kHz code-to-latent and latent-to-audio graphs."""

import argparse
import hashlib
from pathlib import Path

import torch
import torch.nn as nn
from dac.model import DAC


WEIGHTS_SHA256 = "95ab7176b67137d4d4c6c54b8d6ef3cea797faec228cb03ad084badcad570b4d"
SAMPLE_RATE = 16_000
HOP_LENGTH = 320
CODEBOOK_COUNT = 12
CODEBOOK_SIZE = 1024


def sha256_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


class CodesToLatent(nn.Module):
    def __init__(self, quantizer):
        super().__init__()
        self.quantizers = nn.ModuleList([
            CopyVectorQuantizer(q) for q in quantizer.quantizers
        ])

    def forward(self, codes):
        z = None
        for index, quantizer in enumerate(self.quantizers):
            projected = quantizer(codes[:, index, :])
            z = projected if z is None else z + projected
        return z


class CopyVectorQuantizer(nn.Module):
    def __init__(self, quantizer):
        super().__init__()
        self.codebook = nn.Embedding(
            quantizer.codebook_size,
            quantizer.codebook_dim,
        )
        self.codebook.weight = nn.Parameter(quantizer.codebook.weight.detach().clone())
        self.out_proj = nn.Conv1d(
            quantizer.codebook_dim,
            quantizer.out_proj.weight.shape[0],
            kernel_size=1,
        )
        self.out_proj.weight = nn.Parameter(quantizer.out_proj.weight.detach().clone())
        if quantizer.out_proj.bias is not None:
            self.out_proj.bias = nn.Parameter(quantizer.out_proj.bias.detach().clone())

    def forward(self, codes):
        latent = self.codebook(codes.to(torch.int64))
        latent = latent.transpose(1, 2)
        return self.out_proj(latent)


class LatentToAudio(nn.Module):
    def __init__(self, decoder):
        super().__init__()
        self.decoder = decoder

    def forward(self, z):
        return self.decoder(z)


def parse_args():
    parser = argparse.ArgumentParser()
    parser.add_argument("--weights", required=True, type=Path)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--component", choices=("quantizer", "decoder"), required=True)
    parser.add_argument("--frame-count", type=int, default=32)
    return parser.parse_args()


def export_onnx(module, path, example_inputs, input_names, output_names, dynamic_axes):
    torch.onnx.export(
        module,
        example_inputs,
        str(path),
        export_params=True,
        opset_version=17,
        do_constant_folding=True,
        input_names=input_names,
        output_names=output_names,
        dynamic_axes=dynamic_axes,
    )


def main():
    args = parse_args()
    if not args.weights.is_file():
        raise FileNotFoundError(f"DAC weights do not exist: {args.weights}")
    if sha256_file(args.weights) != WEIGHTS_SHA256:
        raise ValueError("DAC weights do not match official 16 kHz release 0.0.5.")
    if args.frame_count < 1:
        raise ValueError("--frame-count must be positive.")

    model = DAC.load(str(args.weights.resolve()))
    if (model.sample_rate, model.hop_length, model.n_codebooks, model.codebook_size) != (
        SAMPLE_RATE,
        HOP_LENGTH,
        CODEBOOK_COUNT,
        CODEBOOK_SIZE,
    ):
        raise RuntimeError("The supplied weights do not match the pinned DAC 16 kHz profile.")
    model.eval()

    args.out.mkdir(parents=True, exist_ok=True)
    frame_count = args.frame_count
    if args.component == "quantizer":
        quantizer = CodesToLatent(model.quantizer)
        quantizer.eval()
        codes = torch.zeros((1, CODEBOOK_COUNT, frame_count), dtype=torch.int32)
        quantizer_path = args.out / "dac_16k_quantizer.onnx"
        export_onnx(
            quantizer,
            quantizer_path,
            (codes,),
            ["codes"],
            ["z"],
            {
                "codes": {0: "batch", 2: "frames"},
                "z": {0: "batch", 2: "frames"},
            },
        )
        print(f"Exported quantizer graph: {quantizer_path}")
    else:
        latent_channels = model.quantizer.quantizers[0].out_proj.weight.shape[0]
        z = torch.zeros((1, latent_channels, frame_count), dtype=torch.float32)
        decoder = LatentToAudio(model.decoder)
        decoder.eval()
        decoder_path = args.out / "dac_16k_decoder.onnx"
        export_onnx(
            decoder,
            decoder_path,
            (z,),
            ["z"],
            ["audio"],
            {
                "z": {0: "batch", 2: "frames"},
                "audio": {0: "batch", 2: "samples"},
            },
        )
        print(f"Exported decoder graph: {decoder_path}")


if __name__ == "__main__":
    main()
