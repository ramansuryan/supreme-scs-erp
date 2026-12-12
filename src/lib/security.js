// Login security: approved devices, account lock-out after wrong passwords, logout after inactivity.
// A website cannot read a computer's hardware id, so each browser on each desktop / laptop gets a long random
// "device key" in a cookie the first time someone logs in from it; the admin approves that device (for one user
// or for everyone who uses that computer). Users who must use approved devices can then log in only there.
const crypto = require('crypto');
const db = require('../db');

const addCol = (t, c, d) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
addCol('users', 'device_check', "TEXT NOT NULL DEFAULT 'DEFAULT'"); // DEFAULT (company setting) | ON | OFF
addCol('users', 'failed_logins', 'INTEGER NOT NULL DEFAULT 0');
addCol('users', 'locked_until', 'TEXT');
db.exec(`
CREATE TABLE IF NOT EXISTS security_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1), device_check TEXT NOT NULL DEFAULT 'OFF', idle_minutes INTEGER NOT NULL DEFAULT 30,
  lock_attempts INTEGER NOT NULL DEFAULT 5, lock_minutes INTEGER NOT NULL DEFAULT 15, updated_by INTEGER, updated_at TEXT
);
INSERT OR IGNORE INTO security_settings(id) VALUES (1);
CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, name TEXT, status TEXT NOT NULL DEFAULT 'PENDING',
  all_users INTEGER NOT NULL DEFAULT 0, user_agent TEXT, first_ip TEXT, last_ip TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime')), approved_by INTEGER, approved_at TEXT, revoked_by INTEGER, revoked_at TEXT, revoke_reason TEXT,
  last_seen_at TEXT, last_user_id INTEGER
);
CREATE TABLE IF NOT EXISTS device_users (
  device_id INTEGER NOT NULL REFERENCES devices(id), user_id INTEGER NOT NULL REFERENCES users(id), status TEXT NOT NULL DEFAULT 'PENDING',
  requested_at TEXT DEFAULT (datetime('now','localtime')), decided_by INTEGER, decided_at TEXT, PRIMARY KEY (device_id, user_id)
);
CREATE TABLE IF NOT EXISTS login_attempts (
  id INTEGER PRIMARY KEY, at TEXT DEFAULT (datetime('now','localtime')), username TEXT, user_id INTEGER, ip TEXT, device_id INTEGER, ok INTEGER, reason TEXT
);
`);

const COOKIE = 'erp_device';
const settings = () => db.prepare('SELECT * FROM security_settings WHERE id = 1').get();
function saveSettings(v, userId) {
  const old = settings();
  const n = (x, lo, hi, d) => { const k = Number(x); return Number.isFinite(k) && k >= lo && k <= hi ? Math.round(k) : d; };
  db.prepare(`UPDATE security_settings SET device_check = ?, idle_minutes = ?, lock_attempts = ?, lock_minutes = ?, updated_by = ?, updated_at = datetime('now','localtime') WHERE id = 1`)
    .run(v.device_check === 'ON' ? 'ON' : 'OFF', n(v.idle_minutes, 5, 720, old.idle_minutes), n(v.lock_attempts, 3, 20, old.lock_attempts), n(v.lock_minutes, 5, 1440, old.lock_minutes), userId || null);
}
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
function readCookie(req) {
  const m = String(req.headers.cookie || '').split(';').map((s) => s.trim()).find((s) => s.startsWith(COOKIE + '='));
  const v = m ? decodeURIComponent(m.slice(COOKIE.length + 1)) : null;
  return v && /^[A-Za-z0-9_-]{40,64}$/.test(v) ? v : null;
}
function setCookie(res, token) {
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: 'lax', secure: process.env.COOKIE_SECURE === 'true', maxAge: 10 * 365 * 24 * 3600 * 1000, path: '/' });
}
const deviceOf = (req) => { const t = readCookie(req); return t ? db.prepare('SELECT * FROM devices WHERE token_hash = ?').get(hash(t)) : null; };
// "Chrome on Windows" from the browser's description of itself (shown to the admin)
function describe(ua) {
  const s = String(ua || '');
  const b = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'Browser';
  const o = /Windows/.test(s) ? 'Windows' : /Android/.test(s) ? 'Android' : /iPhone|iPad/.test(s) ? 'iPhone / iPad' : /Mac OS X/.test(s) ? 'Mac' : /Linux/.test(s) ? 'Linux' : 'unknown system';
  return `${b} on ${o}`;
}
const needsDevice = (u) => (u.device_check === 'ON' ? true : u.device_check === 'OFF' ? false : settings().device_check === 'ON');
function allowed(device, userId) {
  if (!device || device.status !== 'APPROVED') return false;
  if (device.all_users) return true;
  return !!db.prepare(`SELECT 1 FROM device_users WHERE device_id = ? AND user_id = ? AND status = 'APPROVED'`).get(device.id, userId);
}
// A browser with no device key gets one now (so a request can be raised for it)
function ensureDevice(req, res) {
  let d = deviceOf(req);
  if (d) return d;
  const token = crypto.randomBytes(32).toString('base64url');
  const id = db.prepare('INSERT INTO devices(token_hash, name, user_agent, first_ip, last_ip) VALUES (?,?,?,?,?)').run(hash(token), describe(req.get('user-agent')), String(req.get('user-agent') || '').slice(0, 300), req.ip, req.ip).lastInsertRowid;
  setCookie(res, token);
  d = db.prepare('SELECT * FROM devices WHERE id = ?').get(id);
  return d;
}
function requestAccess(device, userId) {
  db.prepare(`INSERT INTO device_users(device_id, user_id) VALUES (?, ?) ON CONFLICT(device_id, user_id) DO UPDATE SET requested_at = CASE WHEN status = 'PENDING' THEN datetime('now','localtime') ELSE requested_at END`).run(device.id, userId);
  return db.prepare('SELECT status FROM device_users WHERE device_id = ? AND user_id = ?').get(device.id, userId).status;
}
const touch = (device, req, userId) => db.prepare(`UPDATE devices SET last_seen_at = datetime('now','localtime'), last_ip = ?, last_user_id = ? WHERE id = ?`).run(req.ip, userId, device.id);
const logAttempt = (v) => db.prepare('INSERT INTO login_attempts(username, user_id, ip, device_id, ok, reason) VALUES (?,?,?,?,?,?)').run(v.username || null, v.userId || null, v.ip || null, v.deviceId || null, v.ok ? 1 : 0, v.reason || null);

