// Credit control: a customer's exposure (unpaid bills + unbilled TBB GRs) against the credit limit, overdue bills and manual hold
const db = require('../db');
const h = require('./helpers');

const addCol = (t, c, d) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
addCol('customers', 'credit_hold', 'INTEGER NOT NULL DEFAULT 0');
addCol('customers', 'hold_reason', 'TEXT');
addCol('company', 'credit_overdue_days', 'INTEGER NOT NULL DEFAULT 0'); // block booking when a bill is overdue by more than this many days (0 = off)

function status(customerId, extra = 0, excludeGrId = null) {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
  if (!c) return null;
  const t = h.today();
  const out = db.prepare('SELECT COALESCE(SUM(total - received),0) v, MIN(CASE WHEN total - received > 0.005 THEN due_date END) oldest_due FROM bills WHERE customer_id = ? AND cancelled = 0').get(customerId);
  const unbilled = db.prepare(`SELECT COALESCE(SUM(total),0) v FROM grs WHERE customer_id = ? AND payment_type = 'TBB' AND bill_id IS NULL AND acc_hold = 0 AND cancelled = 0 AND id != ?`).get(customerId, excludeGrId || 0).v;
  const exposure = h.r2(out.v + unbilled);
  const overdueDays = out.oldest_due && out.oldest_due < t ? h.daysBetween(out.oldest_due, t) : 0;
  const holdDays = (db.prepare('SELECT credit_overdue_days FROM company WHERE id = 1').get() || {}).credit_overdue_days || 0;
  const reasons = [];
  if (c.credit_hold) reasons.push(`customer is on credit hold${c.hold_reason ? ' (' + c.hold_reason + ')' : ''}`);
  if (c.credit_limit > 0 && exposure + extra > c.credit_limit + 0.005) reasons.push(`credit limit ₹${h.money(c.credit_limit)} would be exceeded (exposure ₹${h.money(exposure)} + this GR ₹${h.money(extra)})`);
  if (holdDays > 0 && overdueDays > holdDays) reasons.push(`a bill is overdue by ${overdueDays} days (limit ${holdDays} days)`);
  return { customer: c, limit: c.credit_limit, outstanding: h.r2(out.v), unbilled: h.r2(unbilled), exposure, available: c.credit_limit > 0 ? h.r2(c.credit_limit - exposure) : null,
    utilisation: c.credit_limit > 0 ? Math.round(exposure * 1000 / c.credit_limit) / 10 : null, overdueDays, hold: !!c.credit_hold, holdDays, ok: !reasons.length, reasons };
}
module.exports = { status };
