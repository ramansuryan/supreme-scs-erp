// Freight Payment Advice (FPA): group the pending lorry hire of one owner/broker into one advice, approve it, pay it in one go
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const acc = require('../lib/accounts');
const bankLib = require('../lib/bank');
const controls = require('../lib/controls');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('lhc', 'lhc_pay'));

const lhcRow = `SELECT l.*, v.number AS vehicle_no, fb.code AS from_code, tb.code AS to_code, m.manifest_no, m.status AS manifest_status,
  (SELECT COUNT(*) FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = l.manifest_id AND mi.received = 1) AS grs,
  (SELECT COUNT(*) FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = l.manifest_id AND mi.received = 1 AND g.pod_status = 'RECEIVED') AS pods
  FROM lhcs l LEFT JOIN vehicles v ON v.id = l.vehicle_id LEFT JOIN branches fb ON fb.id = l.from_branch_id LEFT JOIN branches tb ON tb.id = l.to_branch_id LEFT JOIN manifests m ON m.id = l.manifest_id`;
const outstanding = (l) => h.r2(l.net_payable - l.advance_paid - l.balance_paid);
// Payable now: not cancelled, something outstanding, vehicle arrived (or no manifest), not already in an open FPA
function eligible(vendorId, podOnly) {
  return db.prepare(`${lhcRow} WHERE l.vendor_id = ? AND l.cancelled = 0 AND l.net_payable - l.advance_paid - l.balance_paid > 0.005
      AND l.balance_paid < 0.005 AND NOT EXISTS (SELECT 1 FROM lhc_payments p WHERE p.lhc_id = l.id AND p.pay_type = 'BALANCE')
      AND COALESCE(json_extract(l.details_json, '$.lhc_not_for_payment'), 0) = 0
      AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(l.details_json, '{}'), '$.balance_payable') bp
        WHERE CAST(json_extract(bp.value, '$.branch_id') AS INTEGER) > 0 AND CAST(json_extract(bp.value, '$.amount') AS REAL) > 0)
      AND (l.manifest_id IS NULL OR m.status = 'ARRIVED')
      AND l.id NOT IN (SELECT x.lhc_id FROM fpa_lines x JOIN fpas f ON f.id = x.fpa_id WHERE f.status IN ('DRAFT','APPROVED'))
    ORDER BY l.lhc_date, l.id`).all(vendorId)
    .map((l) => ({ ...l, outstanding: outstanding(l), podsOk: !l.manifest_id || (l.grs > 0 && l.pods >= l.grs) }))
    .filter((l) => !podOnly || l.podsOk);
}
// Net payable for an LHC if an extra deduction is made (TDS is recomputed on the reduced amount)
function afterDeduction(l, d) {
  const base = h.r2(l.hire_amount + l.loading_charges + l.other_charges + l.detention - l.deductions - d);
  const tds = h.r2(base * l.tds_rate / 100);
  return { base, tds, net: h.r2(base - tds) };
}
function load(id) {
  const f = db.prepare(`SELECT f.*, v.name AS vendor_name, v.code AS vendor_code, v.pan, v.bank_name, v.bank_ac, v.bank_ifsc, v.phone AS vendor_phone,
      p.name AS prepared_name, a.name AS approved_name, pb.name AS paid_name, bk.name AS bank_name_acc, b.name AS branch_name
    FROM fpas f JOIN vendors v ON v.id = f.vendor_id LEFT JOIN users p ON p.id = f.prepared_by LEFT JOIN users a ON a.id = f.approved_by LEFT JOIN users pb ON pb.id = f.paid_by
    LEFT JOIN accounts bk ON bk.id = f.bank_account_id LEFT JOIN branches b ON b.id = f.branch_id WHERE f.id = ?`).get(id);
  if (!f) throw userError('FPA not found', 404);
  f.lines = db.prepare(`SELECT x.*, l.lhc_no, l.lhc_date, l.hire_amount, l.loading_charges, l.other_charges, l.detention, l.deductions, l.tds_amount, l.net_payable, l.advance_paid, l.balance_paid,
      v.number AS vehicle_no, fb.code AS from_code, tb.code AS to_code, m.manifest_no FROM fpa_lines x JOIN lhcs l ON l.id = x.lhc_id LEFT JOIN vehicles v ON v.id = l.vehicle_id
      LEFT JOIN branches fb ON fb.id = l.from_branch_id LEFT JOIN branches tb ON tb.id = l.to_branch_id LEFT JOIN manifests m ON m.id = l.manifest_id WHERE x.fpa_id = ? ORDER BY l.lhc_date, l.id`).all(id);
  return f;
}
const statusOf = (l) => (l.cancelled ? 'CANCELLED' : (l.advance_paid + l.balance_paid >= l.net_payable - 0.005 && l.net_payable > 0 ? 'PAID' : (l.advance_paid > 0 ? 'ADVANCE_PAID' : 'OPEN')));

