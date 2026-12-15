#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

for file in \
  soundbook/web/index.html \
  soundbook/web/public/manifest.webmanifest \
  soundbook/web/public/sw.js \
  soundbook/web/src/main.js \
  soundbook/worker.js \
  scripts/build-soundbook.sh
do
  [[ -f "$file" ]] || {
    echo "ERROR: Required file not found: $file" >&2
    exit 1
  }
done

VERSION="$(date -u +%Y%m%dT%H%M%SZ)"
echo "Invalidating Soundbook app caches with version $VERSION"

python3 - "$VERSION" <<'PY'
from pathlib import Path
import re
import sys

version = sys.argv[1]

def read(path):
    return Path(path).read_text(encoding="utf-8")

def replace_once(text, pattern, replacement, label):
    updated, count = re.subn(pattern, replacement, text, count=1)
    if count != 1:
        raise SystemExit(
            f"ERROR: Expected exactly one match for {label}; found {count}. "
            "No files have been written. Refresh the Conboard context before retrying."
        )
    return updated

# Prepare all changes in memory before writing any file.
index_path = "soundbook/web/index.html"
index = read(index_path)
index = replace_once(index, r'href="/manifest\.webmanifest(?:\?v=[^"]*)?"',
                     f'href="/manifest.webmanifest?v={version}"', "manifest link")
index = replace_once(index, r'href="/icon\.svg(?:\?v=[^"]*)?"',
                     f'href="/icon.svg?v={version}"', "favicon link")
index = replace_once(index, r'href="/icon\.svg(?:\?v=[^"]*)?"',
                     f'href="/icon.svg?v={version}"', "Apple touch icon link")

manifest_path = "soundbook/web/public/manifest.webmanifest"
manifest = read(manifest_path)
manifest = replace_once(
    manifest, r'("src"\s*:\s*"/icon\.svg)(?:\?v=[^"]*)?(")',
    lambda m: f'{m.group(1)}?v={version}{m.group(2)}', "manifest icon source")

sw_path = "soundbook/web/public/sw.js"
sw = read(sw_path)
sw = replace_once(sw, r"const CACHE_NAME = 'soundbook-shell-[^']+';",
                   f"const CACHE_NAME = 'soundbook-shell-{version}';", "shell cache name")
# Keep MODEL_CACHE_NAME stable: DAC model binaries are large and remain cached.
sw = replace_once(sw, r"  '/manifest\.webmanifest(?:\?v=[^']*)?',",
                   f"  '/manifest.webmanifest?v={version}',", "cached manifest URL")
sw = replace_once(sw, r"  '/icon\.svg(?:\?v=[^']*)?',",
                   f"  '/icon.svg?v={version}',", "cached icon URL")

old_cleanup = "names.filter((name) => name.startsWith('soundbook-shell-') && name !== CACHE_NAME)"
new_cleanup = "names.filter((name) => name !== CACHE_NAME && name !== MODEL_CACHE_NAME)"
if old_cleanup in sw:
    sw = sw.replace(old_cleanup, new_cleanup, 1)
elif new_cleanup not in sw:
    raise SystemExit("ERROR: Cannot identify service-worker cache cleanup rule.")

navigate_pattern = (r"(if \(event\.request\.mode === 'navigate'\) \{\s*"
                    r"event\.respondWith\(\s*)fetch\(event\.request\)")
sw, count = re.subn(
    navigate_pattern,
    r"\1fetch(new Request(event.request, { cache: 'no-store' }))",
    sw, count=1)
if count != 1 and "fetch(new Request(event.request, { cache: 'no-store' }))" not in sw:
    raise SystemExit("ERROR: Cannot update service-worker navigation fetch.")

main_path = "soundbook/web/src/main.js"
main = read(main_path)
old_registration = ("navigator.serviceWorker.register('/sw.js')\n"
                    "    .then(() => navigator.serviceWorker.ready)")
new_registration = (
    "navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' })\n"
    "    .then((registration) => {\n"
    "      void registration.update().catch(() => {});\n"
    "      return navigator.serviceWorker.ready;\n"
    "    })")
if old_registration in main:
    main = main.replace(old_registration, new_registration, 1)
elif ("navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' })" not in main
      or "registration.update()" not in main):
    raise SystemExit("ERROR: Cannot identify service-worker registration block.")

worker_path = "soundbook/worker.js"
worker = read(worker_path)
old_fetch = "    return env.ASSETS.fetch(request);"
new_fetch = (
    '    const assetResponse = await env.ASSETS.fetch(request);\n'
    '    const isMutableAppEntry =\n'
    '      url.pathname === "/" ||\n'
    '      url.pathname.endsWith(".html") ||\n'
    '      url.pathname === "/sw.js" ||\n'
    '      url.pathname === "/manifest.webmanifest" ||\n'
    '      url.pathname === "/icon.svg";\n'
    '\n'
    '    if (!isMutableAppEntry || !assetResponse.ok) return assetResponse;\n'
    '\n'
    '    const headers = new Headers(assetResponse.headers);\n'
    '    headers.set("Cache-Control", "no-store, no-cache, must-revalidate");\n'
    '    headers.set("Cloudflare-CDN-Cache-Control", "no-store");\n'
    '\n'
    '    return new Response(assetResponse.body, {\n'
    '      status: assetResponse.status,\n'
    '      statusText: assetResponse.statusText,\n'
    '      headers,\n'
    '    });')
if old_fetch in worker:
    worker = worker.replace(old_fetch, new_fetch, 1)
elif "const isMutableAppEntry =" not in worker:
    raise SystemExit("ERROR: Cannot identify static-asset response in soundbook/worker.js.")

updates = {
    index_path: index,
    manifest_path: manifest,
    sw_path: sw,
    main_path: main,
    worker_path: worker,
}
for path, content in updates.items():
    Path(path).write_text(content, encoding="utf-8", newline="\n")
    print(f"Updated: {path}")
PY

bash scripts/build-soundbook.sh --deploy

cmp soundbook/web/public/icon.svg dist/soundbook/icon.svg
cmp soundbook/web/public/sw.js dist/soundbook/sw.js
cmp soundbook/web/public/manifest.webmanifest dist/soundbook/manifest.webmanifest
git diff --check

echo
echo "Cache invalidation and deployment build completed."
echo "Old origin caches will be removed when the new service worker activates."
echo "Existing DAC model caches are preserved."
echo "Review the changes, then deploy through the normal Git push workflow."
