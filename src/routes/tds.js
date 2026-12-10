// TDS module: deductions register, head-wise summary, Form 140 (earlier 26Q) data, challans, rates
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const acc = require('../lib/accounts');
const tax = require('../lib/tax');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('tds'));
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
const fyOpts = () => { const cur = h.fyOf(h.today()); const y = Number(cur.slice(0, 2)); return [y - 1, y].map((a) => `${String(a).padStart(2, '0')}${String(a + 1).padStart(2, '0')}`).reverse(); };
const fyStart = (fy) => `20${fy.slice(0, 2)}-04-01`; const fyEnd = (fy) => `20${fy.slice(2)}-03-31`;
const csv = (res, name, cols, rows) => { res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`); res.send(h.toCSV(cols, rows)); };
const entrySelect = `SELECT e.*, s.name AS section_name, s.old_section, s.new_section, s.pay_code, c.challan_date, c.bsr_code, c.challan_serial, b.code AS branch_code
  FROM tds_entries e JOIN tds_sections s ON s.code = e.section_code LEFT JOIN tds_challans c ON c.id = e.challan_id AND c.cancelled = 0 LEFT JOIN branches b ON b.id = e.branch_id`;
const SRC_LINK = { LHC: (id) => '/lhc/' + id, EXPENSE: () => '/expenses' };

// ---------- Dashboard: month × head, due dates, alerts ----------
router.get('/', (req, res) => {
  const fy = fyOpts().includes(req.query.fy) ? req.query.fy : h.fyOf(h.today());
  const t = h.today();
  const entries = db.prepare(`${entrySelect} WHERE e.cancelled = 0 AND e.tx_date BETWEEN ? AND ?`).all(fyStart(fy), fyEnd(fy));
  const sections = db.prepare('SELECT * FROM tds_sections ORDER BY sort').all();
  const months = tax.fyMonths(fy).filter((m) => `${m}-01` <= t);
  const grid = months.map((m) => {
    const me = entries.filter((e) => e.tx_date.startsWith(m));
    const due = tax.tdsDueDate(m);
    const cells = sections.map((s) => {
      const se = me.filter((e) => e.section_code === s.code);
      const tds = h.r2(se.reduce((a, e) => a + e.tds_amount, 0));
      const paid = h.r2(se.filter((e) => e.challan_id).reduce((a, e) => a + e.tds_amount, 0));
      return { code: s.code, tds, paid, pending: h.r2(tds - paid) };
    });
    const tds = h.r2(cells.reduce((a, c) => a + c.tds, 0)); const pending = h.r2(cells.reduce((a, c) => a + c.pending, 0));
    return { m, label: tax.monthLabel(m), due, cells, tds, pending, overdue: pending > 0.005 && t > due };
  }).reverse();
  const usedSections = sections.filter((s) => entries.some((e) => e.section_code === s.code));
  const quarters = [1, 2, 3, 4].map((q) => ({ q, due: tax.form140Due(fy, q), months: tax.fyMonths(fy).slice((q - 1) * 3, q * 3) }))
    .map((x) => ({ ...x, tds: h.r2(entries.filter((e) => x.months.includes(e.tx_date.slice(0, 7))).reduce((a, e) => a + e.tds_amount, 0)), entries: entries.filter((e) => x.months.includes(e.tx_date.slice(0, 7))).length }));
  const noPan = entries.filter((e) => !e.pan);
  // Parties whose yearly total crossed the threshold but some payments had no deduction
  const crossed = db.prepare(`SELECT e.vendor_id, e.deductee_name, e.section_code, s.name AS section_name, s.threshold_annual, SUM(e.base_amount) base, SUM(CASE WHEN e.reason = 'BELOW_THRESHOLD' THEN e.base_amount ELSE 0 END) nil_base
    FROM tds_entries e JOIN tds_sections s ON s.code = e.section_code WHERE e.cancelled = 0 AND e.tx_date BETWEEN ? AND ? AND s.threshold_annual > 0
    GROUP BY e.vendor_id, e.section_code HAVING base > s.threshold_annual AND nil_base > 0`).all(fyStart(fy), fyEnd(fy));
  const payable = sections.map((s) => s.ledger_key).filter((k, i, a) => a.indexOf(k) === i).map((k) => ({ id: acc.sys(k), name: db.prepare('SELECT name FROM accounts WHERE id = ?').get(acc.sys(k)).name, bal: -acc.accountBalance(acc.sys(k), '9999-12-31') }));
  res.render('tds/index', { title: 'TDS', fy, fys: fyOpts(), grid, usedSections, quarters, noPan, crossed, payable, total: h.r2(entries.reduce((a, e) => a + e.tds_amount, 0)), deposited: h.r2(entries.filter((e) => e.challan_id).reduce((a, e) => a + e.tds_amount, 0)) });
});

// ---------- Register of deductions ----------
router.get('/register', (req, res) => {
  const from = isDate(req.query.from) ? req.query.from : fyStart(h.fyOf(h.today()));
  const to = isDate(req.query.to) ? req.query.to : h.today();
  const w = ['e.cancelled = 0', 'e.tx_date BETWEEN ? AND ?']; const p = [from, to];
  if (req.query.section) { w.push('e.section_code = ?'); p.push(req.query.section); }
  if (req.query.vendor) { w.push('e.vendor_id = ?'); p.push(Number(req.query.vendor)); }
  if (req.query.status === 'pending') w.push('e.challan_id IS NULL AND e.tds_amount > 0');
  if (req.query.status === 'nil') w.push('e.tds_amount = 0');
  const rows = db.prepare(`${entrySelect} WHERE ${w.join(' AND ')} ORDER BY e.tx_date, e.id`).all(...p);
  if (req.query.format === 'csv') {
    return csv(res, `tds-register-${from}-to-${to}`, [{ key: 'tx_date', label: 'Date' }, { key: 'section_name', label: 'Head' }, { key: 'old_section', label: 'Old section' }, { key: 'new_section', label: 'Section (IT Act 2025)' },
      { key: 'pay_code', label: 'Payment code' }, { key: 'deductee_name', label: 'Deductee' }, { key: 'pan', label: 'PAN' }, { key: 'base_amount', label: 'Amount paid/credited' }, { key: 'rate', label: 'Rate %' },
      { key: 'tds_amount', label: 'TDS' }, { key: 'reason', label: 'Reason' }, { key: 'challan_date', label: 'Challan date' }, { key: 'bsr_code', label: 'BSR' }, { key: 'challan_serial', label: 'Challan serial' }, { key: 'source', label: 'Source' }],
    rows.map((r) => ({ ...r, tx_date: h.fmtDate(r.tx_date), challan_date: h.fmtDate(r.challan_date) })));
  }
  res.render('tds/register', { title: 'TDS register', rows, from, to, q: req.query, SRC_LINK, sections: db.prepare('SELECT * FROM tds_sections ORDER BY sort').all(), vendors: db.prepare('SELECT id, name FROM vendors ORDER BY name').all(), REASON: tax.REASON });
});

// ---------- Head-wise (section-wise) summary ----------
router.get('/heads', (req, res) => {
  const from = isDate(req.query.from) ? req.query.from : fyStart(h.fyOf(h.today()));
  const to = isDate(req.query.to) ? req.query.to : h.today();
  const rows = db.prepare(`SELECT s.*, COUNT(e.id) n, COUNT(DISTINCT COALESCE(e.vendor_id, e.deductee_name)) parties, COALESCE(SUM(e.base_amount),0) base, COALESCE(SUM(e.tds_amount),0) tds,
      COALESCE(SUM(CASE WHEN e.challan_id IS NOT NULL THEN e.tds_amount END),0) deposited, COALESCE(SUM(CASE WHEN e.tds_amount = 0 THEN e.base_amount END),0) nil_base,
      SUM(CASE WHEN e.pan IS NULL THEN 1 ELSE 0 END) no_pan
    FROM tds_sections s LEFT JOIN tds_entries e ON e.section_code = s.code AND e.cancelled = 0 AND e.tx_date BETWEEN ? AND ?
    GROUP BY s.code ORDER BY s.sort`).all(from, to);
  const byLedger = [];
  rows.forEach((r) => { let g = byLedger.find((x) => x.key === r.ledger_key); if (!g) byLedger.push(g = { key: r.ledger_key, name: db.prepare('SELECT name FROM accounts WHERE id = ?').get(acc.sys(r.ledger_key)).name, tds: 0, deposited: 0 }); g.tds = h.r2(g.tds + r.tds); g.deposited = h.r2(g.deposited + r.deposited); });
  if (req.query.format === 'csv') {
    return csv(res, `tds-head-wise-${from}-to-${to}`, [{ key: 'name', label: 'Head' }, { key: 'old_section', label: 'Old section' }, { key: 'new_section', label: 'Section (IT Act 2025)' }, { key: 'pay_code', label: 'Payment code' },
      { key: 'rate', label: 'Rate %' }, { key: 'n', label: 'Entries' }, { key: 'parties', label: 'Deductees' }, { key: 'base', label: 'Amount paid/credited' }, { key: 'tds', label: 'TDS deducted' }, { key: 'deposited', label: 'Deposited' }, { key: 'nil_base', label: 'Paid without deduction' }], rows);
  }
  res.render('tds/heads', { title: 'TDS head-wise', rows, byLedger, from, to });
});

// ---------- Quarterly statement data (Form 140, earlier 26Q) ----------
router.get('/quarterly', (req, res) => {
  const fy = fyOpts().includes(req.query.fy) ? req.query.fy : h.fyOf(h.today());
  const q = [1, 2, 3, 4].includes(Number(req.query.q)) ? Number(req.query.q) : tax.quarterOf(h.today().slice(0, 7));
  const months = tax.fyMonths(fy).slice((q - 1) * 3, q * 3);
  const [from] = tax.monthRange(months[0]); const [, to] = tax.monthRange(months[2]);
  const rows = db.prepare(`${entrySelect} WHERE e.cancelled = 0 AND e.tx_date BETWEEN ? AND ? ORDER BY s.sort, e.tx_date`).all(from, to)
    .map((r) => ({ ...r, reason_code: (tax.REASON[r.reason] || [''])[0] }));
  const challans = db.prepare(`SELECT c.*, s.name AS section_name, s.pay_code FROM tds_challans c JOIN tds_sections s ON s.code = c.section_code WHERE c.cancelled = 0 AND c.period BETWEEN ? AND ? ORDER BY c.challan_date`).all(months[0], months[2]);
  if (req.query.format === 'csv') {
    return csv(res, `form140-data-FY${fy}-Q${q}`, [{ key: 'pay_code', label: 'Section/payment code' }, { key: 'new_section', label: 'Section (IT Act 2025)' }, { key: 'pan', label: 'PAN of deductee' },
      { key: 'deductee_name', label: 'Name of deductee' }, { key: 'deductee_type', label: 'Deductee type' }, { key: 'tx_date', label: 'Date of payment/credit' }, { key: 'base_amount', label: 'Amount paid/credited' },
      { key: 'rate', label: 'Rate %' }, { key: 'tds_amount', label: 'Tax deducted' }, { key: 'tds_amount', label: 'Tax deposited' }, { key: 'tx_date', label: 'Date of deduction' },
      { key: 'reason_code', label: 'Reason for non/lower/higher deduction' }, { key: 'bsr_code', label: 'BSR code' }, { key: 'challan_date', label: 'Challan date' }, { key: 'challan_serial', label: 'Challan serial no.' }],
    rows.map((r) => ({ ...r, tx_date: h.fmtDate(r.tx_date), challan_date: h.fmtDate(r.challan_date) })));
  }
  res.render('tds/quarterly', { title: `TDS statement data — FY 20${fy.slice(0, 2)}-${fy.slice(2)} Q${q}`, fy, q, fys: fyOpts(), rows, challans, due: tax.form140Due(fy, q), REASON: tax.REASON,
    undeposited: rows.filter((r) => r.tds_amount > 0 && !r.challan_id).length });
});

// ---------- Challans (deposit of TDS) ----------
router.get('/challans', (req, res) => {
  const t = h.today();
  const pending = db.prepare(`SELECT substr(e.tx_date,1,7) period, e.section_code, s.name, s.pay_code, COUNT(*) n, SUM(e.tds_amount) tds, MIN(e.tx_date) first_date
    FROM tds_entries e JOIN tds_sections s ON s.code = e.section_code WHERE e.cancelled = 0 AND e.challan_id IS NULL AND e.tds_amount > 0
    GROUP BY period, e.section_code ORDER BY period, s.sort`).all()
    .map((p) => { const due = tax.tdsDueDate(p.period); return { ...p, due, overdue: t > due, interest: t > due ? tax.tdsInterestEstimate(p.first_date, t, p.tds) : 0, label: tax.monthLabel(p.period) }; });
  const challans = db.prepare(`SELECT c.*, s.name AS section_name, s.pay_code, a.name AS bank_name, (SELECT COUNT(*) FROM tds_entries e WHERE e.challan_id = c.id) n
    FROM tds_challans c JOIN tds_sections s ON s.code = c.section_code LEFT JOIN accounts a ON a.id = c.bank_account_id ORDER BY c.challan_date DESC, c.id DESC LIMIT 200`).all();
  res.render('tds/challans', { title: 'TDS challans', pending, challans, banks: acc.cashBankAccounts().filter((a) => a.kind === 'BANK'), today: t });
});
router.post('/challans', (req, res) => {
  const b = req.body;
  const period = /^\d{4}-\d{2}$/.test(b.period || '') ? b.period : null;
  const s = acc.tdsSection(b.section_code);
  if (!period || !s) throw userError('Choose the month and TDS head.');
  const date = isDate(b.challan_date) ? b.challan_date : h.today();
  const bank = acc.cashBankAccounts().find((a) => a.id === Number(b.bank_account_id) && a.kind === 'BANK');
  if (!bank) throw userError('Choose the bank account the challan was paid from.');
  if (!/^\d{7}$/.test((b.bsr_code || '').trim())) throw userError('BSR code must be 7 digits.');
  if (!(b.challan_serial || '').trim()) throw userError('Enter the challan serial number.');
  const entries = db.prepare(`SELECT * FROM tds_entries WHERE cancelled = 0 AND challan_id IS NULL AND tds_amount > 0 AND section_code = ? AND substr(tx_date,1,7) = ?`).all(s.code, period);
  if (!entries.length) throw userError('Nothing pending for this month and head.');
  const taxAmt = h.r2(entries.reduce((a, e) => a + e.tds_amount, 0));
  const interest = h.r2(h.num(b.interest)); const fee = h.r2(h.num(b.fee));
  if (interest < 0 || fee < 0) throw userError('Interest and fee cannot be negative.');
  const id = db.transaction(() => {
    const r = db.prepare(`INSERT INTO tds_challans(section_code, period, challan_date, bsr_code, challan_serial, tax, interest, fee, bank_account_id, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)`)
      .run(s.code, period, date, b.bsr_code.trim(), b.challan_serial.trim(), taxAmt, interest, fee, bank.id, req.session.user.id);
    const vid = acc.createVoucher({ vtype: 'PAYMENT', vdate: date, branch_id: req.session.branchId, source: 'TDS_CHALLAN', source_id: r.lastInsertRowid, user_id: req.session.user.id,
      narration: `TDS deposited — ${s.name} (code ${s.pay_code}) for ${tax.monthLabel(period)} · BSR ${b.bsr_code.trim()} challan ${b.challan_serial.trim()}`, ref_no: b.challan_serial.trim(),
      lines: [{ account_id: acc.sys(s.ledger_key), dr: taxAmt }, { account_id: acc.sys('TAX_INTEREST'), dr: h.r2(interest + fee) }, { account_id: bank.id, cr: h.r2(taxAmt + interest + fee) }] });
    db.prepare('UPDATE tds_challans SET voucher_id = ? WHERE id = ?').run(vid, r.lastInsertRowid);
    db.prepare(`UPDATE tds_entries SET challan_id = ? WHERE id IN (${entries.map((e) => e.id).join(',')})`).run(r.lastInsertRowid);
    h.audit(req, 'CREATE', 'tds_challans', r.lastInsertRowid, { section: s.code, period, tax: taxAmt });
    return r.lastInsertRowid;
  })();
  req.flash('success', `Challan recorded: ₹${h.money(taxAmt)} TDS for ${entries.length} deductions.`);
  res.redirect('/tds/challans#c' + id);
});
router.post('/challans/:id/cancel', (req, res) => {
  const c = db.prepare('SELECT * FROM tds_challans WHERE id = ?').get(req.params.id);
  if (!c || c.cancelled) throw userError('Challan not found.');
  db.transaction(() => {
    db.prepare('UPDATE tds_challans SET cancelled = 1 WHERE id = ?').run(c.id);
    db.prepare('UPDATE tds_entries SET challan_id = NULL WHERE challan_id = ?').run(c.id);
    if (c.voucher_id) db.prepare('UPDATE vouchers SET cancelled = 1 WHERE id = ?').run(c.voucher_id);
    h.audit(req, 'CANCEL', 'tds_challans', c.id);
  })();
  req.flash('success', 'Challan cancelled; deductions are pending again.');
  res.redirect('/tds/challans');
});

// ---------- Rates & thresholds ----------
router.get('/sections', (req, res) => res.render('tds/sections', { title: 'TDS heads, rates & thresholds', rows: db.prepare('SELECT * FROM tds_sections ORDER BY sort').all(), noPan: acc.NO_PAN_RATE }));
router.post('/sections', requirePerm('users'), (req, res) => {
  const rows = db.prepare('SELECT code FROM tds_sections').all();
  const nOrNull = (v) => (v === '' || v == null ? null : h.num(v));
  db.transaction(() => rows.forEach(({ code }) => {
    const rate = h.num(req.body['rate_' + code]);
    if (rate < 0 || rate > 40) throw userError('Rate must be between 0 and 40%.');
    db.prepare('UPDATE tds_sections SET rate = ?, threshold_single = ?, threshold_annual = ?, active = ? WHERE code = ?')
      .run(rate, nOrNull(req.body['ts_' + code]), nOrNull(req.body['ta_' + code]), req.body['act_' + code] ? 1 : 0, code);
  }))();
  h.audit(req, 'UPDATE', 'tds_sections', null);
  req.flash('success', 'TDS rates saved. New entries use them; old entries are unchanged.');
  res.redirect('/tds/sections');
});

// ---------- TDS deducted by customers (receivable) ----------
router.get('/receivable', (req, res) => {
  const from = isDate(req.query.from) ? req.query.from : fyStart(h.fyOf(h.today()));
  const to = isDate(req.query.to) ? req.query.to : h.today();
  const rows = db.prepare(`SELECT c.name, c.pan, c.gstin, COUNT(m.id) n, SUM(m.amount) received, SUM(m.tds_amount) tds FROM money_receipts m JOIN customers c ON c.id = m.customer_id
    WHERE m.cancelled = 0 AND m.tds_amount > 0 AND m.mr_date BETWEEN ? AND ? GROUP BY c.id ORDER BY tds DESC`).all(from, to);
  res.render('tds/receivable', { title: 'TDS deducted by customers', rows, from, to, bal: acc.accountBalance(acc.sys('TDS_REC'), to), recAcc: acc.sys('TDS_REC') });
});

module.exports = router;
