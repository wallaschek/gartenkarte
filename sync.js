/* Gartenkarte – Cloud-Sync über Supabase: mehrere Gärten, mehrere Benutzer mit Rollen.
   Abgleich: pro Datensatz (Garten, Element, Foto, KI-Vorschlag) mit Drei-Wege-Zusammenführung
   gegen den zuletzt synchronisierten Stand. Fotos werden einmal hochgeladen (max. 2560 px). */
'use strict';

const ROLE_LABEL = { owner: 'Eigentümer', editor: 'Bearbeiten', viewer: 'Nur lesen' };

/* ---------- Backend: Supabase ---------- */
function supabaseBackend(cfg) {
  const sb = supabase.createClient(cfg.url, cfg.anonKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, storageKey: 'gk-auth' } });
  const ok = ({ data, error }) => { if (error) throw error; return data; };
  const photoPath = (gid, id) => `${gid}/${id}.jpg`;
  let uid = null, email = null;
  return {
    async user() { const { data } = await sb.auth.getSession(); const u = data.session?.user; uid = u?.id || null; email = u?.email || null; return u ? { id: u.id, email: u.email } : null; },
    onAuth(cb) { sb.auth.onAuthStateChange((_e, session) => { const u = session?.user; uid = u?.id || null; email = u?.email || null; cb(u ? { id: u.id, email: u.email } : null); }); },
    async signIn(em, pw) { ok(await sb.auth.signInWithPassword({ email: em, password: pw })); },
    async signUp(em, pw) { const d = ok(await sb.auth.signUp({ email: em, password: pw, options: { emailRedirectTo: location.origin + location.pathname } })); return { needsConfirm: !d.session }; },
    async signOut() { ok(await sb.auth.signOut()); },
    async acceptInvites() { return ok(await sb.rpc('accept_invites')) || []; },
    async myGardens() {
      const rows = ok(await sb.from('garden_members').select('role, gardens(id, name)').eq('user_id', uid));
      return rows.filter(r => r.gardens).map(r => ({ id: r.gardens.id, name: r.gardens.name, role: r.role }));
    },
    async createGarden(id, name) { ok(await sb.from('gardens').insert({ id, name })); },
    async renameGarden(id, name) { ok(await sb.from('gardens').update({ name }).eq('id', id)); },
    async members(gid) { return ok(await sb.from('garden_members').select('user_id, role, email').eq('garden_id', gid)); },
    async invites(gid) { return ok(await sb.from('garden_invites').select('email, role').eq('garden_id', gid)); },
    async invite(gid, em, role) { ok(await sb.from('garden_invites').upsert({ garden_id: gid, email: em.toLowerCase(), role })); },
    async removeInvite(gid, em) { ok(await sb.from('garden_invites').delete().eq('garden_id', gid).eq('email', em)); },
    async removeMember(gid, userId) { ok(await sb.from('garden_members').delete().eq('garden_id', gid).eq('user_id', userId)); },
    async pull(gid, since) {
      const out = [];
      for (let page = 0; ; page++) {
        let q = sb.from('items').select('id, kind, data, deleted, client_updated_at, server_updated_at').eq('garden_id', gid).order('server_updated_at', { ascending: true }).range(page * 500, page * 500 + 499);
        if (since) q = q.gt('server_updated_at', since);
        const rows = ok(await q); out.push(...rows);
        if (rows.length < 500) break;
      }
      return out;
    },
    async push(gid, rows) {
      for (let i = 0; i < rows.length; i += 50) ok(await sb.from('items').upsert(rows.slice(i, i + 50).map(r => ({ garden_id: gid, ...r }))));
    },
    async uploadPhoto(gid, id, blob) { ok(await sb.storage.from('photos').upload(photoPath(gid, id), blob, { upsert: true, contentType: 'image/jpeg' })); },
    async downloadPhoto(gid, id) { return ok(await sb.storage.from('photos').download(photoPath(gid, id))); },
    async removePhoto(gid, id) { await sb.storage.from('photos').remove([photoPath(gid, id)]); },
    subscribe(gid, cb) {
      const ch = sb.channel('items-' + gid).on('postgres_changes', { event: '*', schema: 'public', table: 'items', filter: `garden_id=eq.${gid}` }, cb).subscribe();
      return () => sb.removeChannel(ch);
    },
    get email() { return email; },
    get uid() { return uid; },
  };
}