// ---------- List + who is waiting for payment ----------
router.get('/', (req, res) => {
  const status = ['DRAFT', 'APPROVED', 'PAID', 'CANCELLED'].includes(req.query.status) ? req.query.status : '';
  const rows = db.prepare(`SELECT f.*, v.name AS vendor_name, (SELECT COUNT(*) FROM fpa_lines x WHERE x.fpa_id = f.id) n FROM fpas f JOIN vendors v ON v.id = f.vendor_id
    ${status ? 'WHERE f.status = ?' : ''} ORDER BY f.id DESC LIMIT 300`).all(...(status ? [status] : []));
  const waiting = db.prepare(`SELECT v.id, v.name, v.pan, v.bank_ac, COUNT(l.id) n, SUM(l.net_payable - l.advance_paid - l.balance_paid) amt, MIN(l.lhc_date) oldest
    FROM lhcs l JOIN vendors v ON v.id = l.vendor_id LEFT JOIN manifests m ON m.id = l.manifest_id
    WHERE l.cancelled = 0 AND l.net_payable - l.advance_paid - l.balance_paid > 0.005 AND l.balance_paid < 0.005
      AND COALESCE(json_extract(l.details_json, '$.lhc_not_for_payment'), 0) = 0 AND (l.manifest_id IS NULL OR m.status = 'ARRIVED')
      AND NOT EXISTS (SELECT 1 FROM json_each(COALESCE(l.details_json, '{}'), '$.balance_payable') bp
        WHERE CAST(json_extract(bp.value, '$.branch_id') AS INTEGER) > 0 AND CAST(json_extract(bp.value, '$.amount') AS REAL) > 0)
      AND l.id NOT IN (SELECT x.lhc_id FROM fpa_lines x JOIN fpas f ON f.id = x.fpa_id WHERE f.status IN ('DRAFT','APPROVED'))
    GROUP BY v.id ORDER BY amt DESC`).all();
  res.render('fpa/list', { title: 'Freight Payment Advice (FPA)', rows, status, waiting });
});

