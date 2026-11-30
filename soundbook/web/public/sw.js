const CACHE_NAME = 'soundbook-shell-v1';
const SHELL_URLS = [
  '/murfile/soundbook/',
  '/murfile/soundbook/manifest.webmanifest',
  '/murfile/soundbook/icon.svg',
];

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

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then(async (response) => {
        if (response.ok &&
            url.pathname.startsWith('/murfile/soundbook/') &&
            url.pathname !== '/murfile/soundbook/sw.js') {
          const copy = response.clone();
          await caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      }).catch(() => {
        if (event.request.mode === 'navigate') {
          return caches.match('/murfile/soundbook/');
        }
        return Response.error();
      });
    }),
  );
});
