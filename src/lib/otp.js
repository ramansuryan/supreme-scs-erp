// One-time password (OTP) at login, sent by SMS (any Indian SMS gateway: MSG91, Textlocal or custom) or by email (SMTP).
// The code is never stored: only a salted hash, valid for a few minutes, with limited tries and resends.
const crypto = require('crypto');
const db = require('../db');
const gov = require('./gov-api'); // for sealing secrets at rest

const addCol = (t, c, d) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
addCol('users', 'otp_check', "TEXT NOT NULL DEFAULT 'DEFAULT'"); // DEFAULT (company setting) | ON | OFF
addCol('users', 'otp_channel', 'TEXT'); // SMS | EMAIL — last used, offered first
db.exec(`
CREATE TABLE IF NOT EXISTS otp_config (
  id INTEGER PRIMARY KEY CHECK (id = 1), required TEXT NOT NULL DEFAULT 'OFF', test_mode INTEGER NOT NULL DEFAULT 0,
  sms_enabled INTEGER NOT NULL DEFAULT 0, email_enabled INTEGER NOT NULL DEFAULT 0,
  length INTEGER NOT NULL DEFAULT 6, valid_minutes INTEGER NOT NULL DEFAULT 5, max_tries INTEGER NOT NULL DEFAULT 5, resend_seconds INTEGER NOT NULL DEFAULT 30, max_sends INTEGER NOT NULL DEFAULT 5,
  sms_provider TEXT DEFAULT 'MSG91', sms_method TEXT DEFAULT 'POST', sms_url TEXT, sms_headers TEXT, sms_body_type TEXT DEFAULT 'NONE', sms_body TEXT,
  sms_success_path TEXT, sms_success_value TEXT, sms_key TEXT, sms_template TEXT, sms_sender TEXT, sms_message TEXT,
  smtp_host TEXT, smtp_port INTEGER DEFAULT 587, smtp_secure INTEGER DEFAULT 0, smtp_user TEXT, smtp_pass TEXT, smtp_from TEXT, email_subject TEXT,
  updated_by INTEGER, updated_at TEXT
);
INSERT OR IGNORE INTO otp_config(id) VALUES (1);
CREATE TABLE IF NOT EXISTS otp_challenges (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), channel TEXT NOT NULL, sent_to TEXT, code_hash TEXT, salt TEXT,
  expires_at INTEGER, tries INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'SENT', error TEXT, ip TEXT, test_code TEXT,
  created_at TEXT DEFAULT (datetime('now','localtime')), created_ms INTEGER, verified_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_otp_user ON otp_challenges(user_id, created_ms);
`);