// ---------- Prepare ----------
router.get('/new', (req, res) => {
  const vendor = db.prepare('SELECT * FROM vendors WHERE id = ?').get(Number(req.query.vendor_id) || 0);
  const podOnly = req.query.pod_only === '1';
  res.render('fpa/new', { title: 'Prepare FPA', vendor, podOnly, lhcs: vendor ? eligible(vendor.id, podOnly) : [], today: h.today(),
    vendors: db.prepare('SELECT id, name FROM vendors WHERE active = 1 ORDER BY name').all(), error: null });
});
router.post('/new', (req, res) => {
  const vendor = db.prepare('SELECT * FROM vendors WHERE id = ?').get(Number(req.body.vendor_id) || 0);
  if (!vendor) throw userError('Choose the lorry owner / broker.');
  const ids = [].concat(req.body.lhc_ids || []).map(Number).filter(Boolean);
  if (!ids.length) throw userError('Select at least one lorry hire challan.');
  const pool = new Map(eligible(vendor.id, false).map((l) => [l.id, l]));
  const lines = ids.map((id) => {
    const l = pool.get(id);
    if (!l) throw userError('A selected challan is no longer payable (already paid, in another FPA, or vehicle not arrived). Refresh and try again.');
    const d = h.r2(h.num(req.body['ded_' + id]));
    const reason = (req.body['why_' + id] || '').trim();
    if (d < 0) throw userError('Deductions cannot be negative.');
    if (d > 0 && l.balance_paid > 0) throw userError(`${l.lhc_no}: balance payment has started, so no further deduction can be made.`);
    if (d > 0 && !reason) throw userError(`${l.lhc_no}: give the reason for the deduction (shortage, damage, late delivery…).`);
    const after = afterDeduction(l, d);
    const amount = h.r2(after.net - l.advance_paid - l.balance_paid);
    if (amount < 0) throw userError(`${l.lhc_no}: the deduction is more than what is still payable.`);
    return { lhc_id: id, outstanding: l.outstanding, deduction: d, deduction_reason: reason || null, amount };
  });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body.fpa_date || '') ? req.body.fpa_date : h.today();
  const id = db.transaction(() => {
    const no = h.nextDocNo('FPA', req.session.branchId, date);
    const tot = (k) => h.r2(lines.reduce((s, x) => s + x[k], 0));
    const r = db.prepare(`INSERT INTO fpas(fpa_no, fpa_date, vendor_id, branch_id, outstanding, deduction, net_amount, remarks, prepared_by) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(no, date, vendor.id, req.session.branchId, tot('outstanding'), tot('deduction'), tot('amount'), (req.body.remarks || '').trim() || null, req.session.user.id);
    const ins = db.prepare('INSERT INTO fpa_lines(fpa_id, lhc_id, outstanding, deduction, deduction_reason, amount) VALUES (?,?,?,?,?,?)');
    lines.forEach((x) => ins.run(r.lastInsertRowid, x.lhc_id, x.outstanding, x.deduction, x.deduction_reason, x.amount));
    h.audit(req, 'CREATE', 'fpas', r.lastInsertRowid, { no, vendor: vendor.id, amount: tot('amount') });
    return r.lastInsertRowid;
  })();
  req.flash('success', 'FPA prepared. It now needs approval by accounts.');
  res.redirect('/fpa/' + id);
});

router.get('/:id', (req, res) => res.render('fpa/view', { title: 'FPA', f: load(req.params.id), today: h.today(), banks: acc.cashBankAccounts().filter((a) => a.kind === 'BANK') }));
router.get('/:id/print', (req, res) => res.render('fpa/print', { title: 'FPA', f: load(req.params.id) }));

// ---------- Approve: deductions are applied to the challans (TDS recalculated) ----------
router.post('/:id/approve', requirePerm('lhc_pay'), (req, res) => {
  const f = load(req.params.id);
  if (f.status !== 'DRAFT') throw userError('Only a draft FPA can be approved.');
  if (f.prepared_by === req.session.user.id && req.session.user.role !== 'ADMIN') throw userError('Someone other than the person who prepared the FPA must approve it.');
  db.transaction(() => {
    let total = 0;
    for (const x of f.lines) {
      const l = db.prepare('SELECT * FROM lhcs WHERE id = ?').get(x.lhc_id);
      if (l.cancelled) throw userError(`${l.lhc_no} has been cancelled. Cancel this FPA and prepare a new one.`);
      if (x.deduction > 0) {
        if (l.balance_paid > 0) throw userError(`${l.lhc_no}: balance payment has started, deduction cannot be applied.`);
        const a = afterDeduction(l, x.deduction);
        db.prepare('UPDATE lhcs SET deductions = deductions + ?, tds_amount = ?, net_payable = ?, remarks = trim(COALESCE(remarks, \'\') || ? ) WHERE id = ?')
          .run(x.deduction, a.tds, a.net, ` FPA ${f.fpa_no} deduction ₹${h.money(x.deduction)}: ${x.deduction_reason}`, l.id);
        acc.postLHC(l.id);
      }
      const now = db.prepare('SELECT * FROM lhcs WHERE id = ?').get(l.id);
      const amount = outstanding(now);
      if (amount < -0.005) throw userError(`${l.lhc_no}: more has been paid than is payable.`);
      db.prepare('UPDATE fpa_lines SET amount = ?, applied = 1 WHERE fpa_id = ? AND lhc_id = ?').run(amount, f.id, l.id);
      db.prepare('UPDATE lhcs SET status = ? WHERE id = ?').run(statusOf(now), l.id);
      total += amount;
    }
    db.prepare(`UPDATE fpas SET status = 'APPROVED', approved_by = ?, approved_at = datetime('now','localtime'), net_amount = ? WHERE id = ?`).run(req.session.user.id, h.r2(total), f.id);
    h.audit(req, 'APPROVE', 'fpas', f.id);
  })();
  req.flash('success', `${f.fpa_no} approved. Pay it from the bank and record the UTR.`);
  res.redirect('/fpa/' + f.id);
});

// ---------- Pay: one bank payment for all challans ----------
router.post('/:id/pay', requirePerm('lhc_pay'), (req, res) => {
  const f = load(req.params.id);
  if (f.status !== 'APPROVED') throw userError('Only an approved FPA can be paid.');
  const bank = acc.cashBankAccounts().find((a) => a.id === Number(req.body.bank_account_id));
  if (!bank) throw userError('Choose the bank or cash account it was paid from.');
  const mode = ['NEFT/RTGS', 'IMPS', 'UPI', 'CHEQUE', 'CASH'].includes(req.body.mode) ? req.body.mode : 'NEFT/RTGS';
  const utr = (req.body.utr || '').trim();
  if (mode !== 'CASH' && !utr) throw userError('Enter the UTR / cheque number.');
  if (utr) bankLib.assertUtrFree(utr);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body.paid_on || '') ? req.body.paid_on : h.today();
  db.transaction(() => {
    let total = 0;
    f.lines.forEach((x, i) => {
      const l = db.prepare('SELECT * FROM lhcs WHERE id = ?').get(x.lhc_id);
      const amt = Math.min(x.amount, outstanding(l));
      if (amt <= 0.005) return;
      const ps = controls.lhcPayState(l);
      if (ps.bal) throw userError(`${l.lhc_no}: balance is already paid (${ps.bal.voucher_no}). Only one balance payment is allowed per challan — take it out of this FPA.`);
      const advDue = ps.advanceDue;
      const parts = [['ADVANCE', h.r2(Math.min(advDue, amt))], ['BALANCE', h.r2(amt - Math.min(advDue, amt))]].filter((p) => p[1] > 0);
      parts.forEach(([type, a]) => {
        db.prepare(`INSERT INTO lhc_payments(voucher_no, lhc_id, pay_type, pay_date, amount, mode, ref_no, remarks, created_by, account_id, fpa_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
          .run(`${f.fpa_no}/${i + 1}${type[0]}`, l.id, type, date, a, mode, utr || null, 'Paid through ' + f.fpa_no, req.session.user.id, bank.id, f.id);
        db.prepare(`UPDATE lhcs SET ${type === 'ADVANCE' ? 'advance_paid = advance_paid' : 'balance_paid = balance_paid'} + ? WHERE id = ?`).run(a, l.id);
      });
      db.prepare('UPDATE lhcs SET status = ? WHERE id = ?').run(statusOf(db.prepare('SELECT * FROM lhcs WHERE id = ?').get(l.id)), l.id);
      total = h.r2(total + amt);
    });
    if (total <= 0) throw userError('Nothing is left to pay on these challans.');
    const vid = acc.createVoucher({ vtype: 'PAYMENT', vdate: date, branch_id: bank.branch_id || f.branch_id, source: 'FPA', source_id: f.id, user_id: req.session.user.id, ref_no: utr || f.fpa_no,
      narration: `Lorry hire paid to ${f.vendor_name} through ${f.fpa_no} (${f.lines.length} challans) by ${mode} ${utr}`.trim(),
      lines: [{ account_id: acc.vendorAccount(f.vendor_id), dr: total }, { account_id: bank.id, cr: total }] });
    db.prepare(`UPDATE fpas SET status = 'PAID', paid_on = ?, bank_account_id = ?, mode = ?, utr = ?, voucher_id = ?, paid_by = ?, net_amount = ? WHERE id = ?`)
      .run(date, bank.id, mode, utr || null, vid, req.session.user.id, total, f.id);
    h.audit(req, 'PAY', 'fpas', f.id, { total, utr });
  })();
  req.flash('success', `${f.fpa_no} paid and posted to accounts.`);
  res.redirect('/fpa/' + f.id);
});

