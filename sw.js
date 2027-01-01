const CACHE_VERSION = 'diet-tracker-pwa-v16';
const APP_SHELL_CACHE = `${CACHE_VERSION}-shell`;
const RUNTIME_CDN_CACHE = `${CACHE_VERSION}-cdn`;

const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png'
];

const CACHEABLE_CDN_HOSTS = new Set([
  'cdn.tailwindcss.com',
  'cdn.jsdelivr.net',
  'fonts.googleapis.com',
  'fonts.gstatic.com'
]);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(APP_SHELL_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => !key.startsWith(CACHE_VERSION))
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);

  // Never intercept or cache API calls, Google Auth, or Gemini API requests
  if (
    url.pathname.startsWith('/api/') ||
    url.hostname === 'accounts.google.com' ||
    url.hostname === 'oauth2.googleapis.com' ||
    url.hostname === 'generativelanguage.googleapis.com'
  ) {
    return;
  }

  // Same-origin navigations & root HTML: Network-First with cache fallback so updates apply immediately
  if (url.origin === self.location.origin) {
    if (request.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
      event.respondWith(
        fetch(request)
          .then((response) => {
            if (response && response.ok) {
              const copy = response.clone();
              caches.open(APP_SHELL_CACHE).then((cache) => cache.put('/index.html', copy)).catch(() => {});
            }
            return response;
          })
          .catch(async () => {
            const cached = await caches.match('/index.html') || await caches.match('/');
            return cached || new Response('目前離線且尚未快取頁面，請連線後重新整理。', {
              status: 503,
              headers: { 'Content-Type': 'text/plain; charset=utf-8' }
            });
          })
      );
      return;
    }

    // Same-origin static assets (manifest, icons): Stale-While-Revalidate
    if (url.pathname === '/manifest.webmanifest' || url.pathname.startsWith('/icons/')) {
      event.respondWith(
        caches.match(request).then((cached) => {
          const networkFetch = fetch(request).then((response) => {
            if (response && response.ok) {
              const copy = response.clone();
              caches.open(APP_SHELL_CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
            }
            return response;
          }).catch(() => cached);
          return cached || networkFetch;
        })
      );
      return;
    }
    return;
  }

  // Selected third-party static libraries & fonts: Stale-While-Revalidate for offline usability
  if (CACHEABLE_CDN_HOSTS.has(url.hostname)) {
    event.respondWith(
      caches.match(request).then((cached) => {
        const networkFetch = fetch(request).then((response) => {
          if (response && (response.ok || response.type === 'opaque')) {
            const copy = response.clone();
            caches.open(RUNTIME_CDN_CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
          }
          return response;
        }).catch(() => cached);
        return cached || networkFetch;
      })
    );
  }
});
