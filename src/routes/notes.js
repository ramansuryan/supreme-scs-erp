// Credit and debit notes to customers
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const acc = require('../lib/accounts');
const notes = require('../lib/notes');
const { requirePerm, userError } = require('../lib/auth');
const { billStatus } = require('./billing');

router.use(requirePerm('credit_notes', 'cn_approve', 'billing'));
const nSelect = `SELECT n.*, c.name AS customer_name, c.gstin, c.code AS customer_code, b.bill_no, b.bill_date, u.name AS created_name, a.name AS approved_name, br.name AS branch_name
  FROM credit_notes n JOIN customers c ON c.id = n.customer_id LEFT JOIN bills b ON b.id = n.bill_id LEFT JOIN users u ON u.id = n.created_by LEFT JOIN users a ON a.id = n.approved_by LEFT JOIN branches br ON br.id = n.branch_id`;
const load = (id) => { const n = db.prepare(`${nSelect} WHERE n.id = ?`).get(id); if (!n) throw userError('Note not found', 404); return n; };
const refreshBill = (billId) => { const b = db.prepare('SELECT total, received FROM bills WHERE id = ?').get(billId); db.prepare('UPDATE bills SET status = ? WHERE id = ?').run(billStatus(b.total, b.received), billId); };

router.get('/', (req, res) => {
  const { type = '', status = '' } = req.query;
  const w = ['1=1']; const p = [];
  if (['CN', 'DN'].includes(type)) { w.push('n.note_type = ?'); p.push(type); }
  if (['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'].includes(status)) { w.push('n.status = ?'); p.push(status); }
  res.render('notes/list', { title: 'Credit & debit notes', rows: db.prepare(`${nSelect} WHERE ${w.join(' AND ')} ORDER BY n.id DESC LIMIT 500`).all(...p), type, status, REASONS: notes.REASONS });
});

