// Money receipts (customer payments) and allocation against bills
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError } = require('../lib/auth');
const { billStatus } = require('./billing');
const acc = require('../lib/accounts');
const bankLib = require('../lib/bank');

router.use(requirePerm('receipts', 'billing'));

const mSelect = `SELECT m.*, c.name AS customer_name, c.code AS customer_code, br.name AS branch_name, u.name AS created_by_name
  FROM money_receipts m JOIN customers c ON c.id = m.customer_id LEFT JOIN branches br ON br.id = m.branch_id LEFT JOIN users u ON u.id = m.created_by`;
function load(id) {
  const m = db.prepare(`${mSelect} WHERE m.id = ?`).get(id);
  if (!m) throw userError('Receipt not found', 404);
  m.allocs = db.prepare(`SELECT a.amount, b.id AS bill_id, b.bill_no, b.bill_date, b.total FROM mr_allocations a JOIN bills b ON b.id = a.bill_id WHERE a.mr_id = ?`).all(id);
  return m;
}
const refreshBill = (billId) => {
  const b = db.prepare('SELECT total, received FROM bills WHERE id = ?').get(billId);
  db.prepare('UPDATE bills SET status = ? WHERE id = ?').run(billStatus(b.total, b.received), billId);
};

router.get('/', (req, res) => {
  const { customer_id = '', from = '', to = '' } = req.query;
  const where = ['1=1']; const params = [];
  if (customer_id) { where.push('m.customer_id = ?'); params.push(customer_id); }
  if (from) { where.push('m.mr_date >= ?'); params.push(from); }
  if (to) { where.push('m.mr_date <= ?'); params.push(to); }
  const rows = db.prepare(`${mSelect} WHERE ${where.join(' AND ')} ORDER BY m.id DESC LIMIT 500`).all(...params);
  res.render('receipts/list', { title: 'Money Receipts', rows, customers: db.prepare('SELECT id, name FROM customers ORDER BY name').all(), customer_id, from, to });
});

router.get('/new', requirePerm('receipts'), (req, res) => {
  const customer = req.query.customer_id ? db.prepare('SELECT * FROM customers WHERE id = ?').get(req.query.customer_id) : null;
  const bills = customer ? db.prepare(`SELECT * FROM bills WHERE customer_id = ? AND cancelled = 0 AND total - received > 0.005 ORDER BY bill_date, id`).all(customer.id) : [];
  res.render('receipts/new', { title: 'New money receipt', customer, bills, today: h.today(), error: null, body: {}, cashBank: acc.cashBankAccounts(), defCash: acc.branchCash(req.session.branchId), defBank: acc.sys('BANK'),
    customers: db.prepare('SELECT id, name, code FROM customers WHERE active = 1 ORDER BY name').all() });
});

