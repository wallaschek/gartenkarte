/* Gartenkarte – KI-Funktionen: Pflanzen bestimmen (Claude, optional Pl@ntNet) und Karte aus Fotos aktualisieren.
   Der API-Schlüssel bleibt in IndexedDB auf diesem Gerät und wird nur an api.anthropic.com bzw. my-api.plantnet.org gesendet. */
'use strict';

const AI_MODELS = [
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', desc: 'Beste Erkennung (Standard)' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', desc: 'Schneller, etwa halb so teuer' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', desc: 'Sehr günstig, weniger genau' },
];
const aiState = { settings: null, busy: false };

async function aiSettings() {
  if (!aiState.settings) {
    try { aiState.settings = (await DB.get('ai-settings')) || {}; } catch (e) { aiState.settings = {}; }
  }
  return aiState.settings;
}
async function saveAiSettings(s) { aiState.settings = s; await DB.set('ai-settings', s); }

function aiClient(s) {
  return new Anthropic({ apiKey: s.apiKey, dangerouslyAllowBrowser: true, maxRetries: 2, timeout: 180000 });
}

/* Bild verkleinern (lange Kante 1568 px) und als Base64-JPEG liefern */
async function imageForAi(blob, maxEdge = 1568) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas'); c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
  const small = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
  const url = await blobToDataUrl(small);
  return { data: url.split(',')[1], blob: small, width: c.width, height: c.height };
}

function fovEstimate(p) {
  const landscape = (p.width || 4) >= (p.height || 3);
  return landscape ? 66 : 50;
}

/* Kompakte Beschreibung des Gartens für die KI (lokale Meter-Koordinaten) */
function gardenContext() {
  ensureOrigin();
  return state.garden.features.map(f => ({
    id: f.id, name: f.name || null, category: f.category, type: f.type, species: f.species || null,
    notes: f.notes ? f.notes.slice(0, 300) : null,
    local_coords_m: f.coords.map(c => { const e = enu(c[0], c[1]); return e ? [e.east_m, e.north_m] : null; }),
    open_tasks: f.tasks.filter(t => !t.done).map(t => t.text),
  }));
}
function photoContext(p) {
  const pos = photoPos(p), o = p.orientation || {};
  return {
    photo_id: p.id, taken_at: new Date(p.created).toISOString(),
    camera_position_local_m: pos ? enu(pos.lat, pos.lon) : null,
    position_accuracy_m: p.gps?.accuracy ?? null, position_source: p.position?.source || null,
    heading_deg: o.heading_true ?? null, heading_source: o.heading_source || null,
    pitch_deg: o.pitch != null ? Math.round(o.pitch) : null,
    horizontal_fov_deg_estimate: fovEstimate(p),
    linked_feature_id: p.featureId || null, user_note: p.note || null,
  };
}

const AI_SYSTEM = `Du bist ein erfahrener Gärtner und Pflanzenkenner und hilfst bei einem Privatgarten in Paderborn (Ostwestfalen, Klimazone 8a, oft lehmige Böden). Der Rasen liegt L-förmig ums Haus, beide Schenkel sind schattig.

Koordinaten: Alle Positionen sind lokale Meter relativ zu einem festen Ursprung im Garten, east_m nach Osten, north_m nach Norden. heading_deg ist die Blickrichtung der Kamera (0 = Nord, 90 = Ost, im Uhrzeigersinn). Die Kameraposition ist ±3–5 m, die Richtung ±10° ungenau. Die eingezeichneten Elemente des Gartens sind genauer als die Fotopositionen.

Antworte auf Deutsch, knapp und konkret. Gib bei unsicherer Bestimmung die wahrscheinlichste Art an und senke die Sicherheit. Erfinde nichts, was auf dem Foto nicht zu sehen ist.`;

const nullable = t => ({ anyOf: [{ type: t }, { type: 'null' }] });
const CAT_IDS = CATEGORIES.map(c => c.id);

const IDENTIFY_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['summary', 'plants', 'issues', 'tasks'],
  properties: {
    summary: { type: 'string', description: 'Ein bis zwei Sätze: was ist auf dem Foto zu sehen' },
    plants: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['name_de', 'scientific_name', 'cultivar', 'category', 'confidence', 'where_in_image', 'bearing_offset_deg', 'distance_m', 'condition', 'care', 'existing_feature_id'],
        properties: {
          name_de: { type: 'string' },
          scientific_name: { type: 'string' },
          cultivar: nullable('string'),
          category: { type: 'string', enum: CAT_IDS },
          confidence: { type: 'string', enum: ['hoch', 'mittel', 'niedrig'] },
          where_in_image: { type: 'string', description: 'z. B. "links vorne", "Bildmitte hinten"' },
          bearing_offset_deg: { type: 'number', description: 'Winkel zur Bildmitte, negativ = links, positiv = rechts' },
          distance_m: { type: 'number', description: 'geschätzte Entfernung von der Kamera in Metern' },
          condition: { type: 'string', description: 'Zustand, z. B. gesund, Trockenschäden, Moos, Schädlinge' },
          care: { type: 'array', items: { type: 'string' }, description: 'konkrete Pflegehinweise' },
          existing_feature_id: { ...nullable('string'), description: 'id eines vorhandenen Elements, falls es genau diese Pflanze an dieser Stelle ist (dieselbe Art kann mehrfach im Garten stehen)' },
        },
      },
    },
    issues: { type: 'array', items: { type: 'string' }, description: 'Probleme wie Moos, Filz, kahle Stellen, Maulwurfshügel, Laub' },
    tasks: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['text', 'when', 'start_date', 'feature_id'],
        properties: { text: { type: 'string' }, when: { type: 'string', description: 'z. B. "jetzt", "März", "nach dem Frost"' }, start_date: { ...nullable('string'), description: 'frühester sinnvoller Tag als YYYY-MM-DD; null = sofort' }, feature_id: nullable('string') },
      },
    },
  },
};

