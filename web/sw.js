// Offline-capable app shell. Network-first so an update is picked up immediately; the cache lets the home-screen
// app open when the network is flaky, or so slow that the page would stay blank: a page that isn't here within
// PAGE_WAIT_MS opens from the cache, with all its files, so one page never mixes two versions.
const PREFIX = 'headroom-shell-';
const CACHE = PREFIX + 'v22';
const PAGE_WAIT_MS = 3000;
const cachedPages = new Set(); // the pages (client ids) opened from the cache
const SHELL = [
  '/', '/index.html', '/manifest.webmanifest', '/css/app.css',
  '/js/app.js', '/js/account.js', '/js/config.js', '/js/qr.js', '/js/api.js', '/js/store.js', '/js/platform.js', '/js/protocol.js', '/js/connection.js',
  '/js/socket-worker.js', '/js/socket-core.js',
  '/js/session.js', '/js/viewport.js', '/js/cursor.js', '/js/clipboard.js', '/js/watch-clock.js',
  '/js/video/presenter.js', '/js/video/decoder-core.js', '/js/video/video-worker.js',
  '/js/audio/player.js', '/js/audio/worklet.js', '/js/audio/playout.js', '/js/audio/feed.js', '/js/audio/decode-worker.js',
  '/js/audio/worklet-bundle.js',
  '/js/input/keyboard.js', '/js/input/keymap.js', '/js/input/mouse.js', '/js/input/touch.js', '/js/input/softkbd.js', '/js/input/screenarea.js',
  '/js/ui/dom.js', '/js/ui/icons.js', '/js/ui/light.js', '/js/ui/toolbar.js', '/js/ui/stats.js', '/js/ui/extrakeys.js', '/js/ui/typing.js', '/js/ui/updates.js', '/js/ui/people.js',
  '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/icons/icon.svg', '/icons/icon-192.png', '/icons/apple-touch-icon.png',
  '/fonts/FunnelSans-latin-ext.woff2', '/fonts/FunnelDisplay-latin-ext.woff2', '/fonts/FunnelSans-latin.woff2', '/fonts/FunnelDisplay-latin.woff2', '/fonts/AtkinsonHyperlegibleMono-latin.woff2',
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith(PREFIX) && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  // Only public shell assets belong in this cache. Other apps may share the origin.
  if (!SHELL.includes(url.pathname) || e.request.headers.has('range') || e.request.headers.has('authorization')) return;
  // '/' and '/index.html' are one page: one copy, so an offline visit to either gets the newest.
  const key = url.pathname === '/index.html' ? '/' : url.pathname;
  const opening = e.request.mode === 'navigate';
  const stored = async () => (await caches.open(CACHE)).match(key);
  e.respondWith((async () => {
    if (!opening && cachedPages.has(e.clientId)) { // (opening a page, clientId is the one before it: that says nothing)
      const cached = await stored().catch(() => null);
      if (cached) {
        if (e.request.destination === 'worker' && e.resultingClientId) cachedPages.add(e.resultingClientId); // its own files too
        return cached;
      }
    }
    let fresh;
    try {
      fresh = opening && e.resultingClientId ? await inTime(e.request, stored) : await fetch(e.request);
    } catch (networkError) {
      const cached = await stored();
      if (!cached) throw networkError;
      if (opening && e.resultingClientId) cachedPages.add(e.resultingClientId);
      return cached;
    }
    if (fresh.ok && fresh.status !== 206 && !fresh.redirected && !/\bno-store\b/i.test(fresh.headers.get('cache-control') || '')) {
      const copy = fresh.clone();
      // The network response remains usable even if storage is full or private browsing refuses the write.
      e.waitUntil(caches.open(CACHE).then(cache => cache.put(key, copy)).catch(() => {}));
    }
    return fresh;
  })());
});

/** The page from the network, or an error once it has taken PAGE_WAIT_MS and there's a copy here to open instead. */
async function inTime(request, stored) {
  const answer = fetch(request);
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(async () => { if (await stored().catch(() => null)) reject(new Error('the network is slow')); }, PAGE_WAIT_MS);
  });
  answer.catch(() => {}); // (given up on: how it ends doesn't matter)
  try { return await Promise.race([answer, late]); } finally { clearTimeout(timer); }
}
