// Wave Music service worker: makes the web client installable (PWA) and lets
// the app shell open instantly. Audio never goes through here.
// Note: browsers only enable service workers in a secure context, so PWA
// install works over `npm start -- --https` (or on localhost).

const CACHE = 'wave-shell-v1';
const SHELL = [
  '/', '/client/client.css', '/client/app.js', '/assets/wave.css', '/assets/logo-wide.webp',
  '/assets/icon-192.png', '/assets/icon-512.png', '/shared/protocol.js', '/shared/clock.js',
  '/shared/jitter.js', '/shared/drift.js', '/shared/dsp.js', '/shared/player.js', '/shared/connection.js',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// Network first (the host may have been updated), cache as fallback.
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.pathname.startsWith('/api/') || url.pathname === '/ws') return;
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok && SHELL.includes(url.pathname)) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request)),
  );
});