const UPDATE_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['summary', 'proposals'],
  properties: {
    summary: { type: 'string' },
    proposals: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['kind', 'feature_id', 'category', 'name', 'species', 'notes', 'geometry_type', 'local_coords_m', 'task', 'task_start_date', 'photo_ids', 'confidence', 'reason'],
        properties: {
          kind: { type: 'string', enum: ['neu', 'aendern', 'aufgabe'], description: 'neu = neues Element, aendern = vorhandenes Element ergänzen, aufgabe = Pflegeaufgabe' },
          feature_id: { ...nullable('string'), description: 'bei aendern/aufgabe die id des vorhandenen Elements' },
          category: { type: 'string', enum: CAT_IDS },
          name: { type: 'string' },
          species: nullable('string'),
          notes: { type: 'string', description: 'Beobachtung, Zustand' },
          geometry_type: { type: 'string', enum: ['point', 'polygon', 'line', 'none'] },
          local_coords_m: { type: 'array', items: { type: 'array', items: { type: 'number' } }, description: 'bei neu: [east_m, north_m]-Paare; bei aendern: ein Paar mit der geschätzten Lage der gesehenen Pflanze; bei aufgabe leer' },
          task: { ...nullable('string'), description: 'bei aufgabe: Aufgabentext mit Zeitpunkt' },
          task_start_date: { ...nullable('string'), description: 'bei aufgabe: frühester sinnvoller Tag als YYYY-MM-DD; null = sofort' },
          photo_ids: { type: 'array', items: { type: 'string' } },
          confidence: { type: 'string', enum: ['hoch', 'mittel', 'niedrig'] },
          reason: { type: 'string', description: 'kurze Begründung' },
        },
      },
    },
  },
};

class AiError extends Error {}
async function callClaude({ content, schema, effort }) {
  const s = await aiSettings();
  if (!s.apiKey) throw new AiError('Kein API-Schlüssel hinterlegt.');
  const client = aiClient(s);
  let resp;
  try {
    resp = await client.beta.messages.create({
      model: s.model || 'claude-opus-5-5',
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: AI_SYSTEM,
      output_config: { effort, format: { type: 'json_schema', schema } },
      messages: [{ role: 'user', content }],
    });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) throw new AiError('Der API-Schlüssel ist ungültig.');
    if (e instanceof Anthropic.PermissionDeniedError) throw new AiError('Der Schlüssel hat keinen Zugriff auf dieses Modell.');
    if (e instanceof Anthropic.RateLimitError) throw new AiError('Zu viele Anfragen. Bitte in einer Minute erneut versuchen.');
    if (e instanceof Anthropic.BadRequestError) {
      const m = String(e.message || '');
      if (/credit|balance/i.test(m)) throw new AiError('Kein Guthaben auf dem Anthropic-Konto. Unter console.anthropic.com aufladen.');
      throw new AiError('Anfrage abgelehnt: ' + m.slice(0, 200));
    }
    if (e instanceof Anthropic.APIConnectionError) throw new AiError('Keine Verbindung zur KI. Internet prüfen.');
    if (e instanceof Anthropic.APIError) throw new AiError(`KI-Fehler ${e.status ?? ''}: ${String(e.message).slice(0, 200)}`);
    throw e;
  }
  if (resp.stop_reason === 'refusal') throw new AiError('Die KI hat die Anfrage abgelehnt.');
  if (resp.stop_reason === 'max_tokens') throw new AiError('Antwort zu lang. Bitte weniger Fotos auf einmal auswählen.');
  const text = resp.content.filter(b => b.type === 'text').map(b => b.text).join('');
  try { return { data: JSON.parse(text), model: resp.model, usage: resp.usage }; }
  catch (e) { throw new AiError('Antwort der KI war nicht lesbar.'); }
}

