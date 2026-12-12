// Roles and menu-wise rights. Roles are stored in the database and edited by an administrator.
const db = require('../db');

// Every right, grouped like the menu. "menus" lists the screens the right opens.
const RIGHTS = [
  ['Operations', [
    ['ops', 'Booking, manifest, arrival, delivery run sheet, POD', 'New Booking, GR List, Manifest, Arrival, Delivery, POD Entry'],
    ['gr_edit', 'Edit or cancel a GR', 'GR → Edit / Cancel'],
    ['manifest_cancel', 'Cancel a manifest', 'Manifest → Cancel'],
    ['ewaybill', 'Update e-way bill Part B (vehicle) on the government portal, check e-way bill validity', 'E-way bill Part B'],
    ['tracking', 'SIM-based vehicle tracking: start / stop tracking a driver\'s mobile, see live locations', 'Vehicle tracking'],
  ]],
  ['Lorry hire', [
    ['lhc', 'Create lorry hire challans, prepare FPA', 'Lorry Hire Challans, FPA → Prepare'],
    ['lhc_adjust', 'Change detention / deductions on a challan', 'LHC → Adjust'],
    ['lhc_pay', 'Pay lorry hire (ATH/BTH), approve and pay FPA', 'Pending Payments, FPA → Approve / Pay'],
    ['fpa_change', 'Edit or cancel a Freight Payment Advice (FPA) (give to administrators only)', 'FPA → Edit / Cancel'],
  ]],
  ['Billing & receipts', [
    ['billing', 'Generate and view bills', 'Generate Bill, Bills, Outstanding'],
    ['bill_cancel', 'Cancel a bill', 'Bill → Cancel'],
    ['receipts', 'Money receipts', 'Money Receipts'],
    ['mr_cancel', 'Cancel a money receipt', 'Money Receipt → Cancel'],
    ['credit_notes', 'Raise credit and debit notes', 'Credit / Debit Notes'],
    ['cn_approve', 'Approve or reject credit and debit notes', 'Credit / Debit Notes → Approve'],
    ['einvoice', 'E-invoice: download JSON, update IRN', 'E-invoice'],
  ]],
  ['Credit control', [
    ['credit_hold', 'Change credit limits, put customers on hold', 'Credit Control'],
    ['credit_override', 'Book a GR beyond the credit limit or on hold (reason is recorded)', 'New Booking'],
  ]],
  ['Books of account', [
    ['accounts', 'Ledgers, vouchers, cash/bank books, trial balance, P&L, balance sheet', 'Books of account'],
    ['voucher_cancel', 'Cancel manual vouchers', 'Voucher → Cancel'],
    ['utr_edit', 'Change or remove a UTR / cheque no. once saved (give to administrators only)', 'UTR updation → Change / Remove'],
    ['expenses', 'Enter branch expenses and vendor bills', 'Expenses & petty cash'],
    ['expense_approve', 'Approve, reject or reverse expenses; fund petty cash', 'Expenses → Approve'],
  ]],
  ['GST & TDS', [
    ['gst', 'GST returns, GSTR-2B reconciliation, knock-off', 'GST menus'],
    ['tds', 'TDS register, head-wise, Form 140, challans', 'TDS menus'],
  ]],
  ['Warehouse', [
    ['warehouse', 'Warehouses, client space, and dividing warehouse costs among clients', 'Warehouses, Warehouse cost allocation'],
    ['agreements', 'CONFIDENTIAL — warehouse agreements: see, add, renew and close them, open their documents, get renewal alerts (give to authorised persons only)', 'Agreements & renewals'],
  ]],
  ['Masters', [
    ['masters', 'All masters including branches', 'Masters'],
    ['masters_ops', 'Customers, vehicles, drivers', 'Masters'],
    ['masters_acc', 'Customers and vendors', 'Masters'],
    ['tariff', 'Tariff / contract master', 'Tariffs'],
  ]],
  ['Reports', [['reports', 'Operational, sales and lorry-hire reports', 'Reports']]],
  ['Administration', [
    ['users', 'Users, roles & rights, company settings, TDS rates', 'Users & Roles, Company Settings'],
    ['import', 'Import data from the old software', 'Import Data'],
    ['audit', 'View the audit trail (edit log) and check it', 'Audit Trail'],
  ]],
];
const ALL_KEYS = RIGHTS.flatMap(([, list]) => list.map((r) => r[0]));

