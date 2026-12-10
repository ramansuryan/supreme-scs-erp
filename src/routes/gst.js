// GST module: returns calendar, GSTR-1, GSTR-3B, state-wise, ITC set-off and payment
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const acc = require('../lib/accounts');
const tax = require('../lib/tax');
const { requirePerm, userError } = require('../lib/auth');
const multer = require('multer');
const g2b = require('../lib/gstr2b');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });

router.use(requirePerm('gst'));
const curPeriod = () => h.today().slice(0, 7);
const prevPeriod = () => { const [y, m] = curPeriod().split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };
function pick(req) {
  const regs = tax.registrations();
  const gstin = regs.some((r) => r.gstin === req.query.gstin) ? req.query.gstin : regs[0].gstin;
  const period = /^\d{4}-\d{2}$/.test(req.query.period || '') ? req.query.period : prevPeriod();
  return { regs, gstin, period, reg: regs.find((r) => r.gstin === gstin) };
}
const csv = (res, name, cols, rows) => { res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`); res.send(h.toCSV(cols, rows)); };
const returnRow = (gstin, period) => db.prepare('SELECT * FROM gst_returns WHERE gstin = ? AND period = ?').get(gstin, period) || {};
const periods = () => { const out = []; let p = curPeriod(); for (let i = 0; i < 15; i++) { out.push(p); const [y, m] = p.split('-').map(Number); p = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; } return out; };

// ---------- Dashboard / returns calendar ----------
router.get('/', (req, res) => {
  const regs = tax.registrations();
  const t = h.today();
  const ps = periods().slice(1, 7);
  const cal = regs.map((r) => ({ ...r, months: ps.map((p) => {
    const rr = returnRow(r.gstin, p); const nm = tax.nextMonth(p);
    return { p, label: tax.monthLabel(p), g1due: `${nm}-11`, g3due: `${nm}-20`, g1: rr.gstr1_filed_on, g3: rr.gstr3b_filed_on, paid: rr.payment_voucher_id || rr.setoff_voucher_id };
  }) }));
  const company = db.prepare('SELECT gstin FROM company WHERE id = 1').get();
  res.render('gst/index', { title: 'GST', cal, t, company, regs });
});

// ---------- GSTR-1 ----------
router.get('/gstr1', (req, res) => {
  const { regs, gstin, period } = pick(req);
  const g = tax.gstr1(gstin, period);
  const tbl = req.query.table;
  if (req.query.format === 'csv') {
    const d = (r) => ({ ...r, doc_date: h.fmtDate(r.doc_date), rcmFlag: r.rcm ? 'Y' : 'N', pos_code: Object.keys(acc.STATE_CODES).find((k) => acc.STATE_CODES[k] === r.pos) + '-' + r.pos });
    if (tbl === 'b2b') return csv(res, `GSTR1-B2B-${gstin}-${period}`, [{ key: 'gstin', label: 'GSTIN/UIN of Recipient' }, { key: 'name', label: 'Receiver Name' }, { key: 'doc_no', label: 'Invoice Number' }, { key: 'doc_date', label: 'Invoice date' },
      { key: 'doc_value', label: 'Invoice Value' }, { key: 'pos_code', label: 'Place Of Supply' }, { key: 'rcmFlag', label: 'Reverse Charge' }, { key: 'type', label: 'Invoice Type' }, { key: 'rate', label: 'Rate' },
      { key: 'taxable', label: 'Taxable Value' }, { key: 'igst', label: 'Integrated Tax' }, { key: 'cgst', label: 'Central Tax' }, { key: 'sgst', label: 'State/UT Tax' }], g.b2b.map((r) => ({ ...d(r), type: 'Regular B2B' })));
    if (tbl === 'cdnr') return csv(res, `GSTR1-CDNR-${gstin}-${period}`, [{ key: 'gstin', label: 'GSTIN/UIN of Recipient' }, { key: 'name', label: 'Receiver Name' }, { key: 'doc_no', label: 'Note Number' }, { key: 'doc_date', label: 'Note Date' },
      { key: 'ntype', label: 'Note Type' }, { key: 'pos_code', label: 'Place Of Supply' }, { key: 'rcmFlag', label: 'Reverse Charge' }, { key: 'stype', label: 'Note Supply Type' }, { key: 'nval', label: 'Note Value' }, { key: 'rate', label: 'Rate' },
      { key: 'ntax', label: 'Taxable Value' }], g.cdnr.map((r) => ({ ...d(r), ntype: r.note, stype: 'Regular B2B', nval: Math.abs(r.doc_value), ntax: Math.abs(r.taxable) })));
    if (tbl === 'b2cl') return csv(res, `GSTR1-B2CL-${gstin}-${period}`, [{ key: 'doc_no', label: 'Invoice Number' }, { key: 'doc_date', label: 'Invoice date' }, { key: 'doc_value', label: 'Invoice Value' }, { key: 'pos_code', label: 'Place Of Supply' },
      { key: 'rate', label: 'Rate' }, { key: 'taxable', label: 'Taxable Value' }, { key: 'igst', label: 'Integrated Tax' }], g.b2cl.map(d));
    if (tbl === 'b2cs') return csv(res, `GSTR1-B2CS-${gstin}-${period}`, [{ key: 'type', label: 'Type' }, { key: 'pos_code', label: 'Place Of Supply' }, { key: 'rate', label: 'Rate' }, { key: 'taxable', label: 'Taxable Value' },
      { key: 'igst', label: 'Integrated Tax' }, { key: 'cgst', label: 'Central Tax' }, { key: 'sgst', label: 'State/UT Tax' }], g.b2cs.map(d));
    if (tbl === 'hsn') return csv(res, `GSTR1-HSN-${gstin}-${period}`, [{ key: 'tab', label: 'B2B / B2C' }, { key: 'sac', label: 'HSN/SAC' }, { key: 'desc', label: 'Description' }, { key: 'uqc', label: 'UQC' }, { key: 'qty', label: 'Total Quantity' },
      { key: 'total', label: 'Total Value' }, { key: 'rate', label: 'Rate' }, { key: 'taxable', label: 'Taxable Value' }, { key: 'igst', label: 'Integrated Tax' }, { key: 'cgst', label: 'Central Tax' }, { key: 'sgst', label: 'State/UT Tax' }],
    g.hsn.map((r) => ({ ...r, qty: 0, total: h.r2(r.taxable + r.igst + r.cgst + r.sgst) })));
    if (tbl === 'docs') return csv(res, `GSTR1-DOCS-${gstin}-${period}`, [{ key: 'nature', label: 'Nature of Document' }, { key: 'from', label: 'Sr. No. From' }, { key: 'to', label: 'Sr. No. To' }, { key: 'total', label: 'Total Number' }, { key: 'cancelled', label: 'Cancelled' }], g.docs);
  }
  res.render('gst/gstr1', { title: 'GSTR-1', regs, gstin, period, periods: periods(), g, rr: returnRow(gstin, period), due: `${tax.nextMonth(period)}-11`, label: tax.monthLabel(period) });
});

// ---------- GSTR-3B ----------
router.get('/gstr3b', (req, res) => {
  const { regs, gstin, period } = pick(req);
  const r = tax.gstr3b(gstin, period);
  const rr = returnRow(gstin, period);
  const lb = tax.ledgerBalances(gstin, r.to);
  const recon = g2b.reconcile(gstin, period, (tax.registrations().find((x) => x.gstin === gstin) || { branches: [] }).branches);
  res.render('gst/gstr3b', { title: 'GSTR-3B', regs, gstin, period, periods: periods(), r, rr, ko: rr.knockoff ? JSON.parse(rr.knockoff) : null, lb, recon, USES, due: `${tax.nextMonth(period)}-20`, label: tax.monthLabel(period),
    banks: acc.cashBankAccounts().filter((a) => a.kind === 'BANK'), today: h.today() });
});

// ---------- GSTR-2B reconciliation ----------
router.get('/2b', (req, res) => {
  const { regs, gstin, period, reg } = pick(req);
  const recon = g2b.reconcile(gstin, period, reg.branches);
  const books = tax.gstr3b(gstin, period).itcOther;
  res.render('gst/gstr2b', { title: 'GSTR-2B reconciliation', regs, gstin, period, periods: periods(), recon, books, label: tax.monthLabel(period), reg });
});
router.get('/2b/template.csv', (req, res) => { res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', 'attachment; filename="gstr2b-template.csv"'); res.send(g2b.TEMPLATE); });
router.post('/2b/upload', upload.single('file'), async (req, res, next) => {
  try {
    const regs = tax.registrations();
    const gstin = req.body.gstin; const period = req.body.period;
    if (!regs.some((r) => r.gstin === gstin) || !/^\d{4}-\d{2}$/.test(period || '')) throw userError('Choose the GSTIN and month.');
    if (!req.file) throw userError('Choose the GSTR-2B file to upload.');
    let parsed;
    try { parsed = await g2b.parse(req.file.buffer, req.file.originalname); } catch (e) { throw e.userMessage ? e : userError('Could not read this file. Upload the GSTR-2B Excel (.xlsx) or JSON downloaded from the GST portal.'); }
    if (parsed.gstin && parsed.gstin !== gstin) throw userError(`This GSTR-2B belongs to ${parsed.gstin}, not ${gstin}. Choose the right GSTIN.`);
    if (parsed.period && parsed.period !== period) throw userError(`This GSTR-2B is for ${parsed.period}, not ${period}. Choose the right month.`);
    if (!parsed.lines.length) throw userError('No B2B invoices found in the file.');
    g2b.save(gstin, period, parsed.lines);
    h.audit(req, 'IMPORT_2B', 'gstr2b_lines', null, { gstin, period, lines: parsed.lines.length });
    req.flash('success', `GSTR-2B imported: ${parsed.lines.length} invoices.`);
    res.redirect(`/gst/2b?gstin=${encodeURIComponent(gstin)}&period=${period}`);
  } catch (e) { next(e); }
});
router.post('/2b/:id/action', (req, res) => {
  const l = db.prepare('SELECT * FROM gstr2b_lines WHERE id = ?').get(req.params.id);
  if (!l) throw userError('Invoice not found', 404);
  const action = req.body.action === 'DEFER' ? 'DEFER' : null;
  db.prepare(`UPDATE gstr2b_lines SET action = ?, note = ?, action_by = ?, action_at = datetime('now','localtime') WHERE id = ?`).run(action, (req.body.note || '').trim() || null, req.session.user.id, l.id);
  h.audit(req, action ? 'DEFER_2B' : 'UNDEFER_2B', 'gstr2b_lines', l.id);
  res.redirect(`/gst/2b?gstin=${encodeURIComponent(l.gstin)}&period=${l.period}#notbooked`);
});
// Book an invoice that is on the portal but not in the ERP: create the vendor if needed and open a prefilled bill
router.get('/2b/:id/book', (req, res) => {
  const l = db.prepare('SELECT * FROM gstr2b_lines WHERE id = ?').get(req.params.id);
  if (!l) throw userError('Invoice not found', 404);
  let v = db.prepare('SELECT * FROM vendors WHERE upper(gstin) = ?').get(l.supplier_gstin);
  if (!v) {
    const last = db.prepare(`SELECT code FROM vendors WHERE code LIKE 'V%' ORDER BY length(code) DESC, code DESC LIMIT 1`).get();
    const code = 'V' + String((last ? parseInt(last.code.slice(1), 10) || 0 : 0) + 1).padStart(4, '0');
    const name = (l.supplier_name || l.supplier_gstin).toUpperCase();
    const pan = l.supplier_gstin.slice(2, 12);
    const dtype = { P: 'INDIVIDUAL', H: 'HUF', C: 'COMPANY', F: 'FIRM' }[pan[3]] || 'OTHERS';
    const id = db.prepare(`INSERT INTO vendors(code, name, type, pan, gstin, deductee_type, tds_rate) VALUES (?,?,?,?,?,?,?)`)
      .run(code, db.prepare('SELECT 1 FROM vendors WHERE name = ?').get(name) ? name + ' (' + l.supplier_gstin + ')' : name, 'OTHER', pan, l.supplier_gstin, dtype, 0).lastInsertRowid;
    acc.vendorAccount(id);
    h.audit(req, 'CREATE', 'vendors', id, { from2b: l.id });
    v = db.prepare('SELECT * FROM vendors WHERE id = ?').get(id);
  }
  res.redirect(`/expenses/new?from2b=${l.id}`);
});


