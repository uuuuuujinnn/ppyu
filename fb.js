/* 쀼 가계부 — Firebase 연결 (로그인, 가계부 고르기, 초대, 저장소, 백업)
   앱 본체는 claude.ai 아티팩트의 db 모양(doc/collection, onSnapshot, set, delete)으로 짜여 있어서,
   여기서 같은 모양의 얇은 껍데기를 Firestore 위에 씌워요.
   Firestore는 배열 안의 배열을 못 담아서, 문서 전체를 JSON 글자 하나(j)로 저장해요.

   데이터 구조
   - users/{uid}               { books: [가계부 id], current, email }
   - books/{id}                { owner, name, members: { uid: { email, name, role } } }
   - books/{id}/invites/{code} { by, expires, used, usedBy }
   - books/{id}/meta|tx|inbox  가계부 내용 (j 글자)
   - books/{id}/meta/p-…       바꾼 항목만 적는 곳 (k). 아래 '바꾼 것만 저장하기' 참고
*/
(function () {
  const FB = {};
  window.FB = FB;
  let auth = null, fs = null, user = null, bookId = null, BASE = '';
  FB.book = null;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const main = () => document.getElementById('main');
  const TS = () => firebase.firestore.FieldValue.serverTimestamp();

  // 초대 링크(#join-가계부-코드)는 앱이 주소 뒤 # 을 쓰기 전에 먼저 읽어 둬요
  const JOIN = (() => { const m = location.hash.match(/^#join-([A-Za-z0-9_-]+)-([A-Za-z0-9]+)$/); return m ? { book: m[1], code: m[2] } : null; })();
  const clearHash = () => { try { history.replaceState(null, '', location.pathname + location.search); } catch (e) {} };

  // ---------- 문서 모양 맞추기 ----------
  const enc = (d) => ({ j: JSON.stringify(d), u: TS() });
  const dec = (raw) => { try { return raw && typeof raw.j === 'string' ? JSON.parse(raw.j) : {}; } catch (e) { return {}; } };
  // ---------- 바꾼 것만 저장하기 ----------
  // 예전에는 문서(한 달 내역, 설정, 자산)를 통째로 다시 써서, 둘이 비슷한 때에 적으면 한쪽이 지워졌어요.
  // 지금은 문서를 항목(내역 한 건, 자산 하나, 설정 하나)으로 나눠서 달라진 항목만 meta/p-… 문서의 k 칸에 적어요.
  //   보이는 내용 = 예전 문서(j) + k 에 적힌 항목 (k 값이 null이면 지운 항목)
  // 예전 문서는 고치지 않고 그대로 남겨 둬요. 아직 옛 버전인 폰이 예전 문서를 통째로 써도 k 는 지워지지 않아요.
  const e1 = (x) => String(x).replace(/~/g, '~0').replace(/\//g, '~1').replace(/#/g, '~2').replace(/@/g, '~3').replace(/\{/g, '~4');
  const u1 = (x) => x.replace(/~4/g, '{').replace(/~3/g, '@').replace(/~2/g, '#').replace(/~1/g, '/').replace(/~0/g, '~');
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  const idOf = (x) => (Array.isArray(x) ? x[0] : isObj(x) ? x.id : null);
  // 문서 → { 항목 이름: JSON 글자 }. '이름#id'는 목록의 한 건, '이름@'는 목록 순서, '이름{'는 묶음이 있다는 표시
  function flat(d, path) {
    const out = {}; const keepOrder = !path.startsWith('tx/'); // 내역은 앱이 날짜순으로 다시 정렬해서 순서를 안 적어요
    const walk = (key, v, depth) => {
      if (Array.isArray(v)) {
        const ids = v.map(idOf);
        if (ids.every((x) => typeof x === 'string' && x) && new Set(ids).size === ids.length) {
          out[key + '@'] = keepOrder ? JSON.stringify(ids) : '[]';
          v.forEach((x, i) => { out[key + '#' + e1(ids[i])] = JSON.stringify(x); }); return;
        }
      } else if (isObj(v) && depth < 2) { out[key + '{'] = '1'; Object.keys(v).forEach((n) => walk(key + '/' + e1(n), v[n], depth + 1)); return; }
      out[key] = JSON.stringify(v);
    };
    const c = JSON.parse(JSON.stringify(d || {}));
    Object.keys(c).forEach((n) => walk(e1(n), c[n], 1));
    return out;
  }
  function unflat(f) {
    const root = {}; const lists = {};
    const at = (key) => { const segs = key.split('/').map(u1); const last = segs.pop(); let o = root; segs.forEach((n) => { if (!isObj(o[n])) o[n] = {}; o = o[n]; }); return [o, last]; };
    Object.keys(f).forEach((key) => {
      const h = key.indexOf('#');
      if (h >= 0) { const l = (lists[key.slice(0, h)] = lists[key.slice(0, h)] || { items: new Map() }); l.items.set(u1(key.slice(h + 1)), JSON.parse(f[key])); return; }
      if (key.endsWith('@')) { const n = key.slice(0, -1); (lists[n] = lists[n] || { items: new Map() }).order = JSON.parse(f[key]); return; }
      if (key.endsWith('{')) { const [o, n] = at(key.slice(0, -1)); if (!isObj(o[n])) o[n] = {}; return; }
      const [o, n] = at(key); o[n] = JSON.parse(f[key]);
    });
    Object.keys(lists).forEach((key) => {
      const { order, items } = lists[key]; const out = [];
      (order || []).forEach((id) => { if (items.has(id)) { out.push(items.get(id)); items.delete(id); } });
      [...items.keys()].sort().forEach((id) => out.push(items.get(id))); // 순서에 없는 것은 상대가 같은 때에 넣은 것
      const [o, n] = at(key); o[n] = out;
    });
    return root;
  }
  const overlay = (f, k) => { const o = { ...f }; Object.keys(k || {}).forEach((n) => { if (k[n] === null) delete o[n]; else o[n] = k[n]; }); return o; };
  const diff = (a, b) => { const k = {}; Object.keys(b).forEach((n) => { if (a[n] !== b[n]) k[n] = b[n]; }); Object.keys(a).forEach((n) => { if (!(n in b)) k[n] = null; }); return k; };
  const pidOf = (path) => 'p-' + path.replace('/', '-');
  const pathOf = (pid) => pid.slice(2).replace('-', '/');
  const pref = (path) => fs.doc(BASE + 'meta/' + pidOf(path));
  const whole = (path) => path.startsWith('meta/gimg-'); // 기프티콘 원본 사진은 나눌 것이 없어요
  // 인터넷이 없으면 서버 답이 안 와요. 기기에는 바로 저장되니 조금만 기다리고 넘어가요 (나중에 거절되면 알려 줘요)
  const settle = (pr) => new Promise((res, rej) => {
    let done = false; const t = setTimeout(() => { done = true; res(); }, navigator.onLine === false ? 100 : 2500);
    pr.then(() => { clearTimeout(t); res(); }, (e) => { clearTimeout(t); if (done) { if (shim.onLate) shim.onLate(e); } else rej(e); });
  });

  const J = new Map(), P = new Map(), known = new Map(); // 예전 문서 글자, 항목 문서, 앱이 마지막으로 받은 모습
  const jflat = new Map(); const fresh = {}; const loaded = {}; const docSubs = new Map(), colSubs = new Map(); let wasSynced = false;
  function baseFlat(path) {
    const j = J.get(path); if (j === undefined) return {};
    const c = jflat.get(path); if (c && c.j === j) return c.f;
    const f = flat(dec({ j }), path); jflat.set(path, { j, f }); return f;
  }
  const exists = (path) => J.has(path) || (!path.startsWith('inbox/') && P.has(path) && Object.values(P.get(path).k || {}).some((v) => v !== null));
  function look(path) {
    const f = overlay(baseFlat(path), (P.get(path) || {}).k); known.set(path, f);
    const ex = exists(path); if (!ex) known.delete(path);
    return { id: path.split('/')[1], exists: ex, data: () => (ex ? unflat(f) : {}) };
  }
  const sendDoc = (path) => { const fn = docSubs.get(path); if (fn && loaded.P && loaded[path]) fn(look(path)); };
  function sendCol(col, paths) {
    const fn = colSubs.get(col); if (!fn || !loaded.P || !loaded[col]) return;
    const ch = []; new Set(paths).forEach((p) => { const had = known.has(p); const s = look(p); if (s.exists) ch.push({ type: had ? 'modified' : 'added', doc: s }); else ch.push({ type: 'removed', doc: s }); });
    if (paths.length && !ch.length && loaded[col + ':sent']) return;
    loaded[col + ':sent'] = true; fn({ docChanges: () => ch });
  }
  const colPaths = (col) => [...new Set([...J.keys(), ...P.keys()])].filter((p) => p.startsWith(col + '/'));
  function setFresh(name, meta) {
    fresh[name] = !meta.fromCache; const now = shim.synced();
    if (now && !wasSynced) { setTimeout(freeze, 1500); if (FB.render) FB.render(); }
    wasSynced = now;
  }
  const listen = { includeMetadataChanges: true };
  function watchPatches(err) {
    const id = firebase.firestore.FieldPath.documentId();
    fs.collection(BASE + 'meta').where(id, '>=', 'p-').where(id, '<', 'p.').onSnapshot(listen, (qs) => {
      const paths = qs.docChanges().map((c) => { const p = pathOf(c.doc.id); if (c.type === 'removed') P.delete(p); else P.set(p, c.doc.data()); return p; });
      if (!loaded.P) { loaded.P = true; docSubs.forEach((fn, p) => sendDoc(p)); colSubs.forEach((fn, c) => sendCol(c, colPaths(c))); }
      else if (paths.length) { paths.forEach((p) => { if (docSubs.has(p)) sendDoc(p); }); colSubs.forEach((fn, c) => { const mine = paths.filter((p) => p.startsWith(c + '/')); if (mine.length) sendCol(c, mine); }); }
      setFresh('P', qs.metadata);
    }, err);
  }
  function plan(b, path, d) {
    if (whole(path) || (path.startsWith('inbox/') && !J.has(path))) { b.set(fs.doc(BASE + path), enc(d)); if (!whole(path)) known.set(path, flat(d, path)); return; }
    const f = flat(d, path); const k = diff(known.get(path) || {}, f); known.set(path, f);
    if (Object.keys(k).length) b.set(pref(path), { k, u: TS() }, { merge: true });
  }
  const planDel = (b, path) => { b.delete(fs.doc(BASE + path)); if (!whole(path)) { b.delete(pref(path)); known.delete(path); } };
  const shim = {
    onLate: null,
    // 지금 보이는 내용이 서버의 최신 내용인지 (기기 저장본이면 false)
    synced: () => !!(fresh.P && fresh.tx && fresh['meta/config']),
    // 여러 문서를 한 번에 저장해요. 모두 되거나 모두 안 돼요. [[경로, 내용 또는 null(지우기)], …]
    batch(list) { const b = fs.batch(); list.forEach(([p, d]) => (d === null ? planDel(b, p) : plan(b, p, d))); return settle(b.commit()); },
    doc(p) {
      return {
        set: (d) => shim.batch([[p, d]]),
        delete: () => shim.batch([[p, null]]),
        get: async () => { const s = await fs.doc(BASE + p).get(); return { id: s.id, exists: s.exists, data: () => dec(s.data()) }; },
        onSnapshot: (fn, err) => {
          docSubs.set(p, fn);
          return fs.doc(BASE + p).onSnapshot(listen, (s) => {
            const j = s.exists ? (s.data() || {}).j : undefined; const same = loaded[p] && J.get(p) === j;
            if (j === undefined) J.delete(p); else J.set(p, j);
            loaded[p] = true; if (!same) sendDoc(p); setFresh(p, s.metadata);
          }, err);
        },
      };
    },
    collection(col) {
      return { onSnapshot: (fn, err) => {
        colSubs.set(col, fn);
        return fs.collection(BASE + col).onSnapshot(listen, (qs) => {
          const paths = qs.docChanges().map((c) => { const p = col + '/' + c.doc.id; if (c.type === 'removed') J.delete(p); else J.set(p, c.doc.data().j || '{}'); return p; });
          const first = !loaded[col]; loaded[col] = true;
          if (first) sendCol(col, colPaths(col)); else if (paths.length) sendCol(col, paths);
          setFresh(col, qs.metadata);
        }, err);
      } };
    },
  };
  // 예전 문서의 내용을 항목 문서로 한 번 옮겨 적어요 (m 표시). 이미 고친 항목은 건드리지 않고, 예전 문서도 지우지 않아요
  let freezing = false;
  async function freeze() {
    if (freezing || !shim.synced()) return; freezing = true;
    try {
      for (const path of [...J.keys()]) {
        if (path.startsWith('inbox/') || (P.get(path) || {}).m || !shim.synced()) continue;
        await fs.runTransaction(async (t) => {
          const a = await t.get(fs.doc(BASE + path)); const p = await t.get(pref(path)); const pd = p.exists ? p.data() : {};
          if (!a.exists || pd.m) return;
          const f = flat(dec(a.data()), path); const k = {}; Object.keys(f).forEach((n) => { if (!(n in (pd.k || {}))) k[n] = f[n]; });
          t.set(pref(path), Object.keys(k).length ? { k, m: 1 } : { m: 1 }, { merge: true });
        });
      }
    } catch (e) { /* 다음에 열 때 다시 해요 */ } finally { freezing = false; }
  }

  // ---------- 파일 받기 ----------
  FB.downloads = {
    async save({ filename, data }) {
      const url = URL.createObjectURL(data);
      const a = document.createElement('a'); a.href = url; a.download = filename;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    },
  };

  // ---------- 첫 화면들 ----------
  FB.email = () => (user && user.email) || '';
  const icon = '<img src="icon-192.png" alt="">';
  const wait = () => new Promise(() => {});
  function gate(html) { const m = main(); if (m) m.innerHTML = `<div class="fb-gate">${icon}${html}</div>`; }
  const GLOGO = '<svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';
  // 카카오톡 등 앱 안의 브라우저: 구글이 로그인을 막아요 → 기본 브라우저로 열도록 안내
  function showInApp() {
    const url = window.FB_OUTURL();
    const android = /Android/i.test(navigator.userAgent);
    const intent = /KAKAOTALK/i.test(navigator.userAgent) ? 'kakaotalk://web/openExternal?url=' + encodeURIComponent(url)
      : 'intent://' + url.replace(/^https?:\/\//, '') + '#Intent;scheme=https;action=android.intent.action.VIEW;end';
    gate(`<h1>쀼 가계부</h1><p class="sub" style="margin:0">지금은 다른 앱 안에서 열려 있어요.<br>이 화면에서는 구글 로그인과 앱 설치가 안 돼요.<br><b style="color:var(--ink)">다른 인터넷 브라우저에서 열어 주세요.</b></p>
      ${android || /KAKAOTALK/i.test(navigator.userAgent) ? `<a class="fb-btn dark" href="${esc(intent)}" style="text-decoration:none">다른 브라우저로 열기</a>` : ''}
      <input id="fb-url" readonly value="${esc(url)}" style="width:min(320px,100%);min-height:40px;border:1px solid var(--field);border-radius:10px;padding:0 10px;font:inherit;font-size:13px;color:var(--sub);background:var(--surface);text-align:center">
      <button class="fb-btn" id="fb-copy">주소 복사</button>
      <p class="sub" style="margin:0;font-size:13px">복사한 주소를 브라우저 주소창에 붙여 넣어도 돼요.</p>`);
    document.getElementById('fb-copy').onclick = async () => {
      const inp = document.getElementById('fb-url');
      try { await navigator.clipboard.writeText(url); } catch (e) { inp.select(); try { document.execCommand('copy'); } catch (e2) {} }
      document.getElementById('fb-copy').textContent = '복사했어요';
    };
  }
  function showLogin(msg) {
    if (window.FB_INAPP) return showInApp();
    gate(`<h1>쀼 가계부</h1><p class="sub" style="margin:0">${JOIN ? '가계부에 초대받았어요.<br>구글 계정으로 로그인하면 참여할 수 있어요.' : '구글 계정으로 로그인하면<br>폰·태블릿 어디서나 같은 가계부를 써요.'}</p>
      <button class="fb-btn dark" id="fb-login">${GLOGO}구글 계정으로 로그인</button>
      ${msg ? `<p style="margin:0;color:var(--danger)">${esc(msg)}</p>` : ''}`);
    document.getElementById('fb-login').onclick = async () => {
      const p = new firebase.auth.GoogleAuthProvider(); p.setCustomParameters({ prompt: 'select_account' });
      try { await auth.signInWithPopup(p); location.reload(); }
      catch (e) {
        if (e.code === 'auth/popup-blocked' || e.code === 'auth/operation-not-supported-in-this-environment') { try { await auth.signInWithRedirect(p); } catch (e2) { showLogin('로그인하지 못했어요. (' + e2.code + ')'); } }
        else if (e.code === 'auth/unauthorized-domain') showLogin('이 주소에서는 로그인할 수 없어요. 원래 주소로 다시 열어 주세요.');
        else if (e.code !== 'auth/popup-closed-by-user' && e.code !== 'auth/cancelled-popup-request') showLogin('로그인하지 못했어요. (' + e.code + ')');
      }
    };
  }
  const outBtn = '<button class="fb-btn" id="fb-out">다른 계정으로 로그인</button>';
  function bindOut() { const b = document.getElementById('fb-out'); if (b) b.onclick = () => auth.signOut().then(() => location.reload()); }
  function showError(title, msg) { gate(`<h1>${esc(title)}</h1><p class="sub" style="margin:0">${msg}</p>${outBtn}`); bindOut(); }

  // ---------- 가계부 고르기 ----------
  const newId = () => 'b' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const meEntry = (role, extra) => ({ email: user.email || '', name: user.displayName || '', role, joined: TS(), ...(extra || {}) });
  async function createBook(id) {
    await fs.doc('books/' + id).set({ owner: user.uid, name: '쀼 가계부', members: { [user.uid]: meEntry('owner') }, createdAt: TS() });
  }
  async function remember(id) {
    await fs.doc('users/' + user.uid).set({ books: firebase.firestore.FieldValue.arrayUnion(id), current: id, email: user.email || '' }, { merge: true });
  }
  async function isLegacyOwner() {
    // 이메일을 공개 코드에 남기지 않으려고, 이메일의 해시값끼리 비교해요
    try {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode((user.email || '').trim().toLowerCase()));
      const hex = Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
      return !!window.FB_LEGACY.ownerHash && hex === window.FB_LEGACY.ownerHash;
    } catch (e) { return false; }
  }
  async function ensureLegacy() {
    // 예전에 옮겨 온 가계부에 주인 정보가 없으면, 처음 만든 사람을 주인으로 등록해요
    const id = window.FB_LEGACY.book;
    const s = await fs.doc('books/' + id).get();
    if (!s.exists) await createBook(id);
    else if (!(s.data().members || {})[user.uid]) return null;
    await remember(id);
    return id;
  }
  function askJoin() {
    return new Promise((res) => {
      gate(`<h1>가계부 초대</h1><p class="sub" style="margin:0">초대받은 가계부에 참여할까요?<br>참여하면 내역을 함께 보고 적을 수 있어요.<br><b style="color:var(--ink)">${esc(user.email)}</b> 계정으로 참여해요.</p>
        <button class="fb-btn dark" id="fb-join">참여하기</button><button class="fb-btn" id="fb-join-no">다음에 할게요</button>`);
      document.getElementById('fb-join').onclick = () => res(true);
      document.getElementById('fb-join-no').onclick = () => res(false);
    });
  }
  async function join(j) {
    const b = fs.batch();
    b.update(fs.doc('books/' + j.book), { ['members.' + user.uid]: meEntry('member', { invite: j.code }) });
    b.update(fs.doc('books/' + j.book + '/invites/' + j.code), { used: true, usedBy: user.uid });
    b.set(fs.doc('users/' + user.uid), { books: firebase.firestore.FieldValue.arrayUnion(j.book), current: j.book, email: user.email || '' }, { merge: true });
    await b.commit();
  }
  function askCreate() {
    return new Promise((res) => {
      gate(`<h1>아직 가계부가 없어요</h1><p class="sub" style="margin:0">${esc(user.email)} 계정에 연결된 가계부가 없어요.<br>가족에게 초대 링크를 받았다면 그 링크로 다시 열어 주세요.</p>
        <button class="fb-btn dark" id="fb-new">새 가계부 만들기</button>${outBtn}`);
      bindOut();
      document.getElementById('fb-new').onclick = () => res(true);
    });
  }
  async function pickBook() {
    const us = await fs.doc('users/' + user.uid).get();
    const ud = us.exists ? us.data() : {};
    FB.prefs = ud;
    const books = ud.books || [];
    if (JOIN) {
      if (books.includes(JOIN.book)) { clearHash(); await remember(JOIN.book); return JOIN.book; }
      if (await askJoin()) {
        gate('<h1>참여하는 중이에요…</h1>');
        try { await join(JOIN); clearHash(); FB.justJoined = true; return JOIN.book; }
        catch (e) { clearHash(); showError('참여하지 못했어요', '초대 링크가 만료됐거나 이미 쓰인 링크예요.<br>가족에게 새 링크를 받아 주세요.'); return wait(); }
      }
      clearHash();
    }
    if (books.length) return ud.current && books.includes(ud.current) ? ud.current : books[0];
    if (await isLegacyOwner()) { const id = await ensureLegacy(); if (id) return id; }
    if (await askCreate()) {
      gate('<h1>가계부를 만드는 중이에요…</h1>');
      const id = newId(); await createBook(id); await remember(id);
      // 기본 분류와 자산 대분류를 넣어서 시작해요 (구성원은 다음 화면에서 내 이름으로 만들어요)
      await fs.doc('books/' + id + '/meta/config').set(enc(window.FB_DEFAULTS));
      await fs.doc('books/' + id + '/meta/assets').set(enc({ list: [] }));
      FB.justJoined = true;
      return id;
    }
    return wait();
  }

  // ---------- 처음 들어온 사람: 가계부에서 쓸 이름 고르기 ----------
  const COLORS = ['#0F766E', '#C2410C', '#6D28D9', '#B45309', '#BE185D', '#1D4ED8', '#4D7C0F', '#475569'];
  async function chooseName() {
    const read = async () => { const [a, p] = [await fs.doc(BASE + 'meta/config').get(), await pref('meta/config').get()]; return a.exists || p.exists ? overlay(flat(dec(a.data()), 'meta/config'), p.exists ? p.data().k : {}) : null; };
    const write = (f, c) => settle(pref('meta/config').set({ k: diff(f, flat(c, 'meta/config')), u: TS() }, { merge: true }));
    const f0 = await read(); if (!f0) return;
    let cfg = unflat(f0);
    const accounts = cfg.accounts || {};
    if (accounts[user.uid]) return;
    const sps = cfg.spenders || [];
    const linked = new Set(Object.values(accounts));
    const free = sps.filter((m) => !linked.has(m.id));
    const nameOf = (m) => m.n || m.id;
    const hay = (user.displayName || '') + ' ' + (user.email || '').split('@')[0];
    const guess = free.find((m) => hay.includes(nameOf(m)));
    if (guess && !FB.justJoined) { cfg = { ...cfg, accounts: { ...accounts, [user.uid]: guess.id } }; await write(f0, cfg); return; }
    const picked = await new Promise((res) => {
      let sel = guess ? guess.id : '';
      const draw = () => {
        gate(`<h1>가계부에서 쓸 이름</h1><p class="sub" style="margin:0">내역의 '쓴 사람'에 보일 이름이에요.<br>나중에 설정 &gt; 구성원에서 이름과 사진을 바꿀 수 있어요.</p>
          ${free.length ? `<div style="display:flex;flex-wrap:wrap;gap:8px;justify-content:center">${free.map((m) => `<button class="fb-btn${sel === m.id ? ' dark' : ''}" data-pick="${esc(m.id)}" aria-pressed="${sel === m.id}">${esc(nameOf(m))}</button>`).join('')}</div><span class="faint">이미 있는 이름이면 골라 주세요. 없으면 새로 적어요.</span>` : ''}
          <input id="fb-name" maxlength="10" placeholder="새 이름" value="" style="min-height:48px;width:min(280px,100%);border:1px solid var(--line2);border-radius:12px;padding:0 14px;background:var(--surface);text-align:center">
          <button class="fb-btn dark" id="fb-name-ok">이 이름으로 시작하기</button><p id="fb-name-msg" style="margin:0;color:var(--danger)"></p>`);
        document.querySelectorAll('[data-pick]').forEach((b) => { b.onclick = () => { sel = b.dataset.pick; draw(); }; });
        const inp = document.getElementById('fb-name');
        inp.oninput = () => { if (inp.value.trim() && sel) { sel = ''; document.querySelectorAll('[data-pick]').forEach((b) => { b.classList.remove('dark'); b.setAttribute('aria-pressed', 'false'); }); } };
        document.getElementById('fb-name-ok').onclick = () => {
          const typed = inp.value.trim();
          if (!sel && !typed) { document.getElementById('fb-name-msg').textContent = '이름을 고르거나 적어 주세요.'; return; }
          res(sel ? { id: sel } : { name: typed });
        };
      };
      draw();
    });
    const f1 = await read(); cfg = unflat(f1);
    let id = picked.id;
    if (!id) {
      const exist = (cfg.spenders || []).find((m) => nameOf(m) === picked.name || m.id === picked.name);
      if (exist) id = exist.id;
      else { id = picked.name; cfg.spenders = [...(cfg.spenders || []), { id, color: COLORS[(cfg.spenders || []).length % COLORS.length] }]; }
    }
    cfg.accounts = { ...(cfg.accounts || {}), [user.uid]: id };
    gate('<h1>준비하는 중이에요…</h1>');
    await write(f1, cfg);
  }

  FB.open = async function () {
    if (!window.firebase) { gate('<h1>불러오지 못했어요</h1><p class="sub" style="margin:0">처음 한 번은 인터넷이 연결되어 있어야 해요.</p>'); return wait(); }
    firebase.initializeApp(window.FB_CONFIG);
    auth = firebase.auth();
    fs = firebase.firestore();
    try { await fs.enablePersistence({ synchronizeTabs: true }); } catch (e) { /* 다른 탭이 이미 켰거나 지원 안 함 */ }
    try { await auth.getRedirectResult(); } catch (e) { /* 리다이렉트 로그인이 아니었음 */ }
    user = await new Promise((res) => { const un = auth.onAuthStateChanged((u) => { un(); res(u); }); });
    if (!user) { showLogin(); return wait(); }
    try { bookId = await pickBook(); }
    catch (e) { showError('가계부를 열지 못했어요', '보안 규칙이 바뀌었는지 확인해 주세요.<br>(' + esc(e.code || e.message) + ')'); return wait(); }
    BASE = 'books/' + bookId + '/';
    try { await chooseName(); } catch (e) { /* 이름은 나중에 설정에서 고를 수 있어요 */ }
    fs.doc('books/' + bookId).onSnapshot((s) => {
      FB.book = s.exists ? s.data() : null;
      if (FB.book && !(FB.book.members || {})[user.uid]) return kicked();
      if (window.FB.render) window.FB.render();
    }, (e) => { if (e.code === 'permission-denied') kicked(); });
    watchPatches((e) => { if (e.code === 'permission-denied') kicked(); });
    FB.afterOpen();
    return shim;
  };
  async function kicked() {
    try { await fs.doc('users/' + user.uid).set({ books: firebase.firestore.FieldValue.arrayRemove(bookId), current: null }, { merge: true }); } catch (e) {}
    showError('가계부에서 빠졌어요', '이 계정은 더 이상 이 가계부의 구성원이 아니에요.');
    const nav = document.getElementById('tabs'); if (nav) nav.innerHTML = '';
  }

  // ---------- 로그인 계정 ↔ 구성원(쓴 사람) ----------
  const spList = () => ((FB.state && FB.state.cfg && FB.state.cfg.spenders) || []);
  const spName = (m) => m.n || m.id;
  function guessSpender(acc) {
    const hay = ((acc && acc.name) || '') + ' ' + ((acc && acc.email) || '').split('@')[0];
    const hit = spList().find((m) => hay.includes(spName(m)));
    return hit ? hit.id : '';
  }
  function linkOf(uid) {
    const cfg = (FB.state && FB.state.cfg) || {};
    if (cfg.accounts && uid in cfg.accounts) return cfg.accounts[uid];
    return guessSpender(((FB.book || {}).members || {})[uid] || (uid === (user && user.uid) ? { name: user.displayName, email: user.email } : null));
  }
  // 켜고 끄기는 계정마다 따로 (users/{uid}.autoMe) — 내 폰·태블릿에는 같이 적용돼요
  FB.autoMe = () => !FB.prefs || FB.prefs.autoMe !== false;
  FB.mySpender = () => (user && FB.autoMe() ? linkOf(user.uid) || null : null);

  // ---------- 설정 > 구성원 (계정 정보) · 가족 초대 ----------
  FB.accountOf = function (spId) {
    const ms = (FB.book && FB.book.members) || {};
    for (const [uid, m] of Object.entries(ms)) if (linkOf(uid) === spId) return { uid, email: m.email, name: m.name, role: m.role, me: uid === user.uid };
    return null;
  };
  const isOwner = () => !!(FB.book && user && FB.book.owner === user.uid);
  FB.autoMeHtml = () => `<div class="card" style="padding:0 16px;margin-top:12px"><div class="row" style="min-height:56px;gap:12px">
      <span class="grow">쓴 사람을 나로 자동 선택</span>
      <button class="switch" role="switch" aria-checked="${FB.autoMe()}" aria-label="쓴 사람을 나로 자동 선택" data-act="fb-autome"></button></div></div>`;
  FB.inviteHtml = function () {
    if (!isOwner()) return '';
    return `<h2 class="sub" style="font-size:13px;margin:20px 4px 8px">가족 초대</h2>
    <div class="card" style="padding:0 16px"><button class="row" data-act="fb-invite" style="width:100%;border:0;background:transparent;min-height:56px;padding:8px 0;text-align:left;gap:12px;color:var(--ink)"><span style="color:var(--sub);display:flex"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM19 8v6M22 11h-6"/></svg></span><span class="grow">가족 초대하기</span></button></div>
`;
  };
  FB.memberAccountHtml = function (spId) {
    const a = FB.accountOf(spId); if (!a) return '';
    const btn = a.me ? (a.role === 'owner' ? '' : `<button class="btn" style="width:100%;color:var(--danger);margin-top:4px" data-act="fb-leave">이 가계부에서 나가기</button><p class="faint" style="margin:0;line-height:1.6">나가면 이 계정으로 가계부를 열 수 없어요.<br>적어 둔 내역은 그대로 남아요.</p>`)
      : (isOwner() ? `<button class="btn" style="width:100%;color:var(--danger);margin-top:4px" data-act="fb-kick" data-v="${esc(a.uid)}" data-n="${esc(a.name || a.email)}">가계부에서 빼기</button><p class="faint" style="margin:0;line-height:1.6">이 계정은 더 이상 가계부를 열 수 없어요.<br>적어 둔 내역과 '${esc((spList().find((x) => x.id === spId) || { id: spId }).n || spId)}' 이름표는 그대로 남아요.</p>` : '');
    return `<div class="card" style="padding:12px 16px;display:flex;flex-direction:column;gap:4px"><span class="sub">로그인 계정</span><span style="overflow-wrap:anywhere">${esc(a.email)}${a.role === 'owner' ? ' <span class="tag">주인</span>' : ''}</span></div>${btn}`;
  };

  // ---------- 아래에서 올라오는 확인 창 ----------
  function bar(html) { closeBar(); const b = document.createElement('div'); b.className = 'fb-bar'; b.id = 'fb-bar'; b.setAttribute('role', 'dialog'); b.innerHTML = html; document.body.appendChild(b); return b; }
  function closeBar() { const b = document.getElementById('fb-bar'); if (b) b.remove(); }
  function note(msg) { const b = bar(`<div>${msg}</div><div class="fb-row"><button class="fb-btn" data-fb="close">닫기</button></div>`); setTimeout(() => { if (document.getElementById('fb-bar') === b) b.remove(); }, 6000); }

  // ---------- 백업 ----------
  function stamp() { const d = new Date(); const p = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`; }
  const hasData = () => !!(FB.state && (Object.keys(FB.state.raw || {}).length || (FB.state.assets || []).length));
  function makeBackup() {
    const S = FB.state; const docs = {};
    if (S.cfg) docs['meta/config'] = S.cfg;
    docs['meta/assets'] = { list: S.assets || [] };
    docs['meta/learn'] = { map: S.learn || {} };
    docs['meta/profiles'] = { list: S.profiles || [] };
    if (S.giftList) docs['meta/gifts'] = { list: S.giftList }; // 기프티콘 목록(작은 사진 포함). 원본 사진(meta/gimg-*)은 백업 파일이 너무 커져서 빼요
    Object.keys(S.raw || {}).forEach((ym) => { docs['tx/' + ym] = { rows: S.raw[ym] }; });
    Object.keys(S.inbox || {}).forEach((id) => { docs['inbox/' + id] = S.inbox[id]; });
    return { app: 'ppyu', version: 1, savedAt: new Date().toISOString(), docs };
  }
  async function restore(data) {
    const keys = Object.keys(data.docs);
    const del = [];
    for (const col of ['tx', 'inbox']) { const qs = await fs.collection(BASE + col).get(); qs.docs.forEach((d) => { if (!data.docs[col + '/' + d.id]) del.push(col + '/' + d.id); }); }
    const old = await fs.collection(BASE + 'meta').where(firebase.firestore.FieldPath.documentId(), '>=', 'p-').where(firebase.firestore.FieldPath.documentId(), '<', 'p.').get();
    old.docs.forEach((d) => { const p = pathOf(d.id); if (!p.startsWith('meta/') && !data.docs[p] && !del.includes(p)) del.push(p); });
    const ops = keys.map((k) => ['set', k]).concat(del.map((k) => ['del', k]));
    const apply = (b, [op, k]) => { const r = fs.doc(BASE + k); if (op === 'set') b.set(r, enc(data.docs[k])); else b.delete(r); if (whole(k)) return; if (op === 'set' && !k.startsWith('inbox/')) b.set(pref(k), { k: flat(data.docs[k], k), m: 1, u: TS() }); else b.delete(pref(k)); };
    for (let i = 0; i < ops.length; i += 100) {
      const part = ops.slice(i, i + 100);
      try { const b = fs.batch(); part.forEach((o) => apply(b, o)); await b.commit(); }
      catch (e) { for (const o of part) { const b = fs.batch(); apply(b, o); await b.commit(); } }
    }
    return { set: keys.length, del: del.length };
  }

  // ---------- 버튼 ----------
  document.addEventListener('click', async (ev) => {
    const t = ev.target.closest('[data-act^="fb-"], [data-fb]'); if (!t) return;
    const act = t.dataset.act || t.dataset.fb;
    if (act === 'close') { closeBar(); return; }
    if (act === 'install' || act === 'fb-install') { install(); return; }
    if (act === 'nudge-later') {
      FB.prefs = { ...(FB.prefs || {}), backupSnooze: Date.now() }; hideNudge();
      fs.doc('users/' + user.uid).set({ backupSnooze: Date.now() }, { merge: true }).catch(() => {});
      return;
    }
    if (act === 'install-later') { try { localStorage.setItem('ppyu.installLater', String(Date.now())); } catch (e) {} hideBanner(); return; }
    if (act === 'fb-autome') {
      const on = !FB.autoMe(); FB.prefs = { ...(FB.prefs || {}), autoMe: on }; t.setAttribute('aria-checked', String(on));
      fs.doc('users/' + user.uid).set({ autoMe: on }, { merge: true }).catch(() => note('저장하지 못했어요.'));
      return;
    }
    if (act === 'fb-logout') {
      bar(`<div><b>로그아웃할까요?</b><br>다시 쓰려면 구글 계정으로 로그인하면 돼요.</div><div class="fb-row"><button class="fb-btn" data-fb="close">취소</button><button class="fb-btn dark" data-fb="logout-ok">로그아웃</button></div>`);
      return;
    }
    if (act === 'logout-ok' || act === 'logout-force') {
      bar('<div><b>로그아웃하는 중이에요…</b></div>');
      if (act === 'logout-ok') {
        const sent = await Promise.race([fs.waitForPendingWrites().then(() => true, () => false), new Promise((r) => setTimeout(() => r(false), 4000))]);
        if (!sent) { bar(`<div><b>아직 서버에 올라가지 않은 내용이 있어요</b><br>지금 로그아웃하면 이 기기에서만 적은 내용이 사라져요. 인터넷에 연결한 뒤 다시 해 주세요.</div><div class="fb-row"><button class="fb-btn" data-fb="close">취소</button><button class="fb-btn danger" data-fb="logout-force">그래도 로그아웃</button></div>`); return; }
      }
      // 이 기기에 남은 장부를 지워요. 연결을 먼저 끝내야 지울 수 있어요
      let clean = true;
      try { await auth.signOut(); } catch (e) {}
      window.FB_OUT = true;
      try { await fs.terminate(); await fs.clearPersistence(); } catch (e) { clean = false; }
      try { ['ppyu.resume', 'ppyu.shareDebug'].forEach((k) => localStorage.removeItem(k)); } catch (e) {}
      try { await caches.delete('ppyu-share'); } catch (e) {}
      if (!clean) { bar('<div><b>로그아웃했어요</b><br>다른 탭에 가계부가 열려 있어서 이 기기의 내역을 다 지우지 못했어요. 다른 탭을 닫고 다시 로그인한 뒤 로그아웃해 주세요.</div><div class="fb-row"><button class="fb-btn dark" data-fb="reload">알겠어요</button></div>'); return; }
      location.reload(); return;
    }
    if (act === 'reload') { location.reload(); return; }

    if (act === 'fb-invite') {
      const code = Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => 'abcdefghijkmnpqrstuvwxyzACDEFGHJKLMNPQRSTUVWXYZ23456789'[x % 55]).join('');
      bar('<div><b>초대 링크를 만드는 중이에요…</b></div>');
      try {
        await fs.doc('books/' + bookId + '/invites/' + code).set({ by: user.uid, used: false, expires: firebase.firestore.Timestamp.fromMillis(Date.now() + 24 * 3600 * 1000), createdAt: TS() });
      } catch (e) { note('초대 링크를 만들지 못했어요. (' + esc(e.code || e.message) + ')'); return; }
      const link = location.origin + location.pathname + '#join-' + bookId + '-' + code;
      FB.lastLink = link;
      bar(`<div><b>초대 링크가 만들어졌어요</b><br>카톡이나 문자로 보내 주세요. 24시간 동안 한 명만 쓸 수 있어요.</div>
        <div style="background:var(--soft);border-radius:10px;padding:10px 12px;font-size:13px;overflow-wrap:anywhere;user-select:all;-webkit-user-select:all">${esc(link)}</div>
        <div class="fb-row"><button class="fb-btn" data-fb="close">닫기</button><button class="fb-btn" data-fb="copy">복사</button>${navigator.share ? '<button class="fb-btn dark" data-fb="share">보내기</button>' : ''}</div>`);
      return;
    }
    if (act === 'copy') {
      try { await navigator.clipboard.writeText(FB.lastLink); t.textContent = '복사했어요'; }
      catch (e) { const box = document.querySelector('#fb-bar [style*="user-select"]'); if (box) { const r = document.createRange(); r.selectNodeContents(box); const s = getSelection(); s.removeAllRanges(); s.addRange(r); } t.textContent = '길게 눌러 복사'; }
      return;
    }
    if (act === 'share') { try { await navigator.share({ title: '쀼 가계부 초대', text: '쀼 가계부에 초대할게요. 링크를 열고 구글 계정으로 로그인한 뒤, 화면 아래 \'설치\'를 누르면 앱처럼 쓸 수 있어요.', url: FB.lastLink }); } catch (e) {} return; }

    if (act === 'fb-kick') {
      FB.kick = t.dataset.v;
      bar(`<div><b>${esc(t.dataset.n)} 님을 뺄까요?</b><br>빠진 사람은 이 가계부를 더 볼 수 없어요. 적어 둔 내역은 남아요.</div><div class="fb-row"><button class="fb-btn" data-fb="close">취소</button><button class="fb-btn danger" data-fb="kick-ok">빼기</button></div>`);
      return;
    }
    if (act === 'kick-ok') {
      try { await fs.doc('books/' + bookId).update({ ['members.' + FB.kick]: firebase.firestore.FieldValue.delete() }); note('구성원에서 뺐어요.'); }
      catch (e) { note('빼지 못했어요. (' + esc(e.code || e.message) + ')'); }
      return;
    }
    if (act === 'fb-leave') {
      bar(`<div><b>이 가계부에서 나갈까요?</b><br>다시 들어오려면 주인에게 새 초대 링크를 받아야 해요.</div><div class="fb-row"><button class="fb-btn" data-fb="close">취소</button><button class="fb-btn danger" data-fb="leave-ok">나가기</button></div>`);
      return;
    }
    if (act === 'leave-ok') {
      try {
        await fs.doc('books/' + bookId).update({ ['members.' + user.uid]: firebase.firestore.FieldValue.delete() });
        await fs.doc('users/' + user.uid).set({ books: firebase.firestore.FieldValue.arrayRemove(bookId), current: null }, { merge: true });
        location.reload();
      } catch (e) { note('나가지 못했어요. (' + esc(e.code || e.message) + ')'); }
      return;
    }

    if (act === 'fb-backup') {
      const data = makeBackup(); const n = Object.values(FB.state.raw || {}).reduce((s, a) => s + a.length, 0);
      await FB.downloads.save({ filename: `쀼가계부_백업_${stamp()}.json`, data: new Blob([JSON.stringify(data)], { type: 'application/json' }) });
      note(`백업 파일을 저장했어요. (내역 ${n.toLocaleString('ko-KR')}건)`);
      FB.prefs = { ...(FB.prefs || {}), lastBackup: Date.now() }; hideNudge();
      fs.doc('users/' + user.uid).set({ lastBackup: Date.now() }, { merge: true }).catch(() => {});
      return;
    }
    if (act === 'fb-restore') {
      const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.json,application/json';
      inp.onchange = async () => {
        const f = inp.files && inp.files[0]; if (!f) return;
        let data; try { data = JSON.parse(await f.text()); } catch (e) { note('백업 파일을 읽지 못했어요.'); return; }
        if (!data || data.app !== 'ppyu' || !data.docs) { note('쀼 가계부 백업 파일이 아니에요.'); return; }
        FB.pending = data;
        const n = Object.keys(data.docs).filter((k) => k.startsWith('tx/')).reduce((s, k) => s + ((data.docs[k].rows || []).length), 0);
        const nb = Object.keys(data.docs).filter((k) => k.startsWith('inbox/')).length;
        const when = data.savedAt ? new Date(data.savedAt).toLocaleString('ko-KR') : '';
        bar(`<div><b>백업을 불러올까요?</b><br>${when ? esc(when) + '에 만든 백업 · ' : ''}내역 ${n.toLocaleString('ko-KR')}건, 알림함 ${nb}묶음<br><span style="color:var(--danger)">지금 가계부 데이터는 모두 이 백업 내용으로 바뀌어요.</span>${hasData() ? '<br><span class="sub">불러오기 전에 지금 데이터를 백업 파일로 먼저 저장해 둘게요.</span>' : ''}</div>
          <div class="fb-row"><button class="fb-btn" data-fb="close">취소</button><button class="fb-btn dark" data-fb="restore-ok">불러오기</button></div>`);
      };
      inp.click(); return;
    }
    if (act === 'restore-ok') {
      const data = FB.pending; if (!data) return;
      const hadData = hasData();
      if (hadData) {
        // 덮어쓰기 전에 지금 상태를 파일로 먼저 받아 둬요
        try { await FB.downloads.save({ filename: `쀼가계부_불러오기전_자동백업_${stamp()}.json`, data: new Blob([JSON.stringify(makeBackup())], { type: 'application/json' }) }); }
        catch (e) { note('자동 백업을 저장하지 못해서 불러오기를 멈췄어요.'); return; }
      }
      bar('<div><b>불러오는 중이에요…</b><br>창을 닫지 말고 잠시만 기다려 주세요.</div>');
      try { const r = await restore(data); FB.pending = null; note(`다 불러왔어요. 문서 ${r.set}개를 옮겼어요.${hadData ? '<br>불러오기 전 데이터는 다운로드 폴더에 저장해 뒀어요.' : ''}`); }
      catch (e) { note('불러오지 못했어요. (' + esc(e.code || e.message) + ')'); }
    }
  });

  // ---------- 앱으로 설치하기 ----------
  let installEvt = null;
  const standalone = () => matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: fullscreen)').matches || navigator.standalone === true;
  const UA = navigator.userAgent;
  const browser = /SamsungBrowser/i.test(UA) ? 'samsung' : /iPhone|iPad|iPod/i.test(UA) ? 'ios' : /Chrome|CriOS/i.test(UA) ? 'chrome' : 'other';
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; maybeBanner(); });
  window.addEventListener('appinstalled', () => { installEvt = null; hideBanner(); if (FB.render) FB.render(); });
  FB.canInstall = () => !standalone();
  function dismissed() { try { const t = +localStorage.getItem('ppyu.installLater') || 0; return Date.now() - t < 7 * 864e5; } catch (e) { return false; } }
  function hideBanner() { const b = document.getElementById('fb-install'); if (b) b.remove(); document.body.classList.remove('has-install'); }
  function maybeBanner() {
    if (standalone() || dismissed() || !bookId || document.getElementById('fb-install')) return;
    const b = document.createElement('div'); b.id = 'fb-install'; b.className = 'fb-install'; b.setAttribute('role', 'region'); b.setAttribute('aria-label', '앱 설치');
    b.innerHTML = `<img src="icon-192.png" alt=""><span class="grow"><b>앱으로 설치할까요?</b><br><span class="sub">홈 화면 아이콘으로 바로 열려요.</span></span><button class="fb-btn dark" data-fb="install">설치</button><button class="fb-x" data-fb="install-later" aria-label="닫기">✕</button>`;
    document.body.appendChild(b); document.body.classList.add('has-install');
  }
  async function install() {
    if (installEvt) { installEvt.prompt(); const r = await installEvt.userChoice.catch(() => null); installEvt = null; if (r && r.outcome === 'accepted') hideBanner(); return; }
    const how = browser === 'samsung' ? `주소창에서 <b>새로고침 버튼 왼쪽의 다운로드 모양(⬇) 버튼</b>을 눌러 주세요.<br>버튼이 안 보이면 ${/Mobile/i.test(UA) ? '아래쪽' : '오른쪽 위'} 메뉴(⋮) → <b>현재 페이지 추가</b>를 눌러도 돼요.`
      : browser === 'ios' ? '아래쪽 <b>공유</b> 버튼 → <b>홈 화면에 추가</b>를 눌러 주세요.'
      : browser === 'chrome' ? '오른쪽 위 메뉴(⋮) → <b>앱 설치</b> 또는 <b>홈 화면에 추가</b>를 눌러 주세요.'
      : '브라우저 메뉴에서 <b>홈 화면에 추가</b>를 찾아 눌러 주세요.';
    bar(`<div><b>앱으로 설치하기</b><br>${how}<br><span class="sub">설치한 뒤에는 홈 화면이나 앱스의 쀼 가계부 아이콘으로 열면 돼요.</span></div><div class="fb-row"><button class="fb-btn" data-fb="close">알겠어요</button></div>`);
  }
  // ---------- 정기 백업 알림: 마지막 백업 뒤 30일이 지나면 한 번 알려줘요 (닫으면 30일 뒤 다시) ----------
  const DAY = 864e5;
  function hideNudge() { const b = document.getElementById('fb-nudge'); if (b) b.remove(); if (!document.getElementById('fb-install')) document.body.classList.remove('has-install'); }
  function maybeNudge() {
    if (!bookId || !user || document.getElementById('fb-install') || document.getElementById('fb-nudge')) return;
    const p = FB.prefs || {}; const now = Date.now();
    const n = Object.values((FB.state && FB.state.raw) || {}).reduce((s, a) => s + (a ? a.length : 0), 0);
    if (n < 20) return; // 막 시작한 가계부에는 띄우지 않아요
    if (!p.lastBackup && !p.backupBase) { FB.prefs = { ...p, backupBase: now }; fs.doc('users/' + user.uid).set({ backupBase: now }, { merge: true }).catch(() => {}); return; }
    const base = p.lastBackup || p.backupBase;
    if (now - base < 30 * DAY || (p.backupSnooze && now - p.backupSnooze < 30 * DAY)) return;
    const days = Math.floor((now - base) / DAY);
    const b = document.createElement('div'); b.id = 'fb-nudge'; b.className = 'fb-install'; b.setAttribute('role', 'region'); b.setAttribute('aria-label', '백업 알림');
    b.innerHTML = `<span style="width:40px;height:40px;border-radius:10px;background:var(--accent-soft);color:var(--accent);display:flex;align-items:center;justify-content:center;flex-shrink:0"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg></span><span class="grow" style="word-break:keep-all"><b>백업해 둘까요?</b><br><span class="sub">${p.lastBackup ? `마지막 백업 ${days}일 전` : '아직 백업한 적이 없어요'}</span></span><button class="fb-btn dark" data-act="fb-backup">받기</button><button class="fb-x" data-fb="nudge-later" aria-label="닫기">✕</button>`;
    document.body.appendChild(b); document.body.classList.add('has-install');
  }
  // ---------- 앱 아이콘 길게 눌러 '내역 추가' ----------
  function openNewFromShortcut() {
    if (!/[?&]new=1/.test(location.search)) return;
    try { history.replaceState(null, '', location.pathname + location.hash); } catch (e) {}
    let tries = 0;
    const t = setInterval(() => {
      const b = document.querySelector('[data-act="new"]');
      if (b && FB.state && FB.state.cfg) { clearInterval(t); b.click(); }
      else if (++tries > 50) clearInterval(t);
    }, 200);
  }
  FB.afterOpen = () => { openNewFromShortcut(); setTimeout(maybeBanner, 1500); setTimeout(maybeNudge, 3000); };

  // ---------- 오프라인 실행, 새 버전 받기 ----------
  if ('serviceWorker' in navigator) window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
      document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') reg.update().catch(() => {}); });
    }).catch(() => {});
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloaded || location.hash.startsWith('#join-') || document.querySelector('.screen, .sheet-wrap, #fb-bar, .fb-gate')) return; // 입력 중이면 새로고침하지 않아요
      reloaded = true; location.reload();
    });
  });
})();
