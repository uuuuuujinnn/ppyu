/* 쀼 가계부 서비스 워커: 앱 화면은 인터넷 먼저(실패하면 저장본), 아이콘·라이브러리는 저장본 먼저 */
const CACHE = 'ppyu-2027.01.01-1533';
const SHELL = ['./', 'index.html', 'fb.js?v=2027.01.01-1533', 'manifest.webmanifest', 'cards.json', 'icon-192.png', 'icon-512.png', 'apple-touch-icon.png', 'lib/xlsx.full.min.js', 'lib/firebase-app-compat.js', 'lib/firebase-auth-compat.js', 'lib/firebase-firestore-compat.js', 'lib/PretendardVariable.woff2'];
const LIB_HOSTS = ['cdnjs.cloudflare.com', 'www.gstatic.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
const SHARE = 'ppyu-share'; // 갤러리에서 '공유 → 쀼 가계부'로 받은 사진을 앱이 꺼낼 때까지 잠깐 두는 곳
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== SHARE).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method === 'POST' && new URL(req.url).pathname.endsWith('/share-gift')) {
    // 크롬 공유 예제(Squoosh)처럼: 본문 읽기를 바로 시작하고, 앱으로는 곧장 넘긴 뒤 사진은 뒤에서 저장해요.
    // 앱은 share-gift/info 의 stage가 done이 될 때까지 기다렸다가 사진을 꺼내요
    const scope = self.registration.scope; const fdP = req.formData();
    e.respondWith(Response.redirect(new URL('./?share=gift', scope).href, 303));
    e.waitUntil((async () => {
      const c = await caches.open(SHARE); for (const k of await c.keys()) await c.delete(k);
      const info = { stage: 'reading', n: 0, ok: 0, f: '', errs: [] };
      const putInfo = () => c.put(new Request(new URL('share-gift/info', scope).href), new Response(JSON.stringify(info), { headers: { 'content-type': 'application/json' } }));
      await putInfo();
      try {
        const fd = await fdP; const all = [...fd.entries()];
        info.f = all.map(([k, v]) => k + ':' + (typeof v === 'string' ? 's' : (v.type || '?') + '/' + v.size)).join(',').slice(0, 300);
        const files = all.map(([, v]) => v).filter((v) => v && typeof v === 'object' && typeof v.size === 'number' && v.size > 0); info.n = files.length;
        for (let i = 0; i < files.length; i++) {
          try { const buf = await files[i].arrayBuffer(); await c.put(new Request(new URL('share-gift/' + i, scope).href), new Response(buf, { headers: { 'content-type': files[i].type || 'image/jpeg' } })); info.ok++; }
          catch (err) { info.errs.push(i + ':' + (err && (err.name + ' ' + err.message))); }
        }
      } catch (err) { info.errs.push('fd:' + (err && (err.name + ' ' + err.message))); }
      info.stage = 'done'; await putInfo();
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
    if (url.pathname.endsWith('/cards.json')) { // 카드 정보는 앱 버전과 따로 바뀌어서 인터넷 먼저
      e.respondWith(fetch(req, { cache: 'no-cache' }).then((r) => { if (r.ok) { const c = r.clone(); caches.open(CACHE).then((x) => x.put('cards.json', c)); } return r; }).catch(() => caches.match('cards.json')));
      return;
    }
    e.respondWith(caches.match(req).then((m) => m || fetch(req).then((r) => { const c = r.clone(); caches.open(CACHE).then((x) => x.put(req, c)); return r; })));
    return;
  }
  if (LIB_HOSTS.includes(url.hostname) && !url.pathname.includes('/v1/')) {
    e.respondWith(caches.match(req).then((m) => m || fetch(req).then((r) => { if (r.ok || r.type === 'opaque') { const c = r.clone(); caches.open(CACHE).then((x) => x.put(req, c)); } return r; })));
  }
});
