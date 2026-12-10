// Credit control: limits, exposure, overdue, hold; and overrides given at booking
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const credit = require('../lib/credit');
const { requirePerm, userError } = require('../lib/auth');

// Used by the booking screen
router.get('/status', requirePerm('ops', 'billing', 'credit_hold'), (req, res) => {
  const st = credit.status(Number(req.query.customer_id) || 0, h.num(req.query.amount), Number(req.query.gr_id) || null);
  if (!st) return res.json(null);
  const { customer, ...rest } = st;
  res.json({ ...rest, name: customer.name, credit_days: customer.credit_days });
});

router.get('/', requirePerm('credit_hold', 'billing', 'reports'), (req, res) => {
  const rows = db.prepare('SELECT id FROM customers WHERE active = 1 ORDER BY name').all().map((c) => credit.status(c.id))
    .map((s) => ({ ...s, band: s.hold ? 'HOLD' : (!s.ok ? 'BLOCKED' : (s.utilisation != null && s.utilisation >= 80 ? 'NEAR' : (s.limit > 0 ? 'OK' : 'NO_LIMIT'))) }));
  const order = { HOLD: 0, BLOCKED: 1, NEAR: 2, OK: 3, NO_LIMIT: 4 };
  rows.sort((a, b) => order[a.band] - order[b.band] || b.exposure - a.exposure);
  const overrides = db.prepare(`SELECT e.at, e.details, g.id AS gr_id, g.gr_no, g.total, c.name AS customer, u.name AS user_name FROM gr_events e JOIN grs g ON g.id = e.gr_id
    LEFT JOIN customers c ON c.id = g.customer_id LEFT JOIN users u ON u.id = e.user_id WHERE e.event = 'CREDIT_OVERRIDE' ORDER BY e.id DESC LIMIT 50`).all();
  const company = db.prepare('SELECT credit_overdue_days FROM company WHERE id = 1').get();
  res.render('credit', { title: 'Credit control', rows, overrides, holdDays: company.credit_overdue_days });
});
router.post('/settings', requirePerm('credit_hold'), (req, res) => {
  const d = Math.max(0, Math.round(h.num(req.body.credit_overdue_days)));
  db.prepare('UPDATE company SET credit_overdue_days = ? WHERE id = 1').run(d);
  h.audit(req, 'UPDATE', 'company', 1, { credit_overdue_days: d });
  req.flash('success', d ? `Bookings will be blocked when a bill is overdue by more than ${d} days.` : 'Overdue check switched off.');
  res.redirect('/credit');
});
router.post('/:id', requirePerm('credit_hold'), (req, res) => {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!c) throw userError('Customer not found', 404);
  const limit = Math.max(0, h.r2(h.num(req.body.credit_limit))); const days = Math.max(0, Math.round(h.num(req.body.credit_days)));
  const hold = req.body.credit_hold ? 1 : 0; const reason = (req.body.hold_reason || '').trim() || null;
  if (hold && !reason) throw userError('Give a reason for putting the customer on hold.');
  db.prepare('UPDATE customers SET credit_limit = ?, credit_days = ?, credit_hold = ?, hold_reason = ? WHERE id = ?').run(limit, days, hold, hold ? reason : null, c.id);
  h.audit(req, 'CREDIT_TERMS', 'customers', c.id, { limit, days, hold, reason });
  req.flash('success', `Credit terms of ${c.name} saved.`);
  res.redirect('/credit#c' + c.id);
});
module.exports = router;
