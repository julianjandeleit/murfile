#!/usr/bin/env python3
"""Export the pinned Hugging Face DAC 44.1 kHz code-to-latent and decoder graphs."""

import argparse
from pathlib import Path

import torch
import torch.nn as nn


class CodesToLatent(nn.Module):
    """Export DAC's native from_codes operation without copying weight-normalized layers."""

    def __init__(self, quantizer):
        super().__init__()
        self.quantizers = quantizer.quantizers

    def forward(self, codes):
        z = None
        for index, quantizer in enumerate(self.quantizers):
            code_vectors = quantizer.codebook(codes[:, index, :]).transpose(1, 2)
            projected = quantizer.out_proj(code_vectors)
            z = projected if z is None else z + projected
        return z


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
    parser.add_argument("--sample-rate", type=int, choices=(16000, 44100), default=16000)
    parser.add_argument("--fp16", action="store_true", help="Also export an FP16 decoder with FP32 input/output.")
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


def verify_16khz_export(model, module, component, codebook_count, frame_count):
    generator = torch.Generator(device="cpu").manual_seed(12345)
    codes = torch.randint(
        0,
        1024,
        (1, codebook_count, frame_count),
        dtype=torch.int64,
        generator=generator,
    )

    with torch.inference_mode():
        latent = model.quantizer.from_codes(codes)[0]
        if component == "quantizer":
            actual = module(codes)
            expected = latent
        else:
            actual = module(latent)
            expected = model.decode(latent)["audio"]

    torch.testing.assert_close(actual, expected, rtol=1e-5, atol=1e-6)
    maximum_error = (actual - expected).abs().max().item()
    print(f"16 kHz {component} PyTorch parity verified (max abs error: {maximum_error:.3e}).")


def export_fp16_decoder(source_path, target_path):
    try:
        import onnx
        from onnxconverter_common import float16
    except ImportError as error:
        raise SystemExit(
            "FP16 export requires onnx and onnxconverter-common; install with "
            "python -m pip install onnx onnxconverter-common."
        ) from error

    model = onnx.load(str(source_path))

    def shape_signature(value):
        return tuple(
            dimension.dim_param or (
                dimension.dim_value if dimension.HasField("dim_value") else None
            )
            for dimension in value.type.tensor_type.shape.dim
        )

    original_inputs = {
        value.name: shape_signature(value) for value in model.graph.input
    }
    original_outputs = {
        value.name: shape_signature(value) for value in model.graph.output
    }

    converted = float16.convert_float_to_float16(
        model,
        keep_io_types=True,
        op_block_list=["ConvTranspose"],
    )
    onnx.checker.check_model(converted)

    for value in [*converted.graph.input, *converted.graph.output]:
        if value.type.tensor_type.elem_type != onnx.TensorProto.FLOAT:
            raise RuntimeError(f"FP16 conversion changed external tensor type: {value.name}.")

    converted_inputs = {
        value.name: shape_signature(value) for value in converted.graph.input
    }
    converted_outputs = {
        value.name: shape_signature(value) for value in converted.graph.output
    }
    if converted_inputs != original_inputs or converted_outputs != original_outputs:
        raise RuntimeError("FP16 conversion changed the decoder's input/output shapes.")

    fp16_initializers = sum(
        initializer.data_type == onnx.TensorProto.FLOAT16
        for initializer in converted.graph.initializer
    )
    if fp16_initializers == 0:
        raise RuntimeError("FP16 conversion did not convert any decoder weights.")

    onnx.save(converted, str(target_path))
    print(f"FP16 decoder exported ({fp16_initializers} FP16 initializers): {target_path}")


def main():
    args = parse_args()
    if args.frame_count < 1:
        raise ValueError("--frame-count must be positive.")

    if args.sample_rate == 16000:
        try:
            import dac
        except ImportError as error:
            raise SystemExit(
                "The 16 kHz DAC package is missing; install the pinned DAC dependencies."
            ) from error
        model = dac.model.DAC.load(str(args.weights))
        expected = (16000, 320, 12, 1024)
        actual = (
            int(model.sample_rate),
            int(model.hop_length),
            int(model.n_codebooks),
            int(model.codebook_size),
        )
        if actual != expected:
            raise RuntimeError(f"The supplied checkpoint is not the pinned 16 kHz DAC profile: {actual}.")
        codebook_count = 12
        code_dtype = torch.int64
        prefix = "dac_16k"
    else:
        from dac_hf_model import CODEBOOK_COUNT, load_dac_model
        model = load_dac_model(args.weights)
        codebook_count = CODEBOOK_COUNT
        code_dtype = torch.int32
        prefix = "dac_44khz"

    model.eval()
    quantizers = model.quantizer.quantizers
    if len(quantizers) != codebook_count:
        raise RuntimeError(f"Expected {codebook_count} DAC codebooks, found {len(quantizers)}.")
    latent_channels = int(quantizers[0].out_proj.weight.shape[0])
    if latent_channels != 1024:
        raise RuntimeError(f"Expected 1024 DAC latent channels, found {latent_channels}.")

    args.out.mkdir(parents=True, exist_ok=True)
    frame_count = args.frame_count
    if args.component == "quantizer":
        quantizer = CodesToLatent(model.quantizer)
        quantizer.eval()
        if args.sample_rate == 16000:
            verify_16khz_export(model, quantizer, "quantizer", codebook_count, frame_count)
        codes = torch.zeros((1, codebook_count, frame_count), dtype=code_dtype)
        quantizer_path = args.out / f"{prefix}_quantizer.onnx"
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
        z = torch.zeros((1, latent_channels, frame_count), dtype=torch.float32)
        decoder = LatentToAudio(model.decoder)
        decoder.eval()
        if args.sample_rate == 16000:
            verify_16khz_export(model, decoder, "decoder", codebook_count, frame_count)
        decoder_path = args.out / f"{prefix}_decoder.onnx"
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
        if args.fp16:
            fp16_path = args.out / f"{prefix}_decoder_fp16.onnx"
            export_fp16_decoder(decoder_path, fp16_path)


if __name__ == "__main__":
    main()
