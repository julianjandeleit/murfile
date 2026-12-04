#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import {
  createSoundbookSbacPagePlan,
  encodeSoundbookSbacPage,
} from '../src/soundbook-encoder.js';
import {
  createSbacContainer,
  parseSbacContainer,
  SOUNDBOOK_DAC_PROFILE_ID,
  SOUNDBOOK_DAC_16K_PROFILE_ID,
  resolveSbacDacProfile,
  unpackSoundbookDacTokens,
  validateSbacV1Profile,
  resolveSbacPlaybackCapabilities,
  selectSbacPlaybackMode,
  SBAC_PLAYBACK_FULL_DECODE,
  SBAC_PLAYBACK_INCREMENTAL_DECODE,
} from '../src/sbac-format.js';

const VERSION = '0.2.0';
const DAC_TOKEN_ENCODER = fileURLToPath(new URL('../scripts/encode_dac_tokens.py', import.meta.url));
const DAC_TOKEN_WEIGHTS_16K = fileURLToPath(new URL('../weights_16khz.pth', import.meta.url));

function usage() {
  return `soundbook ${VERSION}

Encode audio with the native DAC 16 kHz model by default, or the pinned Hugging Face DAC 44.1 kHz model.
Package an existing versioned SBAC container into QR pages.
Play an SBAC container locally with the pinned DAC model and ffplay.

Usage:
  soundbook encode-dac <audio-file> --out <container.sbac> [--sample-rate 16000|44100] [options]
  soundbook pack-dac <container.sbac> --out <directory> [options]
  soundbook play-dac <container.sbac> [--weights <path>] [options]

Options:
  --out <path>                       Output directory for pack-dac; container file for encode-dac
  --grid <columns>x<rows>             Grid size (default: 4x4)
  --qr-version <version>              QR version 1-40 (default: 21)
  --correction <level>                low|medium|quartile|high (default: medium)
  --size <pixels>                     QR image side length (default: 512)
  --repair-symbols <count>             RaptorQ repair symbols per page (default: 2 on 4x4)
  --grid-gap <pixels>                  Gap between grid cells (default: 24)
  --grid-padding <pixels>              Outer grid margin (default: 48)
  --weights <path>                      16 kHz checkpoint file or 44.1 kHz model directory (16 kHz default: ./weights_16khz.pth)
  --device <cpu|cuda>                  DAC inference device (default: cpu)
  --chunk-seconds <seconds>            DAC encoder chunk size (default: 10 at 16 kHz, 2 at 44.1 kHz; lower for less RAM)
  --sample-rate <rate>                  DAC sample rate: 16000 (default) or 44100
  --incremental                       Decode and play bounded frame windows (default)
  --no-incremental                    Force all-at-once full-track decoding
  --python <executable>                Python executable for DAC encode/play (default: python3)
  --force                             Allow overwriting the output file or directory contents

encode-dac uses the native descript-audio-codec 16 kHz model by default. Use --sample-rate 44100 and --weights to select the pinned Hugging Face model. Both paths encode directly into SBAC containers; run pack-dac separately to create QR pages.
pack-dac requires a valid SBAC container and preserves its bytes unchanged.
play-dac selects the decoder from the SBAC profile. The 16 kHz checkpoint is included; 44.1 kHz playback requires its Hugging Face model directory.
`;
}

function parseArgs(argv) {
  const [command, ...args] = argv;
  if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
    return { command: 'help' };
  }
  const positionals = [];
  const options = {};
  const valued = new Set([
    '--out', '--grid', '--qr-version', '--correction', '--size',
    '--repair-symbols', '--grid-gap', '--grid-padding', '--weights', '--device',
    '--chunk-seconds', '--python', '--sample-rate',
  ]);
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--help' || arg === '-h') return { command: 'help' };
    if (!arg.startsWith('-')) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--force') {
      options.force = true;
      continue;
    }
    if (arg === '--incremental') {
      options.incremental = true;
      continue;
    }
    if (arg === '--no-incremental') {
      options.incremental = false;
      continue;
    }
    if (!valued.has(arg)) throw new Error(`Unknown option: ${arg}`);
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    options[arg.slice(2).replaceAll('-', '_')] = value;
    index += 1;
  }
  return { command, positionals, options };
}

function positiveInteger(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error(`${label} must be a positive safe integer.`);
  }
  return number;
}

function nonNegativeInteger(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new Error(`${label} must be a non-negative safe integer.`);
  }
  return number;
}