/* ---------- Pflanzen auf einem Foto bestimmen ---------- */
async function identifyPhoto(p) {
  if (!p.blob) throw new AiError('Die Bilddatei dieses Fotos fehlt auf diesem Gerät.');
  const img = await imageForAi(p.blob);
  const ctx = { photo: photoContext(p), garden_features: gardenContext() };
  const res = await callClaude({
    effort: 'medium', schema: IDENTIFY_SCHEMA,
    content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img.data } },
      { type: 'text', text: `Bestimme die Pflanzen auf diesem Gartenfoto und beurteile ihren Zustand. Wenn Rasen zu sehen ist, beurteile ihn auch (Moos, Filz, kahle Stellen, Unkraut). Schlage passende Pflegeaufgaben für die aktuelle Jahreszeit vor (heute ist ${new Date().toLocaleDateString('de-DE')}). Wenn eine Pflanze einem vorhandenen Element entspricht, gib dessen id an. Achtung: Dieselbe Art kann mehrfach im Garten vorkommen. Gib eine id nur an, wenn Lage (aus Kameraposition, Blickrichtung und Entfernung) und Art zusammenpassen, sonst null.\n\nKontext:\n${JSON.stringify(ctx)}` },
    ],
  });
  p.ai = { at: Date.now(), model: res.model, ...res.data };
  await DB.putPhoto(p);
  return p.ai;
}

async function plantnetIdentify(p) {
  const s = await aiSettings();
  if (!s.plantnetKey) throw new AiError('Kein Pl@ntNet-Schlüssel hinterlegt.');
  if (!p.blob) throw new AiError('Die Bilddatei dieses Fotos fehlt auf diesem Gerät.');
  const img = await imageForAi(p.blob, 1280);
  const fd = new FormData();
  fd.append('images', img.blob, 'foto.jpg');
  fd.append('organs', 'auto');
  let r;
  try { r = await fetch(`https://my-api.plantnet.org/v2/identify/all?lang=de&nb-results=5&api-key=${encodeURIComponent(s.plantnetKey)}`, { method: 'POST', body: fd }); }
  catch (e) { throw new AiError('Pl@ntNet nicht erreichbar (Internet oder erlaubte Domain im Pl@ntNet-Konto prüfen).'); }
  if (r.status === 404) return [];
  if (r.status === 401 || r.status === 403) throw new AiError('Pl@ntNet-Schlüssel ungültig oder diese Adresse ist im Pl@ntNet-Konto nicht freigegeben.');
  if (r.status === 429) throw new AiError('Pl@ntNet-Tageskontingent aufgebraucht.');
  if (!r.ok) throw new AiError('Pl@ntNet-Fehler ' + r.status);
  const j = await r.json();
  const out = (j.results || []).slice(0, 5).map(x => ({
    score: x.score, scientific: x.species?.scientificNameWithoutAuthor || x.species?.scientificName || '?',
    common: (x.species?.commonNames || []).slice(0, 2).join(', '), family: x.species?.family?.scientificNameWithoutAuthor || '',
  }));
  p.plantnet = { at: Date.now(), results: out };
  await DB.putPhoto(p);
  return out;
}

function plantButtons(p, pl, i) {
  const loc = plantLocation(p, pl);
  const cands = plantCandidates(pl.name_de, pl.scientific_name, pl.existing_feature_id, loc);
  const ref = loc?.from === 'foto' ? ' vom Fotostandort' : '';
  let h = '';
  if (cands.length) h += `<span class="small muted" style="margin-top:6px">${cands.some(c => c.ai) ? 'Die KI hält sie für ein vorhandenes Element.' : 'Gleiche Art schon eingezeichnet.'} Abstand zur ${loc?.from === 'schaetzung' ? 'geschätzten Lage' : 'Fotoposition'}:</span>`
    + `<span class="row wrap">${cands.map(c => `<button class="btn small${c.ai ? ' primary' : ''}" data-aiapply="${i}" data-fid="${c.f.id}">„${esc(featLabel(c.f))}“ aktualisieren${c.d != null ? ` · ${fmtDist(c.d)}${ref}` : ''}</button>`).join('')}</span>`;
  h += `<span class="row" style="margin-top:6px"><button class="btn small${cands.length ? '' : ' primary'}" data-aipoint="${i}">Als neue Pflanze anlegen</button></span>`;
  return h;
}
/* Startdatum einer KI-Aufgabe: Datum der KI, sonst aus dem Text geschätzt */
function aiStart(iso, text) {
  if (iso && /^\d{4}-\d{2}-\d{2}$/.test(iso)) { const ts = new Date(iso + 'T00:00').getTime(); return ts > Date.now() ? ts : null; }
  return parseTaskStart(text);
}
function confBadge(c) { return `<span class="badge ${c === 'hoch' ? 'ok' : c === 'niedrig' ? 'low' : ''}">${esc(c)}</span>`; }