/* ---------- Zustand ---------- */
const Sync = { backend: null, user: null, cfg: null, running: false, again: false, timer: null, unsub: null, applying: false, status: 'aus', error: null, role: null };

function setSyncStatus(status, error = null) {
  Sync.status = status; Sync.error = error;
  const chip = $('#syncChip'); if (!chip) return;
  const map = { aus: ['', ''], lokal: ['', ''], ok: ['Sync ✓', 'ok'], laeuft: ['Sync …', ''], offline: ['offline', 'warn'], fehler: ['Sync !', 'bad'], lesen: ['nur lesen', 'warn'], abgemeldet: ['abgemeldet', 'warn'] };
  const [t, c] = map[status] || ['', ''];
  chip.hidden = !t; chip.textContent = t; chip.className = 'chip ' + c;
  if (error) chip.title = error;
}

async function syncSettings() { try { return (await DB.get('sync-settings')) || null; } catch (e) { return null; } }
async function initSync() {
  const s = await syncSettings();
  const cfg = s?.url ? s : (window.GK_CONFIG?.supabaseUrl ? { url: window.GK_CONFIG.supabaseUrl, anonKey: window.GK_CONFIG.supabaseAnonKey } : null);
  Sync.cfg = cfg;
  if (window.GK_TEST_BACKEND) Sync.backend = window.GK_TEST_BACKEND;
  else if (cfg && typeof supabase !== 'undefined') {
    try { Sync.backend = supabaseBackend(cfg); } catch (e) { setSyncStatus('fehler', 'Supabase-Einstellungen ungültig'); return; }
  } else { setSyncStatus('aus'); return; }
  Sync.backend.onAuth(async u => {
    const was = Sync.user?.id; Sync.user = u;
    if (u && u.id !== was) { await afterLogin(); }
    if (!u) { stopSubscription(); setSyncStatus(state.garden?.cloud ? 'abgemeldet' : 'aus'); }
  });
  Sync.user = await Sync.backend.user();
  if (Sync.user) await afterLogin(); else setSyncStatus(state.garden?.cloud ? 'abgemeldet' : 'aus');
}
async function afterLogin() {
  try {
    const accepted = await Sync.backend.acceptInvites();
    if (accepted?.length) toast(`Du wurdest zu ${accepted.length} Garten${accepted.length > 1 ? 'gärten' : ''} eingeladen. Unter „Gärten“ öffnen.`, 5000);
  } catch (e) { /* offline */ }
  startSubscription(); scheduleSync(300);
}

window.onLocalChange = () => { if (!Sync.applying) scheduleSync(2500); };
window.addEventListener('online', () => scheduleSync(500));
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') scheduleSync(500); });
window.addEventListener('gk-garden-changed', () => { Sync.role = null; startSubscription(); scheduleSync(200); });
setInterval(() => scheduleSync(0), 120000);

function scheduleSync(ms = 2000) {
  if (!Sync.backend || !Sync.user || !state.garden?.cloud) { if (state.garden && !state.garden.cloud) setSyncStatus(Sync.user ? 'lokal' : 'aus'); return; }
  clearTimeout(Sync.timer); Sync.timer = setTimeout(syncNow, ms);
}
function startSubscription() {
  stopSubscription();
  if (!Sync.backend || !Sync.user || !state.garden?.cloud) return;
  try { Sync.unsub = Sync.backend.subscribe(state.garden.id, () => scheduleSync(700)); } catch (e) { /* Polling reicht */ }
}
function stopSubscription() { try { Sync.unsub?.(); } catch (e) { /* */ } Sync.unsub = null; }

