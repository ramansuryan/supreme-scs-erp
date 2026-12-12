// Customer billing (freight bills from TBB GRs)
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError } = require('../lib/auth');
const acc = require('../lib/accounts');

router.use(requirePerm('billing', 'receipts'));

const bSelect = `SELECT b.*, c.name AS customer_name, c.code AS customer_code, c.gstin AS customer_gstin, c.address AS customer_address,
  c.city AS customer_city, c.state AS customer_state, br.name AS branch_name, br.state AS branch_state, br.gstin AS branch_gstin,
  (SELECT COUNT(*) FROM grs g WHERE g.bill_id = b.id) AS gr_count
  FROM bills b JOIN customers c ON c.id = b.customer_id LEFT JOIN branches br ON br.id = b.branch_id`;
function load(id) {
  const b = db.prepare(`${bSelect} WHERE b.id = ?`).get(id);
  if (!b) throw userError('Bill not found', 404);
  b.grs = db.prepare(`SELECT g.*, ob.code AS origin_code, db2.code AS dest_code FROM grs g JOIN branches ob ON ob.id = g.origin_branch_id
    JOIN branches db2 ON db2.id = g.dest_branch_id WHERE g.bill_id = ? ORDER BY g.gr_date, g.gr_no`).all(id);
  b.receipts = db.prepare(`SELECT m.mr_no, m.mr_date, m.id, a.amount FROM mr_allocations a JOIN money_receipts m ON m.id = a.mr_id WHERE a.bill_id = ? AND m.cancelled = 0`).all(id);
  b.balance = h.r2(b.total - b.received);
  b.notes = db.prepare(`SELECT id, note_no, note_type, note_date, total, status FROM credit_notes WHERE bill_id = ? OR dn_bill_id = ? ORDER BY note_date, id`).all(id, id);
  b.igst = !b.branch_state || !b.customer_state || b.branch_state !== b.customer_state;
  return b;
}
router.load = load;
function billStatus(total, received) {
  if (received <= 0.005) return 'OPEN';
  if (received >= total - 0.005) return 'PAID';
  return 'PART';
}
router.billStatus = billStatus;

router.get('/', (req, res) => {
  const { customer_id = '', status = '', from = '', to = '' } = req.query;
  const where = ['1=1']; const params = [];
  if (customer_id) { where.push('b.customer_id = ?'); params.push(customer_id); }
  if (status === 'CANCELLED') where.push('b.cancelled = 1');
  else if (status) { where.push('b.status = ? AND b.cancelled = 0'); params.push(status); }
  if (from) { where.push('b.bill_date >= ?'); params.push(from); }
  if (to) { where.push('b.bill_date <= ?'); params.push(to); }
  const rows = db.prepare(`${bSelect} WHERE ${where.join(' AND ')} ORDER BY b.id DESC LIMIT 500`).all(...params);
  const customers = db.prepare('SELECT id, name FROM customers ORDER BY name').all();
  res.render('billing/list', { title: 'Bills', rows, customers, customer_id, status, from, to });
});

router.get('/new', requirePerm('billing'), (req, res) => {
  const { customer_id = '', from = '', to = '' } = req.query;
  const podOnly = req.query.pod_only === '1';
  let grs = [];
  let customer = null;
  if (customer_id) {
    customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(customer_id);
    const where = [`g.customer_id = ?`, `g.payment_type = 'TBB'`, 'g.bill_id IS NULL', 'g.acc_hold = 0', 'g.cancelled = 0'];
    const params = [customer_id];
    if (from) { where.push('g.gr_date >= ?'); params.push(from); }
    if (to) { where.push('g.gr_date <= ?'); params.push(to); }
    if (podOnly) where.push(`g.pod_status = 'RECEIVED'`);
    grs = db.prepare(`SELECT g.*, ob.code AS origin_code, db2.code AS dest_code FROM grs g JOIN branches ob ON ob.id = g.origin_branch_id
      JOIN branches db2 ON db2.id = g.dest_branch_id WHERE ${where.join(' AND ')} ORDER BY g.gr_date, g.gr_no`).all(...params);
  }
  const customers = db.prepare(`SELECT c.id, c.name, c.code, (SELECT COUNT(*) FROM grs g WHERE g.customer_id = c.id AND g.payment_type = 'TBB' AND g.bill_id IS NULL AND g.acc_hold = 0 AND g.cancelled = 0) AS unbilled
    FROM customers c WHERE c.active = 1 ORDER BY c.name`).all();
  const whL = require('../lib/warehouse');
  res.render('billing/new', { title: 'Generate bill', customers, customer, customer_id, from, to, podOnly, grs, today: h.today(), centres: whL.centres().filter((c) => c.active), CATEGORY: whL.CATEGORY });
});