/* Abschnitt im Foto-Detail */
function aiPhotoSection(p) {
  const a = p.ai, pn = p.plantnet;
  let h = '<h3>KI-Auswertung</h3>';
  if (a) {
    h += `<p>${esc(a.summary)}</p>`;
    if (a.plants?.length) h += `<div class="list">${a.plants.map((pl, i) => `
      <div class="item ai-plant"><span class="tx"><b style="white-space:normal">${esc(pl.name_de)}${pl.cultivar ? ' ‘' + esc(pl.cultivar) + '’' : ''} ${confBadge(pl.confidence)}</b>
        <span><i>${esc(pl.scientific_name)}</i> · ${esc(pl.where_in_image)}, ca. ${fmtNum(pl.distance_m, 0)} m</span>
        <span>${esc(pl.condition)}</span>
        ${pl.care?.length ? `<span>${pl.care.map(esc).join(' · ')}</span>` : ''}
        ${plantButtons(p, pl, i)}
      </span></div>`).join('')}</div>`;
    if (a.issues?.length) h += `<p class="small"><b>Auffällig:</b> ${a.issues.map(esc).join(' · ')}</p>`;
    if (a.tasks?.length) h += `<div class="list">${a.tasks.map((t, i) => `<div class="item"><span class="tx"><b style="white-space:normal">${esc(t.text)}</b><span>${esc(t.when)}${t.feature_id ? ' · ' + esc(state.garden.features.find(f => f.id === t.feature_id)?.name || '') : ''}</span></span><button class="btn small" data-aitask="${i}">Als Aufgabe</button></div>`).join('')}</div>`;
    h += `<p class="small muted">${esc(fmtDate(a.at))} · ${esc(a.model || '')}</p>`;
  }
  if (pn?.results) {
    h += `<p class="small"><b>Pl@ntNet:</b> ${pn.results.length ? pn.results.map(r => `${esc(r.common || r.scientific)} <i>(${esc(r.scientific)})</i> ${Math.round(r.score * 100)} %`).join(' · ') : 'keine Pflanze erkannt'}</p>`;
  }
  h += `<div class="row"><button class="btn accent" id="aiIdentify">${a ? 'Neu bestimmen' : 'Pflanzen bestimmen'}</button><button class="btn" id="aiPlantnet" hidden>Pl@ntNet</button></div><p class="small muted" id="aiStatus"></p>`;
  return h;
}
async function wireAiPhoto(root, p) {
  const s = await aiSettings();
  const btn = root.querySelector('#aiIdentify'), pnBtn = root.querySelector('#aiPlantnet'), st = root.querySelector('#aiStatus');
  if (!btn) return;
  if (s.plantnetKey) pnBtn.hidden = false;
  const run = async (fn, label) => {
    if (aiState.busy) return; aiState.busy = true; btn.disabled = pnBtn.disabled = true;
    st.textContent = label;
    try { await fn(); openPhoto(p.id); toast('Auswertung fertig'); }
    catch (e) { st.textContent = e instanceof AiError ? e.message : 'Fehler: ' + e.message; if (!s.apiKey && fn === idf) openAiSheet(); }
    finally { aiState.busy = false; btn.disabled = pnBtn.disabled = false; }
  };
  const idf = () => identifyPhoto(p);
  btn.onclick = () => { if (!s.apiKey) { openAiSheet(); return; } run(idf, 'Claude schaut sich das Foto an … (etwa 10–40 Sekunden)'); };
  pnBtn.onclick = () => run(() => plantnetIdentify(p), 'Frage Pl@ntNet …');
  root.querySelectorAll('[data-aipoint]').forEach(b => b.onclick = () => {
    const pl = p.ai.plants[+b.dataset.aipoint];
    const loc = plantLocation(p, pl);
    const c = map.getCenter(), ll = loc ? loc.ll : [c.lat, c.lng];
    const f = { id: uid(), type: 'point', coords: [ll], category: pl.category || 'pflanze', name: pl.name_de, species: [pl.scientific_name, pl.cultivar].filter(Boolean).join(' '), notes: `${pl.condition}\n${(pl.care || []).join('\n')}\n(KI-Vorschlag aus Foto ${fmtDate(p.created)}, Position geschätzt)`.trim(), tasks: [], created: Date.now(), source: 'ki' };
    state.garden.features.push(f); saveGarden(); renderFeatures();
    toast(loc?.from === 'schaetzung' ? 'Neue Pflanze angelegt. Lage ist geschätzt, bitte prüfen und ggf. mit „Form ändern“ verschieben.' : 'Neue Pflanze am ' + (loc ? 'Fotostandort' : 'Kartenmittelpunkt') + ' angelegt. Bitte mit „Form ändern“ an die richtige Stelle schieben.', 5000);
    closeSheet(); openFeature(f.id);
  });
  root.querySelectorAll('[data-aiapply]').forEach(b => b.onclick = () => {
    const pl = p.ai.plants[+b.dataset.aiapply];
    const f = state.garden.features.find(x => x.id === (b.dataset.fid || pl.existing_feature_id)); if (!f) return;
    f.species = [pl.scientific_name, pl.cultivar].filter(Boolean).join(' ');
    if (!f.name) f.name = pl.name_de;
    f.notes = [f.notes, `${fmtDate(Date.now())}: ${pl.condition}`].filter(Boolean).join('\n');
    f.updated = Date.now(); saveGarden(); renderFeatures(); toast(`Bei „${f.name}“ eingetragen`);
  });
  root.querySelectorAll('[data-aitask]').forEach(b => b.onclick = () => {
    const t = p.ai.tasks[+b.dataset.aitask];
    const f = t.feature_id ? state.garden.features.find(x => x.id === t.feature_id) : (p.featureId ? state.garden.features.find(x => x.id === p.featureId) : null);
    (f ? f.tasks : state.garden.tasks).push({ id: uid(), text: `${t.text} (${t.when})`, done: false, created: Date.now(), source: 'ki', start: aiStart(t.start_date, `${t.text} (${t.when})`) });
    saveGarden(); b.disabled = true; b.textContent = 'Hinzugefügt';
  });
}