db.exec(`CREATE TABLE IF NOT EXISTS roles (
  code TEXT PRIMARY KEY, label TEXT NOT NULL, all_access INTEGER NOT NULL DEFAULT 0, all_branches INTEGER NOT NULL DEFAULT 0,
  perms TEXT NOT NULL DEFAULT '[]', system INTEGER NOT NULL DEFAULT 0, updated_at TEXT DEFAULT (datetime('now','localtime'))
)`);
const SEED = [
  ['ADMIN', 'Administrator', 1, 1, []],
  ['MANAGER', 'Manager', 0, 1, ['ops', 'gr_edit', 'manifest_cancel', 'ewaybill', 'tracking', 'lhc', 'lhc_adjust', 'lhc_pay', 'billing', 'bill_cancel', 'receipts', 'mr_cancel', 'credit_notes', 'cn_approve', 'einvoice',
    'credit_hold', 'credit_override', 'accounts', 'voucher_cancel', 'expenses', 'expense_approve', 'gst', 'tds', 'masters', 'tariff', 'reports']],
  ['OPERATIONS', 'Operations', 0, 0, ['ops', 'gr_edit', 'manifest_cancel', 'ewaybill', 'tracking', 'lhc', 'lhc_adjust', 'masters_ops', 'reports', 'expenses']],
  ['ACCOUNTS', 'Accounts', 0, 1, ['billing', 'bill_cancel', 'receipts', 'mr_cancel', 'credit_notes', 'cn_approve', 'einvoice', 'credit_hold', 'lhc_pay', 'lhc_adjust', 'masters_acc', 'tariff',
    'reports', 'accounts', 'voucher_cancel', 'expenses', 'expense_approve', 'gst', 'tds']],
  ['VIEWER', 'View only', 0, 1, ['reports']],
];
const ins = db.prepare('INSERT OR IGNORE INTO roles(code, label, all_access, all_branches, perms, system) VALUES (?,?,?,?,?,1)');
SEED.forEach(([c, l, a, b, p]) => ins.run(c, l, a, b, JSON.stringify(p)));
// One-time: give a newly added right to roles that already do the related work
db.exec('CREATE TABLE IF NOT EXISTS rights_migrations (name TEXT PRIMARY KEY, at TEXT DEFAULT (datetime(\'now\',\'localtime\')))');
[['ewaybill-to-ops', 'ewaybill', 'ops'], ['tracking-to-ops', 'tracking', 'ops']].forEach(([name, right, ifHas]) => {
  if (db.prepare('SELECT 1 FROM rights_migrations WHERE name = ?').get(name)) return;
  db.prepare('SELECT code, perms FROM roles WHERE all_access = 0').all().forEach((r) => { const p = JSON.parse(r.perms || '[]'); if (p.includes(ifHas) && !p.includes(right)) db.prepare('UPDATE roles SET perms = ? WHERE code = ?').run(JSON.stringify([...p, right]), r.code); });
  db.prepare('INSERT INTO rights_migrations(name) VALUES (?)').run(name);
});

let cache = null;
function roles() {
  if (!cache) cache = new Map(db.prepare('SELECT * FROM roles ORDER BY system DESC, label').all().map((r) => [r.code, { ...r, perms: JSON.parse(r.perms || '[]') }]));
  return cache;
}
const getRole = (code) => roles().get(code);
const clearCache = () => { cache = null; };

module.exports = { RIGHTS, ALL_KEYS, roles, getRole, clearCache };