const PRESETS = {
  MSG91: { sms_method: 'POST', sms_url: 'https://control.msg91.com/api/v5/otp?template_id={{template}}&mobile={{mobile91}}&otp={{otp}}&otp_expiry={{minutes}}', sms_headers: '{"authkey":"{{key}}","Accept":"application/json"}',
    sms_body_type: 'NONE', sms_body: '', sms_success_path: 'type', sms_success_value: 'success' },
  TEXTLOCAL: { sms_method: 'POST', sms_url: 'https://api.textlocal.in/send/', sms_headers: '', sms_body_type: 'FORM',
    sms_body: '{"apikey":"{{key}}","numbers":"{{mobile91}}","sender":"{{sender}}","message":"{{message}}"}', sms_success_path: 'status', sms_success_value: 'success' },
};
class OtpError extends Error { constructor(m) { super(m); this.userMessage = m; } }
const config = () => db.prepare('SELECT * FROM otp_config WHERE id = 1').get();
function saveConfig(v, userId) {
  const old = config();
  const keep = (k) => (v[k] === undefined ? old[k] : (String(v[k]).trim() === '' ? null : String(v[k]).trim()));
  const n = (k, lo, hi) => { const x = Number(v[k]); return Number.isFinite(x) && x >= lo && x <= hi ? Math.round(x) : old[k]; };
  const preset = v.sms_preset && PRESETS[v.sms_preset] ? PRESETS[v.sms_preset] : {};
  const get = (k) => (preset[k] !== undefined ? preset[k] || null : keep(k));
  db.prepare(`UPDATE otp_config SET required = ?, test_mode = ?, sms_enabled = ?, email_enabled = ?, length = ?, valid_minutes = ?, max_tries = ?, resend_seconds = ?, max_sends = ?,
    sms_provider = ?, sms_method = ?, sms_url = ?, sms_headers = ?, sms_body_type = ?, sms_body = ?, sms_success_path = ?, sms_success_value = ?, sms_key = ?, sms_template = ?, sms_sender = ?, sms_message = ?,
    smtp_host = ?, smtp_port = ?, smtp_secure = ?, smtp_user = ?, smtp_pass = ?, smtp_from = ?, email_subject = ?, updated_by = ?, updated_at = datetime('now','localtime') WHERE id = 1`)
    .run(v.required === undefined ? old.required : v.required === 'ON' ? 'ON' : 'OFF', v.test_mode === undefined ? old.test_mode : (v.test_mode === '1' ? 1 : 0),
      v.sms_enabled === undefined ? old.sms_enabled : (v.sms_enabled === '1' ? 1 : 0), v.email_enabled === undefined ? old.email_enabled : (v.email_enabled === '1' ? 1 : 0),
      n('length', 4, 8), n('valid_minutes', 1, 30), n('max_tries', 3, 10), n('resend_seconds', 15, 300), n('max_sends', 2, 20),
      v.sms_preset || keep('sms_provider'), get('sms_method') || 'POST', get('sms_url'), get('sms_headers'), get('sms_body_type') || 'NONE', get('sms_body'), get('sms_success_path'), get('sms_success_value'),
      v.sms_key ? gov._crypto.seal(v.sms_key) : old.sms_key, keep('sms_template'), keep('sms_sender'), keep('sms_message'),
      keep('smtp_host'), n('smtp_port', 1, 65535), v.smtp_secure === undefined ? old.smtp_secure : (v.smtp_secure === '1' ? 1 : 0), keep('smtp_user'),
      v.smtp_pass ? gov._crypto.seal(v.smtp_pass) : old.smtp_pass, keep('smtp_from'), keep('email_subject'), userId || null);
}

// ---------- who, where ----------
const mobileOf = (u) => { const d = String(u.phone || '').replace(/\D/g, ''); const m = d.length === 12 && d.startsWith('91') ? d.slice(2) : d.length === 11 && d.startsWith('0') ? d.slice(1) : d; return /^[6-9]\d{9}$/.test(m) ? m : null; };
const emailOf = (u) => (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(u.email || '').trim()) ? String(u.email).trim() : null);
const needsOtp = (u) => (u.otp_check === 'ON' ? true : u.otp_check === 'OFF' ? false : config().required === 'ON');
function channelsFor(u) {
  const c = config(); const out = [];
  if ((c.sms_enabled || c.test_mode) && mobileOf(u)) out.push({ ch: 'SMS', to: mobileOf(u), masked: '******' + mobileOf(u).slice(-4) });
  if ((c.email_enabled || c.test_mode) && emailOf(u)) { const e = emailOf(u); const [a, d] = e.split('@'); out.push({ ch: 'EMAIL', to: e, masked: `${a.slice(0, 2)}***@${d}` }); }
  if (u.otp_channel) out.sort((x, y) => (x.ch === u.otp_channel ? -1 : y.ch === u.otp_channel ? 1 : 0));
  return out;
}

