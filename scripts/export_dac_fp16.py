#!/usr/bin/env python3
import argparse
from pathlib import Path

import onnx
from onnxconverter_common import float16


def shape_signature(value):
    return tuple(
        dimension.dim_param or (
            dimension.dim_value if dimension.HasField('dim_value') else None
        )
        for dimension in value.type.tensor_type.shape.dim
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--input', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    args = parser.parse_args()

    if not args.input.is_file():
        raise FileNotFoundError(f'FP32 decoder does not exist: {args.input}')

    model = onnx.load(str(args.input))
    original_inputs = {
        value.name: shape_signature(value) for value in model.graph.input
    }
    original_outputs = {
        value.name: shape_signature(value) for value in model.graph.output
    }

    converted = float16.convert_float_to_float16(
        model,
        keep_io_types=True,
        op_block_list=['ConvTranspose'],
    )
    onnx.checker.check_model(converted)

    for value in [*converted.graph.input, *converted.graph.output]:
        if value.type.tensor_type.elem_type != onnx.TensorProto.FLOAT:
            raise RuntimeError(
                f'FP16 conversion changed external tensor type: {value.name}.'
            )

    converted_inputs = {
        value.name: shape_signature(value) for value in converted.graph.input
    }
    converted_outputs = {
        value.name: shape_signature(value) for value in converted.graph.output
    }
    if converted_inputs != original_inputs or converted_outputs != original_outputs:
        raise RuntimeError('FP16 conversion changed decoder input/output shapes.')

    fp16_initializers = sum(
        initializer.data_type == onnx.TensorProto.FLOAT16
        for initializer in converted.graph.initializer
    )
    if fp16_initializers == 0:
        raise RuntimeError('FP16 conversion did not convert any decoder weights.')

    args.output.parent.mkdir(parents=True, exist_ok=True)
    onnx.save(converted, str(args.output))
    print(
        f'FP16 decoder exported ({fp16_initializers} FP16 initializers): '
        f'{args.output}'
    )


if __name__ == '__main__':
    main()
