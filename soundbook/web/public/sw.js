const CACHE_NAME = 'soundbook-shell-v8';
const SHELL_URLS = [
  '/',
  '/manifest.webmanifest',
  '/icon.svg',
];

function isHtmlWasmResponse(url, response) {
  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  const isRuntimeAsset = url.pathname.endsWith('.wasm') || url.pathname.endsWith('.mjs');
  return isRuntimeAsset && contentType === 'text/html';
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_URLS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(
        names.filter((name) => name.startsWith('soundbook-shell-') && name !== CACHE_NAME)
          .map((name) => caches.delete(name)),
      ))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'prepare-soundbook-shell') return;
  const urls = [...new Set([...(event.data.urls || []), ...SHELL_URLS])];
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.all(urls
        .filter((url) => {
          const parsed = new URL(url, self.location.origin);
          return parsed.origin === self.location.origin;
        })
        .map(async (url) => {
          const request = new Request(url, { cache: 'reload' });
          const response = await fetch(request);
          if (!response.ok) throw new Error(`Could not cache ${url}: ${response.status}`);
          if (isHtmlWasmResponse(new URL(url, self.location.origin), response)) {
            throw new Error(`Could not cache ${url}: expected WebAssembly, received HTML.`);
          }
          await cache.put(request, response);
        })))
      .then(() => event.ports[0]?.postMessage({ type: 'soundbook-shell-ready' }))
      .catch((error) => event.ports[0]?.postMessage({
        type: 'soundbook-shell-error',
        message: error instanceof Error ? error.message : String(error),
      })),
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // ORT runtime assets live under a versioned path (/wasm/onnxruntime-web-<version>/), so they
  // are served cache-first: a cached copy is reused unless it is an HTML error page. Bump
  // CACHE_NAME when the ORT version or the Worker's response headers change. (Previously every
  // load bypassed all caches with cache: 'reload' and re-downloaded the ~30 MB WASM.)
  if (url.pathname.startsWith('/wasm/')) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        try {
          const hit = await cache.match(event.request);
          if (hit && !isHtmlWasmResponse(url, hit)) return hit;
          const response = await fetch(event.request);
          if (!response.ok || isHtmlWasmResponse(url, response)) {
            return response;
          }
          await cache.put(event.request, response.clone());
          return response;
        } catch {
          const cached = await cache.match(event.request);
          return cached || Response.error();
        }
      }),
    );
    return;
  }

  // Always fetch document navigations so deployments can update hashed asset URLs.
  // Keep the latest HTML in the shell cache for offline fallback.
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request).then(async (response) => {
        if (response.ok) {
          const cache = await caches.open(CACHE_NAME);
          await cache.put(event.request, response.clone());
        }
        return response;
      }).catch(async () => {
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match(event.request)) ||
          (await cache.match('/')) ||
          Response.error();
      }),
    );
    return;
  }

  // Model files are large and are cached by the HTTP cache / Cloudflare. Never buffer them
  // through the service worker: cache.put() below is awaited before the response is returned,
  // so the page would get no response headers until the whole model had been stored.
  if (url.pathname.startsWith('/models/')) return;

  event.respondWith(
    caches.open(CACHE_NAME).then((cache) => cache.match(event.request)).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then(async (response) => {
        if (response.ok &&
            url.pathname.startsWith('/') &&
            url.pathname !== '/sw.js' &&
            !isHtmlWasmResponse(url, response)) {
          const copy = response.clone();
          await caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      }).catch(() => {
        if (event.request.mode === 'navigate') {
          return caches.match('/');
        }
        return Response.error();
      });
    }),
  );
});