function parseGrid(value) {
  const match = /^(\d+)x(\d+)$/i.exec(value);
  if (!match) throw new Error('--grid must have the form NxM, e.g. 4x4.');
  return {
    columns: positiveInteger(match[1], '--grid columns'),
    rows: positiveInteger(match[2], '--grid rows'),
  };
}

function parsePageOptions(options) {
  const grid = options.grid === undefined ? { columns: 3, rows: 3 } : parseGrid(options.grid);
  const qrVersion = positiveInteger(options.qr_version ?? '21', '--qr-version');
  if (qrVersion > 40) throw new Error('--qr-version must be between 1 and 40.');
  const size = positiveInteger(options.size ?? '512', '--size');
  const correction = options.correction ?? 'medium';
  if (!['low', 'medium', 'quartile', 'high'].includes(correction)) {
    throw new Error('--correction must be low, medium, quartile or high.');
  }
  const repairSymbols = options.repair_symbols === undefined
    ? undefined
    : positiveInteger(options.repair_symbols, '--repair-symbols');
  const gap = nonNegativeInteger(options.grid_gap ?? '24', '--grid-gap');
  const padding = nonNegativeInteger(options.grid_padding ?? '48', '--grid-padding');
  return { ...grid, size, correction, qrVersion, gap, padding, repairSymbols };
}

async function prepareOutputDirectory(inputPath, options) {
  const inputPathResolved = resolve(inputPath);
  const outputDirectory = resolve(options.out);
  await mkdir(outputDirectory, { recursive: true });
  const existing = await readdir(outputDirectory);
  if (existing.length > 0 && !options.force) {
    throw new Error(`Output directory is not empty: ${outputDirectory} (use --force to overwrite files).`);
  }
  return { inputPathResolved, outputDirectory };
}

async function writeSoundbookPages(outputDirectory, plan, encodePage) {
  const pageDigits = String(plan.pageCount).length;
  const frameDigits = String(plan.framesPerPage).length;
  for (let pageIndex = 0; pageIndex < plan.pageCount; pageIndex += 1) {
    const page = encodePage(pageIndex);
    const pageStem = `page-${String(page.pageIndex + 1).padStart(pageDigits, '0')}`;
    await writeFile(join(outputDirectory, `${pageStem}.png`), page.png);
    for (let index = 0; index < page.fragments.length; index += 1) {
      const frameStem = `${pageStem}-frame-${String(index + 1).padStart(frameDigits, '0')}`;
      await writeFile(join(outputDirectory, `${frameStem}.pct.txt`), `${page.fragments[index]}\n`, 'utf8');
    }
  }
}

function run(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (result.error) {
    throw new Error(`Could not run ${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${command} failed: ${(result.stderr || result.stdout || 'unknown error').trim()}`);
  }
  return result.stdout.trim();
}

async function sha256File(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}