/* ---------- Datensätze ---------- */
const stable = v => JSON.stringify(v, (k, x) => (x && typeof x === 'object' && !Array.isArray(x)) ? Object.keys(x).sort().reduce((o, key) => (o[key] = x[key], o), {}) : x);
const GARDEN_FIELDS = ['name', 'origin', 'tasks'];
const PHOTO_LOCAL = ['blob', 'thumb', 'gardenId', 'aiMapRun', 'blobLost'];
function photoData(p) { const d = {}; for (const k of Object.keys(p)) if (!PHOTO_LOCAL.includes(k) && p[k] !== undefined) d[k] = p[k]; return d; }
function localRecords() {
  const g = state.garden, m = new Map();
  const gd = {}; for (const k of GARDEN_FIELDS) gd[k] = g[k] ?? null;
  m.set(g.id, { kind: 'garden', data: gd });
  for (const f of g.features) m.set(f.id, { kind: 'feature', data: f });
  for (const pr of g.proposals || []) m.set(pr.id, { kind: 'proposal', data: pr });
  for (const p of state.photos) m.set(p.id, { kind: 'photo', data: photoData(p) });
  return m;
}
/* Drei-Wege-Zusammenführung: pro Feld gewinnt die Seite, die sich gegenüber dem Basisstand geändert hat; Aufgaben pro Aufgabe */
function mergeById(b = [], l = [], r = []) {
  const bm = new Map(b.map(x => [x.id, x])), lm = new Map(l.map(x => [x.id, x])), rm = new Map(r.map(x => [x.id, x]));
  const ids = [...new Set([...l.map(x => x.id), ...r.map(x => x.id)])], out = [];
  for (const id of ids) {
    const bx = bm.get(id), lx = lm.get(id), rx = rm.get(id);
    if (bx && (!lx || !rx)) { const other = lx || rx; if (stable(other) !== stable(bx)) out.push(other); continue; }
    if (lx && rx) out.push(stable(lx) === stable(bx) ? rx : lx); else out.push(lx || rx);
  }
  return out;
}
function merge3(base, local, remote) {
  base = base || {};
  const out = {};
  for (const k of new Set([...Object.keys(local), ...Object.keys(remote)])) {
    if (k === 'tasks' && (Array.isArray(local[k]) || Array.isArray(remote[k]))) out[k] = mergeById(base[k], local[k] || [], remote[k] || []);
    else out[k] = stable(local[k]) === stable(base[k]) ? remote[k] : local[k];
  }
  return out;
}

async function applyRecord(kind, id, data) {
  const g = state.garden;
  if (kind === 'garden') { for (const k of GARDEN_FIELDS) if (data && k in data) g[k] = data[k]; g.tasks = g.tasks || []; return; }
  if (kind === 'feature' || kind === 'proposal') {
    const arr = kind === 'feature' ? g.features : (g.proposals = g.proposals || []);
    const i = arr.findIndex(x => x.id === id);
    if (!data) { if (i >= 0) arr.splice(i, 1); return; }
    if (i >= 0) arr[i] = data; else arr.push(data);
    return;
  }
  if (kind === 'photo') {
    const i = state.photos.findIndex(x => x.id === id);
    if (!data) { if (i >= 0) { state.photos.splice(i, 1); await DB.delPhoto(id); } return; }
    if (i >= 0) { const p = state.photos[i]; const keep = { blob: p.blob, thumb: p.thumb, gardenId: p.gardenId, aiMapRun: p.aiMapRun }; for (const k of Object.keys(p)) delete p[k]; Object.assign(p, data, keep); await DB.putPhoto(p); return; }
    const p = { ...data, gardenId: g.id, blob: null, thumb: null, mime: 'image/jpeg' };
    await fetchPhotoBlob(p);
    state.photos.push(p); await DB.putPhoto(p);
  }
}

async function fetchPhotoBlob(p) {
  try {
    const blob = await Sync.backend.downloadPhoto(state.garden.id, p.id);
    const buf = await blob.arrayBuffer();
    const jpg = new Blob([buf], { type: 'image/jpeg' });
    p.blob = jpg; p.thumb = await makeThumb(jpg); delete p.blobLost;
    await DB.putBlob(p.id, p.blob, p.thumb);
    return true;
  } catch (e) { console.warn('Foto nicht ladbar', p.id, e); return false; }
}

async function uploadBlob(p) {
  // verkleinern auf lange Kante 2560 px, spart Speicher in der Cloud
  let blob = p.blob;
  try {
    const bmp = await createImageBitmap(p.blob);
    const s = Math.min(1, 2560 / Math.max(bmp.width, bmp.height));
    if (s < 1 || !/jpe?g/i.test(p.blob.type)) {
      const c = document.createElement('canvas'); c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.88));
    }
    bmp.close?.();
  } catch (e) { /* Original hochladen */ }
  await Sync.backend.uploadPhoto(state.garden.id, p.id, blob);
}

