#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd -- "$SCRIPT_DIR/.." && pwd)"
cd "$ROOT"

SHARE_URL="${1:-${NEXTCLOUD_SHARE_URL:-}}"
if [[ -z "$SHARE_URL" ]]; then
  read -r -p "Nextcloud writable folder share URL: " SHARE_URL
fi
if [[ -z "$SHARE_URL" ]]; then
  echo "ERROR: A Nextcloud share URL is required." >&2
  exit 1
fi

ENV_FILE="$ROOT/.env.dac-models"

# Load the previously saved token without sourcing executable shell code.
if [[ -z "${MODEL_CACHE_PURGE_TOKEN:-}" && -f "$ENV_FILE" ]]; then
  while IFS= read -r env_line || [[ -n "$env_line" ]]; do
    case "$env_line" in
      MODEL_CACHE_PURGE_TOKEN=*)
        MODEL_CACHE_PURGE_TOKEN="${env_line#MODEL_CACHE_PURGE_TOKEN=}"
        break
        ;;
    esac
  done < "$ENV_FILE"
fi

if [[ -z "${MODEL_CACHE_PURGE_TOKEN:-}" ]]; then
  read -r -s -p "Cloudflare model-cache purge token (saved locally): " MODEL_CACHE_PURGE_TOKEN
  printf '\n'
fi
if [[ -z "$MODEL_CACHE_PURGE_TOKEN" ]]; then
  echo "ERROR: MODEL_CACHE_PURGE_TOKEN is required." >&2
  exit 1
fi

# Keep the credentials file out of Git using the repository-local exclude.
if ! git check-ignore -q -- .env.dac-models; then
  GIT_EXCLUDE="$(git rev-parse --git-path info/exclude)"
  mkdir -p "$(dirname "$GIT_EXCLUDE")"
  printf '\n# Local DAC deployment credentials\n/.env.dac-models\n' >> "$GIT_EXCLUDE"
fi

# Save atomically with owner-only permissions. Reuse this token on future runs.
umask 077
TEMP_ENV_FILE="${ENV_FILE}.tmp.$$"
trap 'rm -f "$TEMP_ENV_FILE"' EXIT
printf 'MODEL_CACHE_PURGE_TOKEN=%s\n' "$MODEL_CACHE_PURGE_TOKEN" > "$TEMP_ENV_FILE"
chmod 600 "$TEMP_ENV_FILE"
mv -f "$TEMP_ENV_FILE" "$ENV_FILE"
trap - EXIT
export MODEL_CACHE_PURGE_TOKEN

if [[ -z "${NEXTCLOUD_SHARE_PASSWORD+x}" ]]; then
  read -r -s -p "Nextcloud share password (leave empty if none): " NEXTCLOUD_SHARE_PASSWORD
  printf '\n'
fi
export NEXTCLOUD_SHARE_PASSWORD

# Prefer the active virtual environment, then Conda, then PATH.
if [[ -z "${DAC_PYTHON:-}" ]]; then
  if [[ -n "${VIRTUAL_ENV:-}" && -x "$VIRTUAL_ENV/bin/python" ]]; then
    DAC_PYTHON="$VIRTUAL_ENV/bin/python"
  elif [[ -n "${CONDA_PREFIX:-}" && -x "$CONDA_PREFIX/bin/python" ]]; then
    DAC_PYTHON="$CONDA_PREFIX/bin/python"
  else
    DAC_PYTHON="$(command -v python3 || command -v python || true)"
  fi
fi
if [[ -z "$DAC_PYTHON" ]] || ! command -v "$DAC_PYTHON" >/dev/null 2>&1; then
  echo "ERROR: Python interpreter not found. Set DAC_PYTHON explicitly." >&2
  exit 1
fi
export DAC_PYTHON

