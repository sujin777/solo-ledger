const CACHE_NAME = 'solo-ledger-v1';
const ASSETS = [
  '/',
  '/app.js',
  '/client.js',
  '/ledger.js',
  '/style.css',
  '/manifest.webmanifest',
  '/icon.svg',
];
const ASSET_SET = new Set(ASSETS);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  if (!ASSET_SET.has(url.pathname)) return;

  const cacheKey = url.pathname;
  const networkPromise = fetch(event.request).then(async (response) => {
    if (response && response.ok) {
      const cache = await caches.open(CACHE_NAME);
      await cache.put(cacheKey, response.clone());
    }
    return response;
  });

  event.waitUntil(networkPromise.catch(() => {}));

  event.respondWith(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.match(event.request, { ignoreSearch: true }))
      .then((cached) => cached || networkPromise)
  );
});
