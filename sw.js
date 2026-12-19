// Offline cache: aplikace + knihovny (OpenCV ~10 MB se stáhne jen jednou)
const CACHE = 'skener-v13';
const APP = ['./', 'index.html', 'app.css', 'app.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-180.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(APP)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  const isLib = /cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com/.test(u.host);
  if (isLib) {   // knihovny: z cache, jinak ze sítě a uložit
    e.respondWith(caches.match(e.request).then(r => r || fetch(e.request).then(res => {
      if (res.ok) { const cl = res.clone(); caches.open(CACHE).then(c => c.put(e.request, cl)); }
      return res;
    })));
  } else if (u.origin === location.origin) {   // vlastní soubory: síť, při výpadku cache
    e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(res => {
      const cl = res.clone(); caches.open(CACHE).then(c => c.put(e.request, cl)); return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true })));
  }
});
