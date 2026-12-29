import { defineConfig } from 'vite';
import basicSsl from '@vitejs/plugin-basic-ssl';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const soundbookRoot = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(soundbookRoot, '..');

export default defineConfig({
  plugins: [basicSsl()],
  root: resolve(soundbookRoot, 'web'),
  base: '/murfile/soundbook/',
  worker: {
    format: 'es',
  },
  build: {
    outDir: resolve(projectRoot, 'dist/soundbook'),
    emptyOutDir: true,
  },
  optimizeDeps: {
    exclude: ['onnxruntime-web'],
  },
  resolve: {
    conditions: ['onnxruntime-web-use-extern-wasm', 'zbar-inlined', 'module', 'browser'],
  },
  server: {
    host: '0.0.0.0',
    fs: { allow: [projectRoot] },
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
  preview: {
    host: '0.0.0.0',
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
  },
});
