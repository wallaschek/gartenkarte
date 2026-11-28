/* Gartenkarte – Grundriss zeichnen, Geofotos sammeln, KI-Export.
   Alle Daten bleiben lokal im Browser (IndexedDB). */
'use strict';

const APP_VERSION = '2.4.0';
const SCHEMA = 'gartenkarte/1';
// Magnetische Missweisung Paderborn, Ende 2026 ca. +3,6° (Ost). Kompass zeigt magnetisch Nord.
const DECLINATION_DEG = 3.6;
const DEFAULT_CENTER = [51.7189, 8.7575]; // Paderborn

const CATEGORIES = [
  { id: 'rasen',    name: 'Rasen',          color: '#6fa84b' },
  { id: 'beet',     name: 'Beet',           color: '#c2703d' },
  { id: 'pflanze',  name: 'Pflanze',        color: '#c04f91' },
  { id: 'baum',     name: 'Baum',           color: '#2f6b3a' },
  { id: 'strauch',  name: 'Strauch/Hecke',  color: '#4f8a5b' },
  { id: 'weg',      name: 'Weg/Pflaster',   color: '#9a9184' },
  { id: 'terrasse', name: 'Terrasse',       color: '#b59a6a' },
  { id: 'gebaeude', name: 'Gebäude',        color: '#6b6f7a' },
  { id: 'wasser',   name: 'Wasser/Teich',   color: '#3d85b5' },
  { id: 'zaun',     name: 'Zaun/Grenze',    color: '#7a5233' },
  { id: 'sonstiges',name: 'Sonstiges',      color: '#8a7fb5' },
];
const catById = id => CATEGORIES.find(c => c.id === id) || CATEGORIES[CATEGORIES.length - 1];
const GEOM_NAMES = { polygon: 'Fläche', line: 'Linie', point: 'Punkt' };

/* ---------- kleine Helfer ---------- */
const $ = s => document.querySelector(s);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'id-' + Date.now().toString(36) + Math.random().toString(36).slice(2));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
const norm360 = a => ((a % 360) + 360) % 360;
const norm180 = a => { a = norm360(a); return a > 180 ? a - 360 : a; };
const fmtDate = ts => new Date(ts).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
const CARD = ['N', 'NO', 'O', 'SO', 'S', 'SW', 'W', 'NW'];
const cardinal = h => CARD[Math.round(norm360(h) / 45) % 8];

let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms);
}

/* ---------- IndexedDB ---------- */
const DB = (() => {
  let dbp;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('gartenkarte', 2);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
        if (!d.objectStoreNames.contains('photos')) d.createObjectStore('photos', { keyPath: 'id' });
        // Bilddateien getrennt von den Metadaten: werden einmal geschrieben und nie neu gespeichert
        if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs', { keyPath: 'id' });
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
    return dbp;
  }
  async function tx(store, mode, fn) {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const s = t.objectStore(store);
      let out;
      Promise.resolve(fn(s)).then(v => (out = v));
      t.oncomplete = () => res(out);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error);
    });
  }
  const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  return {
    get: (k) => tx('kv', 'readonly', s => req(s.get(k))),
    set: (k, v) => tx('kv', 'readwrite', s => { s.put(v, k); }),
    del: (k) => tx('kv', 'readwrite', s => { s.delete(k); }),
    allPhotos: () => tx('photos', 'readonly', s => req(s.getAll())),
    // Metadaten der Fotos eines Gartens, Bilddateien werden dazugehängt (nur im Speicher)
    photos: async (gid) => {
      await migrateBlobs();
      const metas = (await tx('photos', 'readonly', s => req(s.getAll()))).filter(p => p.gardenId === gid);
      const blobs = new Map((await tx('blobs', 'readonly', s => req(s.getAll()))).map(b => [b.id, b]));
      for (const p of metas) { const b = blobs.get(p.id); p.blob = b?.blob || null; p.thumb = b?.thumb || null; }
      return metas;
    },
    // Nur Metadaten speichern; blob/thumb werden nie mitgeschrieben
    putPhoto: async (p) => { const { blob, thumb, ...meta } = p; await tx('photos', 'readwrite', s => { s.put(meta); }); localChanged(); },
    putBlob: (id, blob, thumb) => tx('blobs', 'readwrite', s => { s.put({ id, blob, thumb }); }),
    delPhoto: async (id) => { await tx('photos', 'readwrite', s => { s.delete(id); }); await tx('blobs', 'readwrite', s => { s.delete(id); }); localChanged(); },
    rawPhotos: () => tx('photos', 'readonly', s => req(s.getAll())),
    rawPutPhoto: (p) => tx('photos', 'readwrite', s => { s.put(p); }),
    clearPhotos: () => tx('photos', 'readwrite', s => { s.clear(); }),
  };
})();

/* Umzug aus Version < 2.1: Bilder lagen im Foto-Datensatz und wurden bei jeder Änderung neu geschrieben.
   Auf manchen Android-Geräten gingen sie dabei verloren. Jetzt: Kopie in den eigenen Speicher 'blobs'. */
let blobMigration = null;
function migrateBlobs() {
  if (!blobMigration) blobMigration = (async () => {
    const all = await DB.rawPhotos();
    for (const rec of all) {
      if (!('blob' in rec) && !('thumb' in rec)) continue;
      const copy = async b => { if (!b) return null; try { const buf = await b.arrayBuffer(); return buf.byteLength ? new Blob([buf], { type: b.type || 'image/jpeg' }) : null; } catch (e) { return null; } };
      const blob = await copy(rec.blob), thumb = await copy(rec.thumb);
      if (blob || thumb) await DB.putBlob(rec.id, blob || thumb, thumb || (blob ? await makeThumb(blob).catch(() => null) : null));
      const { blob: _b, thumb: _t, ...meta } = rec;
      if (!blob) meta.blobLost = !thumb ? 'ganz' : 'nur Vorschau';
      await DB.rawPutPhoto(meta);
    }
  })();
  return blobMigration;
}
/* Prüft, ob die Bilddateien lesbar sind (liest nur die ersten Bytes) */
async function blobReadable(b) { if (!b) return false; try { await b.slice(0, 64).arrayBuffer(); return true; } catch (e) { return false; } }
const MISSING_IMG = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 90"><rect width="120" height="90" fill="#cfd8cc"/><path d="M40 60l14-18 10 12 8-9 14 15z" fill="#93a394"/><circle cx="80" cy="32" r="7" fill="#93a394"/><path d="M20 80 100 10" stroke="#b23b32" stroke-width="4"/></svg>');
function photoSrc(p, full) { const b = full ? (p.blob || p.thumb) : (p.thumb || p.blob); return b ? objUrl(b) : MISSING_IMG; }

/* ---------- Zustand ---------- */
const state = {
  garden: null,      // { id, name, origin, features:[], tasks:[], created, updated }
  photos: [],        // Metadaten inkl. Blob
  fix: null,         // letzte GPS-Position
  fixes: [],         // Verlauf der letzten Sekunden
  orient: null,      // letzte Orientierung
  headSamples: [],
};

function newGarden() {
  const now = Date.now();
  return { id: uid(), name: 'Mein Garten', origin: null, features: [], tasks: [], created: now, updated: now, mapView: null, baseLayer: 'nrw' };
}
let saveTimer, savePending = null;
/* Meldet lokale Änderungen an den Sync (falls eingerichtet) */
function localChanged() { if (typeof window.onLocalChange === 'function') window.onLocalChange(); }
function saveGarden() {
  state.garden.updated = Date.now();
  clearTimeout(saveTimer);
  const g = state.garden;
  savePending = g;
  saveTimer = setTimeout(() => { savePending = null; writeGarden(g).then(localChanged).catch(e => toast('Speichern fehlgeschlagen: ' + e.message)); }, 150);
}
async function flushSave() { if (savePending) { clearTimeout(saveTimer); const g = savePending; savePending = null; await writeGarden(g); } }
async function writeGarden(g) {
  await DB.set('g:' + g.id, g);
  const idx = (await DB.get('gardens')) || [];
  const e = idx.find(x => x.id === g.id);
  if (!e) idx.push({ id: g.id, name: g.name, cloud: !!g.cloud });
  else if (e.name !== g.name || e.cloud !== !!g.cloud) { e.name = g.name; e.cloud = !!g.cloud; }
  else return;
  await DB.set('gardens', idx);
}
async function gardenIndex() { return (await DB.get('gardens')) || []; }
/* Mehrere Gärten: Garten laden und anzeigen */
async function loadGarden(id) {
  const g = await DB.get('g:' + id);
  if (!g) return false;
  g.tasks = g.tasks || []; g.features = g.features || [];
  state.garden = g;
  state.photos = await DB.photos(id);
  await DB.set('current', id);
  return true;
}
async function switchGarden(id) {
  await flushSave();
  if (!(await loadGarden(id))) return toast('Garten nicht gefunden.');
  renderAll(true);
  window.dispatchEvent(new Event('gk-garden-changed'));
}
async function createGarden(name, opts = {}) {
  await flushSave();
  const g = { ...newGarden(), name: name || 'Neuer Garten', ...opts };
  await writeGarden(g);
  return g;
}
async function removeGardenLocal(id) {
  for (const p of await DB.photos(id)) await DB.delPhoto(p.id);
  await DB.del('g:' + id); await DB.del('sync:' + id);
  await DB.set('gardens', (await gardenIndex()).filter(x => x.id !== id));
}
function renderAll(fit) {
  $('#gardenName').textContent = state.garden.name;
  setBase(state.garden.baseLayer || 'nrw');
  renderFeatures(); renderPhotos();
  if (typeof renderProposals === 'function') renderProposals();
  if (state.garden.mapView) map.setView(state.garden.mapView.center, state.garden.mapView.zoom);
  else if (fit) { const b = L.featureGroup([...featureLayer.getLayers(), ...photoLayer.getLayers()]).getBounds(); if (b.isValid()) map.fitBounds(b, { padding: [40, 40], maxZoom: 21 }); }
}

/* ---------- Karte ---------- */
const map = L.map('map', { zoomControl: false, maxZoom: 22, attributionControl: true }).setView(DEFAULT_CENTER, 17);
L.control.zoom({ position: 'bottomleft' }).addTo(map);
L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(map);

const BASE_LAYERS = {
  nrw: {
    name: 'Luftbild NRW (10 cm)',
    desc: 'Digitale Orthophotos von Geobasis NRW. Sehr scharf, ideal zum Einzeichnen.',
    make: () => L.tileLayer.wms('https://www.wms.nrw.de/geobasis/wms_nw_dop', {
      layers: 'nw_dop_rgb', format: 'image/jpeg', version: '1.3.0', maxZoom: 22, tileSize: 512, zoomOffset: 0,
      attribution: '© Geobasis NRW (dl-de/zero-2-0)'
    }),
  },
  osm: {
    name: 'OpenStreetMap',
    desc: 'Straßenkarte mit Hausumrissen.',
    make: () => L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxNativeZoom: 19, maxZoom: 22, attribution: '© OpenStreetMap-Mitwirkende'
    }),
  },
  esri: {
    name: 'Satellit (Esri)',
    desc: 'Weltweites Luftbild, weniger scharf als NRW.',
    make: () => L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
      maxNativeZoom: 19, maxZoom: 22, attribution: 'Bilder © Esri, Maxar, Earthstar Geographics'
    }),
  },
};
const OVERLAYS = {
  alkis: {
    name: 'Flurstücksgrenzen NRW',
    desc: 'Grundstücksgrenzen und Gebäude aus dem Liegenschaftskataster.',
    make: () => L.tileLayer.wms('https://www.wms.nrw.de/geobasis/wms_nw_alkis', {
      layers: 'adv_alkis_flurstuecke,adv_alkis_gebaeude', format: 'image/png', transparent: true, version: '1.3.0',
      maxZoom: 22, tileSize: 512, attribution: '© Geobasis NRW'
    }),
  },
};
let baseLayer, activeOverlays = {};
function setBase(id) {
  if (baseLayer) map.removeLayer(baseLayer);
  baseLayer = (BASE_LAYERS[id] || BASE_LAYERS.osm).make().addTo(map);
  baseLayer.bringToBack();
  if (state.garden) { state.garden.baseLayer = id; saveGarden(); }
}
function toggleOverlay(id, on) {
  if (on && !activeOverlays[id]) activeOverlays[id] = OVERLAYS[id].make().addTo(map);
  if (!on && activeOverlays[id]) { map.removeLayer(activeOverlays[id]); delete activeOverlays[id]; }
}