async function syncNow() {
  if (!Sync.backend || !Sync.user || !state.garden?.cloud) return;
  if (Sync.running) { Sync.again = true; return; }
  if (!navigator.onLine) { setSyncStatus('offline'); return; }
  Sync.running = true; setSyncStatus('laeuft');
  const g = state.garden, gid = g.id;
  const metaKey = 'sync:' + gid;
  try {
    await flushSave();
    const meta = (await DB.get(metaKey)) || { lastPulled: null, base: {} };
    // 1. Holen
    const rows = await Sync.backend.pull(gid, meta.lastPulled);
    if (state.garden.id !== gid) return;
    let changed = false;
    Sync.applying = true;
    try {
      for (const row of rows) {
        const local = localRecords().get(row.id);
        const baseJson = meta.base[row.id]?.j;
        const localJson = local ? stable(local.data) : null;
        if (row.deleted) {
          if (local && localJson !== baseJson && baseJson !== undefined) { /* lokal geändert: behalten, wird neu hochgeladen */ }
          else if (local) { await applyRecord(row.kind, row.id, null); changed = true; }
          delete meta.base[row.id];
        } else {
          const remoteJson = stable(row.data);
          if (!local) {
            if (row.kind === 'garden') { await applyRecord('garden', row.id, row.data); changed = true; }
            else if (baseJson === undefined || baseJson !== remoteJson) { await applyRecord(row.kind, row.id, row.data); changed = true; }
            else { /* lokal gelöscht, entfernt unverändert: Löschung wird gleich hochgeladen */ meta.base[row.id] = { k: row.kind, j: remoteJson }; continue; }
          } else if (localJson !== remoteJson) {
            if (baseJson === undefined || localJson === baseJson) await applyRecord(row.kind, row.id, row.data);
            else await applyRecord(row.kind, row.id, merge3(baseJson ? JSON.parse(baseJson) : null, local.data, row.data));
            changed = true;
          }
          meta.base[row.id] = { k: row.kind, j: remoteJson };
        }
        if (row.server_updated_at && (!meta.lastPulled || row.server_updated_at > meta.lastPulled)) meta.lastPulled = row.server_updated_at;
      }
    } finally { Sync.applying = false; }
    if (changed) {
      await writeGarden(g);
      renderFeatures(); renderPhotos(); if (typeof renderProposals === 'function') renderProposals();
      $('#gardenName').textContent = g.name;
    }
    // 1b. Lokal verlorene Bilddateien aus der Cloud nachladen
    let healed = 0;
    for (const p of state.photos) if (!p.blob && meta.base[p.id]) { if (await fetchPhotoBlob(p)) { healed++; Sync.applying = true; try { await DB.putPhoto(p); } finally { Sync.applying = false; } } }
    if (healed) { renderPhotos(); toast(`${healed} verlorene${healed > 1 ? '' : 's'} Foto${healed > 1 ? 's' : ''} aus der Cloud wiederhergestellt`); }
    // 2. Senden
    const recs = localRecords(), out = [], uploads = [];
    for (const [id, r] of recs) {
      const j = stable(r.data);
      if (meta.base[id]?.j === j) continue;
      if (r.kind === 'photo' && meta.base[id] === undefined) {
        const p = state.photos.find(x => x.id === id);
        if (!p.blob) continue; // Bilddatei fehlt und war nie in der Cloud: nicht hochladen
        uploads.push(p);
      }
      out.push({ id, kind: r.kind, data: r.data, deleted: false, client_updated_at: Date.now(), _json: j });
    }
    for (const id of Object.keys(meta.base)) if (!recs.has(id)) out.push({ id, kind: meta.base[id].k, data: null, deleted: true, client_updated_at: Date.now(), _json: null });
    if (out.length && Sync.role === 'viewer') { setSyncStatus('lesen'); await DB.set(metaKey, meta); return; }
    for (const p of uploads) { setSyncStatus('laeuft'); await uploadBlob(p); }
    if (out.length) {
      await Sync.backend.push(gid, out.map(({ _json, ...r }) => r));
      for (const r of out) { if (r.deleted) { delete meta.base[r.id]; if (r.kind === 'photo') Sync.backend.removePhoto(gid, r.id).catch(() => {}); } else meta.base[r.id] = { k: r.kind, j: r._json }; }
    }
    await DB.set(metaKey, meta);
    setSyncStatus('ok');
  } catch (e) {
    const msg = String(e?.message || e);
    if (/row-level security|permission|403|42501/i.test(msg)) setSyncStatus('lesen', 'Keine Schreibrechte für diesen Garten');
    else if (/fetch|network|Failed to/i.test(msg)) setSyncStatus('offline', msg);
    else setSyncStatus('fehler', msg);
    console.warn('Sync', e);
  } finally {
    Sync.running = false;
    if (Sync.again) { Sync.again = false; scheduleSync(500); }
  }
}
/* ---------- Oberfläche: Gärten & Teilen ---------- */
async function openGardensSheet(msg) {
  const idx = await gardenIndex();
  const g = state.garden;
  const s = await syncSettings();
  let cloudGardens = [], members = [], invites = [], err = '';
  if (Sync.backend && Sync.user && navigator.onLine) {
    try { cloudGardens = await Sync.backend.myGardens(); } catch (e) { err = e.message; }
    const mine = cloudGardens.find(x => x.id === g.id);
    Sync.role = mine?.role || null;
    if (g.cloud && mine) {
      try { members = await Sync.backend.members(g.id); if (mine.role === 'owner') invites = await Sync.backend.invites(g.id); } catch (e) { err = e.message; }
    }
  }
  const role = Sync.role;
  const remoteOnly = cloudGardens.filter(c => !idx.some(x => x.id === c.id));
  const statusTxt = { ok: 'synchronisiert', laeuft: 'synchronisiert gerade …', offline: 'offline, wird nachgeholt', fehler: 'Fehler: ' + (Sync.error || ''), lesen: 'nur Leserechte, Änderungen bleiben lokal', abgemeldet: 'abgemeldet', lokal: 'nur auf diesem Gerät', aus: 'nur auf diesem Gerät' }[Sync.status] || '';

  let account;
  if (!Sync.backend) {
    account = `
      <p class="small muted">Mit einem kostenlosen Supabase-Projekt lassen sich Gärten zwischen Geräten und mit anderen Personen teilen. Die Einrichtung steht in der Anleitung (Abschnitt „Cloud-Sync“).</p>
      <div class="field"><label for="sbUrl">Supabase Project URL</label><input type="text" id="sbUrl" placeholder="https://xxxx.supabase.co" value="${esc(s?.url || '')}"></div>
      <div class="field"><label for="sbKey">Supabase anon / publishable key</label><input type="text" id="sbKey" placeholder="eyJ… oder sb_publishable_…" value="${esc(s?.anonKey || '')}"></div>
      <div class="row"><button class="btn primary" id="sbSave">Verbinden</button></div>`;
  } else if (!Sync.user) {
    account = `
      <div class="field"><label for="liMail">E-Mail</label><input type="text" id="liMail" inputmode="email" autocomplete="email"></div>
      <div class="field"><label for="liPw">Passwort</label><input type="password" id="liPw" autocomplete="current-password"></div>
      <div class="row"><button class="btn primary" id="liIn">Anmelden</button><button class="btn" id="liUp">Konto anlegen</button></div>
      <p class="small muted" id="liMsg"></p>
      <details><summary class="small">Supabase-Verbindung ändern</summary><div class="row" style="margin-top:8px"><button class="btn small danger" id="sbReset">Verbindung entfernen</button></div></details>`;
  } else {
    account = `<div class="row between"><span class="small">Angemeldet als <b>${esc(Sync.user.email)}</b></span><button class="btn small" id="liOut">Abmelden</button></div>`;
  }

  let share = '';
  if (Sync.user) {
    if (!g.cloud) share = `<p class="small muted">Dieser Garten liegt nur auf diesem Gerät.</p><div class="row"><button class="btn accent" id="toCloud">In die Cloud hochladen und teilen</button></div>`;
    else if (!role) share = `<p class="small muted">Du bist nicht (mehr) Mitglied dieses Cloud-Gartens. ${err ? esc(err) : ''}</p><div class="row"><button class="btn" id="makeLocal">Als lokalen Garten behalten</button></div>`;
    else {
      share = `<p class="small">Deine Rolle: <b>${ROLE_LABEL[role]}</b> · ${esc(statusTxt)}</p>
        <div class="list">${members.map(m => `<div class="item"><span class="tx"><b>${esc(m.email || 'Mitglied')}${m.user_id === Sync.user.id ? ' (du)' : ''}</b><span>${ROLE_LABEL[m.role]}</span></span>${role === 'owner' && m.user_id !== Sync.user.id ? `<button class="btn small danger" data-rmmember="${m.user_id}">Entfernen</button>` : ''}</div>`).join('')}
        ${invites.map(i => `<div class="item"><span class="tx"><b>${esc(i.email)}</b><span>eingeladen · ${ROLE_LABEL[i.role]}</span></span><button class="btn small" data-rminvite="${esc(i.email)}">Zurückziehen</button></div>`).join('')}</div>
        ${role === 'owner' ? `<div class="row"><input type="text" id="invMail" inputmode="email" placeholder="E-Mail der Person" style="flex:1;min-width:0"><select id="invRole" style="width:auto"><option value="editor">Bearbeiten</option><option value="viewer">Nur lesen</option></select><button class="btn small primary" id="invGo">Einladen</button></div>
        <p class="small muted">Die Person legt in der App ein Konto mit genau dieser E-Mail an (oder meldet sich an) und bekommt den Garten automatisch.</p>` : `<div class="row"><button class="btn small danger" id="leave">Garten verlassen</button></div>`}
        <div class="row"><button class="btn small" id="syncNow">Jetzt synchronisieren</button></div>`;
    }
  }

  openSheet(`
    <h2>Gärten</h2>
    ${msg ? `<p class="small" style="color:var(--accent)">${esc(msg)}</p>` : ''}
    <div class="list">${idx.map(x => `<button class="item" data-switch="${x.id}"><span class="sw" style="background:${x.id === g.id ? 'var(--accent)' : 'var(--line)'};border-radius:50%"></span><span class="tx"><b>${esc(x.name)}</b><span>${x.id === g.id ? 'geöffnet · ' : ''}${x.cloud ? 'Cloud' : 'nur lokal'}</span></span></button>`).join('')}
    ${remoteOnly.map(c => `<button class="item" data-open="${c.id}" data-name="${esc(c.name)}"><span class="sw" style="background:#7a5fb0;border-radius:50%"></span><span class="tx"><b>${esc(c.name)}</b><span>in der Cloud · ${ROLE_LABEL[c.role]} · antippen zum Laden</span></span></button>`).join('')}</div>
    <div class="row"><input type="text" id="newName" placeholder="Name für neuen Garten" style="flex:1;min-width:0"><button class="btn small" id="newGarden">Neu anlegen</button></div>
    <h3>Teilen: ${esc(g.name)}</h3>
    ${share || '<p class="small muted">Zum Teilen erst unten anmelden.</p>'}
    <h3>Konto</h3>
    ${account}
    <h3>Garten entfernen</h3>
    <div id="rmBox"><button class="btn small danger" id="rmLocal" ${idx.length < 2 ? 'disabled' : ''}>„${esc(g.name)}“ von diesem Gerät entfernen</button>${idx.length < 2 ? '<p class="small muted">Der letzte Garten kann nicht entfernt werden.</p>' : ''}</div>
  `, root => wireGardens(root, { role, idx }));
}