/* ---------- Karte aus Fotos aktualisieren ---------- */
/* ---------- Abstände: geschätzte Pflanzenlage ↔ vorhandene Elemente ---------- */
function distToFeature(lat, lon, f) {
  if (!f?.coords?.length) return null;
  if (f.type === 'polygon' && pointInPoly([lat, lon], f.coords)) return 0;
  const k = Math.cos(rad(lat)) * 111320, xy = c => [(c[1] - lon) * k, (c[0] - lat) * 110540];
  const pts = f.coords.map(xy);
  let best = Math.min(...pts.map(([x, y]) => Math.hypot(x, y)));
  if (f.type !== 'point') {
    const segs = pts.map((a, i) => [a, pts[i + 1] || (f.type === 'polygon' ? pts[0] : null)]).filter(s => s[1]);
    for (const [[ax, ay], [bx, by]] of segs) {
      const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
      const t = l2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy));
    }
  }
  return best;
}
const fmtDist = d => d == null ? '' : d < 0.5 ? 'an derselben Stelle' : d < 10 ? `${fmtNum(d, 1)} m entfernt` : `${Math.round(d)} m entfernt`;
/* Geschätzte Lage einer auf dem Foto erkannten Pflanze; ohne Blickrichtung der Fotostandort */
function plantLocation(p, pl) {
  const pos = photoPos(p); if (!pos) return null;
  const h = p.orientation?.heading_true;
  if (h == null) return { ll: [pos.lat, pos.lon], from: 'foto' };
  const brg = rad(h + (pl.bearing_offset_deg || 0)), d = Math.max(0.5, pl.distance_m || 2);
  return { ll: offsetLatLon(pos.lat, pos.lon, Math.sin(brg) * d, Math.cos(brg) * d), from: 'schaetzung' };
}
const speciesKey = s => String(s || '').toLowerCase().replace(/[‘’'"×x]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 2).join(' ');
/* Vorhandene Elemente, die diese Pflanze sein könnten: KI-Treffer plus gleiche Art/Name, nach Abstand sortiert */
function plantCandidates(name, species, aiId, loc) {
  const sk = speciesKey(species), nk = String(name || '').trim().toLowerCase();
  const list = state.garden.features.filter(f => f.id === aiId
    || (sk && speciesKey(f.species) === sk)
    || (nk && String(f.name || '').trim().toLowerCase() === nk));
  return list.map(f => ({ f, d: loc ? distToFeature(loc.ll[0], loc.ll[1], f) : null, ai: f.id === aiId }))
    .sort((a, b) => (b.ai - a.ai) || ((a.d ?? 1e9) - (b.d ?? 1e9))).slice(0, 4);
}
const featLabel = f => f.name || catById(f.category).name;

const proposalLayer = L.featureGroup().addTo(map);
function proposals() { return (state.garden.proposals = state.garden.proposals || []); }
function fromLocal(e, n) {
  const o = state.garden.origin;
  return [o.lat + deg(n / 6378137), o.lon + deg(e / (6378137 * Math.cos(rad(o.lat))))];
}
function renderProposals() {
  proposalLayer.clearLayers();
  for (const pr of proposals()) {
    if (pr.kind !== 'neu' || !pr.coords?.length) continue;
    const st = { color: '#7a5fb0', weight: 2.5, dashArray: '6 5', fillColor: '#7a5fb0', fillOpacity: .15 };
    let l;
    if (pr.geometry_type === 'polygon' && pr.coords.length >= 3) l = L.polygon(pr.coords, st);
    else if (pr.geometry_type === 'line' && pr.coords.length >= 2) l = L.polyline(pr.coords, st);
    else l = L.circleMarker(pr.coords[0], { ...st, radius: 9, fillOpacity: .35 });
    l.bindTooltip('Vorschlag: ' + esc(pr.name), { direction: 'top' });
    l.on('click', e => { L.DomEvent.stopPropagation(e); if (drawing) map.fire('click', { latlng: e.latlng }); else openAiSheet(pr.id); });
    l.addTo(proposalLayer);
  }
}
async function updateMapFromPhotos(photoList, onStatus) {
  ensureOrigin();
  if (!state.garden.origin) throw new AiError('Bitte zuerst etwas einzeichnen oder ein Foto mit GPS aufnehmen.');
  const content = [];
  for (let i = 0; i < photoList.length; i++) {
    onStatus?.(`Bereite Foto ${i + 1} von ${photoList.length} vor …`);
    const p = photoList[i];
    if (!p.blob) continue;
    const img = await imageForAi(p.blob, 1280);
    content.push({ type: 'text', text: `Foto ${i + 1}: ${JSON.stringify(photoContext(p))}` });
    content.push({ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: img.data } });
  }
  content.push({ type: 'text', text: `Hier ist der aktuelle Grundriss des Gartens:\n${JSON.stringify(gardenContext())}\n\nVergleiche die Fotos mit dem Grundriss und schlage Aktualisierungen vor:\n- kind "neu": Pflanzen oder Objekte, die auf den Fotos deutlich zu sehen, aber noch nicht eingezeichnet sind. Schätze ihre Lage in lokalen Metern aus Kameraposition, Blickrichtung, Bildwinkel und geschätzter Entfernung. Einzelpflanzen als point, Beete oder Rasenflächen als polygon, Hecken als line.\n- kind "aendern": vorhandene Elemente, bei denen du Art/Sorte erkennst oder deren Zustand sich bemerkenswert zeigt (feature_id angeben, geometry_type "point", local_coords_m mit einem Paar: wo du die Pflanze auf dem Foto siehst). Dieselbe Art kann mehrfach im Garten stehen: Wähle "aendern" nur, wenn die geschätzte Lage zum Element passt, sonst "neu".\n- kind "aufgabe": konkrete Pflegeaufgaben für die aktuelle Jahreszeit (heute ${new Date().toLocaleDateString('de-DE')}), mit feature_id falls zutreffend.\nKeine Dubletten zu vorhandenen Elementen. Lieber wenige, gut begründete Vorschläge. photo_ids sind die photo_id-Werte der Fotos.` });
  onStatus?.(`Claude wertet ${photoList.length} Fotos aus … (etwa 30–90 Sekunden)`);
  const res = await callClaude({ effort: 'high', schema: UPDATE_SCHEMA, content });
  const run = { at: Date.now(), model: res.model, summary: res.data.summary, photoIds: photoList.map(p => p.id) };
  const list = proposals();
  for (const pr of res.data.proposals) {
    const coords = (pr.local_coords_m || []).filter(c => c.length >= 2).map(c => fromLocal(c[0], c[1]));
    list.push({ ...pr, id: uid(), runAt: run.at, coords });
  }
  for (const p of photoList) { p.aiMapRun = run.at; await DB.putPhoto(p); }
  state.garden.lastAiRun = run;
  saveGarden(); renderProposals();
  return run;
}
/* Lage eines Vorschlags: geschätzte Koordinate der KI, sonst Standort des ersten Fotos */
function proposalLocation(pr) {
  if (pr.coords?.length) return { ll: pr.coords[0], from: 'schaetzung' };
  const ph = (pr.photo_ids || []).map(id => state.photos.find(x => x.id === id)).find(x => x && photoPos(x));
  if (!ph) return null; const pos = photoPos(ph); return { ll: [pos.lat, pos.lon], from: 'foto' };
}
function proposalDistanceInfo(pr) {
  const loc = proposalLocation(pr);
  if (pr.kind === 'aendern') {
    const f = state.garden.features.find(x => x.id === pr.feature_id);
    if (!f || !loc) return '';
    return `Abstand zur ${loc.from === 'schaetzung' ? 'gesehenen Pflanze' : 'Fotoposition'}: ${fmtDist(distToFeature(loc.ll[0], loc.ll[1], f))}`;
  }
  if (pr.kind === 'neu' && loc) {
    const c = plantCandidates(pr.name, pr.species, null, loc).filter(x => x.d != null && x.d < 25);
    if (c.length) return `Gleiche Art schon eingezeichnet: ${c.slice(0, 2).map(x => `„${esc(featLabel(x.f))}“ ${fmtDist(x.d)}`).join(', ')}`;
  }
  return '';
}
function acceptProposal(pr, asNew = false) {
  const g = state.garden;
  const note = `${pr.notes}${pr.reason ? `\n(KI: ${pr.reason})` : ''}`;
  if (pr.kind === 'neu') {
    if (!pr.coords?.length) return toast('Keine Lage angegeben.');
    const type = pr.geometry_type === 'polygon' && pr.coords.length >= 3 ? 'polygon' : pr.geometry_type === 'line' && pr.coords.length >= 2 ? 'line' : 'point';
    g.features.push({ id: uid(), type, coords: type === 'point' ? [pr.coords[0]] : pr.coords, category: pr.category, name: pr.name, species: pr.species || '', notes: note, tasks: pr.task ? [{ id: uid(), text: pr.task, done: false, created: Date.now(), start: aiStart(pr.task_start_date, pr.task) }] : [], created: Date.now(), source: 'ki' });
  } else if (pr.kind === 'aendern') {
    if (asNew) {
      const loc = proposalLocation(pr), c = map.getCenter();
      g.features.push({ id: uid(), type: 'point', coords: [loc ? loc.ll : [c.lat, c.lng]], category: pr.category, name: pr.name, species: pr.species || '', notes: note, tasks: [], created: Date.now(), source: 'ki' });
      if (!loc || loc.from !== 'schaetzung') toast('Neue Pflanze am ' + (loc ? 'Fotostandort' : 'Kartenmittelpunkt') + ' angelegt. Bitte mit „Form ändern“ verschieben.', 4500);
      dropProposal(pr.id); renderFeatures(); return;
    }
    const f = g.features.find(x => x.id === pr.feature_id); if (!f) return toast('Element nicht mehr vorhanden.');
    if (pr.species) f.species = pr.species;
    if (!f.name && pr.name) f.name = pr.name;
    f.notes = [f.notes, `${fmtDate(Date.now())}: ${note}`].filter(Boolean).join('\n'); f.updated = Date.now();
  } else {
    const f = pr.feature_id ? g.features.find(x => x.id === pr.feature_id) : null;
    (f ? f.tasks : g.tasks).push({ id: uid(), text: pr.task || pr.name, done: false, created: Date.now(), source: 'ki', start: aiStart(pr.task_start_date, pr.task || pr.name) });
  }
  dropProposal(pr.id);
  renderFeatures();
}
function dropProposal(id) { state.garden.proposals = proposals().filter(p => p.id !== id); saveGarden(); renderProposals(); }

/* ---------- KI-Sheet: Einstellungen, Kartenupdate, Vorschläge ---------- */
const KIND_LABEL = { neu: 'Neu', aendern: 'Ergänzen', aufgabe: 'Aufgabe' };
async function openAiSheet(focusId) {
  const s = await aiSettings();
  const list = proposals();
  const pending = state.photos.filter(p => !p.aiMapRun).sort((a, b) => b.created - a.created);
  const g = state.garden;
  const featName = id => { const f = g.features.find(x => x.id === id); return f ? (f.name || catById(f.category).name) : ''; };
  const settingsHtml = `
    <div class="field"><label for="aiKey">Anthropic-API-Schlüssel</label><input type="password" id="aiKey" autocomplete="off" placeholder="sk-ant-…" value="${esc(s.apiKey || '')}"></div>
    <p class="small muted">Einen Schlüssel erstellst du unter console.anthropic.com → API Keys. Er wird nur auf diesem Handy gespeichert und nur exportiert, wenn du das beim Export ausdrücklich ankreuzt. Abgerechnet wird über dein Anthropic-Konto.</p>
    <div class="field"><label for="aiModel">Modell</label><select id="aiModel">${AI_MODELS.map(m => `<option value="${m.id}" ${m.id === (s.model || 'claude-opus-5-5') ? 'selected' : ''}>${esc(m.name)} – ${esc(m.desc)}</option>`).join('')}</select></div>
    <div class="field"><label for="pnKey">Pl@ntNet-Schlüssel (optional)</label><input type="password" id="pnKey" autocomplete="off" placeholder="für zusätzliche Artbestimmung" value="${esc(s.plantnetKey || '')}"></div>
    <p class="small muted">Kostenlos unter my.plantnet.org. Dort die Adresse dieser App als erlaubte Domain eintragen.</p>
    <div class="row"><button class="btn primary" id="aiSave">Speichern</button>${s.apiKey ? '<button class="btn danger" id="aiForget">Schlüssel entfernen</button>' : ''}</div>`;
  if (!s.apiKey) {
    openSheet(`<h2>KI einrichten</h2><p>Mit einem eigenen Claude-API-Schlüssel kann die App Pflanzen auf Fotos bestimmen und die Karte aus Fotos fortschreiben. Fotos werden dafür verkleinert an Anthropic gesendet. Pro Foto kostet das wenige Cent.</p>${settingsHtml}`, root => wireAiSettings(root));
    return;
  }
  openSheet(`
    <h2>KI</h2>
    <h3>Karte aus Fotos aktualisieren</h3>
    <p class="small muted">Wähle Fotos aus. Claude vergleicht sie mit dem Grundriss und macht Vorschläge, die du einzeln übernimmst. Höchstens 8 Fotos auf einmal.</p>
    ${state.photos.length ? `<div class="thumbs" id="pickPhotos">${state.photos.slice().sort((a, b) => b.created - a.created).slice(0, 40).map(p => `<label class="pick"><input type="checkbox" value="${p.id}" ${pending.slice(0, 8).includes(p) ? 'checked' : ''}><img alt="" src="${photoSrc(p)}">${p.aiMapRun ? '<span class="done-mark">✓</span>' : ''}</label>`).join('')}</div>
    <div class="row"><button class="btn accent" id="aiRun">Auswerten</button><span class="small muted" id="aiRunStatus"></span></div>` : '<p class="muted">Noch keine Fotos.</p>'}
    ${g.lastAiRun ? `<p class="small"><b>Letzte Auswertung:</b> ${esc(g.lastAiRun.summary)} <span class="muted">(${esc(fmtDate(g.lastAiRun.at))})</span></p>` : ''}
    <h3>Vorschläge (${list.length})</h3>
    ${list.length ? `<div class="list">${list.map(pr => `
      <div class="item proposal ${pr.id === focusId ? 'focus' : ''}" id="pr-${pr.id}">
        <span class="sw" style="background:${catById(pr.category).color}"></span>
        <span class="tx"><b style="white-space:normal">${esc(KIND_LABEL[pr.kind])}: ${esc(pr.kind === 'aufgabe' ? (pr.task || pr.name) : pr.name)} ${confBadge(pr.confidence)}</b>
          <span>${pr.feature_id ? esc(featName(pr.feature_id)) + ' · ' : ''}${pr.species ? '<i>' + esc(pr.species) + '</i> · ' : ''}${esc(pr.notes)}</span>
          <span class="muted">${esc(pr.reason)}</span>
          ${(() => { const di = proposalDistanceInfo(pr); return di ? `<span class="small"><b>${di}</b></span>` : ''; })()}
          <span class="row" style="margin-top:6px">${pr.coords?.length ? `<button class="btn small" data-show="${pr.id}">Zeigen</button>` : ''}<button class="btn small" data-drop="${pr.id}">Verwerfen</button>${pr.kind === 'aendern' ? `<button class="btn small" data-asnew="${pr.id}">Als neue Pflanze anlegen</button>` : ''}<button class="btn small primary" data-accept="${pr.id}">${pr.kind === 'aendern' ? `„${esc(featName(pr.feature_id) || 'Element')}“ aktualisieren` : 'Übernehmen'}</button></span>
        </span></div>`).join('')}</div>
      <div class="row end"><button class="btn small" id="dropAll">Alle verwerfen</button></div>` : '<p class="small muted">Keine offenen Vorschläge. Lila gestrichelte Formen auf der Karte sind Vorschläge.</p>'}
    <details><summary class="small">Einstellungen</summary><div style="display:flex;flex-direction:column;gap:12px;margin-top:10px">${settingsHtml}</div></details>
  `, root => {
    wireAiSettings(root);
    const runBtn = root.querySelector('#aiRun');
    if (runBtn) runBtn.onclick = async () => {
      const ids = [...root.querySelectorAll('#pickPhotos input:checked')].map(i => i.value);
      if (!ids.length) return toast('Bitte Fotos auswählen.');
      if (ids.length > 8) return toast('Höchstens 8 Fotos auf einmal.');
      if (aiState.busy) return; aiState.busy = true; runBtn.disabled = true;
      const st = root.querySelector('#aiRunStatus');
      try {
        await updateMapFromPhotos(ids.map(id => state.photos.find(p => p.id === id)), t => (st.textContent = t));
        openAiSheet(); toast('Vorschläge sind da');
      } catch (e) { st.textContent = e instanceof AiError ? e.message : 'Fehler: ' + e.message; }
      finally { aiState.busy = false; runBtn.disabled = false; }
    };
    root.querySelectorAll('[data-accept]').forEach(b => b.onclick = () => { acceptProposal(list.find(p => p.id === b.dataset.accept)); toast('Übernommen'); openAiSheet(); });
    root.querySelectorAll('[data-asnew]').forEach(b => b.onclick = () => { acceptProposal(list.find(p => p.id === b.dataset.asnew), true); toast('Neue Pflanze angelegt'); openAiSheet(); });
    root.querySelectorAll('[data-drop]').forEach(b => b.onclick = () => { dropProposal(b.dataset.drop); openAiSheet(); });
    root.querySelectorAll('[data-show]').forEach(b => b.onclick = () => {
      const pr = list.find(p => p.id === b.dataset.show); closeSheet();
      map.fitBounds(L.latLngBounds(pr.coords), { maxZoom: 21, padding: [60, 60] });
    });
    const da = root.querySelector('#dropAll');
    if (da) da.onclick = () => { state.garden.proposals = []; saveGarden(); renderProposals(); openAiSheet(); };
    if (focusId) root.querySelector('#pr-' + focusId)?.scrollIntoView({ block: 'center' });
  });
}
function wireAiSettings(root) {
  root.querySelector('#aiSave').onclick = async () => {
    const s = { ...(await aiSettings()) };
    s.apiKey = root.querySelector('#aiKey').value.trim();
    s.model = root.querySelector('#aiModel').value;
    s.plantnetKey = root.querySelector('#pnKey').value.trim();
    if (s.apiKey && !/^sk-ant-/.test(s.apiKey)) { toast('Der Schlüssel sollte mit „sk-ant-“ beginnen.'); return; }
    await saveAiSettings(s); toast('Gespeichert'); openAiSheet();
  };
  const fg = root.querySelector('#aiForget');
  if (fg) fg.onclick = async () => { const s = { ...(await aiSettings()) }; delete s.apiKey; await saveAiSettings(s); toast('Schlüssel entfernt'); openAiSheet(); };
}

$('#navAi').onclick = () => openAiSheet();