function runDacTokenEncoder(pythonExecutable, encoderScript, args) {
  const result = spawnSync(pythonExecutable, [encoderScript, ...args], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error) {
    throw new Error(`Could not run DAC Python encoder (${pythonExecutable}): ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`DAC Python encoder failed: ${(result.stderr || result.stdout || 'unknown error').trim()}`);
  }
}

function readDacTokenOutput(metadataText, tokenBytes, profile) {
  const metadata = JSON.parse(metadataText);
  if (metadata.sampleRate !== profile.sampleRate ||
      metadata.frameRate !== profile.frameRate ||
      metadata.samplesPerFrame !== profile.samplesPerFrame ||
      metadata.codebookCount !== profile.codebookCount ||
      metadata.bitsPerToken !== 10 ||
      !Number.isSafeInteger(metadata.frameCount) ||
      metadata.frameCount < 1 ||
      metadata.frameCount > 0xffffffff ||
      !Number.isSafeInteger(metadata.durationMicros) ||
      metadata.durationMicros < 1 ||
      ![1, 2].includes(metadata.inputChannels)) {
    throw new Error(`DAC Python encoder returned invalid metadata for the ${profile.modelType} profile.`);
  }
  const tokenCount = metadata.frameCount * metadata.codebookCount;
  if (!Number.isSafeInteger(tokenCount) || tokenBytes.byteLength !== tokenCount * 2) {
    throw new Error('DAC Python encoder returned a token file with an invalid length.');
  }
  const tokenView = new DataView(tokenBytes.buffer, tokenBytes.byteOffset, tokenBytes.byteLength);
  const tokens = new Uint16Array(tokenCount);
  for (let index = 0; index < tokenCount; index += 1) {
    tokens[index] = tokenView.getUint16(index * 2, false);
  }
  return { metadata, tokens };
}

async function packDac(inputPath, options) {
  if (!options.out) throw new Error('pack-dac requires --out <directory>.');
  const pageOptions = parsePageOptions(options);
  const { inputPathResolved, outputDirectory } = await prepareOutputDirectory(inputPath, options);

  const container = new Uint8Array(await readFile(inputPathResolved));
  const { plan, manifest } = await writeDacBook(
    container,
    inputPathResolved,
    outputDirectory,
    pageOptions,
  );
  console.log(`Packaged: ${inputPathResolved}`);
  console.log(`Container: ${container.byteLength} bytes · ${(plan.durationMicros / 1_000_000).toFixed(2)} s`);
  console.log(`Pages:     ${manifest.pageCount} · ${manifest.grid.sourceSymbols} source + ${manifest.grid.repairSymbols} repair symbols/page`);
  console.log(`Output:    ${outputDirectory}`);
}

function waitForChild(child, label) {
  return new Promise((resolve, reject) => {
    child.once('error', (error) => reject(new Error(`Could not run ${label}: ${error.message}`)));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

function collectStderr(child) {
  const chunks = [];
  let length = 0;
  child.stderr.on('data', (chunk) => {
    const remaining = 1024 * 1024 - length;
    if (remaining <= 0) return;
    const kept = chunk.subarray(0, remaining);
    chunks.push(kept);
    length += kept.length;
  });
  return () => Buffer.concat(chunks).toString('utf8').trim();
}

async function playDac(inputPath, options) {
  const device = options.device ?? 'cpu';
  if (!['cpu', 'cuda'].includes(device)) throw new Error('--device must be cpu or cuda.');
  const inputPathResolved = resolve(inputPath);
  const container = parseSbacContainer(new Uint8Array(await readFile(inputPathResolved)));
  const sampleCount = validateSbacV1Profile(container);
  const profile = resolveSbacDacProfile(container);
  const sampleRate = profile.sampleRate;
  if (sampleRate === 44_100 && !options.weights) {
    throw new Error('44.1 kHz playback requires --weights <huggingface-model-directory>.');
  }
  const weightsPath = options.weights
    ? resolve(options.weights)
    : DAC_TOKEN_WEIGHTS_16K;
  const modelFile = sampleRate === 16_000 ? weightsPath : join(weightsPath, 'model.safetensors');
  const modelSha256 = await sha256File(modelFile);
  if (modelSha256 !== container.modelSha256) {
    throw new Error(`DAC weights do not match the model digest recorded in the SBAC container (${profile.modelType}).`);
  }

  const capabilities = resolveSbacPlaybackCapabilities(container);
  const playbackMode = selectSbacPlaybackMode(container, options.incremental !== false);
  const incremental = playbackMode === 'incremental';
  if (options.incremental !== false &&
      (capabilities & SBAC_PLAYBACK_INCREMENTAL_DECODE) === 0) {
    console.warn('SBAC profile does not declare incremental decoding; falling back to full decode.');
  }

  const tokens = unpackSoundbookDacTokens(container.payload, container);
  const tokenBytes = Buffer.allocUnsafe(tokens.length * 2);
  for (let index = 0; index < tokens.length; index += 1) {
    tokenBytes.writeUInt16BE(tokens[index], index * 2);
  }
  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'soundbook-play-dac-'));
  try {
    const tokenPath = join(temporaryDirectory, 'tokens.u16be');
    const audioPath = join(temporaryDirectory, 'decoded.wav');
    await writeFile(tokenPath, tokenBytes);
    const pythonExecutable = options.python ?? process.env.PYTHON ?? 'python3';
    const decoderScript = fileURLToPath(new URL('../scripts/decode_sbac_container.py', import.meta.url));
    if (incremental) {
      console.log(
        `Incremental ${profile.modelType} DAC playback: ${container.frameCount} frames via ffplay.`,
      );
      await playIncrementalDac(pythonExecutable, decoderScript, {
        tokenPath,
        weightsPath,
        frameCount: container.frameCount,
        sampleCount,
        sampleRate,
        device,
      });
      return;
    }
    const result = spawnSync(pythonExecutable, [
      decoderScript,
      '--tokens', tokenPath,
      '--weights', weightsPath,
      '--output', audioPath,
      '--frame-count', String(container.frameCount),
      '--sample-count', String(sampleCount),
      '--device', device,
      '--sample-rate', String(sampleRate),
    ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
    if (result.error) {
      throw new Error(`Could not run DAC Python decoder (${pythonExecutable}): ${result.error.message}`);
    }
    if (result.status !== 0) {
      throw new Error(`DAC Python decoder failed: ${(result.stderr || result.stdout || 'unknown error').trim()}`);
    }
    console.log(`Playing ${(container.durationMicros / 1_000_000).toFixed(2)} s of ${profile.modelType} SBAC audio via ffplay.`);
    run('ffplay', ['-nodisp', '-autoexit', '-loglevel', 'error', audioPath]);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function playIncrementalDac(pythonExecutable, decoderScript, {
  tokenPath,
  weightsPath,
  frameCount,
  sampleCount,
  sampleRate,
  device,
}) {
  const decoder = spawn(pythonExecutable, [
    decoderScript,
    '--tokens', tokenPath,
    '--weights', weightsPath,
    '--output', '-',
    '--frame-count', String(frameCount),
    '--sample-count', String(sampleCount),
    '--device', device,
    '--sample-rate', String(sampleRate),
    '--incremental',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  const decoderStderr = collectStderr(decoder);
  const player = spawn('ffplay', [
    '-nodisp',
    '-autoexit',
    '-loglevel', 'error',
    '-f', 'f32le',
    '-ar', String(sampleRate),
    '-ac', '1',
    '-i', 'pipe:0',
  ], { stdio: ['pipe', 'ignore', 'pipe'] });
  const playerStderr = collectStderr(player);
  const decoderDone = waitForChild(decoder, `DAC Python decoder (${pythonExecutable})`);
  const playerDone = waitForChild(player, 'ffplay');
  let audioPipe;

  try {
    audioPipe = pipeline(decoder.stdout, player.stdin);
    const [decoderResult, playerResult] = await Promise.all([
      decoderDone,
      playerDone,
      audioPipe,
    ]);
    if (decoderResult.code !== 0) {
      throw new Error(
        `DAC Python decoder failed: ${decoderStderr() || `exit code ${decoderResult.code}`}`,
      );
    }
    if (playerResult.code !== 0) {
      throw new Error(`ffplay failed: ${playerStderr() || `exit code ${playerResult.code}`}`);
    }
  } catch (error) {
    if (decoder.exitCode === null) decoder.kill();
    if (player.exitCode === null) player.kill();
    await Promise.allSettled([decoderDone, playerDone, audioPipe].filter(Boolean));
    throw error;
  }
}

async function encodeDac(inputPath, options) {
  if (!options.out) throw new Error('encode-dac requires --out <container.sbac>.');
  const device = options.device ?? 'cpu';
  if (!['cpu', 'cuda'].includes(device)) throw new Error('--device must be cpu or cuda.');
  const sampleRate = Number(options.sample_rate ?? '16000');
  if (![16000, 44100].includes(sampleRate)) throw new Error('--sample-rate must be 16000 or 44100.');
  const profile = resolveSbacDacProfile({ codecProfileId: sampleRate === 16000 ? SOUNDBOOK_DAC_16K_PROFILE_ID : SOUNDBOOK_DAC_PROFILE_ID });
  if (sampleRate === 44100 && !options.weights) throw new Error('44.1 kHz encoding requires --weights <model-directory>.');
  const chunkSeconds = positiveInteger(options.chunk_seconds ?? (sampleRate === 16000 ? '10' : '2'), '--chunk-seconds');
  const pageOptions = [
    'grid', 'qr_version', 'correction', 'size',
    'repair_symbols', 'grid_gap', 'grid_padding',
  ];
  if (pageOptions.some((key) => options[key] !== undefined)) {
    throw new Error('QR layout options belong to pack-dac, which packages the generated SBAC container.');
  }
  const inputPathResolved = resolve(inputPath);
  const outputPath = resolve(options.out);
  const weightsPath = options.weights
    ? resolve(options.weights)
    : sampleRate === 16000 ? DAC_TOKEN_WEIGHTS_16K : null;
  if (outputPath === inputPathResolved || (weightsPath && outputPath === weightsPath)) {
    throw new Error('SBAC output path must differ from the input audio and model weights.');
  }
  await mkdir(dirname(outputPath), { recursive: true });
  if (!options.force) {
    try {
      await access(outputPath);
      throw new Error(`SBAC output file already exists: ${outputPath} (use --force to overwrite it).`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const modelSha256 = profile.modelSha256;
  if (weightsPath) {
    const modelFile = sampleRate === 16000 ? weightsPath : join(weightsPath, 'model.safetensors');
    const actualHash = await sha256File(modelFile);
    if (actualHash !== modelSha256) {
      const modelLabel = sampleRate === 44100 ? 'Hugging Face 44.1 kHz' : 'native 16 kHz';
      throw new Error(`DAC weights do not match the pinned ${modelLabel} model.`);
    }
  }

  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'soundbook-dac-'));
  try {
    const tokenPath = join(temporaryDirectory, 'tokens.u16be');
    const metadataPath = join(temporaryDirectory, 'metadata.json');
    const pythonExecutable = options.python ?? process.env.PYTHON ?? 'python3';
    const encoderScript = DAC_TOKEN_ENCODER;
    runDacTokenEncoder(pythonExecutable, encoderScript, [
      '--input', inputPathResolved,
      '--weights', weightsPath,
      '--tokens-out', tokenPath,
      '--metadata-out', metadataPath,
      '--device', device,
      '--chunk-seconds', String(chunkSeconds),
      '--sample-rate', String(sampleRate),
    ]);
    const [metadataText, tokenBytes] = await Promise.all([
      readFile(metadataPath, 'utf8'),
      readFile(tokenPath),
    ]);
    const { metadata, tokens } = readDacTokenOutput(metadataText, tokenBytes, profile);
    const container = createSbacContainer({
      tokens,
      frameCount: metadata.frameCount,
      codebookCount: metadata.codebookCount,
      bitsPerToken: metadata.bitsPerToken,
      sampleRate: metadata.sampleRate,
      frameRate: metadata.frameRate,
      samplesPerFrame: metadata.samplesPerFrame,
      durationMicros: metadata.durationMicros,
      modelSha256,
      codecProfileId: profile.id,
      playbackCapabilities: SBAC_PLAYBACK_FULL_DECODE | SBAC_PLAYBACK_INCREMENTAL_DECODE,
    });

    await writeFile(outputPath, container, { flag: options.force ? 'w' : 'wx' });
    console.log(`Encoded:  ${inputPathResolved}`);
    console.log(`Audio:    ${(metadata.durationMicros / 1_000_000).toFixed(2)} s · ${metadata.frameCount} DAC frames`);
    console.log(`Model:    ${profile.model} (${profile.modelType}) · SHA-256 ${modelSha256}`);
    console.log(`Container: ${container.byteLength} bytes`);
    console.log(`Output:   ${outputPath}`);
    console.log('Next:     run pack-dac with this container to generate QR pages.');
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function writeDacBook(container, inputPathResolved, outputDirectory, pageOptions, extraManifest = {}) {
  const bookId = randomBytes(16).toString('hex');
  const plan = createSoundbookSbacPagePlan(container, {
    bookId,
    ...pageOptions,
  });
  await writeSoundbookPages(
    outputDirectory,
    plan,
    (pageIndex) => encodeSoundbookSbacPage(container, plan, pageIndex),
  );

  const manifest = {
    ...plan.manifest,
    originalFilename: basename(inputPathResolved),
    containerFormat: 'SBAC v1',
    ...extraManifest,
    generatedAt: new Date().toISOString(),
  };
  await writeFile(join(outputDirectory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { plan, manifest };
}

async function main() {
  const { command, positionals = [], options = {} } = parseArgs(process.argv.slice(2));
  if (command === 'help') {
    console.log(usage());
    return;
  }
  if (command !== 'encode-dac' && command !== 'pack-dac' && command !== 'play-dac') {
    throw new Error(`Unknown command: ${command}`);
  }
  if (command !== 'encode-dac' && options.chunk_seconds !== undefined) {
    throw new Error('--chunk-seconds is only valid for encode-dac.');
  }
  if (command !== 'encode-dac' && options.sample_rate !== undefined) {
    throw new Error('--sample-rate is only valid for encode-dac.');
  }
  if (command !== 'play-dac' && options.incremental !== undefined) {
    throw new Error('--incremental and --no-incremental are only valid for play-dac.');
  }
  if (positionals.length !== 1) throw new Error(`${command} requires exactly one input file.`);
  if (command === 'encode-dac') await encodeDac(positionals[0], options);
  else if (command === 'pack-dac') await packDac(positionals[0], options);
  else await playDac(positionals[0], options);
}

main().catch((error) => {
  console.error(`soundbook: ${error.message}`);
  process.exitCode = 1;
});
