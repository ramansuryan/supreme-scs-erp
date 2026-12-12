// Lorry Hire Challan (LHC / THC) and vendor advance & balance payments
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError, branchClause } = require('../lib/auth');
const acc = require('../lib/accounts');
const bankLib = require('../lib/bank');
const controls = require('../lib/controls');

router.use(requirePerm('lhc', 'lhc_pay', 'reports'));

const lSelect = `SELECT l.*, vd.name AS vendor_name, vd.pan AS vendor_pan, vd.bank_name, vd.bank_ac, vd.bank_ifsc, vd.phone AS vendor_phone,
  v.number AS vehicle_no, d.name AS driver_name, d.phone AS driver_phone, fb.name AS from_name, tb.name AS to_name,
  m.manifest_no, m.status AS manifest_status, u.name AS created_by_name
  FROM lhcs l JOIN vendors vd ON vd.id = l.vendor_id LEFT JOIN vehicles v ON v.id = l.vehicle_id LEFT JOIN drivers d ON d.id = l.driver_id
  LEFT JOIN branches fb ON fb.id = l.from_branch_id LEFT JOIN branches tb ON tb.id = l.to_branch_id
  LEFT JOIN manifests m ON m.id = l.manifest_id LEFT JOIN users u ON u.id = l.created_by`;
function load(id) {
  const l = db.prepare(`${lSelect} WHERE l.id = ?`).get(id);
  if (!l) throw userError('Lorry hire challan not found', 404);
  l.payments = db.prepare(`SELECT p.*, u.name AS user_name FROM lhc_payments p LEFT JOIN users u ON u.id = p.created_by WHERE p.lhc_id = ? ORDER BY p.id`).all(id);
  l.paid = h.r2(l.advance_paid + l.balance_paid);
  l.outstanding = h.r2(l.net_payable - l.paid);
  const ps = controls.lhcPayState(l);
  l.advance_due = ps.advanceDue; l.advDone = ps.adv; l.balDone = ps.bal;
  return l;
}
function calc(d) {
  // TDS (contractors) on the whole amount credited to the lorry owner: hire + loading + other + detention − deductions
  const base = h.r2(d.hire_amount + d.loading_charges + d.other_charges + d.detention - d.deductions);
  d.tds_amount = h.r2(base * d.tds_rate / 100);
  d.net_payable = h.r2(base - d.tds_amount);
  if (d.net_payable < 0) throw userError('Net payable cannot be negative.');
  if (d.advance_amount > d.net_payable) throw userError('Advance cannot be more than the net payable.');
}
const openFpa = (lhcId) => db.prepare(`SELECT f.fpa_no FROM fpa_lines x JOIN fpas f ON f.id = x.fpa_id WHERE x.lhc_id = ? AND f.status IN ('DRAFT','APPROVED')`).get(lhcId);
function guardFpa(l) { const f = openFpa(l.id); if (f) throw userError(`This challan is in freight payment advice ${f.fpa_no}. Pay or change it through the FPA, or cancel the FPA first.`); }
function statusOf(l) {
  if (l.cancelled) return 'CANCELLED';
  if (h.r2(l.advance_paid + l.balance_paid) >= l.net_payable - 0.005 && l.net_payable > 0) return 'PAID';
  if (l.advance_paid > 0) return 'ADVANCE_PAID';
  return 'OPEN';
}
const formLists = () => ({
  vendors: db.prepare('SELECT * FROM vendors WHERE active = 1 ORDER BY name').all().map((v) => ({ ...v, auto: acc.vendorLorryTds(v) })),
  vehicles: db.prepare('SELECT id, number, vendor_id FROM vehicles WHERE active = 1 ORDER BY number').all(),
  drivers: db.prepare('SELECT id, name FROM drivers WHERE active = 1 ORDER BY name').all(),
  allBranchList: db.prepare('SELECT id, name FROM branches WHERE active = 1 ORDER BY name').all(),
});

router.get('/', (req, res) => {
  const { status = '', from = '', to = '' } = req.query;
  const bc = branchClause(req, ['l.from_branch_id', 'l.to_branch_id']);
  const where = [bc.sql]; const params = [...bc.params];
  if (status) { where.push('l.status = ?'); params.push(status); }
  if (from) { where.push('l.lhc_date >= ?'); params.push(from); }
  if (to) { where.push('l.lhc_date <= ?'); params.push(to); }
  const rows = db.prepare(`${lSelect} WHERE ${where.join(' AND ')} ORDER BY l.id DESC LIMIT 500`).all(...params);
  res.render('lhc/list', { title: 'Lorry Hire Challans', rows, status, from, to });
});

