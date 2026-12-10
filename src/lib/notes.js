// Credit notes (reduce a bill) and debit notes (extra charges billed later), with GST
const db = require('../db');
const h = require('./helpers');
const acc = require('./accounts');

const addCol = (t, c, d) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
addCol('bills', 'bill_type', "TEXT NOT NULL DEFAULT 'INVOICE'"); // INVOICE, DEBIT_NOTE
addCol('bills', 'credited', 'REAL NOT NULL DEFAULT 0');
addCol('bills', 'is_opening', 'INTEGER NOT NULL DEFAULT 0'); // imported from the old software (already in the customer's opening balance)
addCol('bills', 'irn', 'TEXT'); addCol('bills', 'ack_no', 'TEXT'); addCol('bills', 'ack_date', 'TEXT'); addCol('bills', 'signed_qr', 'TEXT');
addCol('bills', 'gst_rate', 'REAL'); addCol('bills', 'gst_paid_by', 'TEXT'); // for debit notes and opening bills that have no GRs
addCol('branches', 'pin', 'TEXT'); addCol('customers', 'pin', 'TEXT'); addCol('company', 'pin', 'TEXT');
addCol('company', 'einvoice_enabled', 'INTEGER NOT NULL DEFAULT 0');
db.exec(`CREATE TABLE IF NOT EXISTS credit_notes (
  id INTEGER PRIMARY KEY, note_no TEXT UNIQUE NOT NULL, note_type TEXT NOT NULL, note_date TEXT NOT NULL,
  customer_id INTEGER NOT NULL REFERENCES customers(id), bill_id INTEGER REFERENCES bills(id), branch_id INTEGER REFERENCES branches(id),
  reason_code TEXT NOT NULL, reason TEXT, taxable REAL NOT NULL, gst_rate REAL NOT NULL DEFAULT 0, gst_paid_by TEXT NOT NULL DEFAULT 'CONSIGNOR', gst_amount REAL NOT NULL DEFAULT 0, total REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING', dn_bill_id INTEGER REFERENCES bills(id),
  irn TEXT, ack_no TEXT, ack_date TEXT, signed_qr TEXT, reject_reason TEXT,
  created_by INTEGER REFERENCES users(id), approved_by INTEGER REFERENCES users(id), approved_at TEXT, created_at TEXT DEFAULT (datetime('now','localtime'))
)`);
const REASONS = {
  CN: { RATE_DIFF: 'Rate difference / excess billed', DISCOUNT: 'Discount allowed', DAMAGE_CLAIM: 'Damage / shortage claim', GR_CANCEL: 'GR cancelled after billing', OTHER: 'Other' },
  DN: { DETENTION: 'Detention / waiting charges', EXTRA_CHARGES: 'Loading, unloading or extra delivery charges', RATE_DIFF: 'Rate difference / under-billed', OTHER: 'Other' },
};
// GST on a credit note follows the bill it reduces (same rate and same payer)
function billTaxInfo(billId) {
  const b = db.prepare('SELECT * FROM bills WHERE id = ?').get(billId);
  if (!b) return null;
  const g = db.prepare(`SELECT gst_rate, gst_paid_by, SUM(sub_total) t FROM grs WHERE bill_id = ? GROUP BY gst_rate, gst_paid_by ORDER BY t DESC LIMIT 1`).get(billId);
  return { bill: b, rate: g ? g.gst_rate : (b.gst_rate || 0), paidBy: g ? g.gst_paid_by : (b.gst_paid_by || 'CONSIGNOR'), effective: b.sub_total ? b.gst_amount / b.sub_total : 0 };
}
function postNote(id) {
  const n = db.prepare('SELECT n.*, c.name, c.state, c.gstin FROM credit_notes n JOIN customers c ON c.id = n.customer_id WHERE n.id = ?').get(id);
  if (!n || n.note_type !== 'CN' || n.status !== 'APPROVED') return acc.upsertAuto('CN', id, null);
  const same = acc.isSameState(n.branch_id, n.state, n.gstin);
  const half = h.r2(n.gst_amount / 2);
  const gst = !n.gst_amount ? [] : same ? [{ account_id: acc.sys('CGST_OUT'), dr: half }, { account_id: acc.sys('SGST_OUT'), dr: h.r2(n.gst_amount - half) }] : [{ account_id: acc.sys('IGST_OUT'), dr: n.gst_amount }];
  return acc.upsertAuto('CN', id, { vtype: 'JOURNAL', vdate: n.note_date, branch_id: n.branch_id, narration: `Credit note to ${n.name}: ${REASONS.CN[n.reason_code] || n.reason_code}${n.reason ? ' — ' + n.reason : ''}`, ref_no: n.note_no,
    lines: [{ account_id: acc.sys(n.reason_code === 'DAMAGE_CLAIM' ? 'CLAIMS' : 'FREIGHT'), dr: n.taxable }, ...gst, { account_id: acc.customerAccount(n.customer_id), cr: n.total }] });
}
module.exports = { REASONS, billTaxInfo, postNote };