router.post('/new', requirePerm('billing'), (req, res) => {
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.body.customer_id);
  if (!customer) throw userError('Choose a customer.');
  const ids = [].concat(req.body.gr_ids || []).map(Number).filter(Boolean);
  if (!ids.length) throw userError('Select at least one GR to bill.');
  const date = req.body.bill_date || h.today();
  const branchId = customer.billing_branch_id || req.session.branchId;
  const id = db.transaction(() => {
    const grs = ids.map((gid) => {
      const g = db.prepare(`SELECT * FROM grs WHERE id = ? AND customer_id = ? AND payment_type = 'TBB' AND bill_id IS NULL AND acc_hold = 0 AND cancelled = 0`).get(gid, customer.id);
      if (!g) throw userError('A selected GR is already billed or not billable. Refresh and try again.');
      return g;
    });
    const sub = h.r2(grs.reduce((a, g) => a + g.sub_total, 0));
    const gst = h.r2(grs.reduce((a, g) => a + g.gst_amount, 0));
    const total = h.r2(sub + gst);
    const bill_no = h.nextDocNo('IN', branchId, date);
    const r = db.prepare(`INSERT INTO bills(bill_no, bill_date, customer_id, branch_id, sub_total, gst_amount, total, due_date, remarks, created_by)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(bill_no, date, customer.id, branchId, sub, gst, total, h.addDays(date, customer.credit_days || 0),
      (req.body.remarks || '').trim() || null, req.session.user.id);
    const upd = db.prepare('UPDATE grs SET bill_id = ? WHERE id = ?');
    grs.forEach((g) => { upd.run(r.lastInsertRowid, g.id); h.grEvent(req, g.id, 'BILLED', branchId, bill_no); });
    h.audit(req, 'CREATE', 'bills', r.lastInsertRowid, { bill_no, total, grs: ids.length });
    acc.postBill(r.lastInsertRowid);
    return r.lastInsertRowid;
  })();
  req.flash('success', 'Bill generated.');
  if (Number(req.body.cc_id)) {
    const v = db.prepare(`SELECT id FROM vouchers WHERE source = 'BILL' AND source_id = ?`).get(id);
    try { if (v) require('../lib/warehouse').saveAllocation({ source: 'VOUCHER', id: v.id, costCentreId: Number(req.body.cc_id), basis: 'NONE', month: req.body.cc_month, userId: req.session.user.id }); }
    catch (err) { if (!err.userMessage) throw err; req.flash('error', 'Cost centre not set: ' + err.userMessage); }
  }
  res.redirect('/billing/' + id);
});

router.get('/:id', (req, res) => {
  const b = load(req.params.id); const v = db.prepare(`SELECT * FROM vouchers WHERE source = 'BILL' AND source_id = ?`).get(b.id);
  b.cc = v ? { link: `/costcentre/tag/VOUCHER/${v.id}?back=/billing/${b.id}`, a: require('../lib/warehouse').getAllocation('VOUCHER', v.id) } : null;
  b.lhcCount = db.prepare(`SELECT COUNT(DISTINCT l.id) n FROM grs g JOIN manifest_items mi ON mi.gr_id = g.id JOIN lhcs l ON l.manifest_id = mi.manifest_id AND l.cancelled = 0 WHERE g.bill_id = ?`).get(b.id).n;
  res.render('billing/view', { title: 'Bill', b, today: h.today() });
});
router.get('/:id/print', async (req, res, next) => {
  try {
    const b = load(req.params.id);
    const qr = b.irn ? await require('qrcode').toDataURL(b.signed_qr || `IRN:${b.irn}|AckNo:${b.ack_no || ''}|AckDt:${b.ack_date || ''}|Doc:${b.bill_no}|Val:${b.total}`, { margin: 1, width: 220 }) : null;
    res.render('billing/print', { title: 'Bill', b, qr });
  } catch (e) { next(e); }
});

router.post('/:id/submit', requirePerm('billing'), (req, res) => {
  const b = load(req.params.id);
  if (b.cancelled) throw userError('Bill is cancelled.');
  db.prepare('UPDATE bills SET submitted_on = ? WHERE id = ?').run(req.body.submitted_on || h.today(), b.id);
  h.audit(req, 'SUBMIT', 'bills', b.id);
  req.flash('success', 'Submission date saved.');
  res.redirect('/billing/' + b.id);
});

router.post('/:id/cancel', requirePerm('bill_cancel'), (req, res) => {
  const b = load(req.params.id);
  if (b.cancelled) throw userError('Already cancelled.');
  if (b.irn) throw userError('This bill has an IRN. Cancel the IRN on the e-invoice portal (within 24 hours), clear it under E-invoice, then cancel here — or raise a credit note instead.');
  if (b.notes.some((n) => n.status === 'APPROVED' && n.note_type === 'CN')) throw userError('Credit notes are approved against this bill. Cancel them first.');
  if (b.bill_type === 'DEBIT_NOTE') throw userError('This is a debit note. Cancel it from Credit/Debit Notes.');
  if (b.received > 0.005) throw userError('Receipts are adjusted against this bill. Cancel those money receipts first.');
  db.transaction(() => {
    b.grs.forEach((g) => h.grEvent(req, g.id, 'BILL_CANCELLED', b.branch_id, b.bill_no));
    db.prepare('UPDATE grs SET bill_id = NULL WHERE bill_id = ?').run(b.id);
    db.prepare(`UPDATE bills SET cancelled = 1, status = 'CANCELLED' WHERE id = ?`).run(b.id);
    h.audit(req, 'CANCEL', 'bills', b.id);
    acc.postBill(b.id);
  })();
  req.flash('success', 'Bill cancelled. Its GRs can be billed again.');
  res.redirect('/billing/' + b.id);
});

module.exports = router;
