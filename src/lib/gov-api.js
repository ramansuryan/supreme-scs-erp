// Government portals: e-invoice (IRP, NIC API v1.04 auth / v1.03 core) and e-way bill (NIC API v1.03).
// Handles login per GSTIN, the RSA + AES-256 encryption both portals require, token caching, retry on expired
// token, and a permanent log of every call. Works direct with NIC (eligible taxpayers) or through a GSP that
// passes the NIC API through (base URL + extra headers from the GSP).
const crypto = require('crypto');
const db = require('../db');

db.exec(`
CREATE TABLE IF NOT EXISTS gov_api_config (
  kind TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'OFF', base_url TEXT, auth_path TEXT, api_path TEXT,
  client_id TEXT, client_secret TEXT, public_key TEXT, extra_headers TEXT, updated_by INTEGER, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS gov_api_users (
  kind TEXT NOT NULL, gstin TEXT NOT NULL, username TEXT NOT NULL, password TEXT NOT NULL, PRIMARY KEY (kind, gstin)
);
CREATE TABLE IF NOT EXISTS gov_api_tokens (
  kind TEXT NOT NULL, gstin TEXT NOT NULL, mode TEXT NOT NULL, token TEXT, sek TEXT, expires_at TEXT, PRIMARY KEY (kind, gstin, mode)
);
CREATE TABLE IF NOT EXISTS gov_api_log (
  id INTEGER PRIMARY KEY, at TEXT DEFAULT (datetime('now','localtime')), kind TEXT, mode TEXT, gstin TEXT, action TEXT, ref TEXT,
  ok INTEGER, http_status INTEGER, ms INTEGER, request TEXT, response TEXT, error TEXT, user_id INTEGER
);
CREATE INDEX IF NOT EXISTS ix_gov_api_log_ref ON gov_api_log(ref);
CREATE TRIGGER IF NOT EXISTS gov_api_log_no_update BEFORE UPDATE ON gov_api_log BEGIN SELECT RAISE(ABORT, 'The portal call log cannot be changed.'); END;
CREATE TRIGGER IF NOT EXISTS gov_api_log_no_delete BEFORE DELETE ON gov_api_log BEGIN SELECT RAISE(ABORT, 'The portal call log cannot be deleted.'); END;
`);

const KIND = { EINV: 'E-invoice (IRP)', EWB: 'E-way bill' };
const MODE = { OFF: 'Off', SIMULATOR: 'Simulator (practice, nothing sent)', SANDBOX: 'Sandbox (government test system)', PRODUCTION: 'Production (live)' };
// Default addresses. Production URLs come with your production credentials (NIC or your GSP) — enter them on the settings page.
const DEFAULTS = {
  EINV: { SANDBOX: { base_url: 'https://einv-apisandbox.nic.in', auth_path: '/eivital/v1.04/auth', api_path: '/eicore/v1.03' },
    PRODUCTION: { base_url: '', auth_path: '/eivital/v1.04/auth', api_path: '/eicore/v1.03' } },
  EWB: { SANDBOX: { base_url: 'https://einv-apisandbox.nic.in', auth_path: '/ewaybillapi/v1.03/auth', api_path: '/ewaybillapi/v1.03/ewayapi' },
    PRODUCTION: { base_url: '', auth_path: '/v1.03/auth', api_path: '/v1.03/ewayapi' } },
};
['EINV', 'EWB'].forEach((k) => db.prepare(`INSERT OR IGNORE INTO gov_api_config(kind, mode, base_url, auth_path, api_path) VALUES (?, 'OFF', ?, ?, ?)`)
  .run(k, DEFAULTS[k].SANDBOX.base_url, DEFAULTS[k].SANDBOX.auth_path, DEFAULTS[k].SANDBOX.api_path));

class ApiError extends Error {
  constructor(message, codes = [], extra = {}) { super(message); this.userMessage = message; this.codes = codes; Object.assign(this, extra); }
}

