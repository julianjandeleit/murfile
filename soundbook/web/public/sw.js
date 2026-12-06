const CACHE_NAME = 'soundbook-shell-v6';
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

  // Revalidate runtime assets against the Worker so stale CSP or loader
  // responses cannot persist in the service-worker cache. Retain a fresh
  // copy for offline use and fall back to it only when the network fails.
  if (url.pathname.startsWith('/wasm/')) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        try {
          const freshUrl = new URL(event.request.url);
          freshUrl.searchParams.set('sw-cache-version', CACHE_NAME);
          const freshRequest = new Request(freshUrl, { cache: 'reload' });
          const response = await fetch(freshRequest);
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