// Knock off the GST paid on the portal: ITC utilisation (journal) and cash paid (payment voucher), using the portal's figures.
// Fields left out fall back to the ERP's own calculation.
const HEADS = ['IGST', 'CGST', 'SGST'];
const USES = [['IGST', 'IGST'], ['IGST', 'CGST'], ['IGST', 'SGST'], ['CGST', 'CGST'], ['CGST', 'IGST'], ['SGST', 'SGST'], ['SGST', 'IGST']];
function knockoffFigures(body, r) {
  const f = (name, def) => (body[name] === undefined ? h.r2(def) : h.r2(h.num(body[name])));
  const liab = {}; const rcm = {}; const used = []; const cash = {};
  HEADS.forEach((k) => { liab[k] = f('liab_' + k, r.liab[k]); rcm[k] = f('rcm_' + k, r.rcmCash[k]); });
  USES.forEach(([from, to]) => { const def = (r.so.used.find((u) => u.from === from && u.to === to) || {}).amount || 0; const a = f(`use_${from}_${to}`, def); if (a) used.push({ from, to, amount: a }); });
  HEADS.forEach((k) => { cash[k] = h.r2(liab[k] - used.filter((u) => u.to === k).reduce((s, u) => s + u.amount, 0)); });
  return { liab, rcm, used, cash, interest: f('interest', 0), fee: f('late_fee', 0) };
}
router.post('/gstr3b/pay', (req, res) => {
  const regs = tax.registrations();
  const gstin = req.body.gstin; const period = req.body.period;
  const reg = regs.find((r) => r.gstin === gstin);
  if (!reg || !/^\d{4}-\d{2}$/.test(period || '')) throw userError('Choose the GSTIN and month.');
  const rr = returnRow(gstin, period);
  if (rr.setoff_voucher_id || rr.payment_voucher_id) throw userError('This month is already knocked off. Undo it first to enter it again.');
  const r = tax.gstr3b(gstin, period);
  const k = knockoffFigures(req.body, r);
  if ([...Object.values(k.liab), ...Object.values(k.rcm), ...k.used.map((u) => u.amount), k.interest, k.fee].some((x) => x < 0)) throw userError('Amounts cannot be negative.');
  const over = HEADS.find((x) => k.cash[x] < -0.005);
  if (over) throw userError(`Credit used for ${over} is more than the ${over} tax payable.`);
  const cashTotal = h.r2(HEADS.reduce((s, x) => s + k.cash[x] + k.rcm[x], 0) + k.interest + k.fee);
  if (!k.used.length && cashTotal <= 0) throw userError('Nothing to set off or pay for this month. Any input credit is carried forward.');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body.paid_on || '') ? req.body.paid_on : h.today();
  const bank = acc.cashBankAccounts().find((a) => a.id === Number(req.body.bank_account_id) && a.kind === 'BANK');
  if (cashTotal > 0 && !bank) throw userError('Choose the bank account the GST challan was paid from.');
  if (cashTotal > 0 && !(req.body.cpin || req.body.cin)) throw userError('Enter the challan CPIN or CIN.');
  const br = reg.branches[0];
  const OUT = { IGST: 'IGST_OUT', CGST: 'CGST_OUT', SGST: 'SGST_OUT' }; const IN = { IGST: 'INPUT_IGST', CGST: 'INPUT_CGST', SGST: 'INPUT_SGST' }; const RCM = { IGST: 'RCM_IGST', CGST: 'RCM_CGST', SGST: 'RCM_SGST' };
  db.transaction(() => {
    db.prepare('INSERT OR IGNORE INTO gst_returns(gstin, period) VALUES (?,?)').run(gstin, period);
    const row = returnRow(gstin, period);
    let so = null; let pay = null;
    if (k.used.length) {
      const lines = [];
      k.used.forEach((u) => { lines.push({ account_id: acc.sys(OUT[u.to]), dr: u.amount, narration: `${u.from} credit used for ${u.to}` }); lines.push({ account_id: acc.sys(IN[u.from]), cr: u.amount }); });
      so = acc.createVoucher({ vtype: 'JOURNAL', vdate: date, branch_id: br, source: 'GST_SETOFF', source_id: row.id, user_id: req.session.user.id, narration: `GST input credit set-off as per portal — ${gstin} — ${tax.monthLabel(period)}`, lines });
    }
    if (cashTotal > 0) {
      const lines = [];
      HEADS.forEach((x) => { if (k.cash[x] > 0) lines.push({ account_id: acc.sys(OUT[x]), dr: k.cash[x] }); if (k.rcm[x] > 0) lines.push({ account_id: acc.sys(RCM[x]), dr: k.rcm[x] }); });
      if (k.interest + k.fee > 0) lines.push({ account_id: acc.sys('TAX_INTEREST'), dr: h.r2(k.interest + k.fee) });
      lines.push({ account_id: bank.id, cr: cashTotal });
      pay = acc.createVoucher({ vtype: 'PAYMENT', vdate: date, branch_id: br, source: 'GST_PAY', source_id: row.id, user_id: req.session.user.id, ref_no: req.body.cpin || req.body.cin,
        narration: `GST paid in cash as per portal — ${gstin} — ${tax.monthLabel(period)}${req.body.cin ? ' · CIN ' + req.body.cin : ''}`, lines });
    }
    db.prepare('UPDATE gst_returns SET setoff_voucher_id = ?, payment_voucher_id = ?, cash_paid = ?, cpin = ?, cin = ?, paid_on = ?, knockoff = ? WHERE id = ?')
      .run(so, pay, cashTotal, req.body.cpin || null, req.body.cin || null, date, JSON.stringify({ ...k, erp: { liab: r.liab, rcm: r.rcmCash, credit: r.credit } }), row.id);
    h.audit(req, 'GST_KNOCKOFF', 'gst_returns', row.id, { gstin, period, cash: cashTotal });
  })();
  req.flash('success', `Knocked off: ITC set-off${cashTotal > 0 ? ` and ₹${h.money(cashTotal)} cash payment` : ''} posted as per portal.`);
  res.redirect(`/gst/gstr3b?gstin=${encodeURIComponent(gstin)}&period=${period}`);
});
router.post('/gstr3b/undo', (req, res) => {
  const rr = returnRow(req.body.gstin, req.body.period);
  if (!rr.id) throw userError('Nothing to undo.');
  db.transaction(() => {
    [rr.setoff_voucher_id, rr.payment_voucher_id].filter(Boolean).forEach((v) => db.prepare('UPDATE vouchers SET cancelled = 1 WHERE id = ?').run(v));
    db.prepare('UPDATE gst_returns SET setoff_voucher_id = NULL, payment_voucher_id = NULL, cash_paid = 0, cpin = NULL, cin = NULL, paid_on = NULL, knockoff = NULL WHERE id = ?').run(rr.id);
    // free the unique (source, source_id) slot so it can be posted again
    db.prepare(`UPDATE vouchers SET source = source || '_X' || id WHERE source IN ('GST_SETOFF','GST_PAY') AND source_id = ? AND cancelled = 1`).run(rr.id);
    h.audit(req, 'GST_UNDO', 'gst_returns', rr.id);
  })();
  req.flash('success', 'Set-off and payment cancelled.');
  res.redirect(`/gst/gstr3b?gstin=${encodeURIComponent(req.body.gstin)}&period=${req.body.period}`);
});
router.post('/filed', (req, res) => {
  const { gstin, period, form } = req.body;
  if (!tax.registrations().some((r) => r.gstin === gstin) || !/^\d{4}-\d{2}$/.test(period || '') || !['1', '3b'].includes(form)) throw userError('Invalid request.');
  db.prepare('INSERT OR IGNORE INTO gst_returns(gstin, period) VALUES (?,?)').run(gstin, period);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body.filed_on || '') ? req.body.filed_on : h.today();
  if (form === '1') db.prepare('UPDATE gst_returns SET gstr1_filed_on = ?, gstr1_arn = ? WHERE gstin = ? AND period = ?').run(date, (req.body.arn || '').trim() || null, gstin, period);
  else db.prepare('UPDATE gst_returns SET gstr3b_filed_on = ?, gstr3b_arn = ? WHERE gstin = ? AND period = ?').run(date, (req.body.arn || '').trim() || null, gstin, period);
  h.audit(req, 'GST_FILED', 'gst_returns', null, { gstin, period, form });
  req.flash('success', `Marked GSTR-${form.toUpperCase()} as filed.`);
  res.redirect(`/gst/${form === '1' ? 'gstr1' : 'gstr3b'}?gstin=${encodeURIComponent(gstin)}&period=${period}`);
});

// ---------- State-wise ----------
router.get('/state-wise', (req, res) => {
  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : `${prevPeriod()}-01`;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : h.today();
  const s = tax.stateWise(from, to);
  if (req.query.format === 'csv') {
    return csv(res, `gst-state-wise-${from}-to-${to}`, [{ key: 'pos', label: 'Place of supply (state)' }, { key: 'n', label: 'Documents' }, { key: 'b2b', label: 'To registered (B2B)' }, { key: 'b2c', label: 'To unregistered (B2C)' },
      { key: 'rcm', label: 'Of which RCM (recipient pays)' }, { key: 'taxable', label: 'Total taxable' }, { key: 'igst', label: 'IGST' }, { key: 'cgst', label: 'CGST' }, { key: 'sgst', label: 'SGST' }], s.byPos);
  }
  res.render('gst/state-wise', { title: 'GST state-wise', from, to, s });
});

module.exports = router;
