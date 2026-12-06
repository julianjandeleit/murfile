// Copies the ONNX Runtime Web WASM runtime (loader .mjs + .wasm files) into the Soundbook
// app's public/ folder so Vite serves it at /wasm/onnxruntime-web-<version>/ in dev and ships
// it in dist/. dac-decoder-worker.js points ort.env.wasm.wasmPaths at that path.
import { cp, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'node_modules/onnxruntime-web/dist');
const publicWasm = join(root, 'soundbook/web/public/wasm');
const { version } = JSON.parse(
  await readFile(join(root, 'node_modules/onnxruntime-web/package.json'), 'utf8'),
);
const target = join(publicWasm, `onnxruntime-web-${version}`);

const files = (await readdir(source)).filter((name) =>
  /^ort-wasm-simd-threaded.*\.(mjs|wasm)$/.test(name));
if (files.length === 0) {
  throw new Error(`No ort-wasm-simd-threaded files found in ${source}.`);
}

await rm(publicWasm, { recursive: true, force: true });
await mkdir(target, { recursive: true });
for (const name of files) await cp(join(source, name), join(target, name));
console.log(`Copied ${files.length} ONNX Runtime files to ${target}`);
if (version !== '1.31.1') {
  console.warn(`Warning: dac-decoder-worker.js expects onnxruntime-web-1.31.1 but ${version} is installed.`);
}
