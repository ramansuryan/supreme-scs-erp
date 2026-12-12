// Audit trail viewer: every change with user, time and old → new values; integrity check; CSV for auditors
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const trail = require('../lib/audit-trail');
const { requirePerm } = require('../lib/auth');

router.use(requirePerm('audit'));
const fmt = (v) => (v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

// Confidential agreements: hidden from the trail unless the viewer has the Agreements right
const HIDE_AG = `NOT (tbl = 'warehouse_agreements' OR (tbl = 'attachments' AND json_extract(COALESCE(new_data, old_data), '$.entity') = 'agreement'))`;
function query(q, limit, ag) {
  const w = []; const p = [];
  if (!ag) w.push(HIDE_AG);
  if (/^\d{4}-\d{2}-\d{2}$/.test(q.from || '')) { w.push('at >= ?'); p.push(q.from); }
  if (/^\d{4}-\d{2}-\d{2}$/.test(q.to || '')) { w.push('at < ?'); p.push(h.addDays(q.to, 1)); }
  if (q.user) { w.push('username = ?'); p.push(q.user); }
  if (q.tbl) { w.push('tbl = ?'); p.push(q.tbl); }
  if (q.action) { w.push('action = ?'); p.push(q.action); }
  if (q.ref) { w.push('(doc_ref = ? OR doc_ref LIKE ?)'); p.push(q.ref.trim(), '%' + q.ref.trim() + '%'); }
  if (!q.all) w.push(`tbl NOT IN ('doc_series','system')`);
  return db.prepare(`SELECT * FROM edit_log ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC ${limit ? 'LIMIT ' + limit : ''}`).all(...p);
}
router.get('/', (req, res) => {
  const q = req.query;
  if (q.format === 'csv') {
    const out = [];
    query(q, 0, h.can(req.session.user, 'agreements')).forEach((r) => trail.diff(r).forEach((d) => out.push({ id: r.id, at: r.at, user: r.username, ip: r.ip, screen: r.path, type: trail.LABEL[r.tbl] || r.tbl, ref: r.doc_ref, row: r.row_id, action: r.action, field: d.field, old: fmt(d.old), new: fmt(d.new), hash: r.hash })));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="audit-trail-${q.from || 'all'}-${q.to || h.today()}.csv"`);
    return res.send('\uFEFF' + h.toCSV([['id', 'Log no.'], ['at', 'Date & time (IST)'], ['user', 'User'], ['ip', 'IP address'], ['screen', 'Screen / action'], ['type', 'Record type'], ['ref', 'Document / record'], ['row', 'Record id'], ['action', 'Change'], ['field', 'Field'], ['old', 'Old value'], ['new', 'New value'], ['hash', 'Hash']].map(([key, label]) => ({ key, label })), out));
  }
  const rows = query(q, 300, h.can(req.session.user, 'agreements')).map((r) => ({ ...r, changes: trail.diff(r) }));
  const users = db.prepare('SELECT DISTINCT username FROM edit_log WHERE username IS NOT NULL ORDER BY username').all().map((x) => x.username);
  const tbls = db.prepare('SELECT DISTINCT tbl FROM edit_log ORDER BY tbl').all().map((x) => x.tbl).filter((t) => t !== 'warehouse_agreements' || h.can(req.session.user, 'agreements'));
  const total = db.prepare('SELECT COUNT(*) n, MIN(at) first FROM edit_log').get();
  res.render('audit/index', { title: 'Audit trail', rows, q, users, tbls, LABEL: trail.LABEL, total, fmt });
});
router.get('/verify', (req, res) => {
  const v = trail.verify();
  h.audit(req, 'AUDIT_VERIFY', 'edit_log', null, { ok: v.ok, entries: v.entries });
  res.render('audit/verify', { title: 'Audit trail check', v });
});
// Who opened which screen, report or file, and when
const pv = require('../lib/page-views');
router.get('/views', (req, res) => {
  const q = { ...req.query }; if (!q.from && !q.to) { q.from = h.addDays(h.today(), -6); q.to = h.today(); }
  const ag = h.can(req.session.user, 'agreements');
  if (q.format === 'csv') {
    const rows = pv.query(q, { limit: 0, agreements: ag });
    const esc = (v) => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
    const lines = [['Date & time (IST)', 'User', 'Branch', 'What', 'Screen / report', 'Address', 'Filters', 'File', 'Seconds on screen', 'IP address', 'Computer'].join(',')]
      .concat(rows.map((r) => [r.at, r.username, r.branch_name, pv.KIND[r.kind], r.screen, r.path, r.query, r.file_name, r.seconds, r.ip, r.device_id ? `D-${r.device_id} ${r.device_name || ''}` : ''].map(esc).join(',')));
    h.audit(req, 'EXPORT', 'page_views', null, { from: q.from, to: q.to, user: q.user || null, rows: rows.length });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="screen-access-${q.from || ''}-${q.to || ''}.csv"`);
    return res.send('\ufeff' + lines.join('\n'));
  }
  res.render('audit/views', { title: 'Screen & report access', rows: pv.query(q, { limit: 1000, agreements: ag }), summary: pv.summary(q, ag), q, KIND: pv.KIND,
    users: db.prepare('SELECT username, name FROM users ORDER BY name').all() });
});
router.get('/activity', (req, res) => {
  const rows = db.prepare(`SELECT a.*, u.username FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ${h.can(req.session.user, 'agreements') ? '' : "WHERE COALESCE(a.entity, '') <> 'warehouse_agreements'"} ORDER BY a.id DESC LIMIT 500`).all();
  res.render('audit/activity', { title: 'Activity log', rows });
});
module.exports = router;