router.get('/payments', requirePerm('lhc_pay', 'reports'), (req, res) => {
  const bc = branchClause(req, ['l.from_branch_id', 'l.to_branch_id']);
  const NOPAY = (t) => `NOT EXISTS (SELECT 1 FROM lhc_payments p WHERE p.lhc_id = l.id AND p.pay_type = '${t}')`;
  const advance = db.prepare(`${lSelect} WHERE ${bc.sql} AND l.cancelled = 0 AND l.acc_hold = 0 AND l.advance_amount > 0.005 AND l.advance_paid < 0.005 AND l.balance_paid < 0.005 AND ${NOPAY('ADVANCE')} AND ${NOPAY('BALANCE')} ORDER BY l.lhc_date`).all(...bc.params);
  const balance = db.prepare(`${lSelect} WHERE ${bc.sql} AND l.cancelled = 0 AND l.acc_hold = 0 AND l.advance_paid + l.balance_paid < l.net_payable - 0.005 AND l.balance_paid < 0.005 AND ${NOPAY('BALANCE')}
    AND (l.advance_amount < 0.005 OR l.advance_paid > 0.005) ORDER BY l.lhc_date`).all(...bc.params);
  res.render('lhc/payments', { title: 'Pending lorry hire payments', advance, balance });
});

router.get('/new', requirePerm('lhc'), (req, res) => {
  const l = { lhc_date: h.today(), from_branch_id: req.session.branchId, tds_rate: 1 };
  let m = null;
  if (req.query.manifest_id) {
    m = db.prepare('SELECT m.*, v.vendor_id FROM manifests m LEFT JOIN vehicles v ON v.id = m.vehicle_id WHERE m.id = ? AND m.cancelled = 0').get(req.query.manifest_id);
    if (!m) throw userError('Manifest not found');
    if (db.prepare('SELECT 1 FROM lhcs WHERE manifest_id = ? AND cancelled = 0').get(m.id)) throw userError('This manifest already has a lorry hire challan.');
    Object.assign(l, { manifest_id: m.id, vehicle_id: m.vehicle_id, driver_id: m.driver_id, from_branch_id: m.from_branch_id, to_branch_id: m.to_branch_id, vendor_id: m.vendor_id });
    if (m.vendor_id) l.tds_rate = acc.vendorLorryTds(db.prepare('SELECT * FROM vendors WHERE id = ?').get(m.vendor_id)).rate;
  }
  res.render('lhc/form', { title: 'New lorry hire challan', l, m, error: null, ...formLists() });
});

