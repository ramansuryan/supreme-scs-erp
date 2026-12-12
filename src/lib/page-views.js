// Screen and report access log: who opened which screen or report, when, with which filters, from which
// IP and computer, and every file downloaded or document opened. Kept permanently; cannot be changed or deleted.
const crypto = require('crypto');
const db = require('../db');

db.exec(`
CREATE TABLE IF NOT EXISTS page_views (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL DEFAULT (datetime('now','localtime')), user_id INTEGER, username TEXT, branch_id INTEGER,
  kind TEXT NOT NULL, screen TEXT, path TEXT, query TEXT, file_name TEXT, ip TEXT, device_id INTEGER, session TEXT, status INTEGER
);
CREATE INDEX IF NOT EXISTS ix_page_views_at ON page_views(at);
CREATE INDEX IF NOT EXISTS ix_page_views_user ON page_views(user_id, at);
CREATE TRIGGER IF NOT EXISTS page_views_no_update BEFORE UPDATE ON page_views BEGIN SELECT RAISE(ABORT, 'The screen access log cannot be changed.'); END;
CREATE TRIGGER IF NOT EXISTS page_views_no_delete BEFORE DELETE ON page_views BEGIN SELECT RAISE(ABORT, 'The screen access log cannot be deleted.'); END;
`);

const KIND = { SCREEN: 'Opened screen', REPORT: 'Opened report', DOWNLOAD: 'Downloaded file', DOCUMENT: 'Opened document', PRINT: 'Printed' };
const REPORTISH = /^\/(reports|gst|tds|accounts\/(trial-balance|pl|balance-sheet|books|ledgers\/\d+)|costcentre\/(report|\d+)|warehouse\/report|brs|audit|credit|ewaybill\/expiring)(\/|$|\?)/;
const ins = db.prepare('INSERT INTO page_views(user_id, username, branch_id, kind, screen, path, query, file_name, ip, device_id, session, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
const fileOf = (cd) => { const m = String(cd || '').match(/filename\*=UTF-8''([^;]+)|filename="?([^";]+)"?/i); try { return m ? decodeURIComponent(m[1] || m[2]) : null; } catch (e) { return m[1] || m[2]; } };
// Query string kept as filters, minus anything secret-looking
function cleanQuery(q) {
  const out = {};
  Object.entries(q || {}).forEach(([k, v]) => { if (!/csrf|token|password|secret/i.test(k)) out[k] = String(Array.isArray(v) ? v.join(',') : v).slice(0, 200); });
  return Object.keys(out).length ? JSON.stringify(out) : null;
}

// Middleware (after login): remembers the title a page renders with, and writes one row when the answer has gone out
function middleware(req, res, next) {
  if (req.method !== 'GET' || !req.session || !req.session.user) return next();
  const fullPath = req.path; const query = req.query; // read now: routers shorten req.url while they work
  const render = res.render.bind(res);
  res.render = (view, opts, cb) => { if (opts && opts.title) res.locals._screen = opts.title; return render(view, opts, cb); };
  res.on('finish', () => {
    try {
      if (res.statusCode >= 400 && res.statusCode !== 403) return;
      const type = String(res.get('Content-Type') || ''); const cd = res.get('Content-Disposition');
      const p = fullPath; let kind = null;
      if (/^\/docs\/file\//.test(p)) kind = 'DOCUMENT';
      else if (cd && /attachment/i.test(cd)) kind = 'DOWNLOAD';
      else if (/text\/html/.test(type) && res.statusCode === 200) kind = /\/print$/.test(p) ? 'PRINT' : REPORTISH.test(p) ? 'REPORT' : 'SCREEN';
      else if (res.statusCode === 403 && /text\/html/.test(type)) kind = 'SCREEN';
      if (!kind) return;
      const u = req.session.user || {};
      const dev = require('./security').deviceOf(req);
      ins.run(u.id || null, u.username || null, req.session.branchId || null, kind, res.locals._screen || null, p.slice(0, 300), cleanQuery(query),
        kind === 'DOWNLOAD' || kind === 'DOCUMENT' ? fileOf(cd) : null, req.ip, dev ? dev.id : null,
        crypto.createHash('sha256').update(String(req.sessionID)).digest('hex').slice(0, 12), res.statusCode);
    } catch (e) { console.error('Screen access log:', e.message); }
  });
  next();
}

// Confidential agreements are hidden from people without that right
const HIDE_AG = `NOT (v.path LIKE '/warehouse/agreement%' OR v.path LIKE '/warehouse/%/agreement%' OR v.path LIKE '/docs/agreement/%' OR COALESCE(v.screen, '') LIKE 'Document (agreement)%')`;
function query(q, { limit = 500, agreements = false } = {}) {
  const w = []; const p = [];
  if (!agreements) w.push(HIDE_AG);
  if (/^\d{4}-\d{2}-\d{2}$/.test(q.from || '')) { w.push('v.at >= ?'); p.push(q.from); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(q.to || '')) { w.push("v.at < date(?, '+1 day')"); p.push(q.to); }
  if (q.user) { w.push('v.username = ?'); p.push(String(q.user)); }
  if (KIND[q.kind]) { w.push('v.kind = ?'); p.push(q.kind); }
  if (q.q) { w.push('(v.screen LIKE ? OR v.path LIKE ? OR v.file_name LIKE ?)'); const s = '%' + String(q.q).trim() + '%'; p.push(s, s, s); }
  // time on screen = until the same login opened the next screen (at most 30 minutes)
  return db.prepare(`SELECT * FROM (SELECT v.*, b.name AS branch_name, d.name AS device_name,
      MIN(1800, CAST((julianday(LEAD(v.at) OVER (PARTITION BY v.session ORDER BY v.id)) - julianday(v.at)) * 86400 AS INTEGER)) AS seconds
    FROM page_views v LEFT JOIN branches b ON b.id = v.branch_id LEFT JOIN devices d ON d.id = v.device_id ${w.length ? 'WHERE ' + w.join(' AND ') : ''}) x
    ORDER BY x.id DESC ${limit ? 'LIMIT ' + Number(limit) : ''}`).all(...p);
}
function summary(q, agreements) {
  const rows = query(q, { limit: 0, agreements });
  const by = new Map();
  rows.forEach((r) => {
    const k = r.username || '—'; const s = by.get(k) || { user: k, screens: 0, reports: 0, downloads: 0, first: r.at, last: r.at, top: new Map() };
    if (r.kind === 'REPORT') s.reports++; else if (r.kind === 'DOWNLOAD' || r.kind === 'DOCUMENT' || r.kind === 'PRINT') s.downloads++; else s.screens++;
    if (r.at < s.first) s.first = r.at; if (r.at > s.last) s.last = r.at;
    const name = r.file_name || r.screen || r.path; s.top.set(name, (s.top.get(name) || 0) + 1); by.set(k, s);
  });
  return [...by.values()].map((s) => ({ ...s, top: [...s.top.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3) })).sort((a, b) => b.screens + b.reports - a.screens - a.reports);
}
module.exports = { KIND, middleware, query, summary };
