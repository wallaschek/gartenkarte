// Gartenkarte Service Worker: App offline verfügbar machen. Kartenkacheln werden nicht vorab geladen.
const CACHE = 'gartenkarte-v7';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest', 'icons/icon.svg', 'icons/icon-192.png',
  'ai.js', 'sync.js', 'config.js', 'lib/supabase.min.js', 'lib/anthropic.min.js', 'lib/leaflet.js', 'lib/leaflet.css', 'lib/jszip.min.js', 'lib/piexif.js'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // Karten direkt aus dem Netz
  // Netzwerk zuerst (Updates kommen sofort an), offline aus dem Cache
  e.respondWith(fetch(e.request).then(r => { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html'))));
});