function formLocals(req, n, error) {
  const bills = n.customer_id ? db.prepare(`SELECT id, bill_no, bill_date, sub_total, gst_amount, total, received FROM bills WHERE customer_id = ? AND cancelled = 0 AND bill_type = 'INVOICE' ORDER BY bill_date DESC, id DESC`).all(n.customer_id) : [];
  const info = n.bill_id ? notes.billTaxInfo(n.bill_id) : null;
  return { title: n.note_type === 'CN' ? 'New credit note' : 'New debit note', n, error, bills, info, REASONS: notes.REASONS, today: h.today(),
    customers: db.prepare('SELECT id, name, code FROM customers WHERE active = 1 ORDER BY name').all() };
}
router.get('/new', requirePerm('credit_notes'), (req, res) => {
  const n = { note_type: req.query.type === 'DN' ? 'DN' : 'CN', customer_id: Number(req.query.customer_id) || null, bill_id: Number(req.query.bill_id) || null, note_date: h.today(), gst_rate: 5, gst_paid_by: 'CONSIGNOR' };
  if (n.bill_id && !n.customer_id) n.customer_id = (db.prepare('SELECT customer_id FROM bills WHERE id = ?').get(n.bill_id) || {}).customer_id;
  res.render('notes/form', formLocals(req, n, null));
});
router.post('/new', requirePerm('credit_notes'), (req, res) => {
  const b = req.body;
  const n = { note_type: b.note_type === 'DN' ? 'DN' : 'CN', customer_id: Number(b.customer_id) || null, bill_id: Number(b.bill_id) || null, note_date: /^\d{4}-\d{2}-\d{2}$/.test(b.note_date || '') ? b.note_date : h.today(),
    reason_code: b.reason_code, reason: (b.reason || '').trim() || null, taxable: h.r2(h.num(b.taxable)), gst_rate: h.num(b.gst_rate), gst_paid_by: ['TRANSPORTER', 'CONSIGNOR', 'CONSIGNEE'].includes(b.gst_paid_by) ? b.gst_paid_by : 'CONSIGNOR' };
  let id;
  try {
    const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(n.customer_id);
    if (!c) throw userError('Choose the customer.');
    if (!notes.REASONS[n.note_type][n.reason_code]) throw userError('Choose the reason.');
    if (n.taxable <= 0) throw userError('Enter the amount (before GST).');
    if (n.note_date > h.today()) throw userError('Note date cannot be in the future.');
    if (n.note_type === 'CN') {
      const info = n.bill_id && notes.billTaxInfo(n.bill_id);
      if (!info || info.bill.customer_id !== c.id || info.bill.cancelled) throw userError('Choose the bill this credit note reduces.');
      n.gst_rate = info.rate; n.gst_paid_by = info.paidBy;
      n.gst_amount = h.r2(n.taxable * info.effective);
      const pending = db.prepare(`SELECT COALESCE(SUM(total),0) t FROM credit_notes WHERE bill_id = ? AND note_type = 'CN' AND status = 'PENDING'`).get(n.bill_id).t;
      const room = h.r2(info.bill.total - info.bill.received - pending);
      if (h.r2(n.taxable + n.gst_amount) > room + 0.005) throw userError(`The note (₹${h.money(n.taxable + n.gst_amount)}) is more than the bill's unpaid balance (₹${h.money(room)}). Cancel a receipt first, or reduce the amount.`);
      if (n.note_date < info.bill.bill_date) throw userError('A credit note cannot be dated before its bill.');
    } else {
      if (![0, 5, 18, 12].includes(n.gst_rate)) throw userError('Choose the GST rate.');
      n.gst_amount = n.gst_paid_by === 'TRANSPORTER' ? h.r2(n.taxable * n.gst_rate / 100) : 0;
      if (n.bill_id && !db.prepare('SELECT 1 FROM bills WHERE id = ? AND customer_id = ?').get(n.bill_id, c.id)) throw userError('The reference bill belongs to another customer.');
    }
    n.total = h.r2(n.taxable + n.gst_amount);
    const branch = (n.bill_id && db.prepare('SELECT branch_id FROM bills WHERE id = ?').get(n.bill_id).branch_id) || c.billing_branch_id || req.session.branchId;
    id = db.transaction(() => {
      const no = h.nextDocNo(n.note_type === 'CN' ? 'CN' : 'DN', branch, n.note_date);
      const cols = Object.keys(n);
      const r = db.prepare(`INSERT INTO credit_notes(note_no, branch_id, created_by, ${cols.join(',')}) VALUES (?,?,?,${cols.map(() => '?').join(',')})`).run(no, branch, req.session.user.id, ...cols.map((k) => n[k]));
      h.audit(req, 'CREATE', 'credit_notes', r.lastInsertRowid, n);
      return r.lastInsertRowid;
    })();
  } catch (e) {
    if (!e.userMessage) throw e;
    return res.status(400).render('notes/form', formLocals(req, n, e.userMessage));
  }
  req.flash('success', `${n.note_type === 'CN' ? 'Credit' : 'Debit'} note saved and sent for approval.`);
  res.redirect('/notes/' + id);
});

router.get('/:id', (req, res) => res.render('notes/view', { title: 'Note', n: load(req.params.id), REASONS: notes.REASONS }));
router.get('/:id/print', async (req, res, next) => {
  try {
    const n = load(req.params.id);
    const QR = require('qrcode');
    const qr = n.irn ? await QR.toDataURL(n.signed_qr || n.irn, { margin: 1, width: 140 }) : null;
    res.render('notes/print', { title: n.note_no, n, qr, REASONS: notes.REASONS, b: n.bill_id ? db.prepare('SELECT * FROM bills WHERE id = ?').get(n.bill_id) : null });
  } catch (e) { next(e); }
});