router.post('/new', requirePerm('lhc'), (req, res) => {
  const b = req.body;
  const d = {
    lhc_date: b.lhc_date || h.today(), manifest_id: Number(b.manifest_id) || null, vendor_id: Number(b.vendor_id) || null,
    vehicle_id: Number(b.vehicle_id) || null, driver_id: Number(b.driver_id) || null,
    from_branch_id: Number(b.from_branch_id) || null, to_branch_id: Number(b.to_branch_id) || null,
    hire_amount: h.num(b.hire_amount), loading_charges: h.num(b.loading_charges), other_charges: h.num(b.other_charges),
    detention: h.num(b.detention), deductions: h.num(b.deductions), tds_rate: h.num(b.tds_rate), advance_amount: h.num(b.advance_amount),
    remarks: (b.remarks || '').trim() || null,
  };
  let id;
  try {
    if (!d.vendor_id) throw userError('Choose the vendor (lorry owner / transporter).');
    if (!d.vehicle_id) throw userError('Choose the vehicle.');
    if (d.hire_amount <= 0) throw userError('Enter the lorry hire amount.');
    if (['hire_amount', 'loading_charges', 'other_charges', 'detention', 'deductions', 'advance_amount', 'tds_rate'].some((k) => d[k] < 0)) throw userError('Amounts cannot be negative.');
    if (d.manifest_id && db.prepare('SELECT 1 FROM lhcs WHERE manifest_id = ? AND cancelled = 0').get(d.manifest_id)) throw userError('This manifest already has a lorry hire challan.');
    calc(d);
    const vend = db.prepare('SELECT * FROM vendors WHERE id = ?').get(d.vendor_id);
    const auto = acc.vendorLorryTds(vend);
    d.tds_section = auto.section;
    d.tds_reason = d.tds_rate === 0 ? (vend.transporter_decl && vend.pan ? 'TRANSPORTER' : 'BELOW_THRESHOLD') : (!vend.pan ? 'NO_PAN' : (d.tds_rate < auto.rate ? 'LOWER_RATE' : null));
    id = db.transaction(() => {
      const lhc_no = h.nextDocNo('LHC', d.from_branch_id || req.session.branchId, d.lhc_date);
      const cols = Object.keys(d);
      const r = db.prepare(`INSERT INTO lhcs(lhc_no, created_by, ${cols.join(',')}) VALUES (?, ?, ${cols.map(() => '?').join(',')})`)
        .run(lhc_no, req.session.user.id, ...cols.map((c) => d[c]));
      h.audit(req, 'CREATE', 'lhcs', r.lastInsertRowid, { lhc_no });
      acc.postLHC(r.lastInsertRowid);
      return r.lastInsertRowid;
    })();
  } catch (e) {
    if (!e.userMessage) throw e;
    const m = d.manifest_id ? db.prepare('SELECT * FROM manifests WHERE id = ?').get(d.manifest_id) : null;
    return res.status(400).render('lhc/form', { title: 'New lorry hire challan', l: d, m, error: e.userMessage, ...formLists() });
  }
  req.flash('success', 'Lorry hire challan created.');
  res.redirect('/lhc/' + id);
});

router.get('/:id', (req, res) => {
  const l = load(req.params.id); const whL = require('../lib/warehouse'); const v = whL.lhcVoucher(l.id);
  l.cc = v ? { link: `/costcentre/tag/VOUCHER/${v.id}?back=/lhc/${l.id}`, a: whL.getAllocation('VOUCHER', v.id), sug: whL.lhcSuggestion(l.id), names: new Map(whL.centres().map((c) => [c.id, c.name])) } : null;
  res.render('lhc/view', { title: 'LHC', fpa: openFpa(l.id), l, today: h.today(), cashBank: acc.cashBankAccounts(), defCash: acc.branchCash(req.session.branchId) });
});
router.get('/:id/print', (req, res) => res.render('lhc/print', { title: 'LHC', l: load(req.params.id) }));

// Adjust detention / deductions before the balance is paid
router.post('/:id/adjust', requirePerm('lhc_adjust'), (req, res) => {
  const l = load(req.params.id);
  if (l.cancelled || l.balance_paid > 0) throw userError('Charges cannot be changed after balance payment has started.');
  guardFpa(l);
  const d = { ...l, detention: h.num(req.body.detention), deductions: h.num(req.body.deductions), other_charges: h.num(req.body.other_charges) };
  if (d.detention < 0 || d.deductions < 0 || d.other_charges < 0) throw userError('Amounts cannot be negative.');
  calc(d);
  if (d.net_payable < l.advance_paid) throw userError('Net payable would fall below the advance already paid.');
  db.prepare('UPDATE lhcs SET detention = ?, deductions = ?, other_charges = ?, tds_amount = ?, net_payable = ? WHERE id = ?')
    .run(d.detention, d.deductions, d.other_charges, d.tds_amount, d.net_payable, l.id);
  const fresh = load(l.id);
  db.prepare('UPDATE lhcs SET status = ? WHERE id = ?').run(statusOf(fresh), l.id);
  h.audit(req, 'ADJUST', 'lhcs', l.id, { detention: d.detention, deductions: d.deductions, other: d.other_charges });
  acc.postLHC(l.id);
  req.flash('success', 'Charges updated.');
  res.redirect('/lhc/' + l.id);
});

