#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  access, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile,
} from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DAC_16K_WEIGHTS_URL,
  DAC_16K_WEIGHTS_SHA256,
  DAC_16K_MODEL_FILES,
} from './dac-model-config.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const MODEL_DIR = join(ROOT, 'soundbook/web/public/models');
const REQUIREMENTS = join(ROOT, 'requirements-dac-export.txt');
const EXPORTER = join(ROOT, 'scripts/export_dac_onnx.js');
const PYTHON_PACKAGE_CHECK = 'import torch, dac, onnx';
const FP16_REQUIREMENTS = join(ROOT, 'requirements-dac-fp16.txt');
const FP16_PACKAGE_CHECK = "import onnx; from onnxconverter_common import float16; assert onnx.__version__ == '1.16.2'";
const PYTHON_NAME = process.platform === 'win32' ? 'python.exe' : 'python';

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: ROOT,
    stdio: 'inherit',
    env: process.env,
  });
  if (result.error) {
    throw new Error(`Could not run ${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${command} exited with status ${result.status}.`);
  }
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function pythonHasDependencies(python) {
  const result = spawnSync(python, ['-c', PYTHON_PACKAGE_CHECK], {
    cwd: ROOT,
    stdio: 'ignore',
    env: process.env,
  });
  return !result.error && result.status === 0;
}

async function findExistingPython() {
  if (process.env.DAC_PYTHON) {
    if (!pythonHasDependencies(process.env.DAC_PYTHON)) {
      throw new Error(
        `DAC_PYTHON=${process.env.DAC_PYTHON} is missing export dependencies. ` +
        'Install requirements-dac-export.txt into that environment or unset DAC_PYTHON.',
      );
    }
    return process.env.DAC_PYTHON;
  }

  const activeEnvironment = process.env.VIRTUAL_ENV || process.env.CONDA_PREFIX;
  if (activeEnvironment) {
    const candidate = join(activeEnvironment, 'bin', 'python');
    if (await exists(candidate) && pythonHasDependencies(candidate)) return candidate;
    const windowsCandidate = join(activeEnvironment, PYTHON_NAME);
    if (process.platform === 'win32' &&
        await exists(windowsCandidate) && pythonHasDependencies(windowsCandidate)) {
      return windowsCandidate;
    }
  }

  return null;
}

async function ensurePython() {
  const existing = await findExistingPython();
  if (existing) {
    console.info(`[DAC setup] Using existing Python environment: ${existing}`);
    return existing;
  }

  const cacheRoot = resolve(
    process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'murfile',
  );
  const environment = join(cacheRoot, 'dac-export-py310');
  const python = join(environment, 'bin', PYTHON_NAME);
  await mkdir(cacheRoot, { recursive: true });

  if (!await exists(python)) {
    console.info('[DAC setup] Creating the cached Python 3.10 export environment…');
    run('uv', ['python', 'install', '3.10']);
    run('uv', ['venv', '--python', '3.10', environment]);
  }

  if (!await exists(python)) {
    throw new Error(`Python environment was not created: ${python}`);
  }

  const requirements = await readFile(REQUIREMENTS);
  const requirementsHash = createHash('sha256').update(requirements).digest('hex');
  const marker = join(environment, '.murfile-requirements-sha256');
  let installedHash = '';
  try {
    installedHash = (await readFile(marker, 'utf8')).trim();
  } catch {}

  if (installedHash !== requirementsHash || !pythonHasDependencies(python)) {
    console.info('[DAC setup] Installing pinned DAC ONNX export dependencies…');
    run('uv', ['pip', 'install', '--python', python, '-r', REQUIREMENTS]);
    if (!pythonHasDependencies(python)) {
      throw new Error('DAC export dependencies could not be imported after installation.');
    }
    await writeFile(marker, `${requirementsHash}\n`, 'utf8');
  }

  return python;
}

async function ensureFp16Python() {
  const cacheRoot = resolve(
    process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'murfile',
  );
  const environment = join(cacheRoot, 'dac-fp16-py310');
  const python = join(environment, 'bin', PYTHON_NAME);
  await mkdir(cacheRoot, { recursive: true });

  if (!await exists(python)) {
    console.info('[DAC setup] Creating isolated Python 3.10 FP16 conversion environment…');
    run('uv', ['python', 'install', '3.10']);
    run('uv', ['venv', '--python', '3.10', environment]);
  }
  if (!await exists(python)) {
    throw new Error(`FP16 converter Python environment was not created: ${python}`);
  }

  const requirements = await readFile(FP16_REQUIREMENTS);
  const requirementsHash = createHash('sha256').update(requirements).digest('hex');
  const marker = join(environment, '.murfile-requirements-sha256');
  let installedHash = '';
  try {
    installedHash = (await readFile(marker, 'utf8')).trim();
  } catch {}

  const hasDependencies = () => {
    const result = spawnSync(python, ['-c', FP16_PACKAGE_CHECK], {
      cwd: ROOT,
      stdio: 'ignore',
      env: process.env,
    });
    return !result.error && result.status === 0;
  };

  if (installedHash !== requirementsHash || !hasDependencies()) {
    console.info('[DAC setup] Installing isolated ONNX FP16 converter dependencies…');
    run('uv', ['pip', 'install', '--python', python, '-r', FP16_REQUIREMENTS]);
    if (!hasDependencies()) {
      throw new Error('The isolated FP16 converter dependencies could not be imported.');
    }
    await writeFile(marker, `${requirementsHash}\n`, 'utf8');
  }

  return python;
}