const featureLayer = L.featureGroup().addTo(map);
const photoLayer = L.featureGroup().addTo(map);
const editLayer = L.layerGroup().addTo(map);
const layerById = new Map();

function styleFor(f) {
  const c = catById(f.category).color;
  if (f.type === 'line') return { color: c, weight: 5, opacity: .95 };
  return { color: c, weight: 2.5, fillColor: c, fillOpacity: .32 };
}
function renderFeatures() {
  featureLayer.clearLayers(); layerById.clear();
  for (const f of state.garden.features) {
    let l;
    if (f.type === 'polygon') l = L.polygon(f.coords, styleFor(f));
    else if (f.type === 'line') l = L.polyline(f.coords, styleFor(f));
    else l = L.circleMarker(f.coords[0], { radius: 9, color: '#fff', weight: 2.5, fillColor: catById(f.category).color, fillOpacity: 1 });
    if (f.name) l.bindTooltip(esc(f.name), { permanent: true, direction: 'center', className: 'feature-label' });
    l.on('click', (e) => { L.DomEvent.stopPropagation(e); if (drawing) map.fire('click', { latlng: e.latlng }); else openFeature(f.id); });
    l.addTo(featureLayer); layerById.set(f.id, l);
  }
}

/* Foto-Marker mit Blickkegel */
function conePoints(lat, lon, heading, lenM = 6, halfFov = 32) {
  const pts = [[lat, lon]];
  for (let a = -halfFov; a <= halfFov; a += 8) {
    const h = rad(heading + a);
    pts.push(offsetLatLon(lat, lon, Math.sin(h) * lenM, Math.cos(h) * lenM));
  }
  return pts;
}
function offsetLatLon(lat, lon, eM, nM) {
  return [lat + deg(nM / 6378137), lon + deg(eM / (6378137 * Math.cos(rad(lat))))];
}
function photoPos(p) { return p.position || (p.gps ? { lat: p.gps.lat, lon: p.gps.lon } : null); }
function renderPhotos() {
  photoLayer.clearLayers();
  for (const p of state.photos) {
    const pos = photoPos(p); if (!pos) continue;
    const h = p.orientation?.heading_true;
    if (h != null) {
      L.polygon(conePoints(pos.lat, pos.lon, h), { color: '#e08452', weight: 1, fillColor: '#e08452', fillOpacity: .22, interactive: false }).addTo(photoLayer);
    }
    const icon = L.divIcon({ className: '', html: `<div class="photo-pin ${p.position?.source === 'manuell' ? 'manual' : ''}"></div>`, iconSize: [16, 16], iconAnchor: [8, 8] });
    L.marker([pos.lat, pos.lon], { icon, zIndexOffset: 500 }).on('click', (e) => { L.DomEvent.stopPropagation(e); if (drawing) map.fire('click', { latlng: e.latlng }); else openPhoto(p.id); }).addTo(photoLayer);
  }
}

/* ---------- GPS ---------- */
let meMarker, meCircle, geoWatch;
function startGps() {
  if (!('geolocation' in navigator)) { setChip('#gpsChip', 'kein GPS', 'bad'); return; }
  if (geoWatch != null) return;
  geoWatch = navigator.geolocation.watchPosition(onFix, (err) => {
    setChip('#gpsChip', err.code === 1 ? 'GPS gesperrt' : 'GPS Fehler', 'bad');
    if (err.code === 1) toast('Standortzugriff wurde verweigert. In den Browser-Einstellungen für diese Seite erlauben.');
  }, { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
}
function onFix(pos) {
  const c = pos.coords;
  const fix = { lat: c.latitude, lon: c.longitude, accuracy: c.accuracy, altitude: c.altitude, altitudeAccuracy: c.altitudeAccuracy, gpsHeading: c.heading, speed: c.speed, timestamp: pos.timestamp };
  state.fix = fix;
  state.fixes.push(fix);
  const cutoff = Date.now() - 20000;
  state.fixes = state.fixes.filter(f => f.timestamp >= cutoff);
  const cls = fix.accuracy <= 5 ? 'ok' : fix.accuracy <= 12 ? 'warn' : 'bad';
  setChip('#gpsChip', `± ${Math.round(fix.accuracy)} m`, cls);
  const ll = [fix.lat, fix.lon];
  if (!meMarker) {
    meCircle = L.circle(ll, { radius: fix.accuracy, color: '#2a7de1', weight: 1, fillOpacity: .08, interactive: false }).addTo(map);
    meMarker = L.marker(ll, { icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [16, 16], iconAnchor: [8, 8] }), interactive: false, zIndexOffset: 1000 }).addTo(map);
  } else { meMarker.setLatLng(ll); meCircle.setLatLng(ll).setRadius(fix.accuracy); }
  if (pendingCenter) { pendingCenter = false; map.setView(ll, Math.max(map.getZoom(), 19)); }
  updateCamReadout();
}
let pendingCenter = false;
/* Beste Position der letzten Sekunden: genauigkeitsgewichtetes Mittel (stehend aufgenommen) */
function bestFix() {
  const now = Date.now();
  const recent = state.fixes.filter(f => now - f.timestamp < 8000);
  if (!recent.length) return state.fix ? { ...state.fix, ageMs: now - state.fix.timestamp, samples: 1 } : null;
  let w = 0, lat = 0, lon = 0, best = recent[0];
  for (const f of recent) { const wi = 1 / (f.accuracy * f.accuracy); w += wi; lat += f.lat * wi; lon += f.lon * wi; if (f.accuracy < best.accuracy) best = f; }
  return { ...best, lat: lat / w, lon: lon / w, accuracy: best.accuracy, samples: recent.length, ageMs: now - best.timestamp };
}
function setChip(sel, text, cls) { const el = $(sel); el.textContent = text; el.className = 'chip ' + (cls || ''); }

/* ---------- Kompass / Lage ---------- */
let orientListening = false, orientAbsolute = false, lastOrientAt = 0;
async function startOrientation(fromGesture = false) {
  if (!orientListening) {
    orientListening = true;
    if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', e => onOrient(e, true));
    window.addEventListener('deviceorientation', e => {
      // Fallback, falls kein absolutes Ereignis kommt (z. B. iOS mit webkitCompassHeading)
      if (Date.now() - lastAbsAt < 1000) return;
      onOrient(e, e.absolute === true || e.webkitCompassHeading != null);
    });
  }
  if (lastOrientAt) return true;
  if (fromGesture && typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
    try {
      const r = await DeviceOrientationEvent.requestPermission(); // iOS: braucht Nutzergeste
      if (r !== 'granted') { setChip('#compassChip', 'Kompass gesperrt', 'bad'); return false; }
    } catch (e) { /* manche Browser kennen das nicht wirklich */ }
  }
  setTimeout(() => { if (!lastOrientAt) setChip('#compassChip', 'kein Kompass', 'bad'); }, 4000);
  return true;
}
let lastAbsAt = 0;
function screenAngle() {
  const a = (screen.orientation && typeof screen.orientation.angle === 'number') ? screen.orientation.angle : (window.orientation || 0);
  return a || 0;
}
/* Blickrichtung der Rückkamera aus alpha/beta/gamma (W3C, Z-X'-Y''), Ergebnis in Grad */
function cameraPose(alpha, beta, gamma) {
  const a = rad(alpha || 0), b = rad(beta || 0), g = rad(gamma || 0);
  const cA = Math.cos(a), sA = Math.sin(a), cB = Math.cos(b), sB = Math.sin(b), cG = Math.cos(g), sG = Math.sin(g);
  // Rückkamera schaut entlang -Z des Geräts; Erdrahmen: x=Ost, y=Nord, z=oben
  const E = -(cG * sA * sB + cA * sG);
  const N = -(sA * sG - cA * cG * sB);
  const U = -(cB * cG);
  const horiz = Math.hypot(E, N);
  let heading;
  if (horiz < 0.15) heading = norm360(360 - alpha - screenAngle()); // Kamera fast senkrecht: Geräteoberkante nehmen
  else heading = norm360(deg(Math.atan2(E, N)));
  const pitch = deg(Math.asin(Math.max(-1, Math.min(1, U))));
  // Rollwinkel des Bildes (0 = Horizont waagerecht, + = Gerät im Uhrzeigersinn gedreht)
  const xUp = -cB * sG, yUp = sB;
  const roll = norm180(-deg(Math.atan2(xUp, yUp)) + screenAngle());
  return { heading, pitch, roll };
}
function onOrient(e, absolute) {
  if (e.alpha == null && e.webkitCompassHeading == null) return;
  lastOrientAt = Date.now();
  if (e.type === 'deviceorientationabsolute') lastAbsAt = lastOrientAt;
  orientAbsolute = absolute;
  let pose, source;
  if (e.webkitCompassHeading != null) {
    // iOS: webkitCompassHeading ist bereits magnetischer Kurs (für die Kamerarichtung bei aufrechtem Gerät)
    const p = cameraPose(e.alpha, e.beta, e.gamma);
    pose = { heading: norm360(e.webkitCompassHeading), pitch: p.pitch, roll: p.roll };
    source = 'ios-webkitCompassHeading';
  } else {
    pose = cameraPose(e.alpha, e.beta, e.gamma);
    source = absolute ? 'deviceorientationabsolute' : 'deviceorientation-relativ';
  }
  // Glättung über ~0,6 s (Kreismittel)
  const now = performance.now();
  state.headSamples.push({ t: now, s: Math.sin(rad(pose.heading)), c: Math.cos(rad(pose.heading)) });
  state.headSamples = state.headSamples.filter(x => now - x.t < 600);
  let s = 0, c = 0; for (const x of state.headSamples) { s += x.s; c += x.c; }
  const smooth = norm360(deg(Math.atan2(s, c)));
  const spread = 1 - Math.hypot(s, c) / state.headSamples.length; // 0 = ruhig
  state.orient = {
    heading_magnetic: smooth, heading_true: norm360(smooth + DECLINATION_DEG), heading_raw: pose.heading,
    pitch: pose.pitch, roll: pose.roll, alpha: e.alpha, beta: e.beta, gamma: e.gamma,
    absolute, source, compassAccuracy: e.webkitCompassAccuracy ?? null, screenAngle: screenAngle(), unsteadiness: spread,
    timestamp: Date.now(),
  };
  setChip('#compassChip', absolute ? `${Math.round(state.orient.heading_true)}° ${cardinal(state.orient.heading_true)}` : 'Kompass relativ', absolute ? 'ok' : 'warn');
  if (camOpen) scheduleCamUi();
}

