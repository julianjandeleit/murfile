import { spawnSync } from 'node:child_process';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const MODEL_DIR = resolve(ROOT, 'soundbook/web/public/models');

const MANIFEST = 'dac_16k_manifest.json';

function fail(message) {
  console.error(`\nERROR: ${message}`);
  process.exit(1);
}

function parseShareUrl(value) {
  let url;

  try {
    url = new URL(value);
  } catch {
    fail('Invalid Nextcloud share URL.');
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    fail('Nextcloud URL must use HTTP or HTTPS.');
  }

  const match = url.pathname.match(
    /^(.*?)(?:\/index\.php)?\/s\/([^/]+)\/?$/
  );

  if (!match) {
    fail('Expected a Nextcloud folder share URL such as https://cloud.example/s/TOKEN.');
  }

  const prefix = match[1].replace(/\/$/, '');
  const token = match[2];

  const root = new URL(
    `${prefix}/public.php/dav/files/${encodeURIComponent(token)}/`,
    url.origin,
  );

  const subpath = process.env.NEXTCLOUD_SHARE_SUBPATH ||
    url.searchParams.get('path') || '';

  for (const part of subpath.split('/').filter(Boolean)) {
    root.pathname += `${encodeURIComponent(part)}/`;
  }

  return root;
}

async function sha256(filePath) {
  const hash = createHash('sha256');

  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }

  return hash.digest('hex');
}

function runExport() {
  console.log('\n=== Exporting DAC models ===\n');

  const weights = resolve(
    ROOT,
    process.env.DAC_WEIGHTS || 'weights_16khz.pth',
  );

  const python = process.env.DAC_PYTHON ||
    (process.env.CONDA_PREFIX
      ? resolve(process.env.CONDA_PREFIX, 'bin/python')
      : process.env.PYTHON || 'python3');

  console.log(`Checkpoint: ${weights}`);
  console.log(`Output: ${MODEL_DIR}`);
  console.log(`Python: ${python}`);

  const exporter = resolve(ROOT, 'scripts/export_dac_onnx.js');

  const exportArgs = [
    exporter,
    '--weights', weights,
    '--out', MODEL_DIR,
    '--sample-rate', '16000',
    '--python', python,
    '--fp16',
  ];
  if (process.env.DAC_EXPORT_ORT_FP16 === '1') {
    exportArgs.push('--ort-fp16');
    console.log('Optional FP16 ORT-format experiment enabled.');
  }

  const result = spawnSync(
    process.execPath,
    exportArgs,
    {
      cwd: ROOT,
      stdio: 'inherit',
    },
  );

  if (result.error) {
    fail(`Could not run DAC export: ${result.error.message}`);
  }

  if (result.status !== 0) {
    fail(`DAC export failed with exit code ${result.status}.`);
  }
}
async function prepareModels() {
  const manifestPath = resolve(MODEL_DIR, MANIFEST);

  let manifest;

  try {
    manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  } catch (error) {
    fail(`Could not read DAC manifest: ${error.message}`);
  }

  if (
    manifest.model !== 'descript-audio-codec' ||
    manifest.modelType !== '16khz' ||
    manifest.sampleRate !== 16000
  ) {
    fail('The generated manifest is not a valid 16 kHz DAC manifest.');
  }

  const files = [
    {
      name: 'dac_16k_quantizer.onnx',
      hash: manifest.quantizerSha256,
    },
    {
      name: 'dac_16k_decoder.onnx',
      hash: manifest.decoderSha256,
    },
    {
      name: manifest.decoderFp16File,
      hash: manifest.decoderFp16Sha256,
    },
  ];

  if (process.env.DAC_EXPORT_ORT_FP16 === '1' &&
      (manifest.decoderFp16OrtFile !== 'dac_16k_decoder_fp16.ort' ||
       !/^[a-f0-9]{64}$/i.test(manifest.decoderFp16OrtSha256 || ''))) {
    fail('ORT export was requested, but the FP16 ORT artifact is missing or has invalid manifest metadata.');
  }

  if (manifest.decoderFp16OrtFile !== undefined ||
      manifest.decoderFp16OrtSha256 !== undefined) {
    if (manifest.decoderFp16OrtFile !== 'dac_16k_decoder_fp16.ort' ||
        !/^[a-f0-9]{64}$/i.test(manifest.decoderFp16OrtSha256 || '')) {
      fail('Invalid FP16 ORT model metadata in manifest.');
    }
    files.push({
      name: manifest.decoderFp16OrtFile,
      hash: manifest.decoderFp16OrtSha256,
    });
  }

  for (const file of files) {
    if (
      !file.name ||
      basename(file.name) !== file.name ||
      !/^[a-f0-9]{64}$/i.test(file.hash || '')
    ) {
      fail(`Invalid filename or checksum in manifest: ${file.name}`);
    }

    file.path = resolve(MODEL_DIR, file.name);

    try {
      const info = await stat(file.path);

      if (!info.isFile() || info.size === 0) {
        fail(`Invalid model file: ${file.path}`);
      }
    } catch {
      fail(`Model file is missing: ${file.path}`);
    }

    console.log(`Verifying ${file.name}...`);

    const actualHash = await sha256(file.path);

    if (actualHash.toLowerCase() !== file.hash.toLowerCase()) {
      fail(`SHA-256 mismatch for ${file.name}.`);
    }
  }

  const manifestInfo = await stat(manifestPath);

  return [
    ...files,
    {
      name: MANIFEST,
      path: manifestPath,
      size: manifestInfo.size,
    },
  ];
}

