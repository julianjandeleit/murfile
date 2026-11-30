#!/usr/bin/env node
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  createSoundbookDacPagePlan,
  createSoundbookPagePlan,
  encodeSoundbookDacPage,
  encodeSoundbookPage,
} from '../src/soundbook-encoder.js';
import { createSoundbookDacContainer } from '../src/soundbook-dac-format.js';
import { completeOggPrefixLength, isOggOpus } from '../src/ogg-stream.js';

const VERSION = '0.2.0';
const DAC_16KHZ_0_0_5_SHA256 = '95ab7176b67137d4d4c6c54b8d6ef3cea797faec228cb03ad084badcad570b4d';
const DAC_TOKEN_ENCODER = fileURLToPath(new URL('../scripts/encode_dac_tokens.py', import.meta.url));

function usage() {
  return `soundbook ${VERSION}

Encode an Ogg Opus file byte-for-byte into QR pages.
Encode audio with the pinned DAC 16 kHz reference model into QR pages.
Package an existing versioned DAC container into QR pages.

Usage:
  soundbook encode <audio-file> --out <directory> [options]
  soundbook encode-dac <audio-file> --weights <weights_16khz.pth> --out <directory> [options]
  soundbook pack-dac <container.sbdac> --out <directory> [options]

Options:
  --out <dir>                        Output directory (required)
  --grid <columns>x<rows>             Grid size (default: 4x4)
  --qr-version <version>              QR version 1-40 (default: 21)
  --correction <level>                low|medium|quartile|high (default: low)
  --size <pixels>                     QR image side length (default: 512)
  --repair-symbols <count>             RaptorQ repair symbols per page (default: 2 on 4x4)
  --grid-gap <pixels>                  Gap between grid cells (default: 24)
  --grid-padding <pixels>              Outer grid margin (default: 48)
  --weights <file>                     Official DAC 16 kHz release 0.0.5 weights (encode-dac only)
  --device <cpu|cuda>                  DAC inference device (default: cpu)
  --python <executable>                Python executable for the reference encoder (default: python3)
  --force                             Allow writing into a non-empty directory

encode requires an Ogg Opus file. Its audio bytes are never transcoded or modified.
encode-dac uses descript-audio-codec 0.0.5 and averages stereo input to mono.
pack-dac requires a valid SBDAC container and preserves its bytes unchanged.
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
    '--repair-symbols', '--grid-gap', '--grid-padding', '--weights', '--device', '--python',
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
  const grid = options.grid === undefined ? { columns: 4, rows: 4 } : parseGrid(options.grid);
  const qrVersion = positiveInteger(options.qr_version ?? '21', '--qr-version');
  if (qrVersion > 40) throw new Error('--qr-version must be between 1 and 40.');
  const size = positiveInteger(options.size ?? '512', '--size');
  const correction = options.correction ?? 'low';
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
      await writeFile(join(outputDirectory, `${frameStem}.mqr.txt`), `${page.fragments[index]}\n`, 'utf8');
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

function runDacTokenEncoder(pythonExecutable, args) {
  const result = spawnSync(pythonExecutable, [DAC_TOKEN_ENCODER, ...args], {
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

function readDacTokenOutput(metadataText, tokenBytes) {
  const metadata = JSON.parse(metadataText);
  if (metadata.sampleRate !== 16_000 ||
      metadata.frameRate !== 50 ||
      metadata.codebookCount !== 12 ||
      metadata.bitsPerToken !== 10 ||
      !Number.isSafeInteger(metadata.frameCount) ||
      metadata.frameCount < 1 ||
      metadata.frameCount > 0xffffffff ||
      !Number.isSafeInteger(metadata.durationMicros) ||
      metadata.durationMicros < 1 ||
      ![1, 2].includes(metadata.inputChannels)) {
    throw new Error('DAC Python encoder returned invalid metadata for the pinned 16 kHz profile.');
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

function probeOggOpus(inputPath) {
  const probe = JSON.parse(run('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=format_name,duration:stream=codec_name',
    '-of', 'json',
    inputPath,
  ]));
  const formatNames = String(probe.format?.format_name ?? '').split(',');
  if (!formatNames.includes('ogg') ||
      !probe.streams?.some((stream) => stream.codec_name === 'opus')) {
    throw new Error('Soundbook requires an Ogg Opus input file; input bytes are preserved without transcoding.');
  }
  const duration = Number(probe.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('ffprobe did not report a valid duration for the input audio.');
  }
  return Math.round(duration * 1_000_000);
}

async function encode(inputPath, options) {
  if (!options.out) throw new Error('encode requires --out <directory>.');
  const pageOptions = parsePageOptions(options);
  const { inputPathResolved, outputDirectory } = await prepareOutputDirectory(inputPath, options);

  const durationMicros = probeOggOpus(inputPathResolved);
  const audio = new Uint8Array(await readFile(inputPathResolved));
  if (!isOggOpus(audio) || completeOggPrefixLength(audio) !== audio.byteLength) {
    throw new Error('Input is not a complete Ogg Opus byte stream.');
  }
  const bookId = randomBytes(16).toString('hex');
  const planOptions = {
    bookId,
    audioSha256: createHash('sha256').update(audio).digest('hex'),
    durationMicros,
    ...pageOptions,
  };
  const sizingPlan = createSoundbookPagePlan(audio, planOptions);
  const chunkHashes = Array.from({ length: sizingPlan.pageCount }, (_, pageIndex) => {
    const offset = pageIndex * sizingPlan.chunkCapacity;
    return createHash('sha256')
      .update(audio.subarray(offset, Math.min(offset + sizingPlan.chunkCapacity, audio.byteLength)))
      .digest('hex');
  });
  const plan = createSoundbookPagePlan(audio, { ...planOptions, chunkHashes });

  await writeSoundbookPages(
    outputDirectory,
    plan,
    (pageIndex) => encodeSoundbookPage(audio, plan, pageIndex),
  );

  const manifest = {
    ...plan.manifest,
    originalFilename: basename(inputPathResolved),
    audioFormat: 'Original Ogg Opus bytes (unchanged)',
    generatedAt: new Date().toISOString(),
  };
  await writeFile(join(outputDirectory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(`Encoded: ${inputPathResolved}`);
  console.log(`Audio:   ${(durationMicros / 1_000_000).toFixed(2)} s · ${audio.byteLength} original bytes`);
  console.log(`Pages:   ${manifest.pageCount} · ${manifest.grid.sourceSymbols} source + ${manifest.grid.repairSymbols} repair symbols/page`);
  console.log(`Payload: ${manifest.pagePayloadBytes} original audio bytes/page`);
  console.log(`Output:  ${outputDirectory}`);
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

async function encodeDac(inputPath, options) {
  if (!options.out) throw new Error('encode-dac requires --out <directory>.');
  if (!options.weights) throw new Error('encode-dac requires --weights <weights_16khz.pth>.');
  const device = options.device ?? 'cpu';
  if (!['cpu', 'cuda'].includes(device)) throw new Error('--device must be cpu or cuda.');
  const pageOptions = parsePageOptions(options);
  const { inputPathResolved, outputDirectory } = await prepareOutputDirectory(inputPath, options);
  const weightsPath = resolve(options.weights);
  const modelSha256 = await sha256File(weightsPath);
  if (modelSha256 !== DAC_16KHZ_0_0_5_SHA256) {
    throw new Error(
      `DAC weights do not match official 16 kHz release 0.0.5 (SHA-256 ${DAC_16KHZ_0_0_5_SHA256}).`,
    );
  }

  const temporaryDirectory = await mkdtemp(join(tmpdir(), 'soundbook-dac-'));
  try {
    const tokenPath = join(temporaryDirectory, 'tokens.u16be');
    const metadataPath = join(temporaryDirectory, 'metadata.json');
    const pythonExecutable = options.python ?? process.env.PYTHON ?? 'python3';
    runDacTokenEncoder(pythonExecutable, [
      '--input', inputPathResolved,
      '--weights', weightsPath,
      '--tokens-out', tokenPath,
      '--metadata-out', metadataPath,
      '--device', device,
    ]);
    const [metadataText, tokenBytes] = await Promise.all([
      readFile(metadataPath, 'utf8'),
      readFile(tokenPath),
    ]);
    const { metadata, tokens } = readDacTokenOutput(metadataText, tokenBytes);
    const container = createSoundbookDacContainer({
      tokens,
      frameCount: metadata.frameCount,
      codebookCount: metadata.codebookCount,
      bitsPerToken: metadata.bitsPerToken,
      sampleRate: metadata.sampleRate,
      frameRate: metadata.frameRate,
      durationMicros: metadata.durationMicros,
      modelSha256,
    });

    const { plan, manifest } = await writeDacBook(
      container,
      inputPathResolved,
      outputDirectory,
      pageOptions,
      {
        modelName: 'Descript Audio Codec',
        modelRelease: '0.0.5 (16 kHz)',
        inputChannels: metadata.inputChannels,
        channelPolicy: metadata.inputChannels === 2 ? 'stereo-averaged-to-mono' : 'mono-preserved',
      },
    );
    console.log(`Encoded:  ${inputPathResolved}`);
    console.log(`Audio:    ${(plan.durationMicros / 1_000_000).toFixed(2)} s · ${metadata.frameCount} DAC frames`);
    console.log(`Model:    Descript DAC 16 kHz 0.0.5 · SHA-256 ${modelSha256}`);
    console.log(`Pages:    ${manifest.pageCount} · ${manifest.grid.sourceSymbols} source + ${manifest.grid.repairSymbols} repair symbols/page`);
    console.log(`Output:   ${outputDirectory}`);
  } finally {
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function writeDacBook(container, inputPathResolved, outputDirectory, pageOptions, extraManifest = {}) {
  const bookId = randomBytes(16).toString('hex');
  const plan = createSoundbookDacPagePlan(container, {
    bookId,
    ...pageOptions,
  });
  await writeSoundbookPages(
    outputDirectory,
    plan,
    (pageIndex) => encodeSoundbookDacPage(container, plan, pageIndex),
  );

  const manifest = {
    ...plan.manifest,
    originalFilename: basename(inputPathResolved),
    containerFormat: 'SBDAC v1 (unchanged)',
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
  if (command !== 'encode' && command !== 'encode-dac' && command !== 'pack-dac') {
    throw new Error(`Unknown command: ${command}`);
  }
  if (positionals.length !== 1) throw new Error(`${command} requires exactly one input file.`);
  if (command === 'encode') await encode(positionals[0], options);
  else if (command === 'encode-dac') await encodeDac(positionals[0], options);
  else await packDac(positionals[0], options);
}

main().catch((error) => {
  console.error(`soundbook: ${error.message}`);
  process.exitCode = 1;
});
