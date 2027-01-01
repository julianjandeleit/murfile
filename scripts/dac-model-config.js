export const DAC_16K_WEIGHTS_URL = 'https://github.com/descriptinc/descript-audio-codec/releases/download/0.0.5/weights_16khz.pth';
export const DAC_16K_WEIGHTS_SHA256 = '95ab7176b67137d4d4c6c54b8d6ef3cea797faec228cb03ad084badcad570b4d';

export const DAC_16K_MODEL_FILES = Object.freeze({
  manifest: 'dac_16k_manifest.json',
  quantizer: 'dac_16k_quantizer.onnx',
  decoder: 'dac_16k_decoder.onnx',
  decoderFp16: 'dac_16k_decoder_fp16.onnx',
});
