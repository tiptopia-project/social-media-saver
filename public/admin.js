(() => {
  const PAGE = 50;
  const BATCH = 400;
  const NAMES = { x: 'X', tiktok: 'TikTok', instagram: 'Instagram', facebook: 'Facebook', reddit: 'Reddit' };
  const $ = (id) => document.getElementById(id);
  const login = $('a-login'), logout = $('a-logout'), msg = $('a-msg'), panel = $('a-panel');
  const list = $('a-list'), more = $('a-more'), delSel = $('a-del-selected'), delAll = $('a-del-all');
  const all = $('a-all'), reload = $('a-reload');

  let ctx = null;
  let started = false;
  let cursor = null;
  let busy = false;

  const say = (text, isError, spinning) => {
    msg.textContent = '';
    msg.className = 'status' + (isError ? ' error' : '');
    if (spinning) {
      const spin = document.createElement('span');
      spin.className = 'spin';
      spin.setAttribute('aria-hidden', 'true');
      msg.appendChild(spin);
    }
    if (text) msg.appendChild(document.createTextNode(text));
  };
  const loading = (text = 'Loading…') => say(text, false, true);

  const links = () => ctx.fs.collection(ctx.db, 'media_links');
  const checked = () => [...list.querySelectorAll('input:checked')];

  function sync() {
    delSel.disabled = busy || !checked().length;
    delAll.disabled = busy || !list.children.length;
    reload.disabled = more.disabled = busy;
    all.checked = !!list.children.length && checked().length === list.children.length;
  }

  function row(doc) {
    const d = doc.data();
    const url = String(d.url || '');
    const li = document.createElement('li');
    li.dataset.id = doc.id;

    const box = document.createElement('input');
    box.type = 'checkbox';
    box.setAttribute('aria-label', 'Select link');

    const info = document.createElement('div');
    const link = document.createElement(/^https?:\/\//i.test(url) ? 'a' : 'span');
    link.textContent = url;
    if (link.tagName === 'A') {
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
    }
    const meta = document.createElement('small');
    meta.textContent = [NAMES[d.platform] || d.platform, d.createdAt && d.createdAt.toDate().toLocaleString()]
      .filter(Boolean)
      .join(' · ');
    info.append(link, meta);

    const del = document.createElement('button');
    del.type = 'button';
    del.textContent = 'Delete';
    del.addEventListener('click', () => remove([li]));

    li.append(box, info, del);
    return li;
  }

  async function run(task) {
    if (busy) return;
    busy = true;
    sync();
    try {
      await task();
    } catch (err) {
      if (err.code === 'permission-denied') {
        await ctx.authApi.signOut(ctx.auth);
        say('This account is not allowed to open the admin page.', true);
      } else {
        say(err.message || 'Something went wrong.', true);
      }
    } finally {
      busy = false;
      sync();
    }
  }

  async function fetchPage(reset) {
    const { fs } = ctx;
    if (reset) {
      cursor = null;
      list.textContent = '';
      more.hidden = true;
    }
    loading();
    const parts = [fs.orderBy('createdAt', 'desc'), fs.limit(PAGE)];
    if (cursor) parts.push(fs.startAfter(cursor));
    const snap = await fs.getDocs(fs.query(links(), ...parts));
    panel.hidden = false;
    snap.docs.forEach((doc) => list.appendChild(row(doc)));
    cursor = snap.docs[snap.docs.length - 1] || cursor;
    more.hidden = snap.docs.length < PAGE;
    say(list.children.length ? '' : 'No links yet.');
  }

  function remove(items) {
    if (!items.length || !confirm(`Delete ${items.length} link(s)?`)) return;
    run(async () => {
      const { fs, db } = ctx;
      loading('Deleting…');
      for (let i = 0; i < items.length; i += BATCH) {
        const part = items.slice(i, i + BATCH);
        const batch = fs.writeBatch(db);
        part.forEach((li) => batch.delete(fs.doc(db, 'media_links', li.dataset.id)));
        await batch.commit();
        part.forEach((li) => li.remove());
      }
      if (!list.children.length) await fetchPage(true);
      else say('');
    });
  }

  function removeEverything() {
    if (!confirm('Delete ALL saved links? This cannot be undone.')) return;
    run(async () => {
      const { fs, db } = ctx;
      let total = 0;
      loading('Deleting…');
      for (;;) {
        const snap = await fs.getDocs(fs.query(links(), fs.limit(BATCH)));
        if (snap.empty) break;
        const batch = fs.writeBatch(db);
        snap.docs.forEach((doc) => batch.delete(doc.ref));
        await batch.commit();
        total += snap.docs.length;
        loading(`Deleted ${total}…`);
      }
      await fetchPage(true);
    });
  }

  async function start() {
    if (started) return;
    started = true;
    loading();
    try {
      const base = await window.loadFirebase();
      const authApi = await import(base.sdk + 'firebase-auth.js');
      ctx = { ...base, authApi, auth: authApi.getAuth(base.app) };
    } catch {
      started = false;
      say('Could not load Firebase. Reload the page to try again.', true);
      return;
    }
    let first = true;
    ctx.authApi.onAuthStateChanged(ctx.auth, (user) => {
      if (first) say('');
      first = false;
      login.hidden = !!user;
      logout.hidden = !user;
      panel.hidden = true;
      list.textContent = '';
      if (user) run(() => fetchPage(true));
    });
  }

  login.addEventListener('click', async () => {
    say('');
    try {
      const provider = new ctx.authApi.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      await ctx.authApi.signInWithPopup(ctx.auth, provider);
    } catch (err) {
      say(err.message || 'Sign-in failed.', true);
    }
  });
  logout.addEventListener('click', () => {
    say('');
    ctx.authApi.signOut(ctx.auth);
  });
  reload.addEventListener('click', () => run(() => fetchPage(true)));
  more.addEventListener('click', () => run(() => fetchPage(false)));
  delSel.addEventListener('click', () => remove(checked().map((box) => box.closest('li'))));
  delAll.addEventListener('click', removeEverything);
  list.addEventListener('change', sync);
  all.addEventListener('change', () => {
    list.querySelectorAll('input').forEach((box) => (box.checked = all.checked));
    sync();
  });

  function route() {
    const admin = location.hash === '#/admin';
    $('home').hidden = admin;
    $('admin').hidden = !admin;
    if (admin) start();
  }
  window.addEventListener('hashchange', route);
  route();
})();