/* ---------- Zeichnen ---------- */
let drawing = null; // { type, pts:[], tmp, editId }
function startDraw(type, editFeature) {
  closeSheet();
  drawing = { type, pts: editFeature ? editFeature.coords.map(p => [...p]) : [], editId: editFeature?.id || null, category: editFeature?.category };
  $('#drawBar').hidden = false; $('#bottomBar').style.visibility = 'hidden';
  map.getContainer().style.cursor = 'crosshair';
  if (editFeature) { const l = layerById.get(editFeature.id); if (l) featureLayer.removeLayer(l); }
  updateDraw();
}
function updateDraw() {
  editLayer.clearLayers();
  const d = drawing; if (!d) return;
  const color = d.category ? catById(d.category).color : '#e08452';
  if (d.type === 'polygon' && d.pts.length >= 3) L.polygon(d.pts, { color, weight: 2, fillOpacity: .25, dashArray: '6 4', interactive: false }).addTo(editLayer);
  else if (d.pts.length >= 2) L.polyline(d.pts, { color, weight: 3, dashArray: '6 4', interactive: false }).addTo(editLayer);
  d.pts.forEach((p, i) => {
    const m = L.marker(p, { draggable: true, icon: L.divIcon({ className: '', html: '<div class="vtx"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }) });
    m.on('drag', ev => { const ll = ev.target.getLatLng(); d.pts[i] = [ll.lat, ll.lng]; redrawShapeOnly(); });
    m.on('dragend', updateDraw);
    m.addTo(editLayer);
  });
  // Mittelpunkte zum Einfügen
  if (d.type !== 'point' && d.pts.length >= 2) {
    const n = d.pts.length, segs = d.type === 'polygon' && n >= 3 ? n : n - 1;
    for (let i = 0; i < segs; i++) {
      const a = d.pts[i], b = d.pts[(i + 1) % n];
      const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
      const m = L.marker(mid, { draggable: true, opacity: .85, icon: L.divIcon({ className: '', html: '<div class="vtx mid"></div>', iconSize: [12, 12], iconAnchor: [6, 6] }) });
      m.on('dragstart', () => { d.pts.splice(i + 1, 0, mid); m._insIdx = i + 1; });
      m.on('drag', ev => { const ll = ev.target.getLatLng(); d.pts[m._insIdx] = [ll.lat, ll.lng]; redrawShapeOnly(); });
      m.on('dragend', updateDraw);
      m.addTo(editLayer);
    }
  }
  const need = d.type === 'polygon' ? 3 : d.type === 'line' ? 2 : 1;
  $('#drawDone').disabled = d.pts.length < need;
  $('#drawUndo').disabled = !d.pts.length;
  const left = Math.max(0, need - d.pts.length);
  const what = d.type === 'point' ? 'Tippe auf die Stelle der Pflanze bzw. des Objekts.' : 'Tippe Eckpunkte auf die Karte. Punkte lassen sich verschieben.';
  $('#drawHint').textContent = left ? `${GEOM_NAMES[d.type]}: ${what}` : `${d.pts.length} Punkte · ${measureText(d)}`;
}
function redrawShapeOnly() {
  const d = drawing; editLayer.eachLayer(l => { if (l instanceof L.Path) editLayer.removeLayer(l); });
  const color = d.category ? catById(d.category).color : '#e08452';
  if (d.type === 'polygon' && d.pts.length >= 3) L.polygon(d.pts, { color, weight: 2, fillOpacity: .25, dashArray: '6 4', interactive: false }).addTo(editLayer);
  else if (d.pts.length >= 2) L.polyline(d.pts, { color, weight: 3, dashArray: '6 4', interactive: false }).addTo(editLayer);
}
function measureText(f) {
  const t = f.type, pts = f.pts || f.coords;
  if (t === 'polygon' && pts.length >= 3) return `${fmtNum(areaM2(pts), 1)} m²`;
  if (t === 'line' && pts.length >= 2) return `${fmtNum(lengthM(pts), 1)} m`;
  return '';
}
const fmtNum = (n, d = 0) => n.toLocaleString('de-DE', { maximumFractionDigits: d, minimumFractionDigits: d });
function toLocal(pts, lat0) { return pts.map(([la, lo]) => [rad(lo) * 6378137 * Math.cos(rad(lat0)), rad(la) * 6378137]); }
function areaM2(pts) {
  const p = toLocal(pts, pts[0][0]); let s = 0;
  for (let i = 0; i < p.length; i++) { const a = p[i], b = p[(i + 1) % p.length]; s += a[0] * b[1] - b[0] * a[1]; }
  return Math.abs(s / 2);
}
function lengthM(pts) { let s = 0; for (let i = 1; i < pts.length; i++) s += map.distance(pts[i - 1], pts[i]); return s; }

map.on('click', (e) => {
  if (!drawing) return;
  if (drawing.type === 'point') drawing.pts = [[e.latlng.lat, e.latlng.lng]];
  else drawing.pts.push([e.latlng.lat, e.latlng.lng]);
  updateDraw();
});
$('#drawUndo').onclick = () => { drawing.pts.pop(); updateDraw(); };
$('#drawGps').onclick = () => {
  const f = bestFix(); if (!f) { toast('Noch keine GPS-Position.'); return; }
  if (drawing.type === 'point') drawing.pts = [[f.lat, f.lon]]; else drawing.pts.push([f.lat, f.lon]);
  toast(`Punkt gesetzt (± ${Math.round(f.accuracy)} m)`); updateDraw();
};
$('#drawCancel').onclick = () => { endDraw(); renderFeatures(); };
$('#drawDone').onclick = () => {
  const d = drawing; endDraw();
  if (d.editId) {
    const f = state.garden.features.find(x => x.id === d.editId);
    f.coords = d.pts; f.updated = Date.now(); ensureOrigin(); saveGarden(); renderFeatures(); openFeature(f.id);
  } else {
    openFeatureForm({ type: d.type, coords: d.pts });
  }
};
function endDraw() {
  drawing = null; editLayer.clearLayers();
  $('#drawBar').hidden = true; $('#bottomBar').style.visibility = '';
  map.getContainer().style.cursor = '';
}
function ensureOrigin() {
  if (state.garden.origin) return;
  const all = state.garden.features.flatMap(f => f.coords);
  if (!all.length) return;
  const lat = all.reduce((s, p) => s + p[0], 0) / all.length, lon = all.reduce((s, p) => s + p[1], 0) / all.length;
  state.garden.origin = { lat, lon, note: 'Ursprung des lokalen Koordinatensystems (Ost/Nord in Metern)' };
}

/* ---------- Sheet ---------- */
function openSheet(html, onMount) {
  $('#sheetBody').innerHTML = html;
  $('#sheet').hidden = false; $('#sheetBackdrop').hidden = false;
  $('#sheetBody').scrollTop = 0;
  if (onMount) onMount($('#sheetBody'));
}
function closeSheet() {
  $('#sheet').hidden = true; $('#sheetBackdrop').hidden = true; $('#sheetBody').innerHTML = '';
  revokeUrls();
  if (photoDrag) { photoDrag.remove(); photoDrag = null; }
}
$('#sheetBackdrop').onclick = closeSheet;
let liveUrls = [];
function objUrl(blob) { const u = URL.createObjectURL(blob); liveUrls.push(u); return u; }
function revokeUrls() { liveUrls.forEach(u => URL.revokeObjectURL(u)); liveUrls = []; }

function catPicker(selected) {
  return `<div class="cats" id="catPicker">${CATEGORIES.map(c => `<button type="button" class="cat" data-cat="${c.id}" aria-pressed="${c.id === selected}"><i style="background:${c.color}"></i>${esc(c.name)}</button>`).join('')}</div>`;
}
function wireCatPicker(root, onPick) {
  root.querySelectorAll('#catPicker .cat').forEach(b => b.onclick = () => {
    root.querySelectorAll('#catPicker .cat').forEach(x => x.setAttribute('aria-pressed', 'false'));
    b.setAttribute('aria-pressed', 'true'); onPick(b.dataset.cat);
  });
}

/* Zeichnen: Typ wählen */
$('#navDraw').onclick = () => {
  openSheet(`
    <h2>Was möchtest du einzeichnen?</h2>
    <div class="list">
      <button class="item" data-t="polygon"><span class="sw" style="background:#6fa84b"></span><span class="tx"><b>Fläche</b><span>Rasen, Beet, Terrasse, Gebäude, Teich</span></span></button>
      <button class="item" data-t="line"><span class="sw" style="background:#7a5233"></span><span class="tx"><b>Linie</b><span>Hecke, Zaun, Weg, Beeteinfassung</span></span></button>
      <button class="item" data-t="point"><span class="sw" style="background:#c04f91;border-radius:50%"></span><span class="tx"><b>Punkt</b><span>Einzelne Pflanze, Baum, Wasserhahn, Kompost</span></span></button>
    </div>
    <p class="small muted">Tipp: Zoome weit hinein. Mit „Punkt an meiner Position“ kannst du Ecken auch ablaufen, das GPS ist aber nur auf etwa 3 bis 5 m genau. Am Luftbild einzeichnen ist meist genauer.</p>
  `, root => root.querySelectorAll('[data-t]').forEach(b => b.onclick = () => startDraw(b.dataset.t)));
};

function openFeatureForm(draft) {
  const isNew = !draft.id;
  const f = isNew ? { id: uid(), type: draft.type, coords: draft.coords, category: draft.type === 'point' ? 'pflanze' : draft.type === 'line' ? 'strauch' : 'rasen', name: '', species: '', notes: '', tasks: [], created: Date.now() } : draft;
  let cat = f.category;
  openSheet(`
    <h2>${isNew ? 'Neues Element' : 'Element bearbeiten'} <span class="muted small">${GEOM_NAMES[f.type]} ${esc(measureText(f))}</span></h2>
    <div class="field"><label for="fName">Name</label><input type="text" id="fName" value="${esc(f.name)}" placeholder="z. B. Schattenrasen Nord"></div>
    <div class="field"><label>Art</label>${catPicker(cat)}</div>
    <div class="field"><label for="fSpecies">Pflanzenart / Sorte (optional)</label><input type="text" id="fSpecies" value="${esc(f.species || '')}" placeholder="z. B. Hortensie ‘Annabelle’"></div>
    <div class="field"><label for="fNotes">Notizen</label><textarea id="fNotes" placeholder="Zustand, Standort, Pflegehinweise">${esc(f.notes)}</textarea></div>
    <div class="row end">
      <button class="btn" id="fCancel">Abbrechen</button>
      <button class="btn primary" id="fSave">Speichern</button>
    </div>
  `, root => {
    wireCatPicker(root, c => (cat = c));
    root.querySelector('#fCancel').onclick = () => { closeSheet(); if (!isNew) openFeature(f.id); };
    root.querySelector('#fSave').onclick = () => {
      f.name = root.querySelector('#fName').value.trim();
      f.species = root.querySelector('#fSpecies').value.trim();
      f.notes = root.querySelector('#fNotes').value.trim();
      f.category = cat; f.updated = Date.now();
      if (isNew) state.garden.features.push(f);
      ensureOrigin(); saveGarden(); renderFeatures(); closeSheet(); openFeature(f.id);
      toast('Gespeichert');
    };
    if (isNew) setTimeout(() => root.querySelector('#fName')?.focus(), 50);
  });
}

/* ---------- Zeitpunkt von Aufgaben ----------
   t.start = Tag (ms), ab dem die Aufgabe ansteht. Fehlt er, wird er aus dem Text geschätzt
   ("März", "Frühjahr", "nach dem Frost" …), bezogen auf das Anlegedatum. Ohne Hinweis: sofort. */
const MONTHS = ['januar', 'februar', 'märz', 'april', 'mai', 'juni', 'juli', 'august', 'september', 'oktober', 'november', 'dezember'];
// [Muster, Startmonat (0-basiert), Starttag, Monate, in denen es schon gilt]
const SEASONS = [[/frühjahr|frühling/, 2, 1, [2, 3, 4]], [/eisheilige|nach dem (letzten )?frost|frostfrei/, 4, 15, [4, 5, 6, 7, 8]], [/sommer/, 5, 1, [5, 6, 7]], [/herbst/, 8, 1, [8, 9, 10]], [/winter/, 11, 1, [11, 0, 1]]];
const dayStart = ts => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };
function parseTaskStart(text, ref) {
  const tx = String(text || '').toLowerCase();
  if (/(^|[^a-zäöü])(jetzt|sofort|umgehend|heute|diese woche|zeitnah)([^a-zäöü]|$)/.test(tx)) return null;
  let m = null, d = 1;
  const mm = tx.match(/(januar|februar|märz|maerz|april|mai|juni|juli|august|september|oktober|november|dezember)/);
  if (mm) { m = MONTHS.indexOf(mm[1].replace('maerz', 'märz')); const pre = tx.slice(0, mm.index); if (/ende\s*$/.test(pre)) d = 20; else if (/mitte\s*$/.test(pre)) d = 10; }
  const r = new Date(ref || Date.now());
  if (m == null) for (const [re, sm, sd, active] of SEASONS) if (re.test(tx)) { if (active.includes(r.getMonth())) return null; m = sm; d = sd; break; }
  if (m == null) return null;
  // im laufenden Monat gilt sie schon als fällig, sonst nächstes Vorkommen
  if (m === r.getMonth()) return null;
  let y = r.getFullYear(); if (m < r.getMonth()) y++;
  return new Date(y, m, d).getTime();
}
const taskStart = t => (t.start !== undefined ? t.start : parseTaskStart(t.text, t.created));
const isTaskNow = (t, now = Date.now()) => !t.done && !(taskStart(t) > dayStart(now) + 86399999);
const fmtStart = ts => { const d = new Date(ts), y = d.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined; return d.getDate() === 1 ? d.toLocaleDateString('de-DE', { month: 'long', year: y }) : d.toLocaleDateString('de-DE', { day: 'numeric', month: 'short', year: y }); };
const isoDay = ts => { const d = new Date(ts); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
function taskWhenBadge(t) {
  if (t.done) return '';
  const st = taskStart(t);
  return st && st > Date.now() ? ` <span class="badge later" title="Steht ab ${esc(new Date(st).toLocaleDateString('de-DE'))} an">ab ${esc(fmtStart(st))}</span>` : '';
}

function taskListHtml(tasks) {
  return `<div class="tasks">${tasks.map(t => `
    <div class="task ${t.done ? 'done' : ''}" data-id="${t.id}">
      <input type="checkbox" id="t-${t.id}" ${t.done ? 'checked' : ''} aria-label="Erledigt">
      <span>${esc(t.text)}${taskWhenBadge(t)}${t.due ? ` <span class="badge">${esc(new Date(t.due).toLocaleDateString('de-DE'))}</span>` : ''}</span>
      ${t.done ? '' : `<input type="date" class="tstart" data-start="${t.id}" value="${taskStart(t) ? isoDay(taskStart(t)) : ''}" title="Ab wann? Leer = sofort" aria-label="Ab wann">`}
      <button data-del="${t.id}" aria-label="Aufgabe löschen">✕</button>
    </div>`).join('') || '<p class="small muted">Noch keine Aufgaben.</p>'}</div>
    <div class="row"><input type="text" id="newTask" placeholder="Neue Aufgabe, z. B. Vertikutieren im April" style="flex:1 1 100%;min-width:0"><span class="small muted">ab</span><input type="date" id="newTaskStart" class="tstart" title="Ab wann? Leer = sofort oder aus dem Text" aria-label="Ab wann"><button class="btn small" id="addTask">Hinzufügen</button></div>`;
}
function wireTasks(root, tasks, rerender) {
  root.querySelectorAll('.task input[type=checkbox]').forEach(cb => cb.onchange = () => {
    const t = tasks.find(x => x.id === cb.closest('.task').dataset.id); t.done = cb.checked; t.doneAt = cb.checked ? Date.now() : null; saveGarden(); rerender();
  });
  root.querySelectorAll('[data-del]').forEach(b => b.onclick = () => { const i = tasks.findIndex(x => x.id === b.dataset.del); tasks.splice(i, 1); saveGarden(); rerender(); });
  root.querySelectorAll('[data-start]').forEach(inp => inp.onchange = () => {
    const t = tasks.find(x => x.id === inp.dataset.start); if (!t) return;
    t.start = inp.value ? new Date(inp.value + 'T00:00').getTime() : null; saveGarden(); rerender();
  });
  const add = () => {
    const v = root.querySelector('#newTask').value.trim(); if (!v) return;
    const sv = root.querySelector('#newTaskStart')?.value;
    const t = { id: uid(), text: v, done: false, created: Date.now() };
    t.start = sv ? new Date(sv + 'T00:00').getTime() : parseTaskStart(v);
    tasks.push(t); saveGarden(); rerender();
    if (t.start) toast(`Steht ab ${new Date(t.start).toLocaleDateString('de-DE')} an.`);
  };
  root.querySelector('#addTask').onclick = add;
  root.querySelector('#newTask').onkeydown = e => { if (e.key === 'Enter') add(); };
}

function openFeature(id, confirmDelete = false) {
  const f = state.garden.features.find(x => x.id === id); if (!f) return;
  const c = catById(f.category);
  const photos = state.photos.filter(p => p.featureId === f.id);
  openSheet(`
    <div class="row between"><h2>${esc(f.name || c.name)}</h2><span class="badge"><i style="display:inline-block;width:10px;height:10px;border-radius:3px;background:${c.color};margin-right:5px"></i>${esc(c.name)}</span></div>
    <p class="small muted">${GEOM_NAMES[f.type]} ${esc(measureText(f))}${f.species ? ' · ' + esc(f.species) : ''}</p>
    ${f.notes ? `<p style="white-space:pre-wrap">${esc(f.notes)}</p>` : ''}
    <h3>Aufgaben</h3>
    <div id="taskBox">${taskListHtml(f.tasks)}</div>
    <h3>Fotos (${photos.length})</h3>
    <div class="thumbs">${photos.map(p => `<img data-pid="${p.id}" alt="Foto vom ${esc(fmtDate(p.created))}" src="${photoSrc(p)}">`).join('')}</div>
    ${photos.length ? '' : '<p class="small muted">Fotos, die du innerhalb dieser Fläche aufnimmst, werden automatisch zugeordnet.</p>'}
    ${confirmDelete ? `<div class="confirm"><b>„${esc(f.name || c.name)}“ wirklich löschen?</b><span class="small muted">Fotos bleiben erhalten, nur die Zuordnung entfällt.</span><div class="row end"><button class="btn" id="delNo">Behalten</button><button class="btn danger" id="delYes">Löschen</button></div></div>` : ''}
    <div class="row">
      <button class="btn" id="fEdit">Daten bearbeiten</button>
      <button class="btn" id="fShape">Form ändern</button>
      <button class="btn danger" id="fDel">Löschen</button>
    </div>
  `, root => {
    const rerenderTasks = () => { root.querySelector('#taskBox').innerHTML = taskListHtml(f.tasks); wireTasks(root, f.tasks, rerenderTasks); };
    wireTasks(root, f.tasks, rerenderTasks);
    root.querySelectorAll('[data-pid]').forEach(img => img.onclick = () => openPhoto(img.dataset.pid));
    root.querySelector('#fEdit').onclick = () => openFeatureForm(f);
    root.querySelector('#fShape').onclick = () => startDraw(f.type, f);
    root.querySelector('#fDel').onclick = () => openFeature(id, true);
    if (confirmDelete) {
      root.querySelector('#delNo').onclick = () => openFeature(id);
      root.querySelector('#delYes').onclick = async () => {
        state.garden.features = state.garden.features.filter(x => x.id !== id);
        for (const p of state.photos.filter(p => p.featureId === id)) { p.featureId = null; await DB.putPhoto(p); }
        saveGarden(); renderFeatures(); closeSheet(); toast('Gelöscht');
      };
      root.querySelector('.confirm').scrollIntoView({ block: 'nearest' });
    }
  });
  const l = layerById.get(id);
  if (l) { const b = l.getBounds ? l.getBounds() : L.latLngBounds([l.getLatLng()]); map.panTo(b.getCenter()); }
}

/* ---------- Liste ---------- */
let listTab = 'features', taskFilter = 'jetzt';
$('#navList').onclick = () => openList();
function openList(tab = listTab) {
  listTab = tab;
  const g = state.garden;
  const allOpen = [
    ...g.tasks.filter(t => !t.done).map(t => ({ t, f: null })),
    ...g.features.flatMap(f => f.tasks.filter(t => !t.done).map(t => ({ t, f }))),
  ];
  const nowTasks = allOpen.filter(({ t }) => isTaskNow(t));
  const laterTasks = allOpen.filter(({ t }) => !isTaskNow(t)).sort((a, b) => taskStart(a.t) - taskStart(b.t));
  const openTasks = taskFilter === 'jetzt' ? nowTasks : [...nowTasks, ...laterTasks];
  let body = '';
  if (tab === 'features') {
    body = g.features.length ? `<div class="list">${g.features.slice().sort((a, b) => (a.category + a.name).localeCompare(b.category + b.name)).map(f => {
      const c = catById(f.category), open = f.tasks.filter(t => isTaskNow(t)).length;
      return `<button class="item" data-fid="${f.id}"><span class="sw" style="background:${c.color}"></span><span class="tx"><b>${esc(f.name || c.name)}</b><span>${esc(c.name)} · ${GEOM_NAMES[f.type]} ${esc(measureText(f))}</span></span>${open ? `<span class="badge open">${open} jetzt</span>` : ''}</button>`;
    }).join('')}</div>` : '<p class="muted">Noch nichts eingezeichnet. Tippe unten auf „Zeichnen“, um mit dem Rasen oder einem Beet anzufangen.</p>';
  } else if (tab === 'tasks') {
    body = `<div class="row between"><h3>${taskFilter === 'jetzt' ? `Jetzt dran (${nowTasks.length})` : `Alle offenen (${allOpen.length})`}</h3>
      <div class="seg" role="group" aria-label="Aufgaben filtern"><button class="segbtn" data-tf="jetzt" aria-pressed="${taskFilter === 'jetzt'}">Jetzt</button><button class="segbtn" data-tf="alle" aria-pressed="${taskFilter === 'alle'}">Alle</button></div></div>
      <div class="list">${openTasks.map(({ t, f }) => `
      <div class="item"><input type="checkbox" data-done="${t.id}" data-f="${f ? f.id : ''}" aria-label="Erledigt" style="width:20px;height:20px;accent-color:var(--ok)"><span class="tx"><b style="white-space:normal">${esc(t.text)}${taskWhenBadge(t)}</b><span>${f ? esc(f.name || catById(f.category).name) : 'Ganzer Garten'}</span></span>${f ? `<button class="btn small" data-fid="${f.id}">Öffnen</button>` : ''}</div>`).join('') || `<p class="small muted">${allOpen.length ? 'Gerade steht nichts an.' : 'Alles erledigt.'}</p>`}</div>
      ${taskFilter === 'jetzt' && laterTasks.length ? `<p class="small muted">${laterTasks.length} ${laterTasks.length === 1 ? 'Aufgabe steht' : 'Aufgaben stehen'} später an, als nächste ab ${esc(fmtStart(taskStart(laterTasks[0].t)))}. <button class="linkbtn" data-tf="alle">Alle zeigen</button></p>` : ''}
      <h3>Aufgaben für den ganzen Garten</h3><div id="gTaskBox">${taskListHtml(g.tasks)}</div>`;
  } else {
    body = state.photos.length ? `<div class="list">${state.photos.slice().sort((a, b) => b.created - a.created).map(p => {
      const f = g.features.find(x => x.id === p.featureId);
      const h = p.orientation?.heading_true;
      return `<button class="item" data-pid="${p.id}"><img alt="" src="${photoSrc(p)}"><span class="tx"><b>${esc(fmtDate(p.created))}${p.blob ? '' : ' · Bild fehlt'}${p.positionCheck ? ' · Position prüfen' : ''}</b><span>${h != null ? Math.round(h) + '° ' + cardinal(h) : 'Richtung fehlt'} · ${p.gps ? '± ' + Math.round(p.gps.accuracy) + ' m' : 'ohne GPS'}${f ? ' · ' + esc(f.name || catById(f.category).name) : ''}</span></span></button>`;
    }).join('')}</div>` : '<p class="muted">Noch keine Fotos. Tippe unten auf „Foto“.</p>';
  }
  openSheet(`
    <div class="field"><label for="gName">Name des Gartens</label><input type="text" id="gName" value="${esc(g.name)}"></div>
    <div class="tabs" role="tablist">
      <button class="tab" role="tab" data-tab="features" aria-selected="${tab === 'features'}">Elemente ${g.features.length}</button>
      <button class="tab" role="tab" data-tab="tasks" aria-selected="${tab === 'tasks'}">Aufgaben ${nowTasks.length}</button>
      <button class="tab" role="tab" data-tab="photos" aria-selected="${tab === 'photos'}">Fotos ${state.photos.length}</button>
    </div>
    ${body}
  `, root => {
    const gn = root.querySelector('#gName');
    gn.onchange = () => { g.name = gn.value.trim() || 'Mein Garten'; $('#gardenName').textContent = g.name; saveGarden(); };
    root.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => openList(b.dataset.tab));
    root.querySelectorAll('[data-tf]').forEach(b => b.onclick = () => { taskFilter = b.dataset.tf; openList('tasks'); });
    root.querySelectorAll('[data-fid]').forEach(b => b.onclick = () => openFeature(b.dataset.fid));
    root.querySelectorAll('[data-pid]').forEach(b => b.onclick = () => openPhoto(b.dataset.pid));
    root.querySelectorAll('[data-done]').forEach(cb => cb.onchange = () => {
      const list = cb.dataset.f ? g.features.find(x => x.id === cb.dataset.f).tasks : g.tasks;
      const t = list.find(x => x.id === cb.dataset.done); t.done = true; t.doneAt = Date.now(); saveGarden(); setTimeout(() => openList('tasks'), 250);
    });
    if (tab === 'tasks') {
      const rr = () => openList('tasks');
      wireTasks(root.querySelector('#gTaskBox').parentElement, g.tasks, rr);
    }
  });
}

/* ---------- Kamera ---------- */
/* Ab dieser Ungenauigkeit (Meter) wird beim Foto gewarnt und Setzen von Hand angeboten */
const GPS_WARN_M = 10;
let camOpen = false, camStream = null, imageCapture = null, shotsThisSession = 0;
$('#navCamera').onclick = openCamera;
async function openCamera() {
  closeSheet();
  startGps();
  await startOrientation(true);
  if (!navigator.mediaDevices?.getUserMedia) { $('#fileCapture').click(); return; }
  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 4032 }, height: { ideal: 3024 } },
    });
  } catch (e) {
    toast('Kamera nicht verfügbar (' + e.name + '). Es öffnet sich die normale Kamera-App.');
    $('#fileCapture').click(); return;
  }
  const v = $('#camVideo'); v.srcObject = camStream; await v.play().catch(() => {});
  const track = camStream.getVideoTracks()[0];
  imageCapture = ('ImageCapture' in window) ? new ImageCapture(track) : null;
  camOpen = true; $('#camera').hidden = false; shotsThisSession = 0; $('#camLast').innerHTML = ''; $('#camLast').style.backgroundImage = '';
  buildTape(); updateCamReadout();
  try { await navigator.wakeLock?.request('screen'); } catch (e) { /* egal */ }
}
function closeCamera() {
  camOpen = false; $('#camera').hidden = true; $('#camAsk').hidden = true;
  camStream?.getTracks().forEach(t => t.stop()); camStream = null; imageCapture = null;
  renderPhotos();
}
$('#camClose').onclick = closeCamera;
$('#camLast').onclick = () => { const last = state.photos[state.photos.length - 1]; if (last) { closeCamera(); openPhoto(last.id); } };
function buildTape() {
  const inner = $('#tapeInner'); let h = '';
  for (let r = -1; r <= 1; r++) for (let d = 0; d < 360; d += 15) {
    const lbl = d % 45 === 0 ? CARD[d / 45] : d; h += `<span class="${d % 45 === 0 ? 'card' : ''}">${lbl}</span>`;
  }
  inner.innerHTML = h;
}
let camRaf = 0;
function scheduleCamUi() { if (!camRaf) camRaf = requestAnimationFrame(() => { camRaf = 0; updateCamReadout(); }); }
function updateCamReadout() {
  if (!camOpen) return;
  const o = state.orient, f = state.fix;
  const warn = [];
  if (o) {
    const h = o.heading_true;
    // 15° = 30px; Band beginnt bei -360°
    $('#tapeInner').style.transform = `translateX(${-(h + 360) * 2 - 15}px)`;
    $('#camHeading').textContent = `${Math.round(h)}° ${cardinal(h)}`;
    $('#camPitch').textContent = `Neigung ${o.pitch >= 0 ? '+' : ''}${Math.round(o.pitch)}°`;
    $('.hline').style.transform = `rotate(${-o.roll}deg)`;
    if (!o.absolute) warn.push('Kompass liefert keine Nordrichtung. Blickrichtung wird nur relativ gespeichert.');
    if (o.unsteadiness > 0.02) warn.push('Handy ruhig halten.');
  } else warn.push('Warte auf Kompass …');
  if (f) $('#camGps').textContent = `± ${Math.round(f.accuracy)} m`;
  else warn.push('Warte auf GPS …');
  if (f && f.accuracy > GPS_WARN_M) warn.push(`GPS ungenau (± ${Math.round(f.accuracy)} m). Kurz warten oder danach die Position von Hand setzen.`);
  $('#camWarn').hidden = !warn.length; $('#camWarn').textContent = warn.join(' ');
}
$('#camShoot').onclick = async () => {
  const btn = $('#camShoot'); btn.disabled = true;
  // Sensorwerte im Moment des Auslösens festhalten
  const snapOrient = state.orient ? { ...state.orient } : null;
  const snapFix = bestFix();
  const fl = $('#camFlash'); fl.classList.add('on'); setTimeout(() => fl.classList.remove('on'), 60);
  try {
    let blob = null, method = 'canvas';
    const track = camStream.getVideoTracks()[0];
    const settings = track.getSettings ? track.getSettings() : {};
    if (imageCapture && localStorage.getItem('gk-hq') !== '0') {
      try { blob = await imageCapture.takePhoto(); method = 'ImageCapture.takePhoto'; } catch (e) { blob = null; }
    }
    if (!blob) {
      const v = $('#camVideo'), c = $('#camCanvas');
      c.width = v.videoWidth; c.height = v.videoHeight;
      c.getContext('2d').drawImage(v, 0, 0);
      blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
    }
    const p = await savePhoto(blob, snapFix, snapOrient, { method, track: { width: settings.width, height: settings.height, facingMode: settings.facingMode, deviceLabel: track.label } });
    shotsThisSession++;
    $('#camLast').style.backgroundImage = `url(${URL.createObjectURL(p.thumb)})`;
    $('#camLast').innerHTML = `<b>${shotsThisSession}</b>`;
    if (p.positionCheck) askPosition(p); else $('#camAsk').hidden = true;
  } catch (e) {
    toast('Foto fehlgeschlagen: ' + e.message);
  } finally { btn.disabled = false; }
};
/* Nach dem Auslösen: Warnung bei ungenauem oder fehlendem GPS, Angebot zum Setzen von Hand */
function askPosition(p) {
  $('#camAskText').innerHTML = p.gps
    ? `<b>GPS ungenau: ± ${Math.round(p.gps.accuracy)} m.</b> Das Foto könnte am falschen Ort auf der Karte landen.`
    : '<b>Keine GPS-Position.</b> Das Foto hat noch keinen Ort auf der Karte.';
  $('#camAsk').hidden = false;
  $('#camAskLater').onclick = () => { $('#camAsk').hidden = true; toast('Das Foto ist in der Liste als „Position prüfen“ markiert.'); };
  $('#camAskSet').onclick = () => { closeCamera(); startPhotoDrag(p.id); };
}
// Fallback: native Kamera-App
$('#fileCapture').onchange = async (e) => {
  const file = e.target.files[0]; e.target.value = ''; if (!file) return;
  const p = await savePhoto(file, bestFix(), null, { method: 'Kamera-App (Datei)' });
  renderPhotos(); openPhoto(p.id);
  toast(p.positionCheck ? 'GPS ungenau und Blickrichtung fehlt. Bitte beides im Foto prüfen.' : 'Blickrichtung fehlt. Bitte im Foto per Regler einstellen.', 4000);
};