// ---------- Cancel (before payment): deductions applied at approval are reversed ----------
router.post('/:id/cancel', (req, res) => {
  const f = load(req.params.id);
  if (!['DRAFT', 'APPROVED'].includes(f.status)) throw userError('A paid or cancelled FPA cannot be cancelled.');
  if (f.status === 'APPROVED' && !h.can(req.session.user, 'lhc_pay')) throw userError('Only accounts can cancel an approved FPA.', 403);
  db.transaction(() => {
    for (const x of f.lines.filter((y) => y.applied && y.deduction > 0)) {
      const l = db.prepare('SELECT * FROM lhcs WHERE id = ?').get(x.lhc_id);
      if (l.balance_paid > 0) continue;
      const a = afterDeduction(l, -x.deduction);
      db.prepare('UPDATE lhcs SET deductions = deductions - ?, tds_amount = ?, net_payable = ? WHERE id = ?').run(x.deduction, a.tds, a.net, l.id);
      acc.postLHC(l.id);
      db.prepare('UPDATE lhcs SET status = ? WHERE id = ?').run(statusOf(db.prepare('SELECT * FROM lhcs WHERE id = ?').get(l.id)), l.id);
    }
    db.prepare(`UPDATE fpas SET status = 'CANCELLED', cancel_reason = ? WHERE id = ?`).run((req.body.reason || '').trim() || 'Cancelled', f.id);
    h.audit(req, 'CANCEL', 'fpas', f.id);
  })();
  req.flash('success', `${f.fpa_no} cancelled. Its challans are free to pay again.`);
  res.redirect('/fpa/' + f.id);
});

// ---------- Bank advice file (for upload to net banking) ----------
router.get('/:id/bank.csv', requirePerm('lhc_pay'), (req, res) => {
  const f = load(req.params.id);
  if (!['APPROVED', 'PAID'].includes(f.status)) throw userError('Approve the FPA first.');
  const row = { name: f.vendor_name, ac: f.bank_ac || '', ifsc: f.bank_ifsc || '', bank: f.bank_name || '', amount: f.net_amount.toFixed(2), narration: `${f.fpa_no} lorry hire`, pan: f.pan || '', phone: f.vendor_phone || '' };
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="bank-advice-${f.fpa_no.replace(/\//g, '-')}.csv"`);
  res.send(h.toCSV([{ key: 'name', label: 'Beneficiary name' }, { key: 'ac', label: 'Account number' }, { key: 'ifsc', label: 'IFSC' }, { key: 'bank', label: 'Bank' },
    { key: 'amount', label: 'Amount' }, { key: 'narration', label: 'Narration' }, { key: 'pan', label: 'PAN' }, { key: 'phone', label: 'Mobile' }], [row]));
});

module.exports = router;