// ---------- secrets at rest (passwords, client secret, SEK) ----------
function vaultKey() {
  const k = process.env.GOV_API_KEY;
  if (k && /^[0-9a-f]{64}$/i.test(k)) return Buffer.from(k, 'hex');
  return crypto.createHash('sha256').update('supreme-gov-api|' + (process.env.SESSION_SECRET || 'dev-only-change-me')).digest();
}
function seal(text) {
  if (text === null || text === undefined || text === '') return null;
  const iv = crypto.randomBytes(12); const c = crypto.createCipheriv('aes-256-gcm', vaultKey(), iv);
  const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return 'v1:' + Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
}
function unseal(s) {
  if (!s) return null;
  try {
    const b = Buffer.from(String(s).replace(/^v1:/, ''), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', vaultKey(), b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch (e) { throw new ApiError('Saved portal credentials cannot be read (the server key changed). Enter the password / client secret again on the API settings page.'); }
}

// ---------- the encryption the portals require ----------
function normalisePem(k) {
  const t = String(k || '').trim();
  if (!t) return null;
  if (/BEGIN (PUBLIC KEY|CERTIFICATE|RSA PUBLIC KEY)/.test(t)) return t;
  const body = t.replace(/\s+/g, '');
  return `-----BEGIN PUBLIC KEY-----\n${body.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
}
const rsaEncrypt = (pem, buf) => crypto.publicEncrypt({ key: crypto.createPublicKey(pem), padding: crypto.constants.RSA_PKCS1_PADDING }, buf).toString('base64');
function aes(key, buf, decrypt) {
  const c = decrypt ? crypto.createDecipheriv('aes-256-ecb', key, null) : crypto.createCipheriv('aes-256-ecb', key, null);
  return Buffer.concat([c.update(buf), c.final()]);
}
const encryptJson = (sek, obj) => aes(sek, Buffer.from(JSON.stringify(obj), 'utf8')).toString('base64');
function decryptJson(sek, data) {
  const plain = aes(sek, Buffer.from(String(data), 'base64'), true).toString('utf8');
  try { return JSON.parse(plain); } catch (e) { /* some responses are Base64(JSON) before encryption */ }
  try { return JSON.parse(Buffer.from(plain, 'base64').toString('utf8')); } catch (e) { throw new ApiError('Could not read the portal reply (decryption gave unexpected data).'); }
}

// ---------- configuration ----------
function config(kind) {
  const c = db.prepare('SELECT * FROM gov_api_config WHERE kind = ?').get(kind);
  let extra = {};
  try { extra = c.extra_headers ? JSON.parse(c.extra_headers) : {}; } catch (e) { extra = {}; }
  return { ...c, extra };
}
const enabled = (kind) => config(kind).mode !== 'OFF';
const users = (kind) => db.prepare('SELECT kind, gstin, username FROM gov_api_users WHERE kind = ? ORDER BY gstin').all(kind);
function credentialsFor(kind, gstin) {
  const u = db.prepare('SELECT * FROM gov_api_users WHERE kind = ? AND gstin = ?').get(kind, gstin);
  if (!u && config(kind).mode === 'SIMULATOR') return { username: 'SIMULATOR', password: 'simulator' };
  if (!u) throw new ApiError(`No ${KIND[kind]} API user saved for GSTIN ${gstin}. Add it under Settings → Government portals.`);
  return { username: u.username, password: unseal(u.password) };
}
function saveConfig(kind, v, userId) {
  const old = config(kind);
  const mode = Object.keys(MODE).includes(v.mode) ? v.mode : 'OFF';
  db.prepare(`UPDATE gov_api_config SET mode = ?, base_url = ?, auth_path = ?, api_path = ?, client_id = ?, client_secret = ?, public_key = ?, extra_headers = ?, updated_by = ?, updated_at = datetime('now','localtime') WHERE kind = ?`)
    .run(mode, v.base_url ?? old.base_url, v.auth_path ?? old.auth_path, v.api_path ?? old.api_path, v.client_id ?? old.client_id,
      v.client_secret ? seal(v.client_secret) : old.client_secret, v.public_key !== undefined ? (normalisePem(v.public_key) || old.public_key) : old.public_key,
      v.extra_headers ?? old.extra_headers, userId || null, kind);
  if (mode !== old.mode || (v.base_url && v.base_url !== old.base_url)) db.prepare('DELETE FROM gov_api_tokens WHERE kind = ?').run(kind);
}
function saveUser(kind, gstin, username, password) {
  const ex = db.prepare('SELECT password FROM gov_api_users WHERE kind = ? AND gstin = ?').get(kind, gstin);
  if (!password && !ex) throw new ApiError('Enter the API password.');
  db.prepare('INSERT INTO gov_api_users(kind, gstin, username, password) VALUES (?,?,?,?) ON CONFLICT(kind, gstin) DO UPDATE SET username = excluded.username, password = excluded.password')
    .run(kind, gstin, username, password ? seal(password) : ex.password);
  db.prepare('DELETE FROM gov_api_tokens WHERE kind = ? AND gstin = ?').run(kind, gstin);
}
const removeUser = (kind, gstin) => { db.prepare('DELETE FROM gov_api_users WHERE kind = ? AND gstin = ?').run(kind, gstin); db.prepare('DELETE FROM gov_api_tokens WHERE kind = ? AND gstin = ?').run(kind, gstin); };

// ---------- transport ----------
let simulator = null; // set by gov-mock when the simulator is used
function setSimulator(s) { simulator = s; }
const redact = (o) => JSON.stringify(o, (k, v) => (/^(password|Password|client_secret|client-secret|AuthToken|authtoken|Sek|sek|Data|data|app_key|AppKey)$/.test(k) && typeof v === 'string' ? `[${v.length} chars]` : v));
async function http(cfg, method, path, headers, body) {
  if (cfg.mode === 'SIMULATOR') {
    if (!simulator) require('./gov-mock').useSimulator();
    return simulator.handle(cfg.kind, method, path, headers, body);
  }
  if (!cfg.base_url) throw new ApiError(`Set the ${KIND[cfg.kind]} API address (base URL) on the settings page.`);
  const url = cfg.base_url.replace(/\/+$/, '') + path;
  let r;
  try {
    r = await fetch(url, { method, headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers, ...cfg.extra },
      body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(Number(process.env.GOV_API_TIMEOUT_MS) || 45000) });
  } catch (e) {
    throw new ApiError(`Could not reach the ${KIND[cfg.kind]} portal (${e.name === 'TimeoutError' ? 'no reply in time' : e.cause?.code || e.message}). Check the internet connection and the API address; the portal may also be down — try again shortly.`, [], { network: true });
  }
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
  if (!json) throw new ApiError(`The ${KIND[cfg.kind]} portal replied with HTTP ${r.status} and no data${r.status === 403 || r.status === 401 ? ' — check the client id / secret and that this server\'s IP address is whitelisted' : ''}.`, [], { httpStatus: r.status });
  return { status: r.status, json };
}
function log(entry) {
  db.prepare('INSERT INTO gov_api_log(kind, mode, gstin, action, ref, ok, http_status, ms, request, response, error, user_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(entry.kind, entry.mode, entry.gstin || null, entry.action, entry.ref || null, entry.ok ? 1 : 0, entry.httpStatus || null, entry.ms || null,
      entry.request ? String(entry.request).slice(0, 20000) : null, entry.response ? String(entry.response).slice(0, 20000) : null, entry.error || null, entry.userId || null);
}

// ---------- error text ----------
function einvErrors(j) {
  const list = [].concat(j.ErrorDetails || j.errorDetails || []);
  return { codes: list.map((e) => String(e.ErrorCode || e.errorCode || '')), text: list.map((e) => `${e.ErrorCode || ''} ${e.ErrorMessage || e.errorMessage || ''}`.trim()).join('; ') };
}
function ewbErrors(j) {
  let codes = []; let text = '';
  const raw = j.error || j.errorCodes;
  if (raw) {
    let o = raw;
    if (typeof raw === 'string') { try { o = JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch (e) { try { o = JSON.parse(raw); } catch (e2) { o = { message: raw }; } } }
    codes = String(o.errorCodes || o.errorCode || '').split(',').map((s) => s.trim()).filter(Boolean);
    text = o.message || o.errorMessage || '';
  }
  if (j.info) { try { text += ' ' + Buffer.from(j.info, 'base64').toString('utf8'); } catch (e) { /* ignore */ } }
  return { codes, text: (codes.length ? `Error code${codes.length > 1 ? 's' : ''} ${codes.join(', ')}` : '') + (text ? ` ${text}` : '') };
}
const EWB_TOKEN_CODES = new Set(['238']); const EINV_TOKEN_CODES = new Set(['1005']);

// ---------- authentication ----------
async function authenticate(kind, gstin, ctx = {}, force = false) {
  const cfg = config(kind);
  if (cfg.mode === 'OFF') throw new ApiError(`${KIND[kind]} API is switched off. Turn it on under Settings → Government portals.`);
  if (!force) {
    const t = db.prepare('SELECT * FROM gov_api_tokens WHERE kind = ? AND gstin = ? AND mode = ?').get(kind, gstin, cfg.mode);
    if (t && t.expires_at > new Date(Date.now() + 5 * 60000).toISOString()) {
      try { return { cfg, token: t.token, sek: Buffer.from(unseal(t.sek), 'base64') }; } catch (e) { db.prepare('DELETE FROM gov_api_tokens WHERE kind = ? AND gstin = ?').run(kind, gstin); } // unreadable cached token: just log in again
    }
  }
  const cred = credentialsFor(kind, gstin);
  if (cfg.mode !== 'SIMULATOR' && !cfg.public_key) throw new ApiError(`Upload the ${KIND[kind]} portal's public key (publickey.pem from your API credentials page) on the settings page.`);
  const pem = cfg.mode === 'SIMULATOR' ? (simulator || require('./gov-mock').useSimulator()).publicKey : cfg.public_key;
  const appKey = crypto.randomBytes(32);
  const inner = kind === 'EINV'
    ? { UserName: cred.username, Password: cred.password, AppKey: appKey.toString('base64'), ForceRefreshAccessToken: !!force }
    : { action: 'ACCESSTOKEN', username: cred.username, password: cred.password, app_key: appKey.toString('base64') };
  const body = { Data: rsaEncrypt(pem, Buffer.from(Buffer.from(JSON.stringify(inner), 'utf8').toString('base64'))) };
  const sim = cfg.mode === 'SIMULATOR';
  const clientSecret = unseal(cfg.client_secret) || (sim ? 'SIMULATOR' : '');
  const headers = kind === 'EINV' ? { client_id: cfg.client_id || (sim ? 'SIMULATOR' : ''), client_secret: clientSecret, Gstin: gstin }
    : { 'client-id': cfg.client_id || (sim ? 'SIMULATOR' : ''), 'client-secret': clientSecret, gstin };
  const t0 = Date.now(); let r;
  try { r = await http(cfg, 'POST', cfg.auth_path, headers, body); } catch (e) { log({ kind, mode: cfg.mode, gstin, action: 'AUTH', ok: false, error: e.message, ms: Date.now() - t0, userId: ctx.userId }); throw e; }
  const j = r.json; let token; let sekEnc; let expiry;
  if (kind === 'EINV') {
    if (String(j.Status) !== '1') { const er = einvErrors(j); log({ kind, mode: cfg.mode, gstin, action: 'AUTH', ok: false, httpStatus: r.status, error: er.text, ms: Date.now() - t0, userId: ctx.userId }); throw new ApiError(`E-invoice portal login failed for ${gstin}: ${er.text || 'no reason given'}`, er.codes); }
    token = j.Data.AuthToken; sekEnc = j.Data.Sek;
    expiry = j.Data.TokenExpiry ? new Date(String(j.Data.TokenExpiry).replace(' ', 'T') + '+05:30').toISOString() : null;
  } else {
    if (String(j.status) !== '1') { const er = ewbErrors(j); log({ kind, mode: cfg.mode, gstin, action: 'AUTH', ok: false, httpStatus: r.status, error: er.text, ms: Date.now() - t0, userId: ctx.userId }); throw new ApiError(`E-way bill portal login failed for ${gstin}: ${er.text || 'no reason given'}`, er.codes); }
    token = j.authtoken; sekEnc = j.sek;
  }
  if (!token || !sekEnc) throw new ApiError('The portal login reply had no token.');
  const sek = aes(appKey, Buffer.from(sekEnc, 'base64'), true);
  if (!expiry || Number.isNaN(Date.parse(expiry))) expiry = new Date(Date.now() + (cfg.mode === 'SANDBOX' ? 55 : 350) * 60000).toISOString();
  db.prepare(`INSERT INTO gov_api_tokens(kind, gstin, mode, token, sek, expires_at) VALUES (?,?,?,?,?,?) ON CONFLICT(kind, gstin, mode) DO UPDATE SET token = excluded.token, sek = excluded.sek, expires_at = excluded.expires_at`)
    .run(kind, gstin, cfg.mode, token, seal(sek.toString('base64')), expiry);
  log({ kind, mode: cfg.mode, gstin, action: 'AUTH', ok: true, httpStatus: r.status, ms: Date.now() - t0, request: redact({ headers: Object.keys(headers), user: cred.username }), userId: ctx.userId });
  return { cfg, token, sek };
}

// ---------- calls ----------
// E-invoice: POST (payload encrypted) or GET; returns the decrypted Data, or throws ApiError with codes and InfoDtls
async function einv(gstin, method, path, payload, ctx = {}, retried = false) {
  const { cfg, token, sek } = await authenticate('EINV', gstin, ctx);
  const cred = credentialsFor('EINV', gstin);
  const headers = { client_id: cfg.client_id || '', client_secret: unseal(cfg.client_secret) || '', Gstin: gstin, user_name: cred.username, AuthToken: token };
  const t0 = Date.now(); let r;
  try { r = await http(cfg, method, cfg.api_path + path, headers, payload ? { Data: encryptJson(sek, payload) } : null); } catch (e) {
    log({ kind: 'EINV', mode: cfg.mode, gstin, action: ctx.action || path, ref: ctx.ref, ok: false, error: e.message, request: payload ? JSON.stringify(payload) : path, ms: Date.now() - t0, userId: ctx.userId }); throw e;
  }
  const j = r.json;
  if (String(j.Status) === '1') {
    const data = typeof j.Data === 'string' ? decryptJson(sek, j.Data) : j.Data;
    log({ kind: 'EINV', mode: cfg.mode, gstin, action: ctx.action || path, ref: ctx.ref, ok: true, httpStatus: r.status, ms: Date.now() - t0, request: payload ? JSON.stringify(payload) : path, response: JSON.stringify(data), userId: ctx.userId });
    return { data, info: j.InfoDtls };
  }
  const er = einvErrors(j);
  log({ kind: 'EINV', mode: cfg.mode, gstin, action: ctx.action || path, ref: ctx.ref, ok: false, httpStatus: r.status, ms: Date.now() - t0, request: payload ? JSON.stringify(payload) : path, response: JSON.stringify(j), error: er.text, userId: ctx.userId });
  if (!retried && er.codes.some((c) => EINV_TOKEN_CODES.has(c))) { await authenticate('EINV', gstin, ctx, true); return einv(gstin, method, path, payload, ctx, true); }
  throw new ApiError(er.text || 'The e-invoice portal refused the request.', er.codes, { info: j.InfoDtls });
}
// E-way bill: POST {action, data} or GET; returns decrypted data
async function ewb(gstin, action, payload, ctx = {}, retried = false, getPath = null) {
  const { cfg, token, sek } = await authenticate('EWB', gstin, ctx);
  const headers = { 'client-id': cfg.client_id || '', 'client-secret': unseal(cfg.client_secret) || '', gstin, authtoken: token };
  const t0 = Date.now(); let r;
  try { r = getPath ? await http(cfg, 'GET', cfg.api_path + getPath, headers, null) : await http(cfg, 'POST', cfg.api_path, headers, { action, data: encryptJson(sek, payload) }); } catch (e) {
    log({ kind: 'EWB', mode: cfg.mode, gstin, action, ref: ctx.ref, ok: false, error: e.message, request: JSON.stringify(payload || getPath), ms: Date.now() - t0, userId: ctx.userId }); throw e;
  }
  const j = r.json;
  if (String(j.status) === '1') {
    const data = typeof j.data === 'string' ? decryptJson(sek, j.data) : j.data;
    log({ kind: 'EWB', mode: cfg.mode, gstin, action, ref: ctx.ref, ok: true, httpStatus: r.status, ms: Date.now() - t0, request: JSON.stringify(payload || getPath), response: JSON.stringify(data), userId: ctx.userId });
    return data;
  }
  const er = ewbErrors(j);
  log({ kind: 'EWB', mode: cfg.mode, gstin, action, ref: ctx.ref, ok: false, httpStatus: r.status, ms: Date.now() - t0, request: JSON.stringify(payload || getPath), response: JSON.stringify(j), error: er.text, userId: ctx.userId });
  if (!retried && er.codes.some((c) => EWB_TOKEN_CODES.has(c))) { await authenticate('EWB', gstin, ctx, true); return ewb(gstin, action, payload, ctx, true, getPath); }
  throw new ApiError(er.text || 'The e-way bill portal refused the request.', er.codes);
}

async function testConnection(kind, gstin, userId) {
  db.prepare('DELETE FROM gov_api_tokens WHERE kind = ? AND gstin = ?').run(kind, gstin);
  const a = await authenticate(kind, gstin, { userId });
  return { mode: a.cfg.mode };
}
const recentLog = (limit = 200, where = '', params = []) => db.prepare(`SELECT l.*, u.name AS user_name FROM gov_api_log l LEFT JOIN users u ON u.id = l.user_id ${where} ORDER BY l.id DESC LIMIT ${Number(limit)}`).all(...params);

module.exports = { KIND, MODE, DEFAULTS, ApiError, config, enabled, users, saveConfig, saveUser, removeUser, authenticate, einv, ewb, testConnection, recentLog, setSimulator,
  _crypto: { rsaEncrypt, aes, encryptJson, decryptJson, normalisePem, seal, unseal } };