async function imageSize(blob) {
  try { const bmp = await createImageBitmap(blob); const r = { w: bmp.width, h: bmp.height }; bmp.close?.(); return r; }
  catch (e) { return { w: null, h: null }; }
}
async function makeThumb(blob, max = 360) {
  const bmp = await createImageBitmap(blob);
  const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas'); c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height); bmp.close?.();
  return new Promise(r => c.toBlob(r, 'image/jpeg', 0.8));
}
function featureAt(lat, lon) {
  // erst Flächen, die den Punkt enthalten (kleinste zuerst), sonst nächster Punkt/Linie im Umkreis 4 m
  const inside = state.garden.features.filter(f => f.type === 'polygon' && pointInPoly([lat, lon], f.coords)).sort((a, b) => areaM2(a.coords) - areaM2(b.coords));
  if (inside.length) return inside[0].id;
  let best = null, bd = 4;
  for (const f of state.garden.features) {
    if (f.type === 'polygon') continue;
    for (const c of f.coords) { const d = map.distance([lat, lon], c); if (d < bd) { bd = d; best = f.id; } }
  }
  return best;
}
function pointInPoly([y, x], poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [yi, xi] = poly[i], [yj, xj] = poly[j];
    if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}
async function savePhoto(blob, fix, orient, capture) {
  const id = uid(), created = Date.now();
  if (!/jpe?g/i.test(blob.type || '')) {
    // Einheitlich JPEG speichern, damit EXIF (GPS, Richtung) geschrieben werden kann
    try {
      const bmp = await createImageBitmap(blob); const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
      c.getContext('2d').drawImage(bmp, 0, 0); bmp.close?.(); blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
    } catch (e) { /* Original behalten */ }
  }
  const size = await imageSize(blob);
  const thumb = await makeThumb(blob);
  const p = {
    id, gardenId: state.garden.id, created, blob, thumb, mime: blob.type || 'image/jpeg', width: size.w, height: size.h,
    gps: fix ? { lat: fix.lat, lon: fix.lon, accuracy: fix.accuracy, altitude: fix.altitude, altitudeAccuracy: fix.altitudeAccuracy, samples: fix.samples, ageMs: fix.ageMs, timestamp: fix.timestamp } : null,
    position: fix ? { lat: fix.lat, lon: fix.lon, source: 'gps' } : null,
    orientation: orient ? {
      heading_true: orient.absolute ? orient.heading_true : null,
      heading_magnetic: orient.absolute ? orient.heading_magnetic : null,
      heading_relative: orient.absolute ? null : orient.heading_magnetic,
      heading_source: orient.absolute ? 'kompass' : 'unbekannt',
      pitch: orient.pitch, roll: orient.roll,
      raw: { alpha: orient.alpha, beta: orient.beta, gamma: orient.gamma, absolute: orient.absolute, event: orient.source, compassAccuracy: orient.compassAccuracy, screenAngle: orient.screenAngle, unsteadiness: orient.unsteadiness },
    } : { heading_true: null, heading_magnetic: null, heading_source: 'fehlt', pitch: null, roll: null, raw: null },
    capture: { ...capture, userAgent: navigator.userAgent },
    note: '',
    featureId: fix ? featureAt(fix.lat, fix.lon) : null,
  };
  if (!fix || !(fix.accuracy <= GPS_WARN_M)) p.positionCheck = true;
  await DB.putBlob(id, blob, thumb);
  state.photos.push(p);
  await DB.putPhoto(p);
  if (!state.garden.origin && fix) { state.garden.origin = { lat: fix.lat, lon: fix.lon, note: 'Ursprung des lokalen Koordinatensystems (Ost/Nord in Metern)' }; saveGarden(); }
  return p;
}

/* ---------- Foto-Detail ---------- */
let photoDrag = null;
function openPhoto(id, confirmDelete = false) {
  const p = state.photos.find(x => x.id === id); if (!p) return;
  const pos = photoPos(p);
  const o = p.orientation || {};
  const h = o.heading_true;
  const featOpts = ['<option value="">– keinem Element –</option>', ...state.garden.features.map(f => `<option value="${f.id}" ${f.id === p.featureId ? 'selected' : ''}>${esc(f.name || catById(f.category).name)} (${esc(catById(f.category).name)})</option>`)].join('');
  openSheet(`
    <img class="photo-full" alt="Foto" src="${photoSrc(p, true)}">
    ${p.blob ? '' : `<p class="small" style="color:var(--bad)">Die Bilddatei ist auf diesem Gerät verloren gegangen.${state.garden.cloud ? ' Sie wird beim nächsten Abgleich aus der Cloud geholt, falls sie dort liegt.' : ' Position, Richtung und Notizen sind erhalten.'}</p>`}
    <div class="row between"><h2>${esc(fmtDate(p.created))}</h2><span class="badge">${p.width || '?'}×${p.height || '?'}</span></div>
    <dl class="meta">
      <dt>Position</dt><dd>${pos ? `${pos.lat.toFixed(6)}, ${pos.lon.toFixed(6)}` : 'fehlt'} ${p.position?.source === 'manuell' ? '(manuell)' : ''}</dd>
      <dt>GPS-Genauigkeit</dt><dd>${p.gps ? '± ' + fmtNum(p.gps.accuracy, 1) + ' m' : '–'}</dd>
      <dt>Blickrichtung</dt><dd id="hdTxt">${h != null ? `${Math.round(h)}° ${cardinal(h)} (rechtweisend)` : 'fehlt'}${o.heading_source === 'manuell' ? ' · manuell' : ''}</dd>
      <dt>Neigung / Roll</dt><dd>${o.pitch != null ? `${fmtNum(o.pitch, 0)}° / ${fmtNum(o.roll, 0)}°` : '–'}</dd>
    </dl>
    <div class="field"><label for="hdRange">Blickrichtung korrigieren</label><input type="range" id="hdRange" min="0" max="359" step="1" value="${Math.round(h ?? 0)}"></div>
    ${p.positionCheck ? `<div class="poscheck"><span class="small"><b>Position prüfen:</b> ${p.gps ? `GPS war ungenau (± ${Math.round(p.gps.accuracy)} m).` : 'Beim Aufnehmen gab es keine GPS-Position.'} Verschiebe den Punkt an die Stelle, an der du standest.</span><div class="row"><button class="btn small primary" id="posCheckSet">Position von Hand setzen</button><button class="btn small" id="posCheckOk">Passt so</button></div></div>` : ''}
    <div class="row"><button class="btn small" id="posDrag">${photoDrag ? 'Position fertig' : 'Position auf Karte verschieben'}</button>${p.position?.source === 'manuell' && p.gps ? '<button class="btn small" id="posReset">GPS-Position wiederherstellen</button>' : ''}</div>
    ${typeof aiPhotoSection === 'function' ? aiPhotoSection(p) : ''}
    <div class="field"><label for="pFeat">Gehört zu</label><select id="pFeat">${featOpts}</select></div>
    <div class="field"><label for="pNote">Notiz für die KI</label><textarea id="pNote" placeholder="z. B. Moos unter der Birke, kahle Stelle seit Sommer">${esc(p.note)}</textarea></div>
    ${confirmDelete ? `<div class="confirm"><b>Foto wirklich löschen?</b><div class="row end"><button class="btn" id="delNo">Behalten</button><button class="btn danger" id="delYes">Löschen</button></div></div>` : ''}
    <div class="row between"><button class="btn danger" id="pDel">Löschen</button><button class="btn primary" id="pDone">Fertig</button></div>
  `, root => {
    const save = () => DB.putPhoto(p);
    if (typeof wireAiPhoto === 'function') wireAiPhoto(root, p);
    const range = root.querySelector('#hdRange');
    range.oninput = () => {
      const v = +range.value; p.orientation = p.orientation || {};
      p.orientation.heading_true = v; p.orientation.heading_magnetic = norm360(v - DECLINATION_DEG); p.orientation.heading_source = 'manuell';
      root.querySelector('#hdTxt').textContent = `${v}° ${cardinal(v)} (rechtweisend) · manuell`;
      renderPhotos();
    };
    range.onchange = save;
    root.querySelector('#pFeat').onchange = e => { p.featureId = e.target.value || null; save(); };
    root.querySelector('#pNote').onchange = e => { p.note = e.target.value.trim(); save(); };
    root.querySelector('#posDrag').onclick = () => {
      if (photoDrag) { photoDrag.remove(); photoDrag = null; openPhoto(id); return; }
      startPhotoDrag(id);
    };
    const pcs = root.querySelector('#posCheckSet');
    if (pcs) pcs.onclick = () => startPhotoDrag(id);
    const pco = root.querySelector('#posCheckOk');
    if (pco) pco.onclick = () => { delete p.positionCheck; save(); renderPhotos(); openPhoto(id); };
    const rs = root.querySelector('#posReset');
    if (rs) rs.onclick = () => { p.position = { lat: p.gps.lat, lon: p.gps.lon, source: 'gps' }; save(); renderPhotos(); openPhoto(id); };
    root.querySelector('#pDel').onclick = () => openPhoto(id, true);
    root.querySelector('#pDone').onclick = closeSheet;
    if (confirmDelete) {
      root.querySelector('#delNo').onclick = () => openPhoto(id);
      root.querySelector('#delYes').onclick = async () => {
        await DB.delPhoto(id); state.photos = state.photos.filter(x => x.id !== id); renderPhotos(); closeSheet(); toast('Foto gelöscht');
      };
      root.querySelector('.confirm').scrollIntoView({ block: 'nearest' });
    }
  });
  if (pos) map.panTo([pos.lat, pos.lon]);
}
/* Fotostandort von Hand setzen: ziehbarer Punkt auf der Karte */
function startPhotoDrag(id) {
  const p = state.photos.find(x => x.id === id); if (!p) return;
  if (photoDrag) { photoDrag.remove(); photoDrag = null; }
  const pos = photoPos(p);
  const start = pos ? [pos.lat, pos.lon] : map.getCenter();
  photoDrag = L.marker(start, { draggable: true, zIndexOffset: 2000, icon: L.divIcon({ className: '', html: '<div class="vtx"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }) }).addTo(map);
  map.panTo(start);
  photoDrag.on('dragend', () => {
    const ll = photoDrag.getLatLng();
    p.position = { lat: ll.lat, lon: ll.lng, source: 'manuell' };
    p.featureId = featureAt(ll.lat, ll.lng) || p.featureId;
    delete p.positionCheck;
    DB.putPhoto(p); renderPhotos(); toast('Position übernommen');
  });
  $('#sheet').hidden = true; $('#sheetBackdrop').hidden = true;
  toast(pos ? 'Punkt an die richtige Stelle ziehen, dann unten auf „Fertig“.' : 'Kein GPS: Der Punkt steht in der Kartenmitte. An die richtige Stelle ziehen, dann „Fertig“.', 4500);
  showDragDone(id);
}
function showDragDone(id) {
  $('#drawBar').hidden = false; $('#bottomBar').style.visibility = 'hidden';
  $('#drawHint').textContent = 'Fotostandort verschieben';
  $('#drawActions').hidden = true; $('#dragActions').hidden = false;
  $('#dragDone').onclick = () => {
    $('#drawActions').hidden = false; $('#dragActions').hidden = true;
    $('#drawBar').hidden = true; $('#bottomBar').style.visibility = '';
    if (photoDrag) { photoDrag.remove(); photoDrag = null; }
    openPhoto(id);
  };
}

/* ---------- Kartenebenen ---------- */
$('#btnLayers').onclick = () => {
  const cur = state.garden.baseLayer;
  openSheet(`
    <h2>Kartenebene</h2>
    <div>${Object.entries(BASE_LAYERS).map(([id, l]) => `<label class="layer-opt"><input type="radio" name="base" value="${id}" ${id === cur ? 'checked' : ''}><span><b>${esc(l.name)}</b><br><span class="small muted">${esc(l.desc)}</span></span></label>`).join('')}</div>
    <h3>Zusätzlich</h3>
    <div>${Object.entries(OVERLAYS).map(([id, l]) => `<label class="layer-opt"><input type="checkbox" value="${id}" ${activeOverlays[id] ? 'checked' : ''}><span><b>${esc(l.name)}</b><br><span class="small muted">${esc(l.desc)}</span></span></label>`).join('')}</div>
    <label class="layer-opt"><input type="checkbox" id="optPhotos" ${map.hasLayer(photoLayer) ? 'checked' : ''}><span><b>Fotostandorte anzeigen</b></span></label>
  `, root => {
    root.querySelectorAll('input[name=base]').forEach(r => r.onchange = () => setBase(r.value));
    root.querySelectorAll('input[type=checkbox][value]').forEach(c => c.onchange = () => toggleOverlay(c.value, c.checked));
    root.querySelector('#optPhotos').onchange = e => e.target.checked ? photoLayer.addTo(map) : map.removeLayer(photoLayer);
  });
};
$('#btnLocate').onclick = async () => {
  startGps(); startOrientation(true);
  if (state.fix) map.setView([state.fix.lat, state.fix.lon], Math.max(map.getZoom(), 19));
  else { pendingCenter = true; toast('Suche Position …'); }
};
$('#btnFit').onclick = () => {
  const b = L.featureGroup([...featureLayer.getLayers(), ...photoLayer.getLayers()]).getBounds();
  if (b.isValid()) map.fitBounds(b, { padding: [40, 40], maxZoom: 21 }); else toast('Noch nichts eingezeichnet.');
};
map.on('moveend', () => { if (state.garden) { state.garden.mapView = { center: map.getCenter(), zoom: map.getZoom() }; saveGarden(); } });

/* ---------- Export / Import ---------- */
function enu(lat, lon) {
  const o = state.garden.origin; if (!o) return null;
  return { east_m: +(rad(lon - o.lon) * 6378137 * Math.cos(rad(o.lat))).toFixed(3), north_m: +(rad(lat - o.lat) * 6378137).toFixed(3) };
}
function toDms(v) {
  const a = Math.abs(v), d = Math.floor(a), mF = (a - d) * 60, m = Math.floor(mF), s = Math.round((mF - m) * 60 * 10000);
  return [[d, 1], [m, 1], [s, 10000]];
}
const asciiJson = o => JSON.stringify(o).replace(/[\u007f-￿]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
async function blobToDataUrl(b) { return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => rej(r.error); r.readAsDataURL(b); }); }
async function withExif(p, fileName) {
  if (!/jpe?g/i.test(p.mime || '') || typeof piexif === 'undefined') return p.blob;
  try {
    const dataUrl = await blobToDataUrl(p.blob);
    let exif; try { exif = piexif.load(dataUrl); } catch (e) { exif = { '0th': {}, Exif: {}, GPS: {} }; }
    exif['0th'] = exif['0th'] || {}; exif.Exif = exif.Exif || {}; exif.GPS = {};
    const d = new Date(p.created), pad = n => String(n).padStart(2, '0');
    const local = `${d.getFullYear()}:${pad(d.getMonth() + 1)}:${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    exif['0th'][piexif.ImageIFD.Software] = 'Gartenkarte ' + APP_VERSION;
    exif['0th'][piexif.ImageIFD.ImageDescription] = asciiJson({ id: p.id, file: fileName, note: p.note, accuracy_m: p.gps?.accuracy ?? null, pitch_deg: p.orientation?.pitch != null ? Math.round(p.orientation.pitch * 10) / 10 : null, roll_deg: p.orientation?.roll != null ? Math.round(p.orientation.roll * 10) / 10 : null, feature: p.featureId });
    exif['0th'][piexif.ImageIFD.Orientation] = 1;
    exif.Exif[piexif.ExifIFD.DateTimeOriginal] = local;
    const pos = photoPos(p);
    if (pos) {
      exif.GPS[piexif.GPSIFD.GPSVersionID] = [2, 3, 0, 0];
      exif.GPS[piexif.GPSIFD.GPSLatitudeRef] = pos.lat >= 0 ? 'N' : 'S';
      exif.GPS[piexif.GPSIFD.GPSLatitude] = toDms(pos.lat);
      exif.GPS[piexif.GPSIFD.GPSLongitudeRef] = pos.lon >= 0 ? 'E' : 'W';
      exif.GPS[piexif.GPSIFD.GPSLongitude] = toDms(pos.lon);
      if (p.gps?.altitude != null) { exif.GPS[piexif.GPSIFD.GPSAltitudeRef] = p.gps.altitude < 0 ? 1 : 0; exif.GPS[piexif.GPSIFD.GPSAltitude] = [Math.round(Math.abs(p.gps.altitude) * 100), 100]; }
      exif.GPS[piexif.GPSIFD.GPSMapDatum] = 'WGS-84';
      const u = new Date(p.created);
      exif.GPS[piexif.GPSIFD.GPSDateStamp] = `${u.getUTCFullYear()}:${pad(u.getUTCMonth() + 1)}:${pad(u.getUTCDate())}`;
      exif.GPS[piexif.GPSIFD.GPSTimeStamp] = [[u.getUTCHours(), 1], [u.getUTCMinutes(), 1], [u.getUTCSeconds(), 1]];
    }
    if (p.orientation?.heading_true != null) {
      exif.GPS[piexif.GPSIFD.GPSImgDirectionRef] = 'T';
      exif.GPS[piexif.GPSIFD.GPSImgDirection] = [Math.round(p.orientation.heading_true * 100), 100];
    }
    const out = piexif.insert(piexif.dump(exif), dataUrl);
    const bin = atob(out.split(',')[1]); const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: 'image/jpeg' });
  } catch (e) { console.warn('EXIF fehlgeschlagen', e); return p.blob; }
}
function featureGeo(f) {
  const ll = c => [+c[1].toFixed(8), +c[0].toFixed(8)];
  let geometry;
  if (f.type === 'polygon') geometry = { type: 'Polygon', coordinates: [[...f.coords.map(ll), ll(f.coords[0])]] };
  else if (f.type === 'line') geometry = { type: 'LineString', coordinates: f.coords.map(ll) };
  else geometry = { type: 'Point', coordinates: ll(f.coords[0]) };
  const c = catById(f.category);
  return {
    type: 'Feature', id: f.id, geometry,
    properties: {
      id: f.id, name: f.name, category: f.category, category_label: c.name, color: c.color, species: f.species || '',
      notes: f.notes, area_m2: f.type === 'polygon' ? +areaM2(f.coords).toFixed(2) : null, length_m: f.type === 'line' ? +lengthM(f.coords).toFixed(2) : null,
      local_coords_m: f.coords.map(c => enu(c[0], c[1])),
      tasks: f.tasks, created: new Date(f.created).toISOString(), updated: f.updated ? new Date(f.updated).toISOString() : null,
      photo_ids: state.photos.filter(p => p.featureId === f.id).map(p => p.id),
    },
  };
}
function photoRecord(p, file) {
  const pos = photoPos(p);
  return {
    id: p.id, file, taken_at: new Date(p.created).toISOString(), width: p.width, height: p.height,
    position: pos ? { lat: +pos.lat.toFixed(8), lon: +pos.lon.toFixed(8), source: p.position?.source || 'gps', unsure: !!p.positionCheck, ...enu(pos.lat, pos.lon) } : null,
    gps_raw: p.gps, accuracy_m: p.gps?.accuracy ?? null,
    camera: {
      heading_true_deg: p.orientation?.heading_true != null ? +p.orientation.heading_true.toFixed(1) : null,
      heading_magnetic_deg: p.orientation?.heading_magnetic != null ? +p.orientation.heading_magnetic.toFixed(1) : null,
      heading_source: p.orientation?.heading_source,
      pitch_deg: p.orientation?.pitch != null ? +p.orientation.pitch.toFixed(1) : null,
      roll_deg: p.orientation?.roll != null ? +p.orientation.roll.toFixed(1) : null,
      sensor_raw: p.orientation?.raw || null,
      horizontal_fov_deg_estimate: null,
      capture_method: p.capture?.method,
    },
    feature_id: p.featureId, feature_name: p.featureId ? (state.garden.features.find(f => f.id === p.featureId)?.name || null) : null,
    note: p.note,
    ai_analysis: p.ai || null,
    plantnet: p.plantnet || null,
  };
}
function readme(g, n) {
  return `# ${g.name} – Gartenkarte-Export

Erstellt am ${new Date().toLocaleString('de-DE')} mit Gartenkarte ${APP_VERSION} (Schema \`${SCHEMA}\`).

## Inhalt

| Datei | Inhalt |
|---|---|
| \`manifest.json\` | Alles in einer Datei: Garten, Elemente, Aufgaben, Fotos mit Metadaten |
| \`garden.geojson\` | Grundriss als GeoJSON (WGS84, [Länge, Breite]) |
| \`photos.geojson\` | Fotostandorte als GeoJSON-Punkte mit Blickrichtung |
| \`photos/*.jpg\` | ${n} Fotos, EXIF mit GPS-Position und Blickrichtung (GPSImgDirection, rechtweisend) |
| \`photos/*.json\` | Metadaten je Foto (gleicher Inhalt wie im Manifest) |

## Konventionen

- Koordinaten: WGS84 (EPSG:4326). Zusätzlich lokale Meter-Koordinaten \`east_m\`/\`north_m\` relativ zu \`garden.origin\` (ENU, Ebene).
- \`heading_true_deg\`: Blickrichtung der Rückkamera, 0° = geografisch Nord, im Uhrzeigersinn (90° = Ost). Magnetische Missweisung von ${DECLINATION_DEG}° ist eingerechnet.
- \`pitch_deg\`: Neigung der Kamera, 0° = waagerecht, positiv = nach oben, −90° = senkrecht nach unten.
- \`roll_deg\`: Drehung um die Blickachse, 0° = Horizont waagerecht.
- \`heading_source\`: \`kompass\` (Handysensor), \`manuell\` (vom Nutzer korrigiert), \`fehlt\`.
- \`position.source\`: \`gps\` oder \`manuell\` (auf der Karte verschoben).

## Genauigkeit

- GPS im Garten: typisch ±3 bis 5 m, unter Bäumen und nah am Haus auch ±10 m und mehr (\`accuracy_m\`).
- Kompass: typisch ±5 bis 15°, in der Nähe von Metall, Autos oder Hauswänden mit Stahl auch deutlich schlechter.
- Die Grundriss-Elemente wurden am Luftbild gezeichnet und sind meist genauer als die Fotopositionen. Bei Widersprüchen gilt der Grundriss.

## Vorschlag für eine KI-Anfrage

> Im Anhang ist ein Export meiner Garten-App (README.md beschreibt das Format). Bitte:
> 1. Erkenne auf jedem Foto die sichtbaren Pflanzen (Art, wenn möglich Sorte) und ihren Zustand (z. B. Moos, kahle Stellen, Schädlinge, Trockenheit).
> 2. Ordne die Pflanzen mithilfe von Position, Blickrichtung und Grundriss (garden.geojson) den Elementen zu oder schlage neue Punkte mit geschätzten Koordinaten vor.
> 3. Gib das Ergebnis als GeoJSON zurück (gleiches Schema wie garden.geojson, category \`pflanze\`, species ausgefüllt, notes mit Begründung und Foto-IDs).
> 4. Liste konkrete Pflegeaufgaben je Element mit Zeitpunkt.

Für eine echte 3D-Rekonstruktion (Photogrammetrie, z. B. mit COLMAP, Meshroom, RealityScan oder Gaussian-Splatting-Tools) werden viele sich stark überlappende Fotos (60 bis 80 % Überlappung) aus wechselnden Positionen gebraucht. Die EXIF-GPS-Daten dienen dort als Startwert.
`;
}
async function buildZip({ withPhotos = true, withKeys = false } = {}) {
  const g = state.garden;
  ensureOrigin();
  const zip = new JSZip();
  const photoEntries = [];
  const sorted = state.photos.slice().sort((a, b) => a.created - b.created);
  const pad = n => String(n).padStart(2, '0');
  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i], d = new Date(p.created);
    const base = `IMG_${String(i + 1).padStart(4, '0')}_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    const file = `photos/${base}.jpg`;
    const rec = photoRecord(p, withPhotos && p.blob ? file : null);
    photoEntries.push(rec);
    if (withPhotos && p.blob) {
      zip.file(file, await withExif(p, file), { binary: true });
      zip.file(`photos/${base}.json`, JSON.stringify(rec, null, 2));
    }
  }
  const garden = { type: 'FeatureCollection', name: g.name, features: g.features.map(featureGeo) };
  const photosGeo = {
    type: 'FeatureCollection', name: 'Fotostandorte',
    features: photoEntries.filter(r => r.position).map(r => ({ type: 'Feature', id: r.id, geometry: { type: 'Point', coordinates: [r.position.lon, r.position.lat] }, properties: { file: r.file, heading_true_deg: r.camera.heading_true_deg, pitch_deg: r.camera.pitch_deg, accuracy_m: r.accuracy_m, taken_at: r.taken_at, feature_id: r.feature_id, note: r.note } })),
  };
  const manifest = {
    schema: SCHEMA, app_version: APP_VERSION, exported_at: new Date().toISOString(),
    conventions: {
      crs: 'EPSG:4326 (WGS84), GeoJSON-Reihenfolge [lon, lat]',
      local_frame: 'ENU-Ebene in Metern relativ zu garden.origin (east_m, north_m)',
      heading: 'Grad, 0 = geografisch Nord, im Uhrzeigersinn; Blickrichtung der Rückkamera',
      magnetic_declination_deg: DECLINATION_DEG,
      pitch: 'Grad, 0 = waagerecht, + = nach oben', roll: 'Grad, 0 = Horizont waagerecht',
      typical_accuracy: { gps_m: '3-5 (bis >10 unter Bäumen/am Haus)', compass_deg: '5-15' },
    },
    garden: { id: g.id, name: g.name, origin: g.origin, created: new Date(g.created).toISOString(), updated: new Date(g.updated).toISOString(), tasks: g.tasks },
    categories: CATEGORIES,
    features: garden.features,
    photos: photoEntries,
  };
  zip.file('README.md', readme(g, withPhotos ? sorted.length : 0));
  zip.file('manifest.json', JSON.stringify(manifest, null, 2));
  zip.file('garden.geojson', JSON.stringify(garden, null, 2));
  zip.file('photos.geojson', JSON.stringify(photosGeo, null, 2));
  // Für verlustfreies Wiederherstellen in der App
  // API-Schlüssel nur auf Wunsch, getrennt von den KI-Dateien (manifest/README enthalten sie nie)
  if (withKeys && typeof aiSettings === 'function') {
    const s = await aiSettings();
    const keys = { apiKey: s.apiKey || null, model: s.model || null, plantnetKey: s.plantnetKey || null };
    if (keys.apiKey || keys.plantnetKey) zip.file('.gartenkarte/api-keys.json', JSON.stringify({ schema: SCHEMA, warning: 'Enthält geheime API-Schlüssel. Nicht weitergeben.', ...keys }, null, 2));
  }
  zip.file('.gartenkarte/state.json', JSON.stringify({ schema: SCHEMA, garden: g, photos: sorted.map(p => ({ ...p, blob: undefined, thumb: undefined })) }));
  return zip.generateAsync({ type: 'blob', compression: 'STORE' });
}
function exportName(ext) { const d = new Date(), pad = n => String(n).padStart(2, '0'); return `garten-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.${ext}`; }
async function deliver(blob, name) {
  const file = new File([blob], name, { type: blob.type || 'application/zip' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return 'geteilt'; } catch (e) { if (e.name === 'AbortError') return 'abgebrochen'; }
  }
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 4000);
  return 'heruntergeladen';
}
$('#navExport').onclick = async () => {
  let usage = '';
  try { const e = await navigator.storage.estimate(); usage = `${fmtNum(e.usage / 1048576, 1)} MB belegt`; } catch (e) { /* */ }
  let persisted = false; try { persisted = await navigator.storage.persisted(); } catch (e) { /* */ }
  const size = state.photos.reduce((s, p) => s + (p.blob?.size || 0), 0);
  openSheet(`
    <h2>Export für die KI</h2>
    <p>Ein ZIP-Paket mit allen Fotos (inkl. GPS und Blickrichtung im EXIF), dem Grundriss als GeoJSON und einer Beschreibung, die eine KI direkt versteht.</p>
    <p class="small muted">${state.garden.features.length} Elemente · ${state.photos.length} Fotos · ca. ${fmtNum(size / 1048576, 1)} MB${usage ? ' · ' + usage : ''}</p>
    <label class="layer-opt"><input type="checkbox" id="optKeys"><span><b>API-Schlüssel mit exportieren</b><br><span class="small muted">Für die Sicherung oder den Umzug auf ein anderes Gerät. Die Schlüssel landen in einer eigenen Datei im ZIP. Ein solches ZIP nicht an eine KI oder andere Personen geben, sonst kann jemand auf deine Kosten die KI nutzen.</span></span></label>
    <div class="row"><button class="btn primary" id="exAll">Komplett exportieren</button><button class="btn" id="exData">Nur Daten ohne Fotos</button></div>
    <h3>Sicherung</h3>
    <p class="small muted">Die Daten liegen nur in diesem Browser auf diesem Handy. Wenn du Browserdaten löschst, sind sie weg. Exportiere regelmäßig; ein Export lässt sich hier wieder einlesen.</p>
    <div class="row"><button class="btn" id="exImport">Export einlesen</button>${persisted ? '<span class="badge">Speicher dauerhaft</span>' : '<button class="btn" id="exPersist">Speicher dauerhaft machen</button>'}</div>
    <h3>Einstellungen</h3>
    <label class="layer-opt"><input type="checkbox" id="optHq" ${localStorage.getItem('gk-hq') !== '0' ? 'checked' : ''}><span><b>Volle Kameraauflösung</b><br><span class="small muted">Nutzt die Fotofunktion des Browsers. Ausschalten, falls Fotos gedreht oder schwarz sind.</span></span></label>
    <p class="small muted">Gartenkarte ${APP_VERSION}</p>
  `, root => {
    const run = async (withPhotos, btn) => {
      btn.disabled = true; const old = btn.textContent; btn.textContent = 'Packe …';
      try { const withKeys = root.querySelector('#optKeys').checked; const blob = await buildZip({ withPhotos, withKeys }); const how = await deliver(blob, exportName('zip')); if (how !== 'abgebrochen') toast(`Export ${how} (${fmtNum(blob.size / 1048576, 1)} MB)`); }
      catch (e) { toast('Export fehlgeschlagen: ' + e.message, 5000); }
      finally { btn.disabled = false; btn.textContent = old; }
    };
    root.querySelector('#exAll').onclick = e => run(true, e.target);
    root.querySelector('#exData').onclick = e => run(false, e.target);
    root.querySelector('#exImport').onclick = () => $('#fileImport').click();
    const ps = root.querySelector('#exPersist');
    if (ps) ps.onclick = async () => { const ok = await navigator.storage?.persist?.(); toast(ok ? 'Speicher ist jetzt dauerhaft.' : 'Browser hat abgelehnt. Als App installieren hilft meist.'); };
    root.querySelector('#optHq').onchange = e => localStorage.setItem('gk-hq', e.target.checked ? '1' : '0');
  });
};
$('#fileImport').onchange = async (e) => {
  const file = e.target.files[0]; e.target.value = ''; if (!file) return;
  try {
    const zip = await JSZip.loadAsync(file);
    const st = zip.file('.gartenkarte/state.json');
    if (!st) throw new Error('Kein Gartenkarte-Export');
    const data = JSON.parse(await st.async('string'));
    let keysRestored = false;
    const kf = zip.file('.gartenkarte/api-keys.json');
    if (kf && typeof saveAiSettings === 'function') {
      const k = JSON.parse(await kf.async('string'));
      const s = { ...(await aiSettings()) };
      if (k.apiKey) s.apiKey = k.apiKey;
      if (k.plantnetKey) s.plantnetKey = k.plantnetKey;
      if (k.model) s.model = k.model;
      await saveAiSettings(s); keysRestored = true;
    }
    const manifest = JSON.parse(await zip.file('manifest.json').async('string'));
    const fileById = Object.fromEntries(manifest.photos.map(r => [r.id, r.file]));
    // Zusammenführen: Elemente nach id, Fotos nach id
    const g = state.garden;
    const known = new Set(g.features.map(f => f.id));
    for (const f of data.garden.features) if (!known.has(f.id)) g.features.push(f);
    const kt = new Set(g.tasks.map(t => t.id)); for (const t of data.garden.tasks || []) if (!kt.has(t.id)) g.tasks.push(t);
    if (!g.origin) g.origin = data.garden.origin;
    let added = 0;
    const have = new Set(state.photos.map(p => p.id));
    for (const p of data.photos) {
      if (have.has(p.id) || !fileById[p.id]) continue;
      const zf = zip.file(fileById[p.id]); if (!zf) continue;
      const blob = new Blob([await zf.async('arraybuffer')], { type: 'image/jpeg' });
      const rec = { ...p, gardenId: state.garden.id, blob, thumb: await makeThumb(blob) };
      delete rec.blobLost;
      await DB.putBlob(rec.id, rec.blob, rec.thumb); await DB.putPhoto(rec); state.photos.push(rec); added++;
    }
    saveGarden(); renderFeatures(); renderPhotos(); closeSheet();
    toast(`Eingelesen: ${data.garden.features.length} Elemente, ${added} neue Fotos${keysRestored ? ', API-Schlüssel übernommen' : ''}`);
  } catch (err) { toast('Einlesen fehlgeschlagen: ' + err.message, 5000); }
};

/* ---------- Start ---------- */
(async function init() {
  try {
    // Umstellung von Version 1.x (ein Garten) auf mehrere Gärten
    const legacy = await DB.get('garden');
    if (legacy && !(await DB.get('gardens'))) {
      await migrateBlobs();
      for (const p of await DB.allPhotos()) if (!p.gardenId) { p.gardenId = legacy.id; await DB.rawPutPhoto(p); }
      await writeGarden(legacy); await DB.set('current', legacy.id); await DB.del('garden');
    }
    let cur = await DB.get('current');
    if (!cur || !(await loadGarden(cur))) {
      const idx = await gardenIndex();
      if (!(idx.length && await loadGarden(idx[0].id))) { const g = await createGarden('Mein Garten'); await loadGarden(g.id); }
    }
  } catch (e) {
    state.garden = newGarden(); state.photos = [];
    toast('Lokaler Speicher nicht verfügbar. Daten gehen beim Schließen verloren.', 6000);
  }
  renderAll(true);
  // GPS nur starten, wenn bereits erlaubt (sonst beim ersten Tippen auf Standort/Foto)
  try {
    const perm = await navigator.permissions?.query({ name: 'geolocation' });
    if (perm?.state === 'granted') { startGps(); if (!state.garden.mapView) pendingCenter = true; }
  } catch (e) { /* */ }
  startOrientation(false);
  if (!state.garden.features.length && !state.photos.length) {
    openSheet(`
      <h2>Willkommen</h2>
      <p>So geht's:</p>
      <ol style="margin:0;padding-left:20px;display:flex;flex-direction:column;gap:6px">
        <li>Oben rechts auf das Zielkreuz tippen, damit die Karte zu deinem Garten springt.</li>
        <li><b>Zeichnen</b>: Rasen, Beete und Hecken auf dem Luftbild umfahren, einzelne Pflanzen als Punkt setzen.</li>
        <li><b>Foto</b>: Die App speichert zu jedem Bild Position, Blickrichtung und Neigung.</li>
        <li><b>Export</b>: ZIP-Paket erzeugen und einer KI geben.</li>
      </ol>
      <p class="small muted">Alles bleibt auf deinem Handy, nichts wird hochgeladen.</p>
      <div class="row end"><button class="btn primary" id="wGo">Los geht's</button></div>
    `, root => root.querySelector('#wGo').onclick = () => { closeSheet(); $('#btnLocate').click(); });
  }
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
