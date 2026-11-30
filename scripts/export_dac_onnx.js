#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MODEL_SHA256 = '95ab7176b67137d4d4c6c54b8d6ef3cea797faec228cb03ad084badcad570b4d';

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index];
    if (!['--weights', '--out', '--python', '--frame-count'].includes(name)) {
      throw new Error(`Unknown option: ${name}`);
    }
    const value = argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${name}.`);
    options[name.slice(2).replaceAll('-', '_')] = value;
    index += 1;
  }
  if (!options.weights || !options.out) {
    throw new Error('Usage: npm run export:dac-onnx -- --weights <weights_16khz.pth> --out <directory>');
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
  const script = fileURLToPath(new URL('./export_dac_onnx.py', import.meta.url));
  await mkdir(output, { recursive: true });

  for (const component of ['quantizer', 'decoder']) {
    runPython(python, script, [
      '--weights', weights,
      '--out', output,
      '--component', component,
      '--frame-count', frameCount,
    ]);
  }

  const quantizerPath = resolve(output, 'dac_16k_quantizer.onnx');
  const decoderPath = resolve(output, 'dac_16k_decoder.onnx');
  const manifest = {
    model: 'descript-audio-codec',
    release: '0.0.5',
    modelType: '16khz',
    weightsSha256: MODEL_SHA256,
    quantizerSha256: await sha256File(quantizerPath),
    decoderSha256: await sha256File(decoderPath),
    sampleRate: 16_000,
    hopLength: 320,
    frameRate: 50,
    codebookCount: 12,
    codebookSize: 1024,
    latentChannels: 1024,
    exportFrameCount: Number(frameCount),
    opset: 17,
  };
  await writeFile(
    resolve(output, 'dac_16k_manifest.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
    'utf8',
  );
  console.log(`DAC ONNX artifacts and verified manifest written to ${output}`);
}

main().catch((error) => {
  console.error(`export-dac-onnx: ${error.message}`);
  process.exitCode = 1;
});
