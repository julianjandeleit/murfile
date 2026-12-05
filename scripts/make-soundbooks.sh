#!/usr/bin/env bash
# make-soundbooks.sh - batch version of the README's "Encode, package, and play audio" steps.
#
# For every audio file in INPUT_DIR this script
#   1. encodes it with the native DAC 16 kHz model    -> OUT_DIR/<name>.sbac       (soundbook encode-dac)
#   2. packages that container into QR pages          -> OUT_DIR/<name>-pages/     (soundbook pack-dac)
#
# Assumptions (stated here so nothing is hidden):
#   - the conda env "soundbook-dac" (Python 3.10 + requirements-dac-export.txt) is ALREADY ACTIVE;
#     the script uses "$CONDA_PREFIX/bin/python" as the README requires
#   - ./weights_16khz.pth exists in the repo root (the CLI verifies its SHA-256)
#   - ffmpeg is installed; Node >= 22.12 is available, directly or via npx (see NODE_CMD)
#   - only the 16 kHz profile is produced; the browser ONNX export is NOT part of this script
#   - the script can live anywhere inside the repo (e.g. scripts/); it finds the root via bin/soundbook.js
#   - re-running is safe: finished files are skipped and one failing file does not stop the rest
#   - input files that share a name but differ in extension would collide (same output name)
#
# Usage:  ./make-soundbooks.sh [INPUT_DIR] [OUT_DIR]
#         ./make-soundbooks.sh data/            # -> ./soundbooks/
#         CHUNK_SECONDS=5 ./make-soundbooks.sh data/ out/

# ----------------------------- settings (edit here) -----------------------------
INPUT_DIR="${1:-data}"                 # directory with the audio files
OUT_DIR="${2:-soundbooks}"             # where .sbac files and *-pages/ directories are written
AUDIO_EXTENSIONS="mp3 wav flac m4a ogg opus aac aiff"   # matched case-insensitively
MAX_DEPTH="${MAX_DEPTH:-1}"            # 1 = only files directly inside INPUT_DIR; raise to recurse
DEVICE="${DEVICE:-cpu}"                # DAC inference device: cpu | cuda
NODE_CMD="${NODE_CMD:-npx --yes node@22.12.0}"   # set to "node" if your Node is already >= 22.12

# Optional; empty means "use the CLI default" (see `soundbook help`).
CHUNK_SECONDS="${CHUNK_SECONDS:-}"     # encode-dac chunk size, CLI default 10 s at 16 kHz
GRID="${GRID:-}"                       # pack-dac grid, e.g. 3x3
QR_VERSION="${QR_VERSION:-}"           # pack-dac QR version 1-40, CLI default 21
CORRECTION="${CORRECTION:-}"           # pack-dac error correction: low|medium|quartile|high
# --------------------------------------------------------------------------------

set -uo pipefail

die() { echo "error: $*" >&2; exit 1; }

# Resolve user-supplied paths before changing directory.
INPUT_DIR="$(realpath -m -- "$INPUT_DIR")"
OUT_DIR="$(realpath -m -- "$OUT_DIR")"

# Find the repo root: this script's directory or the nearest parent containing bin/soundbook.js
# (so the script also works when it is saved in scripts/).
root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
while [[ ! -f "$root/bin/soundbook.js" && "$root" != "/" ]]; do root="$(dirname "$root")"; done
[[ -f "$root/bin/soundbook.js" ]] || die "repo root not found (no bin/soundbook.js above this script)"
cd "$root" || die "cannot enter the repo root"

[[ -n "${CONDA_PREFIX:-}" ]] || die "no conda env is active; run 'conda activate soundbook-dac' first"
PYTHON="$CONDA_PREFIX/bin/python"
[[ -x "$PYTHON" ]] || die "Python not found at $PYTHON"
[[ -f weights_16khz.pth ]] || die "weights_16khz.pth is missing in $(pwd) (see the README download step)"
command -v ffmpeg >/dev/null || die "ffmpeg is not installed"
[[ -d "$INPUT_DIR" ]] || die "input directory does not exist: $INPUT_DIR"

read -r -a NODE <<< "$NODE_CMD"

find_args=()
for ext in $AUDIO_EXTENSIONS; do
  [[ ${#find_args[@]} -gt 0 ]] && find_args+=(-o)
  find_args+=(-iname "*.$ext")
done
mapfile -d '' files < <(find "$INPUT_DIR" -maxdepth "$MAX_DEPTH" -type f \( "${find_args[@]}" \) -print0 | sort -z)

[[ ${#files[@]} -gt 0 ]] || die "no audio files ($AUDIO_EXTENSIONS) found in $INPUT_DIR"
mkdir -p "$OUT_DIR" || die "cannot create $OUT_DIR"

echo "Input:  $INPUT_DIR (${#files[@]} files)"
echo "Output: $OUT_DIR"
echo

done_count=0
skipped_count=0
failed=()

for file in "${files[@]}"; do
  stem="$(basename -- "$file")"
  stem="${stem%.*}"
  sbac="$OUT_DIR/$stem.sbac"
  pages="$OUT_DIR/$stem-pages"
  echo "== $stem"
  did_work=0

  # 1) encode to an SBAC container (16 kHz is the CLI default; stated explicitly here)
  if [[ -f "$sbac" ]]; then
    echo "   container exists, skipping encode"
  else
    encode_args=(encode-dac "$file" --out "$sbac" --sample-rate 16000 --device "$DEVICE" --python "$PYTHON")
    [[ -n "$CHUNK_SECONDS" ]] && encode_args+=(--chunk-seconds "$CHUNK_SECONDS")
    if ! "${NODE[@]}" bin/soundbook.js "${encode_args[@]}"; then
      echo "   FAILED: encode" >&2
      rm -f "$sbac"
      failed+=("$stem (encode)")
      continue
    fi
    did_work=1
  fi

  # 2) package into QR pages. manifest.json is written last, so it marks a finished directory;
  #    a directory without it is a partial result and is removed (pack-dac needs an empty one).
  if [[ -f "$pages/manifest.json" ]]; then
    echo "   QR pages exist, skipping pack"
  else
    rm -rf "$pages"
    pack_args=(pack-dac "$sbac" --out "$pages")
    [[ -n "$GRID" ]] && pack_args+=(--grid "$GRID")
    [[ -n "$QR_VERSION" ]] && pack_args+=(--qr-version "$QR_VERSION")
    [[ -n "$CORRECTION" ]] && pack_args+=(--correction "$CORRECTION")
    if ! "${NODE[@]}" bin/soundbook.js "${pack_args[@]}"; then
      echo "   FAILED: pack" >&2
      rm -rf "$pages"
      failed+=("$stem (pack)")
      continue
    fi
    did_work=1
  fi

  if [[ $did_work -eq 1 ]]; then done_count=$((done_count + 1)); else skipped_count=$((skipped_count + 1)); fi
  echo
done

echo "Finished: $done_count processed, $skipped_count already complete, ${#failed[@]} failed."
if [[ ${#failed[@]} -gt 0 ]]; then
  printf '  failed: %s\n' "${failed[@]}" >&2
  exit 1
fi