async function uploadFile(file, destination, password) {
  const target = new URL(
    encodeURIComponent(file.name),
    destination,
  );

  const info = await stat(file.path);

  console.log(
    `Uploading ${file.name} (${(info.size / 1024 / 1024).toFixed(1)} MB)...`,
  );

  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(info.size),
    'X-Requested-With': 'XMLHttpRequest',
  };

  if (password) {
    headers.Authorization = `Basic ${
      Buffer.from(`anonymous:${password}`).toString('base64')
    }`;
  }

  const response = await fetch(target, {
    method: 'PUT',
    headers,
    body: createReadStream(file.path),
    duplex: 'half',
    redirect: 'manual',
  });

  if (!response.ok) {
    const details = (await response.text()).slice(0, 500);

    fail(
      `Nextcloud upload failed for ${file.name}: HTTP ${response.status} ${response.statusText}\n` +
      `${details}\n\n` +
      'Check that the folder share permits uploading and editing, ' +
      'and that NEXTCLOUD_SHARE_PASSWORD is correct if required.',
    );
  }

  console.log(`  Uploaded successfully (${response.status}).`);
}

async function purgeCloudflareModelCache() {
  const token = process.env.MODEL_CACHE_PURGE_TOKEN;

  if (!token) {
    fail("MODEL_CACHE_PURGE_TOKEN is not configured locally.");
  }

  const endpoint = new URL(
    "/_internal/purge-model-cache",
    process.env.SOUNDBOOK_PUBLIC_URL || "https://soundbook.jandeleit.org",
  );

  console.log("Purging Cloudflare model cache...");

  let response;

  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    });
  } catch (error) {
    fail(`Could not contact Cloudflare: ${error.message}`);
  }

  const details = await response.text();

  if (!response.ok) {
    fail(`Cloudflare cache purge failed: HTTP ${response.status}: ${details}`);
  }

  console.log(`Cloudflare cache purged: ${details}`);
}

async function main() {
  const shareUrl = process.argv[2];

  if (!shareUrl) {
    fail(
      'Usage: node scripts/deploy_dac_models.js <NEXTCLOUD_SHARE_URL>\n' +
      'Optional password: NEXTCLOUD_SHARE_PASSWORD',
    );
  }

  const destination = parseShareUrl(shareUrl);
  const password = process.env.NEXTCLOUD_SHARE_PASSWORD || '';

  if (!process.env.MODEL_CACHE_PURGE_TOKEN) {
    fail("Set MODEL_CACHE_PURGE_TOKEN before deploying.");
  }

  runExport();

  console.log('\n=== Validating exported models ===\n');

  const files = await prepareModels();

  console.log('\n=== Uploading models to Nextcloud ===\n');

  // Upload weights first. Publish the manifest only after all weights succeed.
  for (const file of files) {
    await uploadFile(file, destination, password);
  }

  console.log('\n=== Purging Cloudflare model cache ===\n');
  await purgeCloudflareModelCache();

  console.log('\n=== DAC deployment complete ===');
  console.log(`Uploaded ${files.length} files.`);
  console.log('The 16 kHz DAC manifest is now published.');
}

main().catch((error) => {
  console.error('\nDAC deployment failed:', error);
  process.exitCode = 1;
});
