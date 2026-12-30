// Shared helpers: numbering, money, dates, permissions, audit
const crypto = require('crypto');
const db = require('../db');

// ---------- Dates & financial year (India: April–March) ----------
function today() {
  const d = new Date();
  const off = d.getTimezoneOffset() * 60000;
  return new Date(d - off).toISOString().slice(0, 10);
}
// Local date-time as SQLite's datetime('now','localtime') writes it
const nowLocal = () => db.prepare("SELECT datetime('now','localtime') n").get().n;
function fyOf(dateStr) {
  const d = new Date((dateStr || today()) + 'T00:00:00');
  const y = d.getFullYear();
  const start = d.getMonth() >= 3 ? y : y - 1;
  return String(start % 100).padStart(2, '0') + String((start + 1) % 100).padStart(2, '0'); // e.g. 2627
}
function fyLabel(dateStr) {
  const f = fyOf(dateStr);
  return `20${f.slice(0, 2)}-20${f.slice(2)}`;
}
function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + Number(n || 0));
  return d.toISOString().slice(0, 10);
}
function daysBetween(a, b) {
  return Math.round((new Date(b + 'T00:00:00Z') - new Date(a + 'T00:00:00Z')) / 86400000);
}
function fmtDate(s) {
  if (!s) return '';
  const [y, m, d] = String(s).slice(0, 10).split('-');
  return d && m && y ? `${d}-${m}-${y}` : s;
}

// ---------- Document numbering: PREFIX/BRANCH/FY/000001 ----------
const nextNoStmt = db.prepare(`
  INSERT INTO doc_series(prefix, branch_code, fy, last_no) VALUES (?, ?, ?, 1)
  ON CONFLICT(prefix, branch_code, fy) DO UPDATE SET last_no = last_no + 1
  RETURNING last_no`);
const TAX_DOCS = ['GR', 'IN', 'CN', 'DN'];
function nextDocNo(prefix, branchId, dateStr) {
  const br = db.prepare('SELECT code FROM branches WHERE id = ?').get(branchId);
  const code = br ? br.code : 'HO';
  const fy = fyOf(dateStr);
  const { last_no } = nextNoStmt.get(prefix, code, fy);
  const seq = String(last_no).padStart(5, '0');
  if (!TAX_DOCS.includes(prefix)) return `${prefix}/${code}/${fy}/${seq}`;
  // GST tax documents (GR used as invoice, bills, credit/debit notes): at most 16 characters, letters/digits/ / and -
  const c = [`${prefix}/${code}/${fy}/${seq}`, `${prefix}${code}/${fy}/${seq}`, `${prefix}${code}${fy}/${seq}`, `${prefix}${code}${fy}${seq}`, `${prefix}${code}${fy}${last_no}`];
  return c.find((x) => x.length <= 16) || c[c.length - 1].slice(-16);
}

// ---------- Money ----------
function r2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function money(n) {
  return (Number(n) || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function num(v) { const n = parseFloat(v); return isFinite(n) ? n : 0; }

const ONES = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten', 'Eleven',
  'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
function twoDigits(n) { return n < 20 ? ONES[n] : TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : ''); }
function threeDigits(n) {
  const h = Math.floor(n / 100), rest = n % 100;
  return (h ? ONES[h] + ' Hundred' + (rest ? ' ' : '') : '') + (rest ? twoDigits(rest) : '');
}
function inWordsInt(n) {
  if (n === 0) return 'Zero';
  const parts = [];
  const crore = Math.floor(n / 10000000); n %= 10000000;
  const lakh = Math.floor(n / 100000); n %= 100000;
  const thousand = Math.floor(n / 1000); n %= 1000;
  if (crore) parts.push(inWordsInt(crore) + ' Crore');
  if (lakh) parts.push(twoDigits(lakh) + ' Lakh');
  if (thousand) parts.push(twoDigits(thousand) + ' Thousand');
  if (n) parts.push(threeDigits(n));
  return parts.join(' ');
}
function amountInWords(amount) {
  const a = r2(amount);
  const rupees = Math.floor(a);
  const paise = Math.round((a - rupees) * 100);
  return 'Rupees ' + inWordsInt(rupees) + (paise ? ' and ' + twoDigits(paise) + ' Paise' : '') + ' Only';
}

// ---------- Roles & permissions ----------
// Roles and rights live in the database (see lib/rights.js); these helpers read them.
const rights = () => require('./rights');
function can(user, perm) {
  if (!user) return false;
  const r = rights().getRole(user.role);
  if (!r) return false;
  return !!r.all_access || r.perms.includes(perm);
}
function allBranches(user) {
  const r = user && rights().getRole(user.role);
  return !!(r && (r.all_access || r.all_branches));
}
const roleLabel = (code) => (rights().getRole(code) || { label: code }).label;
const ROLES = new Proxy({}, { get: (t, k) => rights().getRole(k), ownKeys: () => [...rights().roles().keys()], getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }) });

// ---------- Audit ----------
const auditStmt = db.prepare('INSERT INTO audit_log(user_id, action, entity, entity_id, details) VALUES (?,?,?,?,?)');
function audit(req, action, entity, entityId, details) {
  auditStmt.run(req.session?.user?.id || null, action, entity, entityId || null,
    details ? (typeof details === 'string' ? details : JSON.stringify(details)) : null);
}
const grEventStmt = db.prepare('INSERT INTO gr_events(gr_id, event, branch_id, details, user_id) VALUES (?,?,?,?,?)');
function grEvent(req, grId, event, branchId, details) {
  grEventStmt.run(grId, event, branchId || null, details || null, req.session?.user?.id || null);
}

// ---------- CSV ----------
function toCSV(columns, rows) {
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    let s = String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const lines = [columns.map((c) => esc(c.label)).join(',')];
  for (const r of rows) lines.push(columns.map((c) => esc(r[c.key])).join(','));
  return '\uFEFF' + lines.join('\r\n');
}

// Validate outbound API base URLs (SSRF + plaintext HTTP guard)
function isSafeApiUrl(raw, { requireHttps = false } = {}) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (requireHttps ? u.protocol !== 'https:' : !['https:', 'http:'].includes(u.protocol)) return false;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host === '0.0.0.0' || host === '::1') return false;
  if (/^(127\.|10\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) return false;
  return true;
}

function token() { return crypto.randomBytes(24).toString('hex'); }

module.exports = {
  nowLocal,
  today, fyOf, fyLabel, addDays, daysBetween, fmtDate, nextDocNo, r2, money, num, amountInWords,
  ROLES, roleLabel, can, allBranches, audit, grEvent, toCSV, isSafeApiUrl, token,
};