// ---------- sending ----------
const fill = (tpl, vars, enc) => String(tpl || '').replace(/\{\{(\w+)\}\}/g, (m, k) => (vars[k] == null ? '' : enc(String(vars[k]))));
const pick = (o, path) => String(path || '').split('.').filter(Boolean).reduce((x, k) => (x == null ? undefined : x[k]), o);
async function sendSms(c, to, code, company) {
  const vars = { mobile: to, mobile91: '91' + to, otp: code, key: gov._crypto.unseal(c.sms_key) || '', template: c.sms_template || '', sender: c.sms_sender || '', minutes: c.valid_minutes, company };
  vars.message = fill(c.sms_message || '{{otp}} is your OTP to log in to {{company}} ERP. It is valid for {{minutes}} minutes. Do not share it.', vars, (s) => s);
  if (!c.sms_url) throw new OtpError('SMS is not set up (Admin → Devices & login security → OTP).');
  const url = fill(c.sms_url, vars, encodeURIComponent);
  let headers = {}; if (c.sms_headers) { try { headers = JSON.parse(fill(c.sms_headers, vars, (s) => JSON.stringify(s).slice(1, -1))); } catch (e) { throw new OtpError('The SMS headers setting is not valid JSON.'); } }
  let body;
  if (c.sms_body_type !== 'NONE' && c.sms_body) {
    let o; try { o = JSON.parse(fill(c.sms_body, vars, (s) => JSON.stringify(s).slice(1, -1))); } catch (e) { throw new OtpError('The SMS body setting is not valid JSON.'); }
    if (c.sms_body_type === 'FORM') { body = new URLSearchParams(o).toString(); headers['Content-Type'] = 'application/x-www-form-urlencoded'; } else { body = JSON.stringify(o); headers['Content-Type'] = 'application/json'; }
  }
  let r; let text;
  try { r = await fetch(url, { method: c.sms_method || 'POST', headers, body, signal: AbortSignal.timeout(20000) }); text = await r.text(); } catch (e) { throw new OtpError(`SMS gateway not reachable (${e.cause?.code || e.name}).`); }
  let json = null; try { json = JSON.parse(text); } catch (e) { /* not JSON */ }
  if (!r.ok) throw new OtpError(`SMS gateway answered HTTP ${r.status}${json && (json.message || json.errors) ? ': ' + JSON.stringify(json.message || json.errors).slice(0, 120) : ''}.`);
  if (c.sms_success_path && String(pick(json, c.sms_success_path)).toLowerCase() !== String(c.sms_success_value || '').toLowerCase()) {
    throw new OtpError(`SMS gateway did not accept the message: ${String(text).slice(0, 160)}`);
  }
}
let transportFactory = (opts) => require('nodemailer').createTransport(opts);
const setTransportFactory = (f) => { transportFactory = f; };
async function sendEmail(c, to, code, company) {
  if (!c.smtp_host || !c.smtp_from) throw new OtpError('Email is not set up (Admin → Devices & login security → OTP).');
  const t = transportFactory({ host: c.smtp_host, port: c.smtp_port, secure: !!c.smtp_secure, auth: c.smtp_user ? { user: c.smtp_user, pass: gov._crypto.unseal(c.smtp_pass) || '' } : undefined, connectionTimeout: 15000, greetingTimeout: 15000 });
  try {
    await t.sendMail({ from: c.smtp_from, to, subject: (c.email_subject || 'Your {{company}} ERP login code').replace('{{company}}', company),
      text: `Your one-time code to log in to the ${company} ERP is ${code}.\n\nIt is valid for ${c.valid_minutes} minutes. If you did not try to log in, tell your administrator.`,
      html: `<p>Your one-time code to log in to the ${company} ERP is</p><p style="font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p><p>It is valid for ${c.valid_minutes} minutes. If you did not try to log in, tell your administrator.</p>` });
  } catch (e) { throw new OtpError(`Email could not be sent (${e.code || e.message}).`); }
}
const hashCode = (code, salt) => crypto.createHash('sha256').update(salt + ':' + code).digest('hex');