function wireGardens(root, { role, idx }) {
  const g = state.garden;
  const busy = async (btn, fn) => { btn.disabled = true; try { await fn(); } catch (e) { toast(e.message || String(e), 5000); } finally { btn.disabled = false; } };
  root.querySelectorAll('[data-switch]').forEach(b => b.onclick = async () => { if (b.dataset.switch !== g.id) { await switchGarden(b.dataset.switch); toast('Garten gewechselt'); } closeSheet(); });
  root.querySelectorAll('[data-open]').forEach(b => b.onclick = () => busy(b, async () => {
    await flushSave();
    await writeGarden({ ...newGarden(), id: b.dataset.open, name: b.dataset.name, cloud: true });
    await DB.set('sync:' + b.dataset.open, { lastPulled: null, base: {} });
    await switchGarden(b.dataset.open); closeSheet(); toast('Garten wird geladen …');
  }));
  root.querySelector('#newGarden').onclick = e => busy(e.target, async () => {
    const ng = await createGarden(root.querySelector('#newName').value.trim() || 'Neuer Garten');
    await switchGarden(ng.id); openGardensSheet('Neuer Garten angelegt.');
  });
  const q = s => root.querySelector(s);
  if (q('#sbSave')) q('#sbSave').onclick = e => busy(e.target, async () => {
    const url = q('#sbUrl').value.trim().replace(/\/+$/, ''), anonKey = q('#sbKey').value.trim();
    if (!/^https:\/\/.+/.test(url) || !anonKey) throw new Error('Bitte URL und Schlüssel eintragen.');
    await DB.set('sync-settings', { url, anonKey }); await initSync(); openGardensSheet('Verbunden. Jetzt anmelden oder Konto anlegen.');
  });
  if (q('#sbReset')) q('#sbReset').onclick = async () => { await DB.del('sync-settings'); Sync.backend = null; openGardensSheet(); };
  if (q('#liIn')) q('#liIn').onclick = e => busy(e.target, async () => { await Sync.backend.signIn(q('#liMail').value.trim(), q('#liPw').value); Sync.user = await Sync.backend.user(); await afterLogin(); openGardensSheet('Angemeldet.'); });
  if (q('#liUp')) q('#liUp').onclick = e => busy(e.target, async () => {
    const pw = q('#liPw').value; if (pw.length < 8) throw new Error('Passwort bitte mit mindestens 8 Zeichen.');
    const r = await Sync.backend.signUp(q('#liMail').value.trim(), pw);
    if (r.needsConfirm) q('#liMsg').textContent = 'Fast geschafft: Bitte den Bestätigungslink in der E-Mail öffnen, danach hier anmelden.';
    else { Sync.user = await Sync.backend.user(); await afterLogin(); openGardensSheet('Konto angelegt.'); }
  });
  if (q('#liOut')) q('#liOut').onclick = e => busy(e.target, async () => { await Sync.backend.signOut(); Sync.user = null; stopSubscription(); openGardensSheet('Abgemeldet. Die Gärten bleiben auf diesem Gerät.'); });
  if (q('#toCloud')) q('#toCloud').onclick = e => busy(e.target, async () => {
    try { await Sync.backend.createGarden(g.id, g.name); }
    catch (err) { if (/row-level security|42501|permission/i.test(String(err.message))) throw new Error('Dein Konto darf keine neuen Cloud-Gärten anlegen. Die Adresse muss in Supabase in der Tabelle garden_creators stehen.'); throw err; }
    g.cloud = true; await DB.set('sync:' + g.id, { lastPulled: null, base: {} }); await writeGarden(g);
    Sync.role = 'owner'; startSubscription(); await syncNow();
    openGardensSheet('Hochgeladen. Jetzt kannst du andere einladen.');
  });
  if (q('#makeLocal')) q('#makeLocal').onclick = async () => { g.cloud = false; await writeGarden(g); await DB.del('sync:' + g.id); stopSubscription(); openGardensSheet(); };
  if (q('#invGo')) q('#invGo').onclick = e => busy(e.target, async () => {
    const em = q('#invMail').value.trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) throw new Error('Bitte eine gültige E-Mail-Adresse eingeben.');
    await Sync.backend.invite(g.id, em, q('#invRole').value); openGardensSheet(`${em} ist eingeladen.`);
  });
  root.querySelectorAll('[data-rminvite]').forEach(b => b.onclick = () => busy(b, async () => { await Sync.backend.removeInvite(g.id, b.dataset.rminvite); openGardensSheet(); }));
  root.querySelectorAll('[data-rmmember]').forEach(b => b.onclick = () => busy(b, async () => { await Sync.backend.removeMember(g.id, b.dataset.rmmember); openGardensSheet('Mitglied entfernt.'); }));
  if (q('#leave')) q('#leave').onclick = e => busy(e.target, async () => {
    await Sync.backend.removeMember(g.id, Sync.user.id);
    g.cloud = false; await writeGarden(g); await DB.del('sync:' + g.id); stopSubscription();
    openGardensSheet('Du hast den Garten verlassen. Eine lokale Kopie bleibt auf diesem Gerät.');
  });
  if (q('#syncNow')) q('#syncNow').onclick = e => busy(e.target, async () => { await syncNow(); openGardensSheet(); });
  q('#rmLocal').onclick = () => {
    q('#rmBox').innerHTML = `<div class="confirm"><b>„${esc(g.name)}“ mit allen Fotos von diesem Gerät löschen?</b><span class="small muted">${g.cloud ? 'Die Cloud-Kopie und die anderen Mitglieder sind nicht betroffen.' : 'Der Garten ist nur hier gespeichert und ist danach endgültig weg. Vorher exportieren!'}</span><div class="row end"><button class="btn" id="rmNo">Behalten</button><button class="btn danger" id="rmYes">Löschen</button></div></div>`;
    q('#rmNo').onclick = () => openGardensSheet();
    q('#rmYes').onclick = async () => {
      const id = g.id; stopSubscription();
      const other = idx.find(x => x.id !== id);
      await switchGarden(other.id); await removeGardenLocal(id);
      openGardensSheet('Garten entfernt.');
    };
  };
}

$('#brandBtn').onclick = () => openGardensSheet();
initSync();
