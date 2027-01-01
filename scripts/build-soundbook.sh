#!/usr/bin/env bash
# Soundbook build: identical steps locally and in Cloudflare CI.
#   bash scripts/build-soundbook.sh            local build (keeps soundbook/web/public/models in dist)
#   bash scripts/build-soundbook.sh --deploy   as deployed (no models in dist; the worker proxies /models/*)
#   add --preview to serve https://localhost:4173 afterwards
set -euo pipefail
SCRIPT="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
cd "$(dirname "$SCRIPT")/.."

# Re-run under Node 22 if the system Node is older (see README).
NODE_MAJOR=$(node -p 'process.versions.node.split(".")[0]')
if [ "$NODE_MAJOR" -lt 22 ] && [ -z "${SOUNDBOOK_NODE22:-}" ]; then
  exec npx --yes --package=node@22.12.0 --call "SOUNDBOOK_NODE22=1 bash $SCRIPT $*"
fi

MODE=local
PREVIEW=0
for arg in "$@"; do
  case "$arg" in
    --deploy) MODE=deploy ;;
    --preview) PREVIEW=1 ;;
    *) echo "usage: $0 [--deploy] [--preview]" >&2; exit 2 ;;
  esac
done

OUT=dist/soundbook
rm -rf "$OUT"
[ -d node_modules ] || npm ci

# Local builds prepare the DAC ONNX models automatically. Deployment builds omit them.
if [ "$MODE" = deploy ]; then
  SOUNDBOOK_SKIP_DAC_MODEL_SETUP=1 npm run build:soundbook
else
  npm run build:soundbook
fi

if [ "$MODE" = deploy ]; then
  # Large runtime assets are served by the Worker, not uploaded as static assets.
  # DAC models come from Nextcloud; ONNX Runtime WASM comes from GitHub.
  rm -rf "$OUT/models" "$OUT/wasm"
  test ! -e "$OUT/models" && test ! -e "$OUT/wasm"
  echo "Excluded Nextcloud models and GitHub-proxied WASM from deployment assets."
elif ! ls "$OUT"/models/*.onnx >/dev/null 2>&1; then
  echo "WARNING: no models in $OUT/models; export them first (see README)" >&2
fi

# Check 1: Cloudflare static assets are limited to 25 MiB per file.
TOO_BIG=$(find "$OUT" -type f -size +25M ! -path "$OUT/models/*" || true)
if [ -n "$TOO_BIG" ]; then
  echo "ERROR: assets over 25 MiB:" >&2
  echo "$TOO_BIG" >&2
  exit 1
fi

# Check 2: ORT WASM files served by the worker match node_modules.
ORT_VER=$(node -p "JSON.parse(require('fs').readFileSync('node_modules/onnxruntime-web/package.json','utf8')).version")
for f in ort-wasm-simd-threaded.wasm ort-wasm-simd-threaded.mjs \
         ort-wasm-simd-threaded.jsep.wasm ort-wasm-simd-threaded.jsep.mjs; do
  a=$(sha256sum "node_modules/onnxruntime-web/dist/$f" | cut -d' ' -f1)
  b=$(sha256sum "soundbook/wasm/onnxruntime-web-$ORT_VER/$f" | cut -d' ' -f1)
  if [ "$a" != "$b" ]; then
    echo "ERROR: $f differs from soundbook/wasm/onnxruntime-web-$ORT_VER" >&2
    exit 1
  fi
done

echo "== build ok ($MODE), commit $(git rev-parse --short HEAD)"
grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' "$OUT/index.html"
ls "$OUT/assets" | grep -E '^dac-decoder-worker'

if [ "$PREVIEW" = 1 ]; then
  exec npx vite preview --config soundbook/vite.config.js --host --port 4173
fi
