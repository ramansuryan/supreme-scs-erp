// Double-entry accounting: chart of accounts, vouchers and automatic posting from operations
const db = require('../db');
const h = require('./helpers');

db.exec(`
CREATE TABLE IF NOT EXISTS account_groups (
  id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, nature TEXT NOT NULL, -- ASSET LIABILITY EQUITY INCOME EXPENSE
  sort INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY, code TEXT UNIQUE, name TEXT UNIQUE NOT NULL, group_id INTEGER NOT NULL REFERENCES account_groups(id),
  kind TEXT NOT NULL DEFAULT 'GENERAL', -- GENERAL CASH BANK CUSTOMER VENDOR
  ref_id INTEGER, branch_id INTEGER REFERENCES branches(id), system_key TEXT UNIQUE,
  opening REAL NOT NULL DEFAULT 0, -- positive = debit, negative = credit
  gstin TEXT, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS vouchers (
  id INTEGER PRIMARY KEY, voucher_no TEXT UNIQUE NOT NULL, vtype TEXT NOT NULL, vdate TEXT NOT NULL,
  branch_id INTEGER REFERENCES branches(id), narration TEXT, ref_no TEXT,
  source TEXT NOT NULL DEFAULT 'MANUAL', source_id INTEGER, amount REAL DEFAULT 0,
  cancelled INTEGER NOT NULL DEFAULT 0, created_by INTEGER REFERENCES users(id), created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_v_date ON vouchers(vdate);
CREATE UNIQUE INDEX IF NOT EXISTS ix_v_source ON vouchers(source, source_id) WHERE source != 'MANUAL';
CREATE TABLE IF NOT EXISTS voucher_lines (
  id INTEGER PRIMARY KEY, voucher_id INTEGER NOT NULL REFERENCES vouchers(id), account_id INTEGER NOT NULL REFERENCES accounts(id),
  dr REAL NOT NULL DEFAULT 0, cr REAL NOT NULL DEFAULT 0, branch_id INTEGER REFERENCES branches(id), narration TEXT
);
CREATE INDEX IF NOT EXISTS ix_vl_acc ON voucher_lines(account_id);
CREATE INDEX IF NOT EXISTS ix_vl_v ON voucher_lines(voucher_id);
CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY, exp_no TEXT UNIQUE NOT NULL, exp_date TEXT NOT NULL, branch_id INTEGER NOT NULL REFERENCES branches(id),
  account_id INTEGER NOT NULL REFERENCES accounts(id), pay_account_id INTEGER NOT NULL REFERENCES accounts(id),
  amount REAL NOT NULL, gst_amount REAL NOT NULL DEFAULT 0, payee TEXT, bill_no TEXT, description TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING', approved_by INTEGER REFERENCES users(id), approved_at TEXT, reject_reason TEXT,
  created_by INTEGER REFERENCES users(id), created_at TEXT DEFAULT (datetime('now','localtime'))
);
`);
// Columns added to earlier tables
function addColumn(table, col, def) {
  if (db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  return true;
}
addColumn('money_receipts', 'account_id', 'INTEGER REFERENCES accounts(id)');
addColumn('lhc_payments', 'account_id', 'INTEGER REFERENCES accounts(id)');
addColumn('lhc_payments', 'fpa_id', 'INTEGER'); // paid through a Freight Payment Advice (one voucher for the whole FPA)
db.exec(`
CREATE TABLE IF NOT EXISTS fpas (
  id INTEGER PRIMARY KEY, fpa_no TEXT UNIQUE NOT NULL, fpa_date TEXT NOT NULL, vendor_id INTEGER NOT NULL REFERENCES vendors(id), branch_id INTEGER REFERENCES branches(id),
  status TEXT NOT NULL DEFAULT 'DRAFT', outstanding REAL DEFAULT 0, deduction REAL DEFAULT 0, net_amount REAL DEFAULT 0, remarks TEXT,
  prepared_by INTEGER REFERENCES users(id), approved_by INTEGER REFERENCES users(id), approved_at TEXT,
  paid_on TEXT, bank_account_id INTEGER REFERENCES accounts(id), mode TEXT, utr TEXT, voucher_id INTEGER REFERENCES vouchers(id), paid_by INTEGER REFERENCES users(id),
  cancel_reason TEXT, created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS fpa_lines (
  fpa_id INTEGER NOT NULL REFERENCES fpas(id), lhc_id INTEGER NOT NULL REFERENCES lhcs(id),
  outstanding REAL NOT NULL, deduction REAL NOT NULL DEFAULT 0, deduction_reason TEXT, amount REAL NOT NULL, applied INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (fpa_id, lhc_id)
);
`);
// --- Tax: TDS deductee details, TDS/GST on expenses ---
addColumn('vendors', 'deductee_type', "TEXT DEFAULT 'OTHERS'"); // INDIVIDUAL HUF COMPANY FIRM OTHERS
addColumn('vendors', 'transporter_decl', 'INTEGER DEFAULT 0'); // owns ≤10 goods carriages and gave declaration with PAN
addColumn('lhcs', 'tds_section', 'TEXT');
addColumn('lhcs', 'tds_reason', 'TEXT');
addColumn('expenses', 'vendor_id', 'INTEGER REFERENCES vendors(id)');
addColumn('expenses', 'tds_section', 'TEXT');
addColumn('expenses', 'tds_amount', 'REAL DEFAULT 0');
const newGstMode = addColumn('expenses', 'gst_mode', 'TEXT'); // NONE ITC NO_ITC RCM
addColumn('expenses', 'gst_type', "TEXT DEFAULT 'INTRA'"); // INTRA (CGST+SGST) / INTER (IGST)
addColumn('expenses', 'gst_rate', 'REAL DEFAULT 0');
addColumn('expenses', 'supplier_gstin', 'TEXT');
db.exec(`
CREATE TABLE IF NOT EXISTS tds_sections (
  code TEXT PRIMARY KEY, name TEXT NOT NULL, old_section TEXT, new_section TEXT, pay_code TEXT, rate REAL NOT NULL,
  threshold_single REAL, threshold_annual REAL, ledger_key TEXT NOT NULL, sort INTEGER DEFAULT 0, active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS tds_challans (
  id INTEGER PRIMARY KEY, section_code TEXT NOT NULL REFERENCES tds_sections(code), period TEXT NOT NULL, challan_date TEXT NOT NULL,
  bsr_code TEXT, challan_serial TEXT, tax REAL NOT NULL DEFAULT 0, interest REAL DEFAULT 0, fee REAL DEFAULT 0,
  bank_account_id INTEGER REFERENCES accounts(id), voucher_id INTEGER REFERENCES vouchers(id), cancelled INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id), created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS tds_entries (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, source_id INTEGER NOT NULL, section_code TEXT NOT NULL REFERENCES tds_sections(code),
  vendor_id INTEGER REFERENCES vendors(id), deductee_name TEXT, pan TEXT, deductee_type TEXT, branch_id INTEGER REFERENCES branches(id),
  tx_date TEXT NOT NULL, base_amount REAL NOT NULL, rate REAL NOT NULL, tds_amount REAL NOT NULL, reason TEXT,
  challan_id INTEGER REFERENCES tds_challans(id), cancelled INTEGER NOT NULL DEFAULT 0,
  UNIQUE (source, source_id)
);
CREATE TABLE IF NOT EXISTS gst_returns (
  id INTEGER PRIMARY KEY, gstin TEXT NOT NULL, period TEXT NOT NULL,
  gstr1_filed_on TEXT, gstr1_arn TEXT, gstr3b_filed_on TEXT, gstr3b_arn TEXT,
  setoff_voucher_id INTEGER REFERENCES vouchers(id), payment_voucher_id INTEGER REFERENCES vouchers(id),
  cash_paid REAL DEFAULT 0, cpin TEXT, cin TEXT, paid_on TEXT, UNIQUE (gstin, period)
);
`);
// TDS heads under the Income-tax Act 2025 (s.393) with the old 1961-Act section for reference. Rates/thresholds are editable.
const TDS_SECTIONS = [
  ['C_IND', 'Contractors — individual / HUF', '194C', '393(1) Sl.6(i)', '1023', 1, 30000, 100000, 'TDS_194C', 1],
  ['C_OTH', 'Contractors — others (firm, company)', '194C', '393(1) Sl.6(i)', '1024', 2, 30000, 100000, 'TDS_194C', 2],
  ['J_TECH', 'Fees for technical services', '194J(a)', '393(1) Sl.6(iii)', '1026', 2, null, 50000, 'TDS_J', 3],
  ['J_PROF', 'Fees for professional services', '194J(b)', '393(1) Sl.6(iii)', '1027', 10, null, 50000, 'TDS_J', 4],
  ['J_DIR', "Director's fees / remuneration", '194J(b)', '393(1) Sl.6(iii)', '1028', 10, null, 0, 'TDS_J', 5],
  ['I_PM', 'Rent — plant, machinery, equipment', '194I(a)', '393(1) Sl.2(ii)', '1008', 2, 50000, null, 'TDS_I', 6],
  ['I_LB', 'Rent — land, building, furniture', '194I(b)', '393(1) Sl.2(ii)', '1009', 10, 50000, null, 'TDS_I', 7],
  ['H', 'Commission or brokerage', '194H', '393(1) Sl.1(ii)', '1006', 2, null, 20000, 'TDS_H', 8],
  ['A', 'Interest other than on securities', '194A', '393(1) Sl.5(iii)', '1022', 10, null, 10000, 'TDS_A', 9],
  ['Q', 'Purchase of goods', '194Q', '393(1) Sl.8(ii)', '1031', 0.1, null, 5000000, 'TDS_Q', 10],
];
const NO_PAN_RATE = 20;

const NATURE_LABEL = { ASSET: 'Assets', LIABILITY: 'Liabilities', EQUITY: 'Capital & reserves', INCOME: 'Income', EXPENSE: 'Expenses' };
const GROUPS = [
  ['Capital Account', 'EQUITY', 10], ['Reserves & Surplus', 'EQUITY', 11], ['Secured Loans', 'LIABILITY', 20], ['Unsecured Loans', 'LIABILITY', 21],
  ['Sundry Creditors', 'LIABILITY', 22], ['Duties & Taxes', 'LIABILITY', 23], ['Provisions & Other Liabilities', 'LIABILITY', 24],
  ['Fixed Assets', 'ASSET', 30], ['Sundry Debtors', 'ASSET', 31], ['Cash-in-Hand', 'ASSET', 32], ['Bank Accounts', 'ASSET', 33],
  ['Loans & Advances (Asset)', 'ASSET', 34], ['Deposits (Asset)', 'ASSET', 35],
  ['Direct Incomes', 'INCOME', 40], ['Indirect Incomes', 'INCOME', 41], ['Direct Expenses', 'EXPENSE', 50], ['Indirect Expenses', 'EXPENSE', 51],
];
const SYSTEM = [
  ['FREIGHT', 'Freight Income', 'Direct Incomes'], ['CGST_OUT', 'Output CGST', 'Duties & Taxes'], ['SGST_OUT', 'Output SGST', 'Duties & Taxes'],
  ['IGST_OUT', 'Output IGST', 'Duties & Taxes'], ['GST_IN', 'Input GST (old entries)', 'Duties & Taxes'], ['TDS_194C', 'TDS Payable — Contractors', 'Duties & Taxes'],
  ['INPUT_CGST', 'Input CGST', 'Duties & Taxes'], ['INPUT_SGST', 'Input SGST', 'Duties & Taxes'], ['INPUT_IGST', 'Input IGST', 'Duties & Taxes'],
  ['RCM_CGST', 'CGST Payable on RCM', 'Duties & Taxes'], ['RCM_SGST', 'SGST Payable on RCM', 'Duties & Taxes'], ['RCM_IGST', 'IGST Payable on RCM', 'Duties & Taxes'],
  ['TDS_J', 'TDS Payable — Professional & Technical Fees', 'Duties & Taxes'], ['TDS_I', 'TDS Payable — Rent', 'Duties & Taxes'],
  ['TDS_H', 'TDS Payable — Commission', 'Duties & Taxes'], ['TDS_A', 'TDS Payable — Interest', 'Duties & Taxes'], ['TDS_Q', 'TDS Payable — Purchase of Goods', 'Duties & Taxes'],
  ['TAX_INTEREST', 'Interest & Late Fee on Taxes', 'Indirect Expenses'],
  ['TDS_REC', 'TDS Receivable', 'Loans & Advances (Asset)'], ['LORRY_HIRE', 'Lorry Hire Charges', 'Direct Expenses'],
  ['CLAIMS', 'Claims & Deductions Allowed', 'Indirect Expenses'], ['ROUND_OFF', 'Round Off', 'Indirect Expenses'],
  ['CAPITAL', 'Capital Account', 'Capital Account'], ['BANK', 'Main Bank Account', 'Bank Accounts', 'BANK'], ['SUSPENSE', 'Suspense Account', 'Provisions & Other Liabilities'],
];
const EXPENSE_HEADS = [
  ['Loading & Unloading Labour', 'Direct Expenses'], ['Diesel & Fuel', 'Direct Expenses'], ['Toll & Border Taxes', 'Direct Expenses'],
  ['Salaries & Wages', 'Indirect Expenses'], ['Rent', 'Indirect Expenses'], ['Electricity', 'Indirect Expenses'], ['Telephone & Internet', 'Indirect Expenses'],
  ['Printing & Stationery', 'Indirect Expenses'], ['Office Expenses', 'Indirect Expenses'], ['Repairs & Maintenance', 'Indirect Expenses'],
  ['Conveyance & Travel', 'Indirect Expenses'], ['Staff Welfare', 'Indirect Expenses'], ['Bank Charges', 'Indirect Expenses'],
  ['Professional Fees', 'Indirect Expenses'], ['Interest Received', 'Indirect Incomes'], ['Misc. Income', 'Indirect Incomes'],
];

const groupId = (name) => db.prepare('SELECT id FROM account_groups WHERE name = ?').get(name).id;
const sys = (key) => {
  const a = db.prepare('SELECT id FROM accounts WHERE system_key = ?').get(key);
  if (!a) throw new Error('Missing system ledger ' + key);
  return a.id;
};
function uniqueName(base) {
  let n = base; let i = 2;
  while (db.prepare('SELECT 1 FROM accounts WHERE name = ?').get(n)) n = `${base} (${i++})`;
  return n;
}
function customerAccount(customerId) {
  const a = db.prepare(`SELECT id FROM accounts WHERE kind = 'CUSTOMER' AND ref_id = ?`).get(customerId);
  if (a) return a.id;
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
  return db.prepare(`INSERT INTO accounts(code, name, group_id, kind, ref_id, gstin) VALUES (?,?,?,?,?,?)`)
    .run('D-' + c.code, uniqueName(c.name), groupId('Sundry Debtors'), 'CUSTOMER', c.id, c.gstin).lastInsertRowid;
}
function vendorAccount(vendorId) {
  const a = db.prepare(`SELECT id FROM accounts WHERE kind = 'VENDOR' AND ref_id = ?`).get(vendorId);
  if (a) return a.id;
  const v = db.prepare('SELECT * FROM vendors WHERE id = ?').get(vendorId);
  return db.prepare(`INSERT INTO accounts(code, name, group_id, kind, ref_id, gstin) VALUES (?,?,?,?,?,?)`)
    .run('C-' + v.code, uniqueName(v.name), groupId('Sundry Creditors'), 'VENDOR', v.id, v.gstin).lastInsertRowid;
}
function branchCash(branchId) {
  const a = db.prepare(`SELECT id FROM accounts WHERE kind = 'CASH' AND branch_id = ?`).get(branchId);
  if (a) return a.id;
  const b = db.prepare('SELECT * FROM branches WHERE id = ?').get(branchId);
  return db.prepare(`INSERT INTO accounts(code, name, group_id, kind, branch_id) VALUES (?,?,?,?,?)`)
    .run('CASH-' + b.code, uniqueName('Cash - ' + b.name), groupId('Cash-in-Hand'), 'CASH', b.id).lastInsertRowid;
}

// Make sure groups, system ledgers and party/branch ledgers exist (safe to run every start)
function ensureChart() {
  db.transaction(() => {
    const ig = db.prepare('INSERT OR IGNORE INTO account_groups(name, nature, sort) VALUES (?,?,?)');
    GROUPS.forEach((g) => ig.run(...g));
    if (!db.prepare('SELECT 1 FROM accounts').get()) {
      const ia = db.prepare('INSERT INTO accounts(code, name, group_id, kind) VALUES (?,?,?,?)');
      EXPENSE_HEADS.forEach(([n, g], i) => ia.run('E' + String(i + 1).padStart(3, '0'), n, groupId(g), 'GENERAL'));
    }
    for (const [key, name, g, kind] of SYSTEM) {
      if (!db.prepare('SELECT 1 FROM accounts WHERE system_key = ?').get(key)) {
        db.prepare('INSERT INTO accounts(code, name, group_id, kind, system_key) VALUES (?,?,?,?,?)').run(key, uniqueName(name), groupId(g), kind || 'GENERAL', key);
      }
    }
    const is = db.prepare('INSERT OR IGNORE INTO tds_sections(code, name, old_section, new_section, pay_code, rate, threshold_single, threshold_annual, ledger_key, sort) VALUES (?,?,?,?,?,?,?,?,?,?)');
    TDS_SECTIONS.forEach((t) => is.run(...t));
    db.prepare(`UPDATE accounts SET name = 'TDS Payable — Contractors' WHERE system_key = 'TDS_194C' AND name = 'TDS Payable u/s 194C'`).run();
    db.prepare(`UPDATE accounts SET name = 'Input GST (old entries)' WHERE system_key = 'GST_IN' AND name = 'Input GST'`).run();
    db.prepare('SELECT id FROM customers').all().forEach((c) => customerAccount(c.id));
    db.prepare('SELECT id FROM vendors').all().forEach((v) => vendorAccount(v.id));
    db.prepare('SELECT id FROM branches').all().forEach((b) => branchCash(b.id));
    if (newGstMode) { // upgrade: old expenses' GST becomes claimable CGST+SGST input credit
      db.prepare(`UPDATE expenses SET gst_mode = CASE WHEN gst_amount > 0 THEN 'ITC' ELSE 'NONE' END, gst_type = 'INTRA' WHERE gst_mode IS NULL`).run();
      db.prepare(`SELECT id FROM expenses WHERE status = 'APPROVED'`).all().forEach((e) => postExpense(e.id));
    }
    db.prepare(`SELECT id FROM lhcs WHERE id NOT IN (SELECT source_id FROM tds_entries WHERE source = 'LHC')`).all().forEach((l) => syncTdsLHC(l.id));
  })();
}

// ---------- TDS ----------
const tdsSection = (code) => db.prepare('SELECT * FROM tds_sections WHERE code = ?').get(code);
const tdsLedger = (code) => sys((tdsSection(code) || { ledger_key: 'TDS_194C' }).ledger_key);
// Default TDS for lorry hire to a vendor: section by deductee type, 0% for transporters with declaration, higher rate without PAN
function vendorLorryTds(v) {
  const section = ['INDIVIDUAL', 'HUF'].includes(v.deductee_type) ? 'C_IND' : 'C_OTH';
  if (v.transporter_decl && v.pan) return { section, rate: 0, reason: 'TRANSPORTER' };
  if (!v.pan) return { section, rate: NO_PAN_RATE, reason: 'NO_PAN' };
  return { section, rate: tdsSection(section).rate, reason: null };
}
function upsertTdsEntry(source, sourceId, e) {
  if (!e) { db.prepare('UPDATE tds_entries SET cancelled = 1 WHERE source = ? AND source_id = ?').run(source, sourceId); return; }
  const ex = db.prepare('SELECT id, challan_id FROM tds_entries WHERE source = ? AND source_id = ?').get(source, sourceId);
  const v = e.vendor_id ? db.prepare('SELECT * FROM vendors WHERE id = ?').get(e.vendor_id) : {};
  const row = [e.section_code, e.vendor_id || null, e.deductee_name || v.name, v.pan || null, v.deductee_type || 'OTHERS', e.branch_id, e.tx_date, h.r2(e.base_amount), e.rate, h.r2(e.tds_amount), e.reason || null];
  if (ex) db.prepare('UPDATE tds_entries SET section_code=?, vendor_id=?, deductee_name=?, pan=?, deductee_type=?, branch_id=?, tx_date=?, base_amount=?, rate=?, tds_amount=?, reason=?, cancelled=0 WHERE id=?').run(...row, ex.id);
  else db.prepare('INSERT INTO tds_entries(section_code, vendor_id, deductee_name, pan, deductee_type, branch_id, tx_date, base_amount, rate, tds_amount, reason, source, source_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...row, source, sourceId);
}
function syncTdsLHC(lhcId) {
  const l = db.prepare('SELECT * FROM lhcs WHERE id = ?').get(lhcId);
  if (!l || l.cancelled || l.is_opening || l.acc_hold) return upsertTdsEntry('LHC', lhcId, null); // opening LHC: TDS was handled in the old software; held: not released to accounts yet
  const v = db.prepare('SELECT * FROM vendors WHERE id = ?').get(l.vendor_id);
  const section = l.tds_section || vendorLorryTds(v).section;
  upsertTdsEntry('LHC', lhcId, { section_code: section, vendor_id: l.vendor_id, branch_id: l.from_branch_id, tx_date: l.lhc_date,
    base_amount: l.hire_amount + l.loading_charges + l.other_charges + l.detention - l.deductions, rate: l.tds_rate, tds_amount: l.tds_amount,
    reason: l.tds_reason || (l.tds_rate === 0 ? (v.transporter_decl ? 'TRANSPORTER' : 'BELOW_THRESHOLD') : null) });
}
function syncTdsExpense(expId) {
  const e = db.prepare('SELECT * FROM expenses WHERE id = ?').get(expId);
  if (!e || e.status !== 'APPROVED' || !e.tds_section) return upsertTdsEntry('EXPENSE', expId, null);
  const v = e.vendor_id ? db.prepare('SELECT * FROM vendors WHERE id = ?').get(e.vendor_id) : {};
  upsertTdsEntry('EXPENSE', expId, { section_code: e.tds_section, vendor_id: e.vendor_id, deductee_name: v.name || e.payee, branch_id: e.branch_id, tx_date: e.exp_date,
    base_amount: e.amount, rate: e.amount ? h.r2(e.tds_amount * 100 / e.amount) : 0, tds_amount: e.tds_amount || 0,
    reason: !e.tds_amount ? 'BELOW_THRESHOLD' : (!v.pan ? 'NO_PAN' : null) });
}

// ---------- Posting engine ----------
const VPREFIX = { SALES: 'SV', RECEIPT: 'RV', PAYMENT: 'PV', JOURNAL: 'JV', CONTRA: 'CV', PURCHASE: 'PU' };
function checkLines(lines) {
  const clean = lines.map((l) => ({ ...l, dr: h.r2(l.dr || 0), cr: h.r2(l.cr || 0) })).filter((l) => l.dr > 0 || l.cr > 0);
  const dr = h.r2(clean.reduce((a, l) => a + l.dr, 0)); const cr = h.r2(clean.reduce((a, l) => a + l.cr, 0));
  if (Math.abs(dr - cr) > 0.005) throw Object.assign(new Error(`Voucher does not balance: debit ₹${h.money(dr)} vs credit ₹${h.money(cr)}.`), { userMessage: `Voucher does not balance: debit ₹${h.money(dr)} vs credit ₹${h.money(cr)}.` });
  return { clean, total: dr };
}
const insLine = db.prepare('INSERT INTO voucher_lines(voucher_id, account_id, dr, cr, branch_id, narration) VALUES (?,?,?,?,?,?)');
function createVoucher({ vtype, vdate, branch_id, narration, ref_no, lines, source = 'MANUAL', source_id = null, user_id = null }) {
  const { clean, total } = checkLines(lines);
  if (!clean.length) throw Object.assign(new Error('Empty voucher'), { userMessage: 'Enter at least one debit and one credit line.' });
  const no = h.nextDocNo(VPREFIX[vtype] || 'JV', branch_id, vdate);
  const id = db.prepare(`INSERT INTO vouchers(voucher_no, vtype, vdate, branch_id, narration, ref_no, source, source_id, amount, created_by) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(no, vtype, vdate, branch_id, narration || null, ref_no || null, source, source_id, total, user_id).lastInsertRowid;
  clean.forEach((l) => insLine.run(id, l.account_id, l.dr, l.cr, l.branch_id || branch_id, l.narration || null));
  return id;
}
// Create, replace or cancel the automatic voucher that belongs to a source document
function upsertAuto(source, sourceId, v) {
  const ex = db.prepare('SELECT * FROM vouchers WHERE source = ? AND source_id = ?').get(source, sourceId);
  if (!v) { if (ex) db.prepare('UPDATE vouchers SET cancelled = 1 WHERE id = ?').run(ex.id); return null; }
  if (!ex) return createVoucher({ ...v, source, source_id: sourceId });
  const { clean, total } = checkLines(v.lines);
  db.prepare('UPDATE vouchers SET vdate = ?, branch_id = ?, narration = ?, ref_no = ?, amount = ?, cancelled = 0, vtype = ? WHERE id = ?')
    .run(v.vdate, v.branch_id, v.narration || null, v.ref_no || null, total, v.vtype, ex.id);
  db.prepare('DELETE FROM voucher_lines WHERE voucher_id = ?').run(ex.id);
  clean.forEach((l) => insLine.run(ex.id, l.account_id, l.dr, l.cr, l.branch_id || v.branch_id, l.narration || null));
  return ex.id;
}
function gstLines(gst, sameState, branchId) {
  if (!gst) return [];
  if (sameState) { const half = h.r2(gst / 2); return [{ account_id: sys('CGST_OUT'), cr: half, branch_id: branchId }, { account_id: sys('SGST_OUT'), cr: h.r2(gst - half), branch_id: branchId }]; }
  return [{ account_id: sys('IGST_OUT'), cr: gst, branch_id: branchId }];
}
const stateOfGstin = (g) => (g && /^\d{2}/.test(g) ? g.slice(0, 2) : null);
const STATE_CODES = { '01': 'Jammu and Kashmir', '02': 'Himachal Pradesh', '03': 'Punjab', '04': 'Chandigarh', '05': 'Uttarakhand', '06': 'Haryana', '07': 'Delhi', '08': 'Rajasthan', '09': 'Uttar Pradesh', '10': 'Bihar', '11': 'Sikkim', '12': 'Arunachal Pradesh', '13': 'Nagaland', '14': 'Manipur', '15': 'Mizoram', '16': 'Tripura', '17': 'Meghalaya', '18': 'Assam', '19': 'West Bengal', '20': 'Jharkhand', '21': 'Odisha', '22': 'Chhattisgarh', '23': 'Madhya Pradesh', '24': 'Gujarat', '26': 'Dadra and Nagar Haveli and Daman and Diu', '27': 'Maharashtra', '29': 'Karnataka', '30': 'Goa', '32': 'Kerala', '33': 'Tamil Nadu', '34': 'Puducherry', '35': 'Andaman and Nicobar Islands', '36': 'Telangana', '37': 'Andhra Pradesh', '38': 'Ladakh' };
// Same-state test for CGST/SGST vs IGST: supplier branch state vs recipient state (GSTIN first, else master state)
function isSameState(branchId, customerState, customerGstin) {
  const b = db.prepare('SELECT state, gstin FROM branches WHERE id = ?').get(branchId) || {};
  const company = db.prepare('SELECT gstin FROM company WHERE id = 1').get() || {};
  const supplier = b.state || STATE_CODES[stateOfGstin(b.gstin || company.gstin)];
  const recipient = STATE_CODES[stateOfGstin(customerGstin)] || customerState;
  return !!supplier && !!recipient && supplier === recipient;
}

function postBill(billId) {
  const b = db.prepare('SELECT b.*, c.state, c.gstin, c.name FROM bills b JOIN customers c ON c.id = b.customer_id WHERE b.id = ?').get(billId);
  if (!b || b.cancelled || b.is_opening) return upsertAuto('BILL', billId, null); // opening bills sit in the customer's opening balance
  const same = isSameState(b.branch_id, b.state, b.gstin);
  return upsertAuto('BILL', billId, { vtype: 'SALES', vdate: b.bill_date, branch_id: b.branch_id, narration: `${b.bill_type === 'DEBIT_NOTE' ? 'Debit note' : 'Freight bill'} to ${b.name}`, ref_no: b.bill_no, lines: [
    { account_id: customerAccount(b.customer_id), dr: b.total },
    { account_id: sys('FREIGHT'), cr: b.sub_total },
    ...gstLines(b.gst_amount, same, b.branch_id),
  ] });
}
// PAID GRs are cash sales at booking; TO-PAY GRs are cash sales when delivered
function postGR(grId) {
  const g = db.prepare('SELECT * FROM grs WHERE id = ?').get(grId);
  if (!g) return null;
  let v = null;
  const ok = !g.cancelled && !g.acc_hold && !(g.is_opening && g.payment_type === 'PAID') && (g.payment_type === 'PAID' || (g.payment_type === 'TOPAY' && g.status === 'DELIVERED'));
  if (ok && g.total > 0) {
    const br = g.payment_type === 'PAID' ? g.origin_branch_id : g.dest_branch_id;
    const date = g.payment_type === 'PAID' ? g.gr_date : String(g.delivered_at || h.today()).slice(0, 10);
    const same = isSameState(br, null, g.payment_type === 'PAID' ? g.consignor_gstin : g.consignee_gstin) || !(g.payment_type === 'PAID' ? g.consignor_gstin : g.consignee_gstin);
    v = { vtype: 'SALES', vdate: date, branch_id: br, narration: `${g.payment_type === 'PAID' ? 'Paid' : 'To-pay'} freight collected, GR ${g.gr_no}`, ref_no: g.gr_no, lines: [
      { account_id: branchCash(br), dr: g.total }, { account_id: sys('FREIGHT'), cr: g.sub_total }, ...gstLines(g.gst_amount, same, br)] };
  }
  const src = g.payment_type === 'TOPAY' ? 'GR_TOPAY' : 'GR_PAID';
  upsertAuto(src === 'GR_TOPAY' ? 'GR_PAID' : 'GR_TOPAY', grId, null); // payment type may have changed on edit
  return upsertAuto(src, grId, v);
}
function defaultReceiptAccount(mode, branchId) { return mode === 'CASH' ? branchCash(branchId) : sys('BANK'); }
function postReceipt(mrId) {
  const m = db.prepare('SELECT m.*, c.name FROM money_receipts m JOIN customers c ON c.id = m.customer_id WHERE m.id = ?').get(mrId);
  if (!m || m.cancelled) return upsertAuto('MR', mrId, null);
  const acc = m.account_id || defaultReceiptAccount(m.mode, m.branch_id);
  return upsertAuto('MR', mrId, { vtype: 'RECEIPT', vdate: m.mr_date, branch_id: m.branch_id, narration: `Received from ${m.name} by ${m.mode} ${m.ref_no || ''}`.trim(), ref_no: m.mr_no, lines: [
    { account_id: acc, dr: m.amount }, { account_id: sys('TDS_REC'), dr: m.tds_amount }, { account_id: sys('CLAIMS'), dr: m.deduction },
    { account_id: customerAccount(m.customer_id), cr: h.r2(m.amount + m.tds_amount + m.deduction) }] });
}
function postLHC(lhcId) {
  const l = db.prepare('SELECT l.*, v.name AS vendor_name, vh.number AS vehicle_no FROM lhcs l JOIN vendors v ON v.id = l.vendor_id LEFT JOIN vehicles vh ON vh.id = l.vehicle_id WHERE l.id = ?').get(lhcId);
  syncTdsLHC(lhcId);
  if (!l || l.cancelled || l.is_opening || l.acc_hold) return upsertAuto('LHC', lhcId, null); // opening LHC: balance sits in the vendor's opening; held: not released yet
  const br = l.from_branch_id;
  const expense = h.r2(l.hire_amount + l.loading_charges + l.other_charges + l.detention - l.deductions);
  return upsertAuto('LHC', lhcId, { vtype: 'PURCHASE', vdate: l.lhc_date, branch_id: br, narration: `Lorry hire ${l.vehicle_no || ''} — ${l.vendor_name}`, ref_no: l.lhc_no, lines: [
    { account_id: sys('LORRY_HIRE'), dr: expense }, { account_id: tdsLedger(l.tds_section || 'C_OTH'), cr: l.tds_amount }, { account_id: vendorAccount(l.vendor_id), cr: l.net_payable }] });
}
function postLHCPayment(payId) {
  const p = db.prepare('SELECT p.*, l.vendor_id, l.lhc_no, l.from_branch_id, l.cancelled AS lc FROM lhc_payments p JOIN lhcs l ON l.id = p.lhc_id WHERE p.id = ?').get(payId);
  if (!p || p.fpa_id) return null; // FPA payments are posted as one voucher by the FPA
  const acc = p.account_id || defaultReceiptAccount(p.mode === 'CASH' ? 'CASH' : 'BANK', p.from_branch_id);
  const br = db.prepare('SELECT branch_id FROM accounts WHERE id = ?').get(acc).branch_id || p.from_branch_id;
  return upsertAuto('LHC_PAY', payId, { vtype: 'PAYMENT', vdate: p.pay_date, branch_id: br, narration: `${p.pay_type === 'ADVANCE' ? 'Advance' : 'Balance'} lorry hire ${p.lhc_no} by ${p.mode} ${p.ref_no || ''}`.trim(), ref_no: p.voucher_no, lines: [
    { account_id: vendorAccount(p.vendor_id), dr: p.amount }, { account_id: acc, cr: p.amount }] });
}
function postExpense(expId) {
  const e = db.prepare('SELECT e.*, a.name AS head FROM expenses e JOIN accounts a ON a.id = e.account_id WHERE e.id = ?').get(expId);
  if (!e || e.status !== 'APPROVED') { upsertAuto('EXPENSE', expId, null); syncTdsExpense(expId); return null; }
  const mode = e.gst_mode || (e.gst_amount ? 'ITC' : 'NONE');
  const gst = h.r2(e.gst_amount || 0); const tds = h.r2(e.tds_amount || 0);
  const half = h.r2(gst / 2);
  const split = (kind) => (e.gst_type === 'INTER' ? [{ account_id: sys(kind + '_IGST'), amt: gst }] : [{ account_id: sys(kind + '_CGST'), amt: half }, { account_id: sys(kind + '_SGST'), amt: h.r2(gst - half) }]);
  const lines = [{ account_id: e.account_id, dr: h.r2(e.amount + (mode === 'NO_ITC' ? gst : 0)) }];
  if (mode === 'ITC' || mode === 'RCM') split('INPUT').forEach((x) => lines.push({ account_id: x.account_id, dr: x.amt }));
  if (mode === 'RCM') split('RCM').forEach((x) => lines.push({ account_id: x.account_id, cr: x.amt }));
  if (tds) lines.push({ account_id: tdsLedger(e.tds_section), cr: tds });
  lines.push({ account_id: e.pay_account_id, cr: h.r2(e.amount + (['ITC', 'NO_ITC'].includes(mode) ? gst : 0) - tds) });
  const id = upsertAuto('EXPENSE', expId, { vtype: 'PAYMENT', vdate: e.exp_date, branch_id: e.branch_id, narration: `${e.head}${e.payee ? ' — ' + e.payee : ''}${e.description ? ' · ' + e.description : ''}`, ref_no: e.exp_no, lines });
  syncTdsExpense(expId);
  return id;
}

// Post every document that has no voucher yet (used on upgrade of an existing database)
function postMissing() {
  const missing = (src, table, extra = '') => db.prepare(`SELECT t.id FROM ${table} t WHERE NOT EXISTS (SELECT 1 FROM vouchers v WHERE v.source = ? AND v.source_id = t.id) ${extra}`).all(src).map((r) => r.id);
  let n = 0;
  db.transaction(() => {
    missing('BILL', 'bills', 'AND t.cancelled = 0').forEach((id) => { postBill(id); n++; });
    missing('MR', 'money_receipts', 'AND t.cancelled = 0').forEach((id) => { postReceipt(id); n++; });
    missing('LHC', 'lhcs', 'AND t.cancelled = 0').forEach((id) => { postLHC(id); n++; });
    missing('LHC_PAY', 'lhc_payments', 'AND t.fpa_id IS NULL').forEach((id) => { postLHCPayment(id); n++; });
    db.prepare(`SELECT id FROM grs WHERE cancelled = 0 AND (payment_type = 'PAID' OR (payment_type = 'TOPAY' AND status = 'DELIVERED'))
      AND id NOT IN (SELECT source_id FROM vouchers WHERE source IN ('GR_PAID','GR_TOPAY'))`).all().forEach((r) => { postGR(r.id); n++; });
  })();
  return n;
}

// ---------- Balances ----------
// Balance (debit positive) of each account up to a date, optionally only movements in [from, to]
function balances({ to, from = null, branchId = null } = {}) {
  const p = [to]; let w = 'v.cancelled = 0 AND v.vdate <= ?';
  if (from) { w += ' AND v.vdate >= ?'; p.push(from); }
  if (branchId) { w += ' AND l.branch_id = ?'; p.push(branchId); }
  const mv = db.prepare(`SELECT l.account_id, SUM(l.dr) dr, SUM(l.cr) cr FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id WHERE ${w} GROUP BY l.account_id`).all(...p);
  const map = new Map(mv.map((r) => [r.account_id, r]));
  return db.prepare(`SELECT a.*, g.name AS group_name, g.nature, g.sort FROM accounts a JOIN account_groups g ON g.id = a.group_id ORDER BY g.sort, a.name`).all()
    .map((a) => {
      const m = map.get(a.id) || { dr: 0, cr: 0 };
      const opening = from || branchId ? 0 : a.opening;
      return { ...a, mdr: h.r2(m.dr), mcr: h.r2(m.cr), bal: h.r2(opening + m.dr - m.cr) };
    });
}
function accountBalance(accountId, upto) {
  const a = db.prepare('SELECT opening FROM accounts WHERE id = ?').get(accountId);
  const m = db.prepare(`SELECT COALESCE(SUM(l.dr - l.cr),0) b FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id WHERE v.cancelled = 0 AND l.account_id = ? AND v.vdate <= ?`).get(accountId, upto || '9999-12-31');
  return h.r2((a ? a.opening : 0) + m.b);
}
const cashBankAccounts = () => db.prepare(`SELECT a.*, b.name AS branch_name FROM accounts a LEFT JOIN branches b ON b.id = a.branch_id WHERE a.kind IN ('CASH','BANK') AND a.active = 1 ORDER BY a.kind DESC, a.name`).all();
const drcr = (n) => (Math.abs(n) < 0.005 ? '0.00' : `${h.money(Math.abs(n))} ${n > 0 ? 'Dr' : 'Cr'}`);

module.exports = {
  ensureChart, customerAccount, vendorAccount, branchCash, sys, createVoucher, upsertAuto, postBill, postGR, postReceipt, postLHC,
  postLHCPayment, postExpense, postMissing, balances, accountBalance, cashBankAccounts, drcr, NATURE_LABEL, STATE_CODES, isSameState,
  defaultReceiptAccount, tdsSection, tdsLedger, vendorLorryTds, NO_PAN_RATE, syncTdsLHC,
};