async function ensureCheckpoint() {
  const cacheRoot = resolve(
    process.env.XDG_CACHE_HOME || join(homedir(), '.cache'),
    'murfile',
    'dac',
  );
  const checkpoint = process.env.DAC_WEIGHTS
    ? resolve(process.env.DAC_WEIGHTS)
    : join(cacheRoot, 'weights_16khz.pth');

  await mkdir(dirname(checkpoint), { recursive: true });
  if (await exists(checkpoint)) {
    if (await sha256File(checkpoint) === DAC_16K_WEIGHTS_SHA256) {
      console.info(`[DAC setup] Verified cached checkpoint: ${checkpoint}`);
      return checkpoint;
    }
    console.warn('[DAC setup] Cached checkpoint has an incorrect SHA-256; downloading it again.');
  }

  const temporary = `${checkpoint}.${process.pid}.download`;
  await rm(temporary, { force: true });
  console.info(`[DAC setup] Downloading official Descript DAC 0.0.5 checkpoint…`);

  try {
    const response = await fetch(DAC_16K_WEIGHTS_URL, { redirect: 'follow' });
    if (!response.ok || !response.body) {
      throw new Error(`Checkpoint download failed: HTTP ${response.status}.`);
    }
    await pipeline(
      Readable.fromWeb(response.body),
      createWriteStream(temporary, { flags: 'wx' }),
    );

    const actualHash = await sha256File(temporary);
    if (actualHash !== DAC_16K_WEIGHTS_SHA256) {
      throw new Error(
        `Checkpoint SHA-256 mismatch: expected ${DAC_16K_WEIGHTS_SHA256}, got ${actualHash}.`,
      );
    }
    await rename(temporary, checkpoint);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }

  console.info(`[DAC setup] Checkpoint downloaded and verified: ${checkpoint}`);
  return checkpoint;
}

async function validateModelDirectory(directory) {
  try {
    const manifest = JSON.parse(
      await readFile(join(directory, DAC_16K_MODEL_FILES.manifest), 'utf8'),
    );
    if (
      manifest.model !== 'descript-audio-codec' ||
      manifest.release !== '0.0.5' ||
      manifest.modelType !== '16khz' ||
      manifest.sampleRate !== 16000 ||
      manifest.weightsSha256 !== DAC_16K_WEIGHTS_SHA256 ||
      manifest.decoderFp16File !== DAC_16K_MODEL_FILES.decoderFp16
    ) return false;

    const artifacts = [
      [DAC_16K_MODEL_FILES.quantizer, manifest.quantizerSha256],
      [DAC_16K_MODEL_FILES.decoder, manifest.decoderSha256],
      [DAC_16K_MODEL_FILES.decoderFp16, manifest.decoderFp16Sha256],
    ];

    for (const [filename, expectedHash] of artifacts) {
      if (!/^[0-9a-f]{64}$/i.test(expectedHash || '')) return false;
      const path = join(directory, filename);
      if (await sha256File(path) !== expectedHash.toLowerCase()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function publishModels(stagingDirectory) {
  await mkdir(MODEL_DIR, { recursive: true });
  const files = [
    DAC_16K_MODEL_FILES.quantizer,
    DAC_16K_MODEL_FILES.decoder,
    DAC_16K_MODEL_FILES.decoderFp16,
    DAC_16K_MODEL_FILES.manifest,
  ];

  // Publish the manifest last so it never advertises artifacts that have not been copied yet.
  for (const filename of files) {
    const source = join(stagingDirectory, filename);
    const target = join(MODEL_DIR, filename);
    const temporary = `${target}.${process.pid}.tmp`;
    try {
      await copyFile(source, temporary);
      await rename(temporary, target);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}

async function main() {
  if (process.env.SOUNDBOOK_SKIP_DAC_MODEL_SETUP === '1') {
    console.info('[DAC setup] Skipped for deployment build.');
    return;
  }

  if (await validateModelDirectory(MODEL_DIR)) {
    console.info('[DAC setup] Local 16 kHz ONNX artifacts are present and SHA-256 verified.');
    return;
  }

  const checkpoint = await ensureCheckpoint();
  const python = await ensurePython();
  const fp16Python = await ensureFp16Python();
  process.env.DAC_FP16_PYTHON = fp16Python;
  const stagingDirectory = await mkdtemp(join(tmpdir(), 'murfile-dac-export-'));

  try {
    console.info('[DAC setup] Exporting quantizer, FP32 decoder and FP16 decoder…');
    run(process.execPath, [
      EXPORTER,
      '--weights', checkpoint,
      '--out', stagingDirectory,
      '--sample-rate', '16000',
      '--python', python,
      '--fp16',
    ]);

    if (!await validateModelDirectory(stagingDirectory)) {
      throw new Error('Generated DAC ONNX artifacts failed manifest or SHA-256 validation.');
    }

    await publishModels(stagingDirectory);
    if (!await validateModelDirectory(MODEL_DIR)) {
      throw new Error('Published DAC ONNX artifacts failed SHA-256 validation.');
    }
    console.info(`[DAC setup] Verified ONNX artifacts are ready in ${MODEL_DIR}`);
  } finally {
    await rm(stagingDirectory, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`[DAC setup] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
