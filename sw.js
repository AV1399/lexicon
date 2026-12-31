const CACHE_NAME = 'literary-lexicon-v10';
const CORE_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './data/words.json'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      // Skip the browser's own cache, so an update never saves old files
      await cache.addAll(CORE_ASSETS.map((url) => new Request(url, { cache: 'reload' })));
      // Pre-cache any local audio files referenced inside data/words.json
      try {
        const res = await cache.match('./data/words.json');
        if (res) {
          const words = await res.json();
          const audioUrls = [...new Set(words.map((w) => w.audio).filter(Boolean).map((p) => `./${p}`))];
          for (const url of audioUrls) {
            try {
              await cache.add(url);
            } catch (_) {
              // Ignore individual missing audio files; TTS fallback handles offline audio
            }
          }
        }
      } catch (_) {
        // Non-fatal
      }
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  // Let external Wi-Fi API requests (Wiktionary, Free Dictionary, Datamuse, Gemini) pass directly to network
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Always download the Android app fresh instead of keeping an old copy offline
  if (url.pathname.endsWith('.apk')) return;

  // Links such as ./?lookup=word all open the same page
  const isPage = request.mode === 'navigate';
  event.respondWith(
    caches.match(request, { ignoreSearch: isPage }).then((cached) => {
      if (cached) return cached;
      return fetch(request)
        .then((response) => {
          if (!isPage && response && response.status === 200 && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => {
          if (request.mode === 'navigate') {
            return caches.match('./index.html');
          }
          return new Response('', { status: 503, statusText: 'Offline' });
        });
    })
  );
});