router.post('/new', requirePerm('receipts'), (req, res) => {
  const b = req.body;
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(b.customer_id);
  if (!customer) throw userError('Choose a customer.');
  const amount = h.r2(h.num(b.amount)); const tds = h.r2(h.num(b.tds_amount)); const ded = h.r2(h.num(b.deduction));
  const date = b.mr_date || h.today();
  let id;
  try {
    if (amount <= 0) throw userError('Enter the amount received.');
    if (tds < 0 || ded < 0) throw userError('TDS and deductions cannot be negative.');
    if (!b.mode) throw userError('Choose the payment mode.');
    if (b.mode !== 'CASH' && !(b.ref_no || '').trim()) throw userError('Enter the UTR / cheque number.');
    if (b.mode !== 'CASH') bankLib.assertUtrFree(b.ref_no);
    const depAcc = Number(b.account_id) || acc.defaultReceiptAccount(b.mode, req.session.branchId);
    if (!acc.cashBankAccounts().some((a) => a.id === depAcc)) throw userError('Choose the cash or bank account the money went into.');
    const settle = h.r2(amount + tds + ded);
    const allocs = Object.keys(b).filter((k) => k.startsWith('alloc_')).map((k) => ({ bill_id: Number(k.slice(6)), amount: h.r2(h.num(b[k])) })).filter((a) => a.amount > 0);
    const used = h.r2(allocs.reduce((s, a) => s + a.amount, 0));
    if (used > settle + 0.005) throw userError(`Allocated ₹${h.money(used)} is more than amount + TDS + deduction (₹${h.money(settle)}).`);
    id = db.transaction(() => {
      const mr_no = h.nextDocNo('MR', req.session.branchId, date);
      const r = db.prepare(`INSERT INTO money_receipts(mr_no, mr_date, customer_id, branch_id, amount, tds_amount, deduction, mode, ref_no, bank, remarks, unallocated, created_by, account_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(mr_no, date, customer.id, req.session.branchId, amount, tds, ded, b.mode,
        (b.ref_no || '').trim() || null, (b.bank || '').trim() || null, (b.remarks || '').trim() || null, h.r2(settle - used), req.session.user.id, depAcc);
      for (const a of allocs) {
        const bill = db.prepare('SELECT * FROM bills WHERE id = ? AND customer_id = ? AND cancelled = 0').get(a.bill_id, customer.id);
        if (!bill) throw userError('A bill in the allocation does not belong to this customer.');
        if (a.amount > h.r2(bill.total - bill.received) + 0.005) throw userError(`Allocation to ${bill.bill_no} is more than its balance.`);
        db.prepare('INSERT INTO mr_allocations(mr_id, bill_id, amount) VALUES (?,?,?)').run(r.lastInsertRowid, bill.id, a.amount);
        db.prepare('UPDATE bills SET received = received + ? WHERE id = ?').run(a.amount, bill.id);
        refreshBill(bill.id);
      }
      h.audit(req, 'CREATE', 'money_receipts', r.lastInsertRowid, { mr_no, amount, allocated: used });
      acc.postReceipt(r.lastInsertRowid);
      return r.lastInsertRowid;
    })();
  } catch (e) {
    if (!e.userMessage) throw e;
    const bills = db.prepare(`SELECT * FROM bills WHERE customer_id = ? AND cancelled = 0 AND total - received > 0.005 ORDER BY bill_date, id`).all(customer.id);
    return res.status(400).render('receipts/new', { title: 'New money receipt', customer, bills, today: h.today(), error: e.userMessage, body: b, cashBank: acc.cashBankAccounts(), defCash: acc.branchCash(req.session.branchId), defBank: acc.sys('BANK'),
      customers: db.prepare('SELECT id, name, code FROM customers WHERE active = 1 ORDER BY name').all() });
  }
  req.flash('success', 'Money receipt saved.');
  res.redirect('/receipts/' + id);
});

router.get('/:id', (req, res) => res.render('receipts/view', { title: 'Money receipt', m: load(req.params.id) }));
router.get('/:id/print', (req, res) => res.render('receipts/print', { title: 'Money receipt', m: load(req.params.id) }));

router.post('/:id/cancel', requirePerm('mr_cancel'), (req, res) => {
  const m = load(req.params.id);
  if (m.cancelled) throw userError('Already cancelled.');
  db.transaction(() => {
    for (const a of m.allocs) {
      db.prepare('UPDATE bills SET received = received - ? WHERE id = ?').run(a.amount, a.bill_id);
      refreshBill(a.bill_id);
    }
    db.prepare('DELETE FROM mr_allocations WHERE mr_id = ?').run(m.id);
    db.prepare('UPDATE money_receipts SET cancelled = 1, unallocated = 0 WHERE id = ?').run(m.id);
    h.audit(req, 'CANCEL', 'money_receipts', m.id);
    acc.postReceipt(m.id);
  })();
  req.flash('success', 'Receipt cancelled and bill balances restored.');
  res.redirect('/receipts/' + m.id);
});

module.exports = router;