router.post('/:id/pay', requirePerm('lhc_pay'), (req, res) => {
  const l = load(req.params.id);
  if (l.cancelled) throw userError('This challan is cancelled.');
  if (l.acc_hold) throw userError('This challan came from GreenTrans and is on hold from accounts. It can be paid once it is released to accounts.');
  guardFpa(l);
  const type = req.body.pay_type === 'BALANCE' ? 'BALANCE' : 'ADVANCE';
  const amount = h.r2(h.num(req.body.amount));
  const date = req.body.pay_date || h.today();
  if (amount <= 0) throw userError('Enter an amount.');
  if (!req.body.mode) throw userError('Choose the payment mode.');
  if (req.body.mode !== 'CASH' && (req.body.ref_no || '').trim()) bankLib.assertUtrFree(req.body.ref_no);
  if (type === 'ADVANCE') {
    if (l.advDone) throw userError(`Advance on this challan is already paid (${l.advDone.voucher_no}, ${h.fmtDate(l.advDone.pay_date)}, ₹${h.money(l.advDone.amount)}). Only one advance is allowed per challan — pay the rest as the balance.`);
    if (l.balDone) throw userError('The balance of this challan is already paid; no advance can be paid now.');
    if (!(l.advance_amount > 0)) throw userError('No advance was agreed on this challan. Pay the balance instead.');
    if (amount > l.advance_due + 0.005) throw userError(`Advance agreed is ₹${h.money(l.advance_due)}.`);
  }
  if (type === 'BALANCE') {
    if (l.balDone) throw userError(`Balance on this challan is already paid (${l.balDone.voucher_no}, ${h.fmtDate(l.balDone.pay_date)}, ₹${h.money(l.balDone.amount)}). Only one balance payment is allowed per challan.`);
    if (l.advance_due > 0.005) throw userError('Pay the advance first, or record the whole amount as one balance payment after the advance.');
    if (l.manifest_id && l.manifest_status !== 'ARRIVED') throw userError('Balance can be paid only after the vehicle has arrived at destination.');
    if (Math.abs(amount - l.outstanding) > 0.005) throw userError(`The balance is paid once, in full: ₹${h.money(l.outstanding)}. Any shortage or claim goes in as a deduction (Adjust charges) before paying.`);
  }
  db.transaction(() => {
    const voucher_no = h.nextDocNo(type === 'ADVANCE' ? 'ATH' : 'BTH', req.session.branchId, date);
    const payAcc = Number(req.body.account_id) || acc.defaultReceiptAccount(req.body.mode === 'CASH' ? 'CASH' : 'BANK', req.session.branchId);
    if (!acc.cashBankAccounts().some((a) => a.id === payAcc)) throw userError('Choose the cash or bank account the payment is made from.');
    if (db.prepare('SELECT 1 FROM lhc_payments WHERE lhc_id = ? AND pay_type = ?').get(l.id, type)) throw userError(`${type === 'ADVANCE' ? 'Advance' : 'Balance'} is already paid on this challan.`);
    const pr = db.prepare('INSERT INTO lhc_payments(voucher_no, lhc_id, pay_type, pay_date, amount, mode, ref_no, remarks, created_by, account_id) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(voucher_no, l.id, type, date, amount, req.body.mode, (req.body.ref_no || '').trim() || null, (req.body.remarks || '').trim() || null, req.session.user.id, payAcc);
    acc.postLHCPayment(pr.lastInsertRowid);
    db.prepare(`UPDATE lhcs SET ${type === 'ADVANCE' ? 'advance_paid' : 'balance_paid'} = ${type === 'ADVANCE' ? 'advance_paid' : 'balance_paid'} + ? WHERE id = ?`).run(amount, l.id);
    const fresh = load(l.id);
    db.prepare('UPDATE lhcs SET status = ? WHERE id = ?').run(statusOf(fresh), l.id);
    h.audit(req, 'PAY_' + type, 'lhcs', l.id, { voucher_no, amount });
  })();
  req.flash('success', `${type === 'ADVANCE' ? 'Advance' : 'Balance'} payment recorded.`);
  res.redirect('/lhc/' + l.id);
});

router.post('/:id/cancel', requirePerm('lhc'), (req, res) => {
  const l = load(req.params.id);
  if (l.cancelled) throw userError('Already cancelled.');
  if (l.payments.length) throw userError('This challan has payments and cannot be cancelled.');
  guardFpa(l);
  db.prepare(`UPDATE lhcs SET cancelled = 1, status = 'CANCELLED' WHERE id = ?`).run(l.id);
  h.audit(req, 'CANCEL', 'lhcs', l.id);
  acc.postLHC(l.id);
  req.flash('success', 'Challan cancelled.');
  res.redirect('/lhc/' + l.id);
});

module.exports = router;