DAC_WEIGHTS="${DAC_WEIGHTS:-weights_16khz.pth}"
if [[ "$DAC_WEIGHTS" != /* ]]; then
  DAC_WEIGHTS="$ROOT/$DAC_WEIGHTS"
fi
if [[ ! -f "$DAC_WEIGHTS" ]]; then
  echo "ERROR: DAC checkpoint not found: $DAC_WEIGHTS" >&2
  echo "Set DAC_WEIGHTS to the pinned 16 kHz checkpoint path." >&2
  exit 1
fi
export DAC_WEIGHTS

if ! "$DAC_PYTHON" -c 'import torch, dac, onnx, onnxconverter_common' >/dev/null 2>&1; then
  echo "ERROR: DAC export dependencies are missing from $DAC_PYTHON." >&2
  echo "Install them with: $DAC_PYTHON -m pip install -r requirements-dac-export.txt" >&2
  exit 1
fi

if [[ ! -f "$ROOT/requirements-dac-ort.txt" ]]; then
  echo "ERROR: requirements-dac-ort.txt is missing." >&2
  exit 1
fi

# Keep the ORT converter separate from the existing DAC/PyTorch environment.
# ONNX Runtime 1.31.1 requires Python >=3.11; uv installs Python automatically.
if ! command -v uv >/dev/null 2>&1; then
  echo "ERROR: uv is required to manage the isolated ORT converter environment." >&2
  exit 1
fi

ORT_ENV="${XDG_CACHE_HOME:-$HOME/.cache}/murfile/dac-ort-py311"
ORT_ENV_PYTHON="$ORT_ENV/bin/python"

if [[ -z "${DAC_ORT_PYTHON:-}" ]]; then
  if [[ ! -x "$ORT_ENV_PYTHON" ]] || ! "$ORT_ENV_PYTHON" -c 'import sys; assert sys.version_info >= (3, 11)' >/dev/null 2>&1; then
    echo "Creating isolated Python 3.11 environment for ONNX Runtime conversion..."
    rm -rf "$ORT_ENV"
    uv venv --python 3.11 "$ORT_ENV"
  fi
  DAC_ORT_PYTHON="$ORT_ENV_PYTHON"
fi

if ! "$DAC_ORT_PYTHON" -c 'import sys; assert sys.version_info >= (3, 11)' >/dev/null 2>&1; then
  echo "ERROR: DAC_ORT_PYTHON must point to Python 3.11 or newer: $DAC_ORT_PYTHON" >&2
  exit 1
fi

if ! "$DAC_ORT_PYTHON" -c 'import onnxruntime as ort; import onnxruntime.tools.convert_onnx_models_to_ort; assert ort.__version__ == "1.31.1"' >/dev/null 2>&1; then
  echo "Installing ONNX Runtime 1.31.1 into the isolated converter environment..."
  uv pip install --python "$DAC_ORT_PYTHON" -r "$ROOT/requirements-dac-ort.txt"
fi
"$DAC_ORT_PYTHON" -c 'import onnxruntime as ort; import onnxruntime.tools.convert_onnx_models_to_ort; assert ort.__version__ == "1.31.1", ort.__version__; print("ORT converter:", ort.__version__)'
export DAC_ORT_PYTHON

# Use Node 22.12 when the system Node is older.
if node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 12) ? 0 : 1)' ; then
  NODE_COMMAND=node
else
  NODE_COMMAND=npx
  echo "Using Node 22.12.0 through npx."
fi

export DAC_EXPORT_ORT_FP16=1

echo
echo "=== Updating all 16 kHz DAC models and uploading to Nextcloud ==="
echo "  - DAC quantizer ONNX"
echo "  - DAC decoder FP32 ONNX"
echo "  - DAC decoder FP16 ONNX"
echo "  - DAC decoder FP16 ORT (offline optimized)"
echo "  - DAC manifest (published last)"
echo
echo "All artifacts will be checksum-verified before upload."
echo "The Cloudflare model cache will be purged after upload."
echo "No website build or Cloudflare site/Worker deployment is performed."
echo

if [[ "$NODE_COMMAND" == npx ]]; then
  npx --yes node@22.12.0 "$ROOT/scripts/deploy_dac_models.js" "$SHARE_URL"
else
  node "$ROOT/scripts/deploy_dac_models.js" "$SHARE_URL"
fi
