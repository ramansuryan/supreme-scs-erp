// Business controls enforced in the screens and, as a backstop, in the database itself:
// 1. A vendor's invoice number can be entered only once (per financial year, ignoring spaces, punctuation and case).
// 2. A lorry hire challan takes one advance; branch-wise balance payments are unique per allocated branch.
const db = require('../db');
const h = require('./helpers');

const cols = (t) => db.prepare(`PRAGMA table_xinfo(${t})`).all().map((c) => c.name);
// Normalised invoice number: INV-001, inv/001 and "INV 001" are the same
const NORM = (x) => `NULLIF(UPPER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(${x}),' ',''),'-',''),'/',''),'.',''),'_',''),'\\',''),'#',''),':','')), '')`;
if (!cols('expenses').includes('bill_key')) {
  db.exec(`ALTER TABLE expenses ADD COLUMN bill_key TEXT GENERATED ALWAYS AS (${NORM('bill_no')}) VIRTUAL`);
  db.exec(`ALTER TABLE expenses ADD COLUMN bill_fy TEXT GENERATED ALWAYS AS (CASE WHEN substr(exp_date, 6, 2) >= '04' THEN substr(exp_date, 1, 4) ELSE CAST(substr(exp_date, 1, 4) - 1 AS TEXT) END) VIRTUAL`);
  db.exec(`ALTER TABLE expenses ADD COLUMN party_key TEXT GENERATED ALWAYS AS (CASE WHEN vendor_id IS NOT NULL THEN 'V' || vendor_id WHEN supplier_gstin IS NOT NULL AND supplier_gstin != '' THEN 'G' || UPPER(supplier_gstin)
    WHEN payee IS NOT NULL AND TRIM(payee) != '' THEN 'P' || UPPER(REPLACE(REPLACE(payee, ' ', ''), '.', '')) END) VIRTUAL`);
}
const normBill = (s) => String(s || '').trim().replace(/[\s\-/._\\#:]/g, '').toUpperCase() || null;
const fyOfDate = (d) => String(Number(d.slice(0, 4)) - (d.slice(5, 7) < '04' ? 1 : 0));
const problems = [];
function tryIndex(name, sql, dupSql, what) {
  if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?`).get(name)) return;
  const d = db.prepare(dupSql).all();
  if (d.length) { problems.push({ what, rows: d }); console.warn(`Control not enforced in the database until duplicates are fixed: ${what}`); return; }
  db.exec(sql);
}
tryIndex('ux_expense_vendor_bill', `CREATE UNIQUE INDEX ux_expense_vendor_bill ON expenses(party_key, bill_key, bill_fy) WHERE bill_key IS NOT NULL AND party_key IS NOT NULL AND status != 'REJECTED'`,
  `SELECT party_key, bill_key, bill_fy, GROUP_CONCAT(exp_no, ', ') docs FROM expenses WHERE bill_key IS NOT NULL AND party_key IS NOT NULL AND status != 'REJECTED' GROUP BY 1, 2, 3 HAVING COUNT(*) > 1`,
  'the same vendor invoice is entered more than once');
db.exec('DROP INDEX IF EXISTS ux_lhc_payment_once');
tryIndex('ux_lhc_advance_once', `CREATE UNIQUE INDEX ux_lhc_advance_once ON lhc_payments(lhc_id) WHERE pay_type = 'ADVANCE'`,
  `SELECT l.lhc_no, GROUP_CONCAT(p.voucher_no, ', ') docs FROM lhc_payments p JOIN lhcs l ON l.id = p.lhc_id WHERE p.pay_type = 'ADVANCE' GROUP BY p.lhc_id HAVING COUNT(*) > 1`,
  'a lorry hire challan has more than one advance payment');
tryIndex('ux_lhc_balance_branch_once', `CREATE UNIQUE INDEX ux_lhc_balance_branch_once ON lhc_payments(lhc_id, branch_id) WHERE pay_type = 'BALANCE' AND branch_id IS NOT NULL`,
  `SELECT l.lhc_no, p.branch_id, GROUP_CONCAT(p.voucher_no, ', ') docs FROM lhc_payments p JOIN lhcs l ON l.id = p.lhc_id WHERE p.pay_type = 'BALANCE' AND p.branch_id IS NOT NULL GROUP BY p.lhc_id, p.branch_id HAVING COUNT(*) > 1`,
  'a lorry hire challan has more than one balance payment at a branch');
db.exec(`CREATE TRIGGER IF NOT EXISTS lhc_balance_payment_limit BEFORE INSERT ON lhc_payments
  WHEN NEW.pay_type = 'BALANCE' AND NEW.amount > COALESCE(
    (SELECT net_payable - advance_paid - balance_paid FROM lhcs WHERE id = NEW.lhc_id), 0
  ) + 0.005
  BEGIN SELECT RAISE(ABORT, 'LHC balance payments exceed outstanding'); END`);
db.exec(`CREATE TRIGGER IF NOT EXISTS lhc_balance_payment_once_without_allocation BEFORE INSERT ON lhc_payments
  WHEN NEW.pay_type = 'BALANCE'
    AND NOT EXISTS (
      SELECT 1 FROM lhcs l, json_each(COALESCE(l.details_json, '{}'), '$.balance_payable') bp
      WHERE l.id = NEW.lhc_id AND CAST(json_extract(bp.value, '$.branch_id') AS INTEGER) > 0
        AND CAST(json_extract(bp.value, '$.amount') AS REAL) > 0
    )
    AND EXISTS (SELECT 1 FROM lhc_payments p WHERE p.lhc_id = NEW.lhc_id AND p.pay_type = 'BALANCE')
  BEGIN SELECT RAISE(ABORT, 'LHC balance already paid'); END`);
db.exec(`CREATE TRIGGER IF NOT EXISTS lhc_balance_payment_matches_allocation BEFORE INSERT ON lhc_payments
  WHEN NEW.pay_type = 'BALANCE'
    AND EXISTS (
      SELECT 1 FROM lhcs l, json_each(COALESCE(l.details_json, '{}'), '$.balance_payable') bp
      WHERE l.id = NEW.lhc_id AND CAST(json_extract(bp.value, '$.branch_id') AS INTEGER) > 0
        AND CAST(json_extract(bp.value, '$.amount') AS REAL) > 0
    )
    AND NOT EXISTS (
      SELECT 1 FROM lhcs l, json_each(COALESCE(l.details_json, '{}'), '$.balance_payable') bp
      WHERE l.id = NEW.lhc_id AND CAST(json_extract(bp.value, '$.branch_id') AS INTEGER) = NEW.branch_id
        AND ABS(CAST(json_extract(bp.value, '$.amount') AS REAL) - NEW.amount) <= 0.005
    )
  BEGIN SELECT RAISE(ABORT, 'LHC balance payment must match a branch allocation'); END`);

// The earlier entry of the same vendor invoice, if any (same vendor, or same supplier GSTIN, or same payee name)
function findDupBill({ bill_no, exp_date, vendor_id, supplier_gstin, payee }, excludeId) {
  const key = normBill(bill_no); if (!key || !/^\d{4}-\d{2}-\d{2}$/.test(exp_date || '')) return null;
  const v = vendor_id ? db.prepare('SELECT name, gstin FROM vendors WHERE id = ?').get(vendor_id) : null;
  const gstin = String(supplier_gstin || (v && v.gstin) || '').toUpperCase() || null;
  const name = String(payee || (v && v.name) || '').replace(/[\s.]/g, '').toUpperCase() || null;
  return db.prepare(`SELECT e.exp_no, e.exp_date, e.bill_no, e.status, e.payee FROM expenses e LEFT JOIN vendors vd ON vd.id = e.vendor_id
    WHERE e.bill_key = ? AND e.bill_fy = ? AND e.status != 'REJECTED' AND e.id != ?
      AND ((? IS NOT NULL AND e.vendor_id = ?) OR (? IS NOT NULL AND (UPPER(e.supplier_gstin) = ? OR UPPER(vd.gstin) = ?))
        OR (? IS NOT NULL AND (REPLACE(REPLACE(UPPER(e.payee), ' ', ''), '.', '') = ? OR REPLACE(REPLACE(UPPER(vd.name), ' ', ''), '.', '') = ?))) LIMIT 1`)
    .get(key, fyOfDate(exp_date), excludeId || 0, vendor_id || null, vendor_id || null, gstin, gstin, gstin, name, name, name);
}
const dupMessage = (d, billNo) => `Invoice ${billNo} of this vendor is already entered as ${d.exp_no} dated ${h.fmtDate(d.exp_date)}${d.status === 'PENDING' ? ' (waiting for approval)' : ''}. The same vendor invoice cannot be entered twice.`;

// One advance and one balance per challan. Opening challans imported with an advance already paid count as advance paid.
function lhcPayState(l) {
  const pays = db.prepare('SELECT pay_type, voucher_no, pay_date, amount FROM lhc_payments WHERE lhc_id = ?').all(l.id);
  const adv = pays.find((p) => p.pay_type === 'ADVANCE') || (l.advance_paid > 0.005 ? { voucher_no: 'opening balance', pay_date: l.lhc_date, amount: l.advance_paid } : null);
  const balances = pays.filter((p) => p.pay_type === 'BALANCE');
  const bal = balances[0] || (l.balance_paid > 0.005 ? { voucher_no: 'opening balance', pay_date: l.lhc_date, amount: l.balance_paid } : null);
  const outstanding = h.r2(l.net_payable - l.advance_paid - l.balance_paid);
  return { adv, bal, balances, outstanding, advanceDue: adv || bal ? 0 : h.r2(Math.min(l.advance_amount || 0, Math.max(0, outstanding))) };
}
module.exports = { findDupBill, dupMessage, normBill, lhcPayState, problems };
