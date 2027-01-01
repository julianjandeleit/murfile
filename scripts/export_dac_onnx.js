#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DAC_16K_WEIGHTS_SHA256 as MODEL_16K_SHA256 } from './dac-model-config.js';

const MODEL_44K_SHA256 = '6128ebff483a41422b0164d079a3773b0d8d82e64c4293d775994cbf8baf913a';
const MODEL_REVISION = 'c1bc521685adf9cfe247bc39a5ca58917eda1ac4';

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (name === '--fp16') {
      if (options.fp16) throw new Error('--fp16 may only be specified once.');
      options.fp16 = true;
      continue;
    }
    if (name === '--ort-fp16') {
      if (options.ort_fp16) throw new Error('--ort-fp16 may only be specified once.');
      options.ort_fp16 = true;
      continue;
    }
    if (!['--weights', '--out', '--python', '--frame-count', '--sample-rate'].includes(name)) {
      throw new Error(`Unknown option: ${name}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}.`);
    options[name.slice(2).replaceAll('-', '_')] = value;
    index += 1;
  }
  if (!options.weights || !options.out) {
    throw new Error('Usage: npm run export:dac-onnx -- --weights <checkpoint-file-or-model-directory> --out <directory> [--sample-rate 16000|44100] [--python <executable>] [--fp16] [--ort-fp16]');
  }
  return options;
}

async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function runPython(python, script, args) {
  const result = spawnSync(python, [script, ...args], {
    encoding: 'utf8',
    stdio: 'inherit',
  });
  if (result.error) throw new Error(`Could not run ${python}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`DAC ${args[args.indexOf('--component') + 1]} export failed.`);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const weights = resolve(options.weights);
  const output = resolve(options.out);
  const python = options.python ?? process.env.PYTHON ?? 'python3';
  const frameCount = options.frame_count ?? '32';
  const sampleRate = Number(options.sample_rate ?? '16000');
  if (![16000, 44100].includes(sampleRate)) {
    throw new Error('--sample-rate must be 16000 or 44100.');
  }
  if (options.ort_fp16 && (!options.fp16 || sampleRate !== 16000)) {
    throw new Error('--ort-fp16 requires --fp16 and --sample-rate 16000.');
  }

  const script = fileURLToPath(new URL('./export_dac_onnx.py', import.meta.url));
  await mkdir(output, { recursive: true });

  const is16k = sampleRate === 16000;
  const modelSha256 = is16k ? MODEL_16K_SHA256 : MODEL_44K_SHA256;
  const weightsPath = is16k ? weights : join(weights, 'model.safetensors');
  if (await sha256File(weightsPath) !== modelSha256) {
    throw new Error(`DAC weights do not match the pinned ${is16k ? '16 kHz 0.0.5' : '44.1 kHz Hugging Face'} model.`);
  }

  for (const component of ['quantizer', 'decoder']) {
    const args = [
      '--weights', weights,
      '--out', output,
      '--component', component,
      '--sample-rate', String(sampleRate),
      '--frame-count', frameCount,
    ];
    runPython(python, script, args);
  }

  const prefix = is16k ? 'dac_16k' : 'dac_44khz';
  const quantizerPath = join(output, `${prefix}_quantizer.onnx`);
  const decoderPath = join(output, `${prefix}_decoder.onnx`);

  if (options.fp16) {
    const fp16Path = join(output, `${prefix}_decoder_fp16.onnx`);
    const fp16Python = process.env.DAC_FP16_PYTHON ?? python;
    const fp16Script = fileURLToPath(new URL('./export_dac_fp16.py', import.meta.url));
    console.log('\n=== Converting decoder to FP16 in the isolated converter environment ===\n');
    const conversion = spawnSync(fp16Python, [
      fp16Script,
      '--input', decoderPath,
      '--output', fp16Path,
    ], {
      stdio: 'inherit',
    });
    if (conversion.error) {
      throw new Error(`Could not run FP16 converter: ${conversion.error.message}`);
    }
    if (conversion.status !== 0) {
      throw new Error('FP16 decoder conversion failed.');
    }
  }
  const profile = is16k ? {
    model: 'descript-audio-codec',
    release: '0.0.5',
    modelType: '16khz',
    sampleRate: 16_000,
    hopLength: 320,
    frameRate: 50,
    frameRateNumerator: 16_000,
    frameRateDenominator: 320,
    codebookCount: 12,
    codebookSize: 1024,
    latentChannels: 1024,
    quantizerInputType: 'int64',
  } : {
    model: 'descript/dac_44khz',
    release: MODEL_REVISION,
    modelType: '44.1khz',
    sampleRate: 44_100,
    hopLength: 512,
    frameRate: 86,
    frameRateNumerator: 44_100,
    frameRateDenominator: 512,
    codebookCount: 9,
    codebookSize: 1024,
    latentChannels: 1024,
    quantizerInputType: 'int32',
  };
  let ortFp16Path;
  if (options.ort_fp16) {
    const fp16Path = join(output, `${prefix}_decoder_fp16.onnx`);
    console.log('\n=== Converting FP16 decoder to ORT format ===\n');
    const ortPython = process.env.DAC_ORT_PYTHON ?? python;
    const conversion = spawnSync(ortPython, [
      '-m',
      'onnxruntime.tools.convert_onnx_models_to_ort',
      fp16Path,
      '--optimization_style',
      'Fixed',
    ], {
      cwd: output,
      stdio: 'inherit',
    });
    if (conversion.error) {
      throw new Error(`Could not run ONNX Runtime ORT converter: ${conversion.error.message}`);
    }
    if (conversion.status !== 0) {
      throw new Error('FP16 ORT conversion failed. Check the separate DAC_ORT_PYTHON environment and requirements-dac-ort.txt.');
    }
    ortFp16Path = fp16Path.replace(/\.onnx$/i, '.ort');
    const ortInfo = await stat(ortFp16Path);
    if (!ortInfo.isFile() || ortInfo.size === 0) {
      throw new Error(`ORT converter did not produce a valid model: ${ortFp16Path}`);
    }
    console.log(`ORT model created: ${ortFp16Path} (${(ortInfo.size / 1_048_576).toFixed(1)} MiB)`);
  }

  const manifest = {
    ...profile,
    weightsSha256: modelSha256,
    quantizerSha256: await sha256File(quantizerPath),
    decoderSha256: await sha256File(decoderPath),
    ...(options.fp16 ? {
      decoderFp16File: `${prefix}_decoder_fp16.onnx`,
      decoderFp16Sha256: await sha256File(join(output, `${prefix}_decoder_fp16.onnx`)),
    } : {}),
    ...(options.ort_fp16 ? {
      decoderFp16OrtFile: `${prefix}_decoder_fp16.ort`,
      decoderFp16OrtSha256: await sha256File(ortFp16Path),
    } : {}),
    exportFrameCount: Number(frameCount),
    opset: 17,
  };
  await writeFile(
    join(output, `${prefix}_manifest.json`),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  console.log(`DAC ${profile.modelType} ONNX artifacts and verified manifest written to ${output}`);
}

main().catch((error) => {
  console.error(`export-dac-onnx: ${error.message}`);
  process.exitCode = 1;
});