// Create and send a code; returns the challenge (with the code itself only in practice mode)
async function issue(u, channel, ip) {
  const c = config(); const chans = channelsFor(u); const ch = chans.find((x) => x.ch === channel) || chans[0];
  if (!ch) throw new OtpError('OTP login is on, but your user has no mobile number or email the ERP can send a code to. Ask the administrator to add one.');
  const now = Date.now();
  const recent = db.prepare('SELECT COUNT(*) n, MAX(created_ms) last FROM otp_challenges WHERE user_id = ? AND created_ms > ?').get(u.id, now - 15 * 60000);
  if (recent.n >= c.max_sends) throw new OtpError(`Too many codes asked for. Wait 15 minutes and try again.`);
  if (recent.last && now - recent.last < c.resend_seconds * 1000) throw new OtpError(`Wait ${Math.ceil((c.resend_seconds * 1000 - (now - recent.last)) / 1000)} seconds before asking for another code.`);
  db.prepare(`UPDATE otp_challenges SET status = 'REPLACED' WHERE user_id = ? AND status = 'SENT'`).run(u.id);
  const code = String(crypto.randomInt(0, 10 ** c.length)).padStart(c.length, '0'); const salt = crypto.randomBytes(8).toString('hex');
  const id = db.prepare('INSERT INTO otp_challenges(user_id, channel, sent_to, code_hash, salt, expires_at, ip, test_code, created_ms) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(u.id, ch.ch, ch.masked, hashCode(code, salt), salt, now + c.valid_minutes * 60000, ip || null, c.test_mode ? code : null, now).lastInsertRowid;
  const company = (db.prepare('SELECT name FROM company WHERE id = 1').get() || {}).name || 'Company';
  if (!c.test_mode) {
    try { if (ch.ch === 'SMS') await sendSms(c, ch.to, code, company); else await sendEmail(c, ch.to, code, company); } catch (e) {
      db.prepare(`UPDATE otp_challenges SET status = 'SEND_FAILED', error = ? WHERE id = ?`).run(e.message.slice(0, 300), id); throw e;
    }
  }
  db.prepare('UPDATE users SET otp_channel = ? WHERE id = ?').run(ch.ch, u.id);
  return { id, channel: ch.ch, masked: ch.masked, testCode: c.test_mode ? code : null, minutes: c.valid_minutes };
}
// Check a code typed in: 'OK' | 'WRONG' (tries left) | 'DEAD' (expired, used up or replaced)
function verify(challengeId, userId, code) {
  const c = config(); const x = db.prepare('SELECT * FROM otp_challenges WHERE id = ? AND user_id = ?').get(challengeId, userId);
  if (!x || x.status !== 'SENT') return { result: 'DEAD', why: 'This code is no longer valid. Ask for a new one.' };
  if (Date.now() > x.expires_at) { db.prepare(`UPDATE otp_challenges SET status = 'EXPIRED' WHERE id = ?`).run(x.id); return { result: 'DEAD', why: 'The code has expired. Ask for a new one.' }; }
  const want = Buffer.from(x.code_hash, 'hex'); const got = Buffer.from(hashCode(String(code || '').replace(/\D/g, ''), x.salt), 'hex');
  if (crypto.timingSafeEqual(want, got)) { db.prepare(`UPDATE otp_challenges SET status = 'VERIFIED', verified_at = datetime('now','localtime'), test_code = NULL WHERE id = ?`).run(x.id); return { result: 'OK' }; }
  const tries = x.tries + 1;
  if (tries >= c.max_tries) { db.prepare(`UPDATE otp_challenges SET tries = ?, status = 'FAILED', test_code = NULL WHERE id = ?`).run(tries, x.id); return { result: 'DEAD', why: 'Too many wrong codes. Log in again.' }; }
  db.prepare('UPDATE otp_challenges SET tries = ? WHERE id = ?').run(tries, x.id);
  return { result: 'WRONG', left: c.max_tries - tries };
}
const challenge = (id) => db.prepare('SELECT id, user_id, channel, sent_to, status, test_code, expires_at FROM otp_challenges WHERE id = ?').get(id);
// Settings page: send a test code to oneself
async function testSend(u, channel) {
  const c = { ...config(), test_mode: 0 }; const ch = channelsFor({ ...u, otp_channel: channel }).find((x) => x.ch === channel) || (channel === 'SMS' ? (mobileOf(u) && { ch: 'SMS', to: mobileOf(u) }) : (emailOf(u) && { ch: 'EMAIL', to: emailOf(u) }));
  if (!ch) throw new OtpError(channel === 'SMS' ? 'Add your mobile number to your user first.' : 'Add your email to your user first.');
  const company = (db.prepare('SELECT name FROM company WHERE id = 1').get() || {}).name || 'Company';
  if (channel === 'SMS') await sendSms(c, ch.to, '123456', company); else await sendEmail(c, ch.to, '123456', company);
  return ch.to;
}
const recent = (limit = 40) => db.prepare(`SELECT o.id, o.created_at, o.channel, o.sent_to, o.status, o.tries, o.error, o.ip, u.name, u.username FROM otp_challenges o JOIN users u ON u.id = o.user_id ORDER BY o.id DESC LIMIT ${Number(limit)}`).all();
module.exports = { PRESETS, OtpError, config, saveConfig, needsOtp, channelsFor, issue, verify, challenge, testSend, recent, mobileOf, emailOf, setTransportFactory };
