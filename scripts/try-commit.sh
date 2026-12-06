#!/usr/bin/env bash
# usage: bash scripts/try-commit.sh <commit>   (am besten ohne aktives .venv)
set -euo pipefail
C="${1:?commit}"
REPO="$(git rev-parse --show-toplevel)"
WT="/tmp/murfile-$C"

# Python 3.10 aus dem conda-Env (explizit, nicht aus dem PATH)
CONDA_BASE="$(conda info --base)"
PY310="$CONDA_BASE/envs/soundbook-dac/bin/python"
[ -x "$PY310" ] || conda create -y -n soundbook-dac python=3.10 pip
"$PY310" -c 'import sys; assert sys.version_info[:2]==(3,10), sys.version'

# frischer Worktree
cd "$REPO"
git worktree remove --force "$WT" 2>/dev/null || true
rm -rf "$WT"; git worktree prune
git worktree add --detach "$WT" "$C"
cd "$WT"

# Checkpoint (reine Eingabe für den Export) kopieren, kein Symlink
[ -f "$REPO/weights_16khz.pth" ] || { echo "fehlt: $REPO/weights_16khz.pth"; exit 1; }
cp "$REPO/weights_16khz.pth" ./weights_16khz.pth

# Python-Deps dieses Commits, venv gecacht nach Hash der Requirements
REQ=requirements-dac-export.txt
[ -f "$REQ" ] || { echo "fehlt: $REQ in $C"; exit 1; }
H="$(sha256sum "$REQ" | cut -c1-12)"
VENV="$HOME/.cache/soundbook/venv-$H"
if [ ! -x "$VENV/bin/python" ]; then
  "$PY310" -m venv "$VENV"
  "$VENV/bin/python" -m pip install --upgrade pip
  "$VENV/bin/python" -m pip install -r "$REQ"
fi
PY="$VENV/bin/python"
"$PY" -c 'import torch; print("torch", torch.__version__)'

npm ci

# nur 16k-Modelle dieses Commits exportieren
npm run export:dac-onnx -- --weights ./weights_16khz.pth \
  --out ./soundbook/web/public/models --python "$PY"

echo "=== Modelle ==="
ls -l soundbook/web/public/models/
sha256sum soundbook/web/public/models/*.onnx
if ls soundbook/web/public/models/ | grep -q 44; then
  echo "44k-Dateien vorhanden, Abbruch"; exit 1
fi

# Build + Preview
if [ -f scripts/build-soundbook.sh ]; then
  exec bash scripts/build-soundbook.sh --preview        # https://localhost:4173
else
  rm -rf dist
  npm run build:soundbook
  echo "=== Bundle ==="; ls dist/soundbook/assets | grep -E '^index-.*\.js$'
  exec npx vite preview --config soundbook/vite.config.js --port 4173 --strictPort
  # Browser: http://localhost:4173/soundbook/
fi