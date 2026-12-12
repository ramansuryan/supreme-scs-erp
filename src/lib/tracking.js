// SIM-based vehicle tracking: the driver's mobile number is located through a SIM-tracking provider's API (the
// provider gets the driver's one-time consent by SMS / IVR). Trips are started and stopped by staff; while a trip is
// on, the ERP fetches the location every few minutes (or the provider pushes it to the ERP's webhook), keeps the
// trail, works out km travelled and km left, and raises alerts (no location, vehicle halted, consent pending).
// The connection to the provider is configured on the settings page, so most REST providers fit without code.
const crypto = require('crypto');
const db = require('../db');
const gov = require('./gov-api');

const addCol = (t, c, d) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
addCol('branches', 'lat', 'REAL'); addCol('branches', 'lng', 'REAL');
db.exec(`
CREATE TABLE IF NOT EXISTS tracking_config (
  id INTEGER PRIMARY KEY CHECK (id = 1), mode TEXT NOT NULL DEFAULT 'OFF', provider TEXT, base_url TEXT, auth_header TEXT, auth_value TEXT,
  consent_method TEXT DEFAULT 'POST', consent_path TEXT, consent_body TEXT,
  status_method TEXT DEFAULT 'GET', status_path TEXT, status_json TEXT, approved_values TEXT DEFAULT 'ALLOWED,APPROVED,ACCEPTED,Y,YES,TRUE,1', denied_values TEXT DEFAULT 'DENIED,REJECTED,N,NO,FALSE',
  location_method TEXT DEFAULT 'GET', location_path TEXT, location_body TEXT, lat_json TEXT DEFAULT 'lat', lng_json TEXT DEFAULT 'lng', time_json TEXT, address_json TEXT,
  stop_method TEXT DEFAULT 'POST', stop_path TEXT, stop_body TEXT,
  interval_min INTEGER NOT NULL DEFAULT 30, stale_hours REAL NOT NULL DEFAULT 3, halt_hours REAL NOT NULL DEFAULT 6, km_per_day INTEGER NOT NULL DEFAULT 300,
  webhook_secret TEXT, updated_by INTEGER, updated_at TEXT
);
INSERT OR IGNORE INTO tracking_config(id) VALUES (1);
CREATE TABLE IF NOT EXISTS tracking_trips (
  id INTEGER PRIMARY KEY, manifest_id INTEGER REFERENCES manifests(id), lhc_id INTEGER REFERENCES lhcs(id), vehicle_no TEXT, driver_name TEXT, mobile TEXT NOT NULL,
  from_branch_id INTEGER REFERENCES branches(id), to_branch_id INTEGER REFERENCES branches(id), status TEXT NOT NULL DEFAULT 'CONSENT_PENDING', consent TEXT, consent_at TEXT,
  env TEXT, provider_ref TEXT, started_by INTEGER, started_at TEXT DEFAULT (datetime('now','localtime')), stopped_by INTEGER, stopped_at TEXT, stop_reason TEXT,
  last_lat REAL, last_lng REAL, last_at TEXT, last_place TEXT, last_poll_at TEXT, last_error TEXT, km_travelled REAL NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_tracking_active_mobile ON tracking_trips(mobile) WHERE status IN ('CONSENT_PENDING','TRACKING');
CREATE INDEX IF NOT EXISTS ix_tracking_manifest ON tracking_trips(manifest_id);
CREATE TABLE IF NOT EXISTS tracking_pings (
  id INTEGER PRIMARY KEY, trip_id INTEGER NOT NULL REFERENCES tracking_trips(id), at TEXT NOT NULL, lat REAL NOT NULL, lng REAL NOT NULL, place TEXT, source TEXT,
  received_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_tracking_pings_trip ON tracking_pings(trip_id, at);
CREATE TABLE IF NOT EXISTS tracking_log (
  id INTEGER PRIMARY KEY, at TEXT DEFAULT (datetime('now','localtime')), trip_id INTEGER, action TEXT, ok INTEGER, http_status INTEGER, request TEXT, response TEXT, error TEXT
);
`);
if (!db.prepare('SELECT webhook_secret FROM tracking_config WHERE id = 1').get().webhook_secret) db.prepare('UPDATE tracking_config SET webhook_secret = ? WHERE id = 1').run(crypto.randomBytes(18).toString('hex'));

const MODE = { OFF: 'Off', SIMULATOR: 'Simulator (practice — moves a dummy truck)', LIVE: 'Live (provider API)' };
const STATUS = { CONSENT_PENDING: 'Waiting for driver consent', TRACKING: 'Tracking', CONSENT_DENIED: 'Consent refused', STOPPED: 'Stopped' };
class TrackError extends Error { constructor(m, extra = {}) { super(m); this.userMessage = m; Object.assign(this, extra); } }

const config = () => db.prepare('SELECT * FROM tracking_config WHERE id = 1').get();
const cleanMobile = (m) => { const d = String(m || '').replace(/\D/g, ''); return d.length === 12 && d.startsWith('91') ? d.slice(2) : d.length === 11 && d.startsWith('0') ? d.slice(1) : d; };
const validMobile = (m) => /^[6-9]\d{9}$/.test(m);
const nowSql = () => { const d = new Date(Date.now() + 330 * 60000); return d.toISOString().replace('T', ' ').slice(0, 19); };
function haversine(a, b) {
  const R = 6371; const r = (x) => (x * Math.PI) / 180;
  const dLat = r(b.lat - a.lat); const dLng = r(b.lng - a.lng);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(r(a.lat)) * Math.cos(r(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
const ROAD = 1.25; // straight-line to road distance, roughly

function saveConfig(v, userId) {
  const old = config();
  const keep = (k) => (v[k] === undefined ? old[k] : (String(v[k]).trim() || null));
  db.prepare(`UPDATE tracking_config SET mode = ?, provider = ?, base_url = ?, auth_header = ?, auth_value = ?, consent_method = ?, consent_path = ?, consent_body = ?, status_method = ?, status_path = ?, status_json = ?,
    approved_values = ?, denied_values = ?, location_method = ?, location_path = ?, location_body = ?, lat_json = ?, lng_json = ?, time_json = ?, address_json = ?, stop_method = ?, stop_path = ?, stop_body = ?,
    interval_min = ?, stale_hours = ?, halt_hours = ?, km_per_day = ?, updated_by = ?, updated_at = datetime('now','localtime') WHERE id = 1`)
    .run(MODE[v.mode] ? v.mode : old.mode, keep('provider'), keep('base_url'), keep('auth_header'), v.auth_value ? gov._crypto.seal(v.auth_value) : old.auth_value,
      keep('consent_method') || 'POST', keep('consent_path'), keep('consent_body'), keep('status_method') || 'GET', keep('status_path'), keep('status_json'),
      keep('approved_values') || old.approved_values, keep('denied_values') || old.denied_values, keep('location_method') || 'GET', keep('location_path'), keep('location_body'),
      keep('lat_json') || 'lat', keep('lng_json') || 'lng', keep('time_json'), keep('address_json'), keep('stop_method') || 'POST', keep('stop_path'), keep('stop_body'),
      Math.max(5, Number(v.interval_min) || old.interval_min), Math.max(0.5, Number(v.stale_hours) || old.stale_hours), Math.max(1, Number(v.halt_hours) || old.halt_hours),
      Math.max(50, Number(v.km_per_day) || old.km_per_day), userId || null);
}
const newWebhookSecret = () => { const s = crypto.randomBytes(18).toString('hex'); db.prepare('UPDATE tracking_config SET webhook_secret = ? WHERE id = 1').run(s); return s; };

// ---------- talking to the provider ----------
const pick = (obj, path) => (!path ? undefined : String(path).split('.').reduce((o, k) => (o == null ? undefined : o[/^\d+$/.test(k) ? Number(k) : k]), obj));
function fill(tpl, vars, forJson) {
  return String(tpl || '').replace(/\{\{(\w+)\}\}/g, (m, k) => { const v = vars[k] == null ? '' : String(vars[k]); return forJson ? JSON.stringify(v).slice(1, -1) : encodeURIComponent(v); });
}
function varsOf(t) { return { mobile: t.mobile, mobile91: '91' + t.mobile, name: t.driver_name || '', vehicle: t.vehicle_no || '', trip: t.id, ref: t.provider_ref || '' }; }
function logT(tripId, action, ok, extra = {}) {
  db.prepare('INSERT INTO tracking_log(trip_id, action, ok, http_status, request, response, error) VALUES (?,?,?,?,?,?,?)')
    .run(tripId || null, action, ok ? 1 : 0, extra.status || null, extra.request ? String(extra.request).slice(0, 4000) : null, extra.response ? String(extra.response).slice(0, 4000) : null, extra.error || null);
}
let sim = null;
const simulator = () => { if (!sim) sim = require('./tracking-sim').create(); return sim; };
const setSimulator = (s) => { sim = s; };
async function call(c, trip, action, method, pathTpl, bodyTpl) {
  const vars = varsOf(trip);
  if (c.mode === 'SIMULATOR') { const r = simulator().handle(action, trip); logT(trip.id, action, true, { request: 'simulator', response: JSON.stringify(r) }); return r; }
  if (!c.base_url || !pathTpl) throw new TrackError(`Set the provider's API address and the ${action.toLowerCase()} path under Settings → Vehicle tracking.`);
  const url = c.base_url.replace(/\/+$/, '') + fill(pathTpl, vars, false);
  const headers = { Accept: 'application/json' };
  if (c.auth_header) headers[c.auth_header] = gov._crypto.unseal(c.auth_value) || '';
  let body;
  if (method !== 'GET' && bodyTpl) { body = fill(bodyTpl, vars, true); headers['Content-Type'] = 'application/json'; try { JSON.parse(body); } catch (e) { throw new TrackError(`The ${action.toLowerCase()} request body on the settings page is not valid JSON.`); } }
  let r; let text;
  try { r = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(30000) }); text = await r.text(); } catch (e) {
    logT(trip.id, action, false, { request: `${method} ${url}`, error: e.message });
    throw new TrackError(`Tracking provider not reachable (${e.cause?.code || e.name}).`, { network: true });
  }
  let json = null; try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
  const ok = r.ok && json !== null;
  logT(trip.id, action, ok, { status: r.status, request: `${method} ${url}${body ? ' ' + body : ''}`, response: text, error: ok ? null : `HTTP ${r.status}` });
  if (!ok) throw new TrackError(`Tracking provider answered HTTP ${r.status}${json && (json.message || json.error) ? ': ' + (json.message || json.error) : ''}.`);
  return json;
}
const inList = (v, list) => String(list || '').toUpperCase().split(',').map((x) => x.trim()).filter(Boolean).includes(String(v).toUpperCase());
function consentOf(c, json) {
  const raw = pick(json, c.status_json || 'consent');
  if (c.mode === 'SIMULATOR') return { raw: json.consent, state: json.consent === 'ALLOWED' ? 'OK' : json.consent === 'DENIED' ? 'DENIED' : 'PENDING' };
  return { raw, state: raw === undefined ? 'PENDING' : inList(raw, c.approved_values) ? 'OK' : inList(raw, c.denied_values) ? 'DENIED' : 'PENDING' };
}
function pointOf(c, json) {
  const lat = Number(c.mode === 'SIMULATOR' ? json.lat : pick(json, c.lat_json)); const lng = Number(c.mode === 'SIMULATOR' ? json.lng : pick(json, c.lng_json));
  if (!(lat >= 6 && lat <= 38 && lng >= 68 && lng <= 98)) return null; // outside India: no fix
  const t = c.mode === 'SIMULATOR' ? json.time : pick(json, c.time_json);
  return { lat, lng, at: toSql(t) || nowSql(), place: (c.mode === 'SIMULATOR' ? json.address : pick(json, c.address_json)) || null };
}
function toSql(t) {
  if (!t) return null;
  if (typeof t === 'number') return new Date((t > 1e12 ? t : t * 1000) + 330 * 60000).toISOString().replace('T', ' ').slice(0, 19);
  const s = String(t).trim(); let m = s.match(/^(\d{2})[/-](\d{2})[/-](\d{4})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (m) return `${m[3]}-${m[2]}-${m[1]} ${m[4]}:${m[5]}:${m[6] || '00'}`;
  const d = new Date(s); if (!Number.isNaN(d.getTime())) return /Z|[+-]\d\d:?\d\d$/.test(s) ? new Date(d.getTime() + 330 * 60000).toISOString().replace('T', ' ').slice(0, 19) : s.replace('T', ' ').slice(0, 19);
  return null;
}

// ---------- trips ----------
const trip = (id) => db.prepare(`SELECT t.*, fb.name AS from_name, fb.city AS from_city, fb.lat AS from_lat, fb.lng AS from_lng, tb.name AS to_name, tb.city AS to_city, tb.lat AS to_lat, tb.lng AS to_lng,
    m.manifest_no, l.lhc_no, su.name AS started_name, xu.name AS stopped_name
  FROM tracking_trips t LEFT JOIN branches fb ON fb.id = t.from_branch_id LEFT JOIN branches tb ON tb.id = t.to_branch_id LEFT JOIN manifests m ON m.id = t.manifest_id LEFT JOIN lhcs l ON l.id = t.lhc_id
  LEFT JOIN users su ON su.id = t.started_by LEFT JOIN users xu ON xu.id = t.stopped_by WHERE t.id = ?`).get(id);
function addPing(t, p, source) {
  if (db.prepare('SELECT 1 FROM tracking_pings WHERE trip_id = ? AND at = ? AND ABS(lat - ?) < 0.00001 AND ABS(lng - ?) < 0.00001').get(t.id, p.at, p.lat, p.lng)) return false;
  if (t.last_at && p.at < t.last_at) { db.prepare('INSERT INTO tracking_pings(trip_id, at, lat, lng, place, source) VALUES (?,?,?,?,?,?)').run(t.id, p.at, p.lat, p.lng, p.place, source); return true; } // late, older point: keep in trail only
  const prev = t.last_lat != null ? { lat: t.last_lat, lng: t.last_lng } : t.from_lat != null ? { lat: t.from_lat, lng: t.from_lng } : null; // first point: counted from the starting branch
  const step = prev ? haversine(prev, p) : 0;
  db.prepare('INSERT INTO tracking_pings(trip_id, at, lat, lng, place, source) VALUES (?,?,?,?,?,?)').run(t.id, p.at, p.lat, p.lng, p.place, source);
  db.prepare(`UPDATE tracking_trips SET last_lat = ?, last_lng = ?, last_at = ?, last_place = ?, km_travelled = km_travelled + ?, last_error = NULL, status = CASE WHEN status = 'CONSENT_PENDING' THEN 'TRACKING' ELSE status END WHERE id = ?`)
    .run(p.lat, p.lng, p.at, p.place, Math.round(step * ROAD * 10) / 10, t.id);
  return true;
}
async function start(v, userId) {
  const c = config(); if (c.mode === 'OFF') throw new TrackError('Vehicle tracking is switched off. An administrator can set it up under Settings → Vehicle tracking.');
  const mobile = cleanMobile(v.mobile); if (!validMobile(mobile)) throw new TrackError('Enter the driver\'s 10-digit mobile number.');
  const busy = db.prepare(`SELECT id, vehicle_no FROM tracking_trips WHERE mobile = ? AND status IN ('CONSENT_PENDING','TRACKING')`).get(mobile);
  if (busy) throw new TrackError(`Mobile ${mobile} is already being tracked (trip ${busy.id}${busy.vehicle_no ? ', ' + busy.vehicle_no : ''}). Stop that trip first.`);
  const id = db.prepare(`INSERT INTO tracking_trips(manifest_id, lhc_id, vehicle_no, driver_name, mobile, from_branch_id, to_branch_id, env, started_by) VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(v.manifestId || null, v.lhcId || null, String(v.vehicleNo || '').toUpperCase().replace(/[^A-Z0-9]/g, '') || null, String(v.driverName || '').trim() || null, mobile,
      v.fromBranchId || null, v.toBranchId || null, c.mode, userId || null).lastInsertRowid;
  const t = trip(id);
  try {
    const r = await call(c, t, 'CONSENT', c.consent_method || 'POST', c.consent_path, c.consent_body);
    const ref = c.mode === 'SIMULATOR' ? r.ref : (pick(r, 'id') || pick(r, 'data.id') || pick(r, 'requestId') || pick(r, 'data.requestId') || null);
    const cs = consentOf(c, r);
    db.prepare(`UPDATE tracking_trips SET provider_ref = ?, consent = ?, status = ?, consent_at = CASE WHEN ? = 'TRACKING' THEN datetime('now','localtime') END WHERE id = ?`)
      .run(ref ? String(ref) : null, cs.raw == null ? 'REQUESTED' : String(cs.raw), cs.state === 'OK' ? 'TRACKING' : 'CONSENT_PENDING', cs.state === 'OK' ? 'TRACKING' : '', id);
  } catch (e) { db.prepare('DELETE FROM tracking_pings WHERE trip_id = ?').run(id); db.prepare(`UPDATE tracking_trips SET status = 'STOPPED', stopped_at = datetime('now','localtime'), stop_reason = ? WHERE id = ?`).run('Could not start: ' + e.message, id); throw e; }
  return trip(id);
}
async function checkConsent(id) {
  const c = config(); const t = trip(id); if (!t || t.status !== 'CONSENT_PENDING') return t;
  if (!c.status_path && c.mode !== 'SIMULATOR') return t; // provider pushes consent / locations instead
  const r = await call(c, t, 'STATUS', c.status_method || 'GET', c.status_path, null);
  const cs = consentOf(c, r);
  db.prepare(`UPDATE tracking_trips SET consent = ?, status = ?, consent_at = CASE WHEN ? = 'OK' THEN datetime('now','localtime') ELSE consent_at END, last_poll_at = datetime('now','localtime') WHERE id = ?`)
    .run(cs.raw == null ? t.consent : String(cs.raw), cs.state === 'OK' ? 'TRACKING' : cs.state === 'DENIED' ? 'CONSENT_DENIED' : 'CONSENT_PENDING', cs.state, id);
  return trip(id);
}
async function locate(id, source = 'POLL') {
  const c = config(); let t = trip(id); if (!t) throw new TrackError('Trip not found.');
  if (t.status === 'CONSENT_PENDING') { t = await checkConsent(id); if (t.status !== 'TRACKING') return { t, point: null }; }
  if (t.status !== 'TRACKING') throw new TrackError('This trip is not being tracked.');
  try {
    const r = await call(c, t, 'LOCATION', c.location_method || 'GET', c.location_path, c.location_body);
    const p = pointOf(c, r);
    db.prepare(`UPDATE tracking_trips SET last_poll_at = datetime('now','localtime'), last_error = ? WHERE id = ?`).run(p ? null : 'No location fix in the reply (phone switched off or out of coverage?)', id);
    if (p) addPing(t, p, source);
    return { t: trip(id), point: p };
  } catch (e) { db.prepare(`UPDATE tracking_trips SET last_poll_at = datetime('now','localtime'), last_error = ? WHERE id = ?`).run(e.message, id); throw e; }
}
async function stop(id, userId, reason) {
  const c = config(); const t = trip(id); if (!t) throw new TrackError('Trip not found.');
  if (!['CONSENT_PENDING', 'TRACKING'].includes(t.status)) throw new TrackError('This trip is already stopped.');
  let note = null;
  if (c.mode === 'SIMULATOR' || c.stop_path) { try { await call(c, t, 'STOP', c.stop_method || 'POST', c.stop_path, c.stop_body); } catch (e) { note = ' (provider not told: ' + e.message + ')'; } }
  db.prepare(`UPDATE tracking_trips SET status = 'STOPPED', stopped_by = ?, stopped_at = datetime('now','localtime'), stop_reason = ? WHERE id = ?`).run(userId || null, (String(reason || '').trim() || 'Stopped') + (note || ''), id);
  return trip(id);
}
// Locations pushed by the provider to /tracking/hook/<secret>: one object or a list
function webhook(body) {
  const c = config(); const list = Array.isArray(body) ? body : Array.isArray(body && body.data) ? body.data : [body];
  let saved = 0; const unknown = [];
  for (const item of list) {
    const mobile = cleanMobile(pick(item, 'mobile') || pick(item, 'msisdn') || pick(item, 'phone') || pick(item, 'mobileNumber'));
    const t = db.prepare(`SELECT * FROM tracking_trips WHERE mobile = ? AND status IN ('CONSENT_PENDING','TRACKING') ORDER BY id DESC LIMIT 1`).get(mobile);
    if (!t) { unknown.push(mobile); continue; }
    const cs = pick(item, c.status_json || 'consent');
    if (cs !== undefined && inList(cs, c.denied_values)) { db.prepare(`UPDATE tracking_trips SET status = 'CONSENT_DENIED', consent = ? WHERE id = ?`).run(String(cs), t.id); continue; }
    if (cs !== undefined && inList(cs, c.approved_values) && t.status === 'CONSENT_PENDING') db.prepare(`UPDATE tracking_trips SET status = 'TRACKING', consent = ?, consent_at = datetime('now','localtime') WHERE id = ?`).run(String(cs), t.id);
    const p = pointOf({ ...c, mode: 'LIVE' }, item) || pointOf({ ...c, mode: 'LIVE', lat_json: 'lat', lng_json: 'lng', time_json: 'time', address_json: 'address' }, item);
    if (p && addPing(trip(t.id), p, 'WEBHOOK')) saved++;
  }
  logT(null, 'WEBHOOK', true, { request: JSON.stringify(body).slice(0, 2000), response: `saved ${saved}` });
  return { saved, unknown };
}
// Background: check consent of pending trips and fetch locations when due
let busy = false;
async function poll() {
  const c = config(); if (c.mode === 'OFF' || busy) return { checked: 0 };
  busy = true; let checked = 0;
  try {
    const due = db.prepare(`SELECT id, status FROM tracking_trips WHERE status IN ('CONSENT_PENDING','TRACKING') AND env = ?
      AND (last_poll_at IS NULL OR last_poll_at <= datetime('now','localtime', ?))`).all(c.mode, `-${c.interval_min} minutes`);
    for (const d of due) { try { await locate(d.id); checked++; } catch (e) { if (e.network) break; } }
  } finally { busy = false; }
  return { checked };
}
function schedule() { setInterval(() => { poll().catch((e) => console.error('Vehicle tracking:', e.message)); }, 60000).unref(); }

// ---------- reading ----------
function enrich(t) {
  const c = config(); const now = Date.now(); const ageH = t.last_at ? (now - new Date(t.last_at.replace(' ', 'T') + '+05:30').getTime()) / 3600000 : null;
  const left = t.last_lat != null && t.to_lat != null ? Math.round(haversine({ lat: t.last_lat, lng: t.last_lng }, { lat: t.to_lat, lng: t.to_lng }) * ROAD) : null;
  const alerts = [];
  if (t.status === 'TRACKING' && (ageH == null ? (now - new Date(t.started_at.replace(' ', 'T') + '+05:30').getTime()) / 3600000 > c.stale_hours : ageH > c.stale_hours)) alerts.push(`no location for ${ageH == null ? 'a long time' : Math.floor(ageH) + ' h'} — phone off or out of coverage?`);
  if (t.status === 'CONSENT_PENDING' && (now - new Date(t.started_at.replace(' ', 'T') + '+05:30').getTime()) / 3600000 > 2) alerts.push('driver has not given consent — call the driver to reply Y');
  if (t.status === 'TRACKING' && t.last_at) {
    const since = db.prepare(`SELECT lat, lng, at FROM tracking_pings WHERE trip_id = ? AND at >= datetime(?, ?) ORDER BY at`).all(t.id, t.last_at, `-${c.halt_hours} hours`);
    const first = db.prepare('SELECT MIN(at) a FROM tracking_pings WHERE trip_id = ?').get(t.id).a;
    if (first && first <= db.prepare('SELECT datetime(?, ?) d').get(t.last_at, `-${c.halt_hours} hours`).d && since.length >= 2 && since.every((p) => haversine(p, { lat: t.last_lat, lng: t.last_lng }) < 2) && left != null && left > 10) alerts.push(`halted at the same place for ${c.halt_hours}+ h`);
  }
  const eta = left != null && t.status === 'TRACKING' ? Math.round((left / c.km_per_day) * 24) : null;
  return { ...t, ageH, kmLeft: left, eta, etaText: eta == null ? null : eta < 48 ? `${eta} h` : `${Math.round(eta / 24)} days`, alerts };
}
const active = () => db.prepare(`SELECT id FROM tracking_trips WHERE status IN ('CONSENT_PENDING','TRACKING') ORDER BY started_at DESC`).all().map((x) => enrich(trip(x.id)));
const recent = (limit = 50) => db.prepare(`SELECT id FROM tracking_trips WHERE status NOT IN ('CONSENT_PENDING','TRACKING') ORDER BY id DESC LIMIT ${Number(limit)}`).all().map((x) => trip(x.id));
const pings = (id) => db.prepare('SELECT * FROM tracking_pings WHERE trip_id = ? ORDER BY at').all(id);
const forManifest = (mid) => db.prepare('SELECT id FROM tracking_trips WHERE manifest_id = ? ORDER BY id DESC').all(mid).map((x) => enrich(trip(x.id)));
// Last known place of the vehicle carrying a GR (for the GR page and the public tracking page)
function forGr(grId) {
  const t = db.prepare(`SELECT t.id FROM tracking_trips t JOIN manifest_items mi ON mi.manifest_id = t.manifest_id JOIN grs g ON g.id = mi.gr_id
    WHERE mi.gr_id = ? AND t.last_at IS NOT NULL AND g.status = 'IN_TRANSIT' ORDER BY t.id DESC LIMIT 1`).get(grId);
  return t ? enrich(trip(t.id)) : null;
}
const log = (limit = 100) => db.prepare(`SELECT * FROM tracking_log ORDER BY id DESC LIMIT ${Number(limit)}`).all();
module.exports = { MODE, STATUS, TrackError, config, saveConfig, newWebhookSecret, start, stop, locate, checkConsent, webhook, poll, schedule, active, recent, trip, pings, enrich, forManifest, forGr, log,
  cleanMobile, haversine, setSimulator, simulator, _pick: pick, _toSql: toSql };
