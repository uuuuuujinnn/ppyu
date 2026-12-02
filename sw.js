/* 쀼 가계부 서비스 워커: 앱 화면은 인터넷 먼저(실패하면 저장본), 아이콘·라이브러리는 저장본 먼저 */
const CACHE = 'ppyu-2026.12.02-1621';
const SHELL = ['./', 'index.html', 'fb.js?v=2026.12.02-1621', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'lib/xlsx.full.min.js', 'lib/firebase-app-compat.js', 'lib/firebase-auth-compat.js', 'lib/firebase-firestore-compat.js', 'lib/PretendardVariable.woff2'];
const LIB_HOSTS = ['cdnjs.cloudflare.com', 'www.gstatic.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
const SHARE = 'ppyu-share'; // 갤러리에서 '공유 → 쀼 가계부'로 받은 사진을 앱이 꺼낼 때까지 잠깐 두는 곳
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== SHARE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method === 'POST' && new URL(req.url).pathname.endsWith('/share-gift')) {
    e.respondWith((async () => {
      const scope = self.registration.scope; let info = '';
      try {
        const fd = await req.formData(); const all = [...fd.entries()];
        // 이름이 'photos'가 아니어도 파일이면 모두 받아요
        const files = all.map(([, v]) => v).filter((v) => v && typeof v === 'object' && typeof v.size === 'number' && v.size > 0);
        info = `&n=${files.length}&f=${encodeURIComponent(all.map(([k, v]) => k + ':' + (typeof v === 'string' ? 's' : (v.type || '?') + '/' + v.size)).join(',').slice(0, 300))}`;
        const c = await caches.open(SHARE); for (const k of await c.keys()) await c.delete(k);
        for (let i = 0; i < files.length; i++) { const buf = await files[i].arrayBuffer(); await c.put(new Request(new URL('share-gift/' + i, scope).href), new Response(buf, { headers: { 'content-type': files[i].type || 'image/jpeg' } })); }
      } catch (err) { info += '&e=' + encodeURIComponent((err && (err.name + ':' + err.message)) || 'err').slice(0, 200); }
      return Response.redirect(new URL('./?share=gift' + info, scope).href, 303);
    })());
    return;
  }
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin === location.origin) {
    if (req.mode === 'navigate' || url.pathname.endsWith('/') || url.pathname.endsWith('index.html')) {
      e.respondWith(fetch(req, { cache: 'no-cache' }).then((r) => { const c = r.clone(); caches.open(CACHE).then((x) => x.put('index.html', c)); return r; }).catch(() => caches.match('index.html')));
      return;
    }
    e.respondWith(caches.match(req).then((m) => m || fetch(req).then((r) => { const c = r.clone(); caches.open(CACHE).then((x) => x.put(req, c)); return r; })));
    return;
  }
  if (LIB_HOSTS.includes(url.hostname) && !url.pathname.includes('/v1/')) {
    e.respondWith(caches.match(req).then((m) => m || fetch(req).then((r) => { if (r.ok || r.type === 'opaque') { const c = r.clone(); caches.open(CACHE).then((x) => x.put(req, c)); } return r; })));
  }
});
