// Import data from the old software: download template → upload → check → commit
const router = require('express').Router();
const multer = require('multer');
const ExcelJS = require('exceljs');
const db = require('../db');
const h = require('../lib/helpers');
const imp = require('../lib/imports');
require('../lib/imports-history');
const gt = require('../lib/gt-import');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('import'));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });
const kindOf = (k) => { if (!imp.T[k]) throw userError('Unknown import type.', 404); return k; };

router.get('/', (req, res) => {
  const counts = { branches: 'branches', customers: 'customers', vendors: 'vendors', vehicles: 'vehicles', drivers: 'drivers', tariffs: 'contracts' };
  const n = {}; Object.entries(counts).forEach(([k, t]) => { n[k] = db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c; });
  n.bills = db.prepare('SELECT COUNT(*) c FROM bills WHERE is_opening = 1').get().c;
  n.grs = db.prepare('SELECT COUNT(*) c FROM grs WHERE is_opening = 1').get().c;
  n.lhcs = db.prepare('SELECT COUNT(*) c FROM lhcs WHERE is_opening = 1').get().c;
  n.openings = db.prepare('SELECT COUNT(*) c FROM accounts WHERE opening != 0').get().c;
  n.gr_history = db.prepare('SELECT COUNT(*) c FROM grs WHERE is_opening = 0').get().c;
  n.bill_history = db.prepare(`SELECT COUNT(*) c FROM bills WHERE is_opening = 0 AND bill_type = 'INVOICE'`).get().c;
  n.note_history = db.prepare('SELECT COUNT(*) c FROM credit_notes').get().c;
  n.receipt_history = db.prepare('SELECT COUNT(*) c FROM money_receipts').get().c;
  n.lhc_history = db.prepare('SELECT COUNT(*) c FROM lhcs WHERE is_opening = 0').get().c;
  n.vendor_bills = db.prepare('SELECT COUNT(*) c FROM expenses').get().c;
  n.gt_gr_register = db.prepare('SELECT COUNT(*) c FROM grs WHERE gt_import = 1').get().c;
  n.cashbook = db.prepare(`SELECT COUNT(*) c FROM vouchers WHERE source = 'MANUAL' AND vtype != 'JOURNAL'`).get().c;
  n.vouchers = db.prepare(`SELECT COUNT(*) c FROM vouchers WHERE source = 'MANUAL' AND vtype = 'JOURNAL'`).get().c;
  const batches = db.prepare('SELECT b.*, u.name AS user_name FROM import_batches b LEFT JOIN users u ON u.id = b.created_by ORDER BY b.id DESC LIMIT 20').all();
  res.render('import/index', { title: 'Import data', T: imp.T, SECTIONS: imp.SECTIONS, n, batches, held: gt.heldCounts() });
});
router.get('/template/:kind.:ext', async (req, res) => {
  const kind = kindOf(req.params.kind); if (!imp.T[kind].sample.length) throw userError('No template for this one — upload the GreenTrans export as it is.', 404);
  const [head, sample] = imp.template(kind);
  if (req.params.ext === 'xlsx') {
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet(imp.T[kind].label.slice(0, 30).replace(/[\\/?*[\]:]/g, ' '));
    ws.addRow(head).font = { bold: true }; ws.addRow(sample).font = { italic: true, color: { argb: 'FF888888' } };
    ws.columns.forEach((c, i) => { c.width = Math.max(12, String(head[i]).length + 2); c.numFmt = '@'; });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="import-${kind}.xlsx"`);
    return wb.xlsx.write(res).then(() => res.end());
  }
  const q = (v) => (/[",\n]/.test(v) ? `"${String(v).replace(/"/g, '""')}"` : v);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="import-${kind}.csv"`);
  res.send('﻿' + [head, sample].map((r) => r.map(q).join(',')).join('\r\n') + '\r\n');
});
router.post('/:kind', upload.single('file'), async (req, res, next) => {
  try {
    const kind = kindOf(req.params.kind);
    if (!req.file) throw userError('Choose the file to upload.');
    const table = await imp.readTable(req.file.buffer, req.file.originalname);
    const { rows, missingCols } = imp.validate(kind, table);
    if (missingCols.length) throw userError(`These columns are missing from the file: ${missingCols.join(', ')}. Download the template to see the column names.`);
    if (!rows.length) throw userError('The file has no data rows.');
    const bad = rows.filter((r) => r.errors.length).length;
    const id = db.prepare('INSERT INTO import_batches (kind, filename, rows, ok, bad, created_by) VALUES (?,?,?,?,?,?)').run(kind, req.file.originalname, JSON.stringify(rows), rows.length - bad, bad, req.session.user.id).lastInsertRowid;
    res.redirect('/import/batch/' + id);
  } catch (e) { next(e.userMessage ? userError(e.userMessage) : e); }
});
const loadBatch = (id) => { const b = db.prepare('SELECT * FROM import_batches WHERE id = ?').get(id); if (!b) throw userError('Import not found.', 404); b.rows = JSON.parse(b.rows); return b; };
router.get('/batch/:id', (req, res) => {
  const b = loadBatch(req.params.id);
  const t = imp.T[b.kind];
  res.render('import/batch', { title: 'Check import', b, t, summary: b.status === 'PREVIEW' && t.summary ? t.summary(b.rows) : null, pcols: t.previewCols ? t.cols.filter((c) => t.previewCols.includes(c[0])) : t.cols });
});
router.post('/batch/:id/commit', (req, res) => {
  const b = loadBatch(req.params.id);
  if (b.status !== 'PREVIEW') throw userError('This file has already been imported or discarded.');
  const good = b.rows.filter((r) => !r.errors.length);
  if (b.bad && !req.body.skip_bad) throw userError('Some rows have problems. Fix the file and upload again, or tick "import only the good rows".');
  // re-check against the current data (something may have changed since the preview)
  const recheck = imp.validate(b.kind, [imp.T[b.kind].cols.map((c) => c[1]), ...good.map((r) => imp.T[b.kind].cols.map((c) => r.raw[c[0]] ?? ''))]).rows;
  const stale = recheck.filter((r) => r.errors.length);
  if (stale.length) throw userError(`Data changed since the check: ${stale.slice(0, 5).map((r) => r.errors.join('; ')).join(' | ')}. Upload the file again.`);
  const count = imp.commit(b.kind, recheck, req);
  const result = `${count.added} added, ${count.updated} updated${count.extra ? '; ' + count.extra : ''}${b.bad ? `, ${b.bad} rows skipped` : ''}`;
  db.prepare(`UPDATE import_batches SET status = 'DONE', result = ?, committed_at = datetime('now','localtime') WHERE id = ?`).run(result, b.id);
  h.audit(req, 'IMPORT', b.kind, b.id, result);
  req.flash('success', `${imp.T[b.kind].label}: ${result}.`);
  res.redirect('/import');
});
router.post('/batch/:id/discard', (req, res) => {
  db.prepare(`UPDATE import_batches SET status = 'DISCARDED' WHERE id = ? AND status = 'PREVIEW'`).run(req.params.id);
  res.redirect('/import');
});
module.exports = router;