// ---------- lock-out ----------
const nowSql = () => db.prepare(`SELECT datetime('now','localtime') n`).get().n;
const isLocked = (u) => !!(u.locked_until && u.locked_until > nowSql());
function wrongPassword(u) {
  const s = settings(); const n = (u.failed_logins || 0) + 1;
  if (n >= s.lock_attempts) { db.prepare(`UPDATE users SET failed_logins = 0, locked_until = datetime('now','localtime', ?) WHERE id = ?`).run(`+${s.lock_minutes} minutes`, u.id); return { locked: true, minutes: s.lock_minutes }; }
  db.prepare('UPDATE users SET failed_logins = ? WHERE id = ?').run(n, u.id);
  return { locked: false, left: s.lock_attempts - n };
}
const goodLogin = (u) => db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(u.id);
const unlock = (userId) => db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(userId);

// ---------- admin ----------
function devicesList() {
  const rows = db.prepare(`SELECT d.*, lu.name AS last_user, ab.name AS approved_name FROM devices d LEFT JOIN users lu ON lu.id = d.last_user_id LEFT JOIN users ab ON ab.id = d.approved_by
    WHERE d.status <> 'PENDING' OR EXISTS (SELECT 1 FROM device_users x WHERE x.device_id = d.id) ORDER BY d.id DESC`).all();
  const users = db.prepare(`SELECT du.*, u.name, u.username FROM device_users du JOIN users u ON u.id = du.user_id`).all();
  return rows.map((d) => ({ ...d, users: users.filter((x) => x.device_id === d.id) }));
}
const pendingCount = () => db.prepare(`SELECT COUNT(*) n FROM device_users du JOIN devices d ON d.id = du.device_id WHERE du.status = 'PENDING' AND d.status <> 'REVOKED'`).get().n;
function approve(deviceId, { userId, allUsers, name }, adminId) {
  const d = db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId); if (!d) throw new Error('Device not found');
  db.transaction(() => {
    db.prepare(`UPDATE devices SET status = 'APPROVED', name = COALESCE(?, name), all_users = CASE WHEN ? THEN 1 ELSE all_users END, approved_by = ?, approved_at = datetime('now','localtime'), revoked_at = NULL, revoke_reason = NULL WHERE id = ?`)
      .run(name ? String(name).slice(0, 80) : null, allUsers ? 1 : 0, adminId, deviceId);
    if (userId) db.prepare(`INSERT INTO device_users(device_id, user_id, status, decided_by, decided_at) VALUES (?,?, 'APPROVED', ?, datetime('now','localtime'))
      ON CONFLICT(device_id, user_id) DO UPDATE SET status = 'APPROVED', decided_by = excluded.decided_by, decided_at = excluded.decided_at`).run(deviceId, userId, adminId);
  })();
}
function reject(deviceId, userId, adminId) {
  db.prepare(`UPDATE device_users SET status = 'REJECTED', decided_by = ?, decided_at = datetime('now','localtime') WHERE device_id = ? AND user_id = ?`).run(adminId, deviceId, userId);
}
function revoke(deviceId, reason, adminId) {
  db.prepare(`UPDATE devices SET status = 'REVOKED', revoked_by = ?, revoked_at = datetime('now','localtime'), revoke_reason = ? WHERE id = ?`).run(adminId, String(reason || '').slice(0, 200) || 'Blocked', deviceId);
}
const rename = (deviceId, name) => db.prepare('UPDATE devices SET name = ? WHERE id = ?').run(String(name || '').trim().slice(0, 80) || null, deviceId);
// When the admin switches device checks on, the computer they are using is approved for them, so they are not locked out
function approveCurrentFor(req, res, user) {
  const d = ensureDevice(req, res);
  if (!allowed(d, user.id)) approve(d.id, { userId: user.id, name: d.status === 'APPROVED' ? null : `${user.name}'s computer (${describe(req.get('user-agent'))})` }, user.id);
  return d;
}
const attempts = (limit = 50) => db.prepare(`SELECT a.*, d.name AS device_name FROM login_attempts a LEFT JOIN devices d ON d.id = a.device_id ORDER BY a.id DESC LIMIT ${Number(limit)}`).all();
module.exports = { COOKIE, settings, saveSettings, deviceOf, ensureDevice, needsDevice, allowed, requestAccess, touch, logAttempt, isLocked, wrongPassword, goodLogin, unlock,
  devicesList, pendingCount, approve, reject, revoke, rename, approveCurrentFor, attempts, describe };