router.post('/:id/approve', requirePerm('cn_approve'), (req, res) => {
  const n = load(req.params.id);
  if (n.status !== 'PENDING') throw userError('Only a pending note can be approved.');
  if (n.created_by === req.session.user.id && req.session.user.role !== 'ADMIN') throw userError('Someone other than the person who raised the note must approve it.');
  db.transaction(() => {
    if (n.note_type === 'CN') {
      const b = db.prepare('SELECT * FROM bills WHERE id = ?').get(n.bill_id);
      if (b.cancelled) throw userError('The bill has been cancelled.');
      if (n.total > h.r2(b.total - b.received) + 0.005) throw userError(`The bill's unpaid balance is now only ₹${h.money(b.total - b.received)}.`);
      db.prepare('UPDATE bills SET received = received + ?, credited = credited + ? WHERE id = ?').run(n.total, n.total, b.id);
      refreshBill(b.id);
    } else {
      const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(n.customer_id);
      const bid = db.prepare(`INSERT INTO bills(bill_no, bill_date, customer_id, branch_id, sub_total, gst_amount, total, due_date, remarks, created_by, bill_type, gst_rate, gst_paid_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,'DEBIT_NOTE',?,?)`).run(n.note_no, n.note_date, n.customer_id, n.branch_id, n.taxable, n.gst_amount, n.total, h.addDays(n.note_date, c.credit_days || 0),
        `${notes.REASONS.DN[n.reason_code]}${n.reason ? ' — ' + n.reason : ''}${n.bill_no ? ' (ref. ' + n.bill_no + ')' : ''}`, n.created_by, n.gst_rate, n.gst_paid_by).lastInsertRowid;
      db.prepare('UPDATE credit_notes SET dn_bill_id = ? WHERE id = ?').run(bid, n.id);
      acc.postBill(bid);
    }
    db.prepare(`UPDATE credit_notes SET status = 'APPROVED', approved_by = ?, approved_at = datetime('now','localtime') WHERE id = ?`).run(req.session.user.id, n.id);
    notes.postNote(n.id);
    h.audit(req, 'APPROVE', 'credit_notes', n.id);
  })();
  req.flash('success', `${n.note_no} approved and posted.`);
  res.redirect('/notes/' + n.id);
});
router.post('/:id/reject', requirePerm('cn_approve'), (req, res) => {
  const n = load(req.params.id);
  if (n.status !== 'PENDING') throw userError('Only a pending note can be rejected.');
  db.prepare(`UPDATE credit_notes SET status = 'REJECTED', approved_by = ?, approved_at = datetime('now','localtime'), reject_reason = ? WHERE id = ?`).run(req.session.user.id, (req.body.reason || '').trim() || 'Rejected', n.id);
  h.audit(req, 'REJECT', 'credit_notes', n.id);
  req.flash('success', 'Note rejected.'); res.redirect('/notes/' + n.id);
});
router.post('/:id/cancel', requirePerm('cn_approve'), (req, res) => {
  const n = load(req.params.id);
  if (n.status !== 'APPROVED') throw userError('Only an approved note can be cancelled.');
  if (n.irn) throw userError('This note has an IRN. Cancel the IRN on the e-invoice portal first, then clear it here under E-invoice.');
  db.transaction(() => {
    if (n.note_type === 'CN') {
      const b = db.prepare('SELECT * FROM bills WHERE id = ?').get(n.bill_id);
      db.prepare('UPDATE bills SET received = received - ?, credited = credited - ? WHERE id = ?').run(n.total, n.total, b.id);
      refreshBill(b.id);
    } else {
      const b = db.prepare('SELECT * FROM bills WHERE id = ?').get(n.dn_bill_id);
      if (b.received > 0.005) throw userError('Receipts are adjusted against this debit note. Cancel them first.');
      db.prepare(`UPDATE bills SET cancelled = 1, status = 'CANCELLED' WHERE id = ?`).run(b.id);
      acc.postBill(b.id);
    }
    db.prepare(`UPDATE credit_notes SET status = 'CANCELLED' WHERE id = ?`).run(n.id);
    notes.postNote(n.id);
    h.audit(req, 'CANCEL', 'credit_notes', n.id);
  })();
  req.flash('success', `${n.note_no} cancelled.`); res.redirect('/notes/' + n.id);
});
module.exports = router;
