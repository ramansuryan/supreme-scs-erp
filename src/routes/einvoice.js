// E-invoice: download JSON for the IRP, record IRNs
const router = require('express').Router();
const multer = require('multer');
const ExcelJS = require('exceljs');
const db = require('../db');
const h = require('../lib/helpers');
const ei = require('../lib/einvoice');
const eapi = require('../lib/einvoice-api');
const gov = require('../lib/gov-api');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('einvoice'));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
const range = (q) => [/^\d{4}-\d{2}-\d{2}$/.test(q.from || '') ? q.from : h.today().slice(0, 8) + '01', /^\d{4}-\d{2}-\d{2}$/.test(q.to || '') ? q.to : h.today()];

router.get('/', (req, res) => {
  const [from, to] = range(req.query);
  const docs = ei.documents(from, to).map((d) => ({ ...d, issues: ei.build(d).issues }));
  const company = db.prepare('SELECT einvoice_enabled FROM company WHERE id = 1').get();
  res.render('einvoice', { title: 'E-invoice (IRN)', docs, from, to, enabled: company.einvoice_enabled, api: gov.config('EINV').mode, MODE: gov.MODE, CANCEL_REASON: eapi.CANCEL_REASON });
});
router.post('/settings', requirePerm('users'), (req, res) => {
  db.prepare('UPDATE company SET einvoice_enabled = ? WHERE id = 1').run(req.body.enabled ? 1 : 0);
  req.flash('success', 'E-invoice setting saved.'); res.redirect('/einvoice');
});
router.post('/json', (req, res) => {
  const [from, to] = range(req.body);
  const want = new Set([].concat(req.body.doc || []));
  const docs = ei.documents(from, to).filter((d) => want.has(`${d.kind}:${d.id}`));
  if (!docs.length) throw userError('Tick the documents to export.');
  const built = docs.map((d) => ({ d, ...ei.build(d) }));
  const bad = built.filter((b) => b.issues.length);
  if (bad.length) throw userError(`Fix these first — ${bad.map((b) => `${b.d.doc_no}: ${b.issues.join(', ')}`).join(' | ')}`);
  h.audit(req, 'EINV_JSON', 'bills', null, { docs: docs.map((d) => d.doc_no) });
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="einvoice-${from}-to-${to}.json"`);
  res.send(JSON.stringify(built.length === 1 ? built[0].json : built.map((b) => b.json), null, 2));
});
router.post('/irn', (req, res) => {
  const docNo = String(req.body.doc_no || '').trim();
  const irn = String(req.body.irn || '').trim();
  if (irn && !/^[a-f0-9]{64}$/i.test(irn)) throw userError('IRN is a 64-character code.');
  const done = ei.saveIrn(docNo, irn || null, (req.body.ack_no || '').trim(), (req.body.ack_date || '').trim(), (req.body.signed_qr || '').trim());
  if (!done) throw userError('Document not found.');
  h.audit(req, irn ? 'IRN_SET' : 'IRN_CLEAR', 'bills', null, { docNo });
  req.flash('success', irn ? `IRN saved for ${docNo}.` : `IRN cleared for ${docNo} (cancelled on the portal).`);
  res.redirect('back' === req.body.back ? req.get('referer') : '/einvoice');
});
// Import the IRP / bulk-tool response: columns Document number, IRN, Ack No, Ack Date, Signed QR code (CSV/XLSX), or IRP JSON
router.post('/import', upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw userError('Choose the file.');
    const name = req.file.originalname.toLowerCase(); let rows = [];
    if (name.endsWith('.json')) {
      const j = JSON.parse(req.file.buffer.toString('utf8'));
      (Array.isArray(j) ? j : [j]).forEach((x) => { const d = x.data || x.Data || x; rows.push({ doc: d.DocNo || (d.DocDtls && d.DocDtls.No), irn: d.Irn, ack: d.AckNo, dt: d.AckDt, qr: d.SignedQRCode }); });
    } else {
      let table = [];
      if (name.endsWith('.xlsx')) { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(req.file.buffer); wb.worksheets[0].eachRow((r) => table.push(r.values.slice(1).map((v) => (v && typeof v === 'object' ? (v.text || v.result || '') : (v ?? ''))).map(String))); }
      else table = req.file.buffer.toString('utf8').replace(/^﻿/, '').split(/\r?\n/).filter(Boolean).map((l) => l.split(',').map((x) => x.replace(/^"|"$/g, '').trim()));
      const hi = table.findIndex((r) => r.some((c) => /irn/i.test(c)));
      if (hi < 0) throw userError('Could not find an IRN column in the file.');
      const col = (re) => table[hi].findIndex((c) => re.test(c));
      const ci = { doc: col(/doc.*(no|num)|invoice.*(no|num)/i), irn: col(/^irn$|irn\b/i), ack: col(/ack.*no/i), dt: col(/ack.*d(a)?t/i), qr: col(/signed.*qr|qr/i) };
      rows = table.slice(hi + 1).map((r) => ({ doc: r[ci.doc], irn: r[ci.irn], ack: ci.ack >= 0 ? r[ci.ack] : '', dt: ci.dt >= 0 ? r[ci.dt] : '', qr: ci.qr >= 0 ? r[ci.qr] : '' }));
    }
    let ok = 0; const missing = [];
    rows.filter((r) => r.doc && /^[a-f0-9]{64}$/i.test(r.irn || '')).forEach((r) => { if (ei.saveIrn(String(r.doc).trim(), r.irn, r.ack, r.dt, r.qr)) ok++; else missing.push(r.doc); });
    h.audit(req, 'IRN_IMPORT', 'bills', null, { ok, missing });
    req.flash(ok ? 'success' : 'error', `${ok} IRNs saved.${missing.length ? ' Not found in the ERP: ' + missing.join(', ') : ''}`);
    res.redirect('/einvoice');
  } catch (e) { next(e.userMessage ? e : userError('Could not read the file: ' + e.message)); }
});
// ---------- straight to the IRP through the API ----------
const back = (req, fallback) => { const r = req.get('referer') || ''; return /^https?:\/\/[^/]+\/(einvoice|billing|notes)\b/.test(r) ? r : fallback; };
const docLink = (kind, id) => (kind === 'BILL' ? '/billing/' + id : '/notes/' + id);
const flashResult = (req, r, what) => {
  if (r.ok.length) req.flash('success', `${what}: ${r.ok.length} done — ${r.ok.map((x) => `${x.doc}${x.duplicate ? ' (already on the portal, IRN taken back)' : ''}`).join(', ')}.`);
  if (r.failed.length) req.flash('error', `${r.failed.length} not done — ${r.failed.map((x) => `${x.doc}: ${x.error}`).join(' | ')}`);
};
router.post('/generate', async (req, res) => {
  const want = [].concat(req.body.doc || []).map((x) => { const [kind, id] = String(x).split(':'); return { kind, id: Number(id) }; }).filter((x) => ['BILL', 'NOTE'].includes(x.kind) && x.id);
  if (!want.length) throw userError('Tick the documents to send.');
  if (want.length > 100) throw userError('Send at most 100 documents at a time.');
  const r = await eapi.generateMany(want, { userId: req.session.user.id });
  h.audit(req, 'EINV_API_GENERATE', 'bills', null, { ok: r.ok.map((x) => x.doc), failed: r.failed });
  flashResult(req, r, 'IRN generated'); res.redirect(back(req, '/einvoice'));
});
const one = (kind) => { if (!['BILL', 'NOTE'].includes(kind)) throw userError('Not found', 404); return kind; };
router.post('/:kind/:id/generate', async (req, res) => {
  const kind = one(req.params.kind); const r = await eapi.generateMany([{ kind, id: Number(req.params.id) }], { userId: req.session.user.id });
  h.audit(req, 'EINV_API_GENERATE', kind === 'BILL' ? 'bills' : 'credit_notes', Number(req.params.id), { ok: r.ok.length, failed: r.failed });
  flashResult(req, r, 'IRN generated'); res.redirect(back(req, docLink(kind, req.params.id)));
});
router.post('/:kind/:id/refresh', async (req, res) => {
  const kind = one(req.params.kind);
  try { const r = await eapi.refresh(kind, Number(req.params.id), { userId: req.session.user.id }); req.flash('success', r.cancelled ? `${r.doc}: the IRN is cancelled on the portal; recorded.` : `${r.doc}: IRN details and QR code fetched from the portal.`); }
  catch (e) { if (!(e instanceof gov.ApiError)) throw e; req.flash('error', e.message); }
  res.redirect(back(req, docLink(kind, req.params.id)));
});
router.post('/:kind/:id/cancel', async (req, res) => {
  const kind = one(req.params.kind);
  try {
    const r = await eapi.cancel(kind, Number(req.params.id), Number(req.body.reason), req.body.remark, { userId: req.session.user.id });
    h.audit(req, 'EINV_API_CANCEL', kind === 'BILL' ? 'bills' : 'credit_notes', Number(req.params.id), { reason: req.body.reason, remark: req.body.remark });
    req.flash('success', `${r.doc}: IRN cancelled on the portal${r.cancelDate ? ' at ' + r.cancelDate : ''}. The document number cannot be used for a new IRN; ${kind === 'BILL' ? 'cancel the bill and raise a new one if needed' : 'raise a new note if needed'}.`);
  } catch (e) { if (!(e instanceof gov.ApiError)) throw e; req.flash('error', e.message); }
  res.redirect(back(req, docLink(kind, req.params.id)));
});
module.exports = router;
