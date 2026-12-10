// Database connection and schema (SQLite via better-sqlite3)
require('./lib/env');
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'erp.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Functions used by the audit-trail triggers (lib/audit-trail.js). Because every change is logged by triggers
// that need these functions, the database cannot be changed from outside the ERP without the log refusing it.
const crypto = require('crypto');
const ctx = require('./lib/context');
db.function('app_stamp', { deterministic: false }, () => { ctx.state.stamp = ctx.nowIST(); return ctx.state.stamp; });
db.function('app_user_id', { deterministic: false }, () => ctx.current().user_id);
db.function('app_user', { deterministic: false }, () => ctx.current().username);
db.function('app_ip', { deterministic: false }, () => ctx.current().ip);
db.function('app_path', { deterministic: false }, () => ctx.current().path);
const auditHash = (prev, at, userId, tbl, rowId, action, oldData, newData) => crypto.createHash('sha256')
  .update(JSON.stringify([prev || '', at, userId ?? null, tbl, rowId ?? null, action, oldData ?? null, newData ?? null])).digest('hex');
// called after app_stamp() in the same row, so it hashes exactly the stored timestamp
db.function('audit_hash', { deterministic: false, varargs: true }, (prev, tbl, rowId, action, oldData, newData) => auditHash(prev, ctx.state.stamp, ctx.current().user_id, tbl, rowId, action, oldData, newData));
db.auditHash = auditHash;

db.exec(`
CREATE TABLE IF NOT EXISTS company (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  name TEXT NOT NULL, address TEXT, gstin TEXT, pan TEXT, phone TEXT, email TEXT,
  bank_name TEXT, bank_ac TEXT, bank_ifsc TEXT, terms TEXT
);

CREATE TABLE IF NOT EXISTS branches (
  id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'BRANCH', city TEXT, state TEXT, address TEXT,
  gstin TEXT, phone TEXT, active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
  name TEXT NOT NULL, role TEXT NOT NULL, branch_id INTEGER REFERENCES branches(id),
  phone TEXT, email TEXT, active INTEGER NOT NULL DEFAULT 1, must_change_pw INTEGER NOT NULL DEFAULT 0,
  last_login TEXT, created_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  gstin TEXT, pan TEXT, address TEXT, city TEXT, state TEXT, phone TEXT, email TEXT,
  contact_person TEXT, credit_days INTEGER DEFAULT 30, credit_limit REAL DEFAULT 0,
  rate_per_kg REAL DEFAULT 0, min_freight REAL DEFAULT 0,
  billing_branch_id INTEGER REFERENCES branches(id), active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS vendors (
  id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  type TEXT DEFAULT 'TRANSPORTER', pan TEXT, gstin TEXT, phone TEXT, address TEXT, city TEXT,
  bank_name TEXT, bank_ac TEXT, bank_ifsc TEXT, tds_rate REAL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS vehicles (
  id INTEGER PRIMARY KEY, number TEXT UNIQUE NOT NULL, type TEXT,
  capacity_kg REAL, ownership TEXT NOT NULL DEFAULT 'MARKET',
  vendor_id INTEGER REFERENCES vendors(id), rc_expiry TEXT, insurance_expiry TEXT,
  fitness_expiry TEXT, permit_expiry TEXT, active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS drivers (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, phone TEXT, license_no TEXT,
  license_expiry TEXT, address TEXT, active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS doc_series (
  prefix TEXT NOT NULL, branch_code TEXT NOT NULL, fy TEXT NOT NULL, last_no INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (prefix, branch_code, fy)
);

CREATE TABLE IF NOT EXISTS grs (
  id INTEGER PRIMARY KEY, gr_no TEXT UNIQUE NOT NULL, gr_date TEXT NOT NULL,
  origin_branch_id INTEGER NOT NULL REFERENCES branches(id),
  dest_branch_id INTEGER NOT NULL REFERENCES branches(id),
  current_branch_id INTEGER REFERENCES branches(id),
  customer_id INTEGER REFERENCES customers(id),
  payment_type TEXT NOT NULL DEFAULT 'TBB',
  consignor_name TEXT NOT NULL, consignor_gstin TEXT, consignor_address TEXT,
  consignee_name TEXT NOT NULL, consignee_gstin TEXT, consignee_address TEXT, consignee_phone TEXT,
  invoice_no TEXT, invoice_value REAL DEFAULT 0, ewaybill_no TEXT, ewaybill_expiry TEXT,
  goods_desc TEXT, packages INTEGER DEFAULT 0, actual_weight REAL DEFAULT 0, charged_weight REAL DEFAULT 0,
  rate REAL DEFAULT 0, freight REAL DEFAULT 0, docket_charges REAL DEFAULT 0, loading_charges REAL DEFAULT 0,
  door_delivery REAL DEFAULT 0, other_charges REAL DEFAULT 0, sub_total REAL DEFAULT 0,
  gst_rate REAL DEFAULT 0, gst_paid_by TEXT DEFAULT 'CONSIGNOR', gst_amount REAL DEFAULT 0, total REAL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'BOOKED',
  delivered_at TEXT, delivered_to TEXT,
  pod_status TEXT NOT NULL DEFAULT 'PENDING', pod_date TEXT, pod_remarks TEXT, pod_file TEXT,
  pod_received_packages INTEGER, pod_lost_packages INTEGER DEFAULT 0, pod_damaged_packages INTEGER DEFAULT 0,
  bill_id INTEGER REFERENCES bills(id),
  remarks TEXT, cancelled INTEGER NOT NULL DEFAULT 0, cancel_reason TEXT,
  created_by INTEGER REFERENCES users(id), created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_grs_status ON grs(status);
CREATE INDEX IF NOT EXISTS ix_grs_date ON grs(gr_date);
CREATE INDEX IF NOT EXISTS ix_grs_customer ON grs(customer_id);

CREATE TABLE IF NOT EXISTS gr_events (
  id INTEGER PRIMARY KEY, gr_id INTEGER NOT NULL REFERENCES grs(id), event TEXT NOT NULL,
  branch_id INTEGER REFERENCES branches(id), details TEXT, user_id INTEGER REFERENCES users(id),
  at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_gr_events ON gr_events(gr_id);

CREATE TABLE IF NOT EXISTS manifests (
  id INTEGER PRIMARY KEY, manifest_no TEXT UNIQUE NOT NULL, manifest_date TEXT NOT NULL,
  from_branch_id INTEGER NOT NULL REFERENCES branches(id), to_branch_id INTEGER NOT NULL REFERENCES branches(id),
  vehicle_id INTEGER REFERENCES vehicles(id), driver_id INTEGER REFERENCES drivers(id),
  status TEXT NOT NULL DEFAULT 'DISPATCHED', dispatched_at TEXT, arrived_at TEXT, arrival_remarks TEXT,
  remarks TEXT, cancelled INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id), created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS manifest_items (
  manifest_id INTEGER NOT NULL REFERENCES manifests(id), gr_id INTEGER NOT NULL REFERENCES grs(id),
  received INTEGER NOT NULL DEFAULT 0, received_packages INTEGER, short_excess TEXT,
  PRIMARY KEY (manifest_id, gr_id)
);

CREATE TABLE IF NOT EXISTS lhcs (
  id INTEGER PRIMARY KEY, lhc_no TEXT UNIQUE NOT NULL, lhc_date TEXT NOT NULL,
  manifest_id INTEGER REFERENCES manifests(id), vendor_id INTEGER NOT NULL REFERENCES vendors(id),
  vehicle_id INTEGER REFERENCES vehicles(id), driver_id INTEGER REFERENCES drivers(id),
  from_branch_id INTEGER REFERENCES branches(id), to_branch_id INTEGER REFERENCES branches(id),
  hire_amount REAL NOT NULL DEFAULT 0, loading_charges REAL DEFAULT 0, other_charges REAL DEFAULT 0,
  detention REAL DEFAULT 0, deductions REAL DEFAULT 0, tds_rate REAL DEFAULT 0, tds_amount REAL DEFAULT 0,
  net_payable REAL DEFAULT 0, advance_amount REAL DEFAULT 0,
  advance_paid REAL DEFAULT 0, balance_paid REAL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'OPEN', remarks TEXT, cancelled INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id), created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS lhc_payments (
  id INTEGER PRIMARY KEY, voucher_no TEXT UNIQUE NOT NULL, lhc_id INTEGER NOT NULL REFERENCES lhcs(id),
  pay_type TEXT NOT NULL, pay_date TEXT NOT NULL, amount REAL NOT NULL, mode TEXT, ref_no TEXT,
  remarks TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS drs (
  id INTEGER PRIMARY KEY, drs_no TEXT UNIQUE NOT NULL, drs_date TEXT NOT NULL,
  branch_id INTEGER NOT NULL REFERENCES branches(id), vehicle_no TEXT, delivery_person TEXT,
  status TEXT NOT NULL DEFAULT 'OUT', closed_at TEXT, remarks TEXT,
  created_by INTEGER REFERENCES users(id), created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS drs_items (
  drs_id INTEGER NOT NULL REFERENCES drs(id), gr_id INTEGER NOT NULL REFERENCES grs(id),
  result TEXT, received_by TEXT, remarks TEXT,
  PRIMARY KEY (drs_id, gr_id)
);

CREATE TABLE IF NOT EXISTS bills (
  id INTEGER PRIMARY KEY, bill_no TEXT UNIQUE NOT NULL, bill_date TEXT NOT NULL,
  customer_id INTEGER NOT NULL REFERENCES customers(id), branch_id INTEGER REFERENCES branches(id),
  sub_total REAL DEFAULT 0, gst_amount REAL DEFAULT 0, total REAL DEFAULT 0,
  received REAL DEFAULT 0, due_date TEXT, status TEXT NOT NULL DEFAULT 'OPEN',
  submitted_on TEXT, remarks TEXT, cancelled INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id), created_at TEXT DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS money_receipts (
  id INTEGER PRIMARY KEY, mr_no TEXT UNIQUE NOT NULL, mr_date TEXT NOT NULL,
  customer_id INTEGER NOT NULL REFERENCES customers(id), branch_id INTEGER REFERENCES branches(id),
  amount REAL NOT NULL, tds_amount REAL DEFAULT 0, deduction REAL DEFAULT 0,
  mode TEXT, ref_no TEXT, bank TEXT, remarks TEXT, unallocated REAL DEFAULT 0,
  cancelled INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id), created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS mr_allocations (
  mr_id INTEGER NOT NULL REFERENCES money_receipts(id), bill_id INTEGER NOT NULL REFERENCES bills(id),
  amount REAL NOT NULL, PRIMARY KEY (mr_id, bill_id)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY, user_id INTEGER, action TEXT, entity TEXT, entity_id INTEGER, details TEXT,
  at TEXT DEFAULT (datetime('now','localtime'))
);
`);

const grColumns = db.prepare('PRAGMA table_info(grs)').all();
if (!grColumns.some((c) => c.name === 'pod_received_packages')) {
  db.exec('ALTER TABLE grs ADD COLUMN pod_received_packages INTEGER');
}
if (!grColumns.some((c) => c.name === 'pod_lost_packages')) {
  db.exec('ALTER TABLE grs ADD COLUMN pod_lost_packages INTEGER NOT NULL DEFAULT 0');
}
if (!grColumns.some((c) => c.name === 'pod_damaged_packages')) {
  db.exec('ALTER TABLE grs ADD COLUMN pod_damaged_packages INTEGER NOT NULL DEFAULT 0');
}

const grExtraColumns = {
  booking_time: 'TEXT',
  pickup_from: 'TEXT',
  delivery_point: 'TEXT',
  export_goods: 'INTEGER NOT NULL DEFAULT 0',
  collection_account: 'TEXT',
  department: 'TEXT',
  consignor_phone: 'TEXT',
  consignor_email: 'TEXT',
  consignee_email: 'TEXT',
  consignor_dealer_code: 'TEXT',
  consignee_dealer_code: 'TEXT',
  consignor_city: 'TEXT',
  consignor_state: 'TEXT',
  consignee_city: 'TEXT',
  consignee_state: 'TEXT',
  iec_code: 'TEXT',
  bank_ad_no: 'TEXT',
  private_mark_seal: 'TEXT',
  po_reference: 'TEXT',
  service_product: 'TEXT',
  delivery_type: 'TEXT',
  load_type: 'TEXT',
  vehicle_number: 'TEXT',
  vehicle_type: 'TEXT',
  route: 'TEXT',
  distance_km: 'REAL DEFAULT 0',
  cod_required: 'INTEGER NOT NULL DEFAULT 0',
  cod_amount: 'REAL DEFAULT 0',
  insurance_amount: 'REAL DEFAULT 0',
  special_instruction: 'TEXT',
  supplementary_bill_no: 'TEXT',
  invoice_date: 'TEXT',
  volumetric_weight: 'REAL DEFAULT 0',
  packing_type: 'TEXT',
  shipping_date: 'TEXT',
  expected_delivery_date: 'TEXT',
  job_no: 'TEXT',
  cc_attached: 'INTEGER NOT NULL DEFAULT 0',
  mawb_no: 'TEXT',
  mawb_packages: 'INTEGER DEFAULT 0',
  freight_on: 'TEXT',
  manual_freight: 'INTEGER NOT NULL DEFAULT 0',
  print_after_save: 'INTEGER NOT NULL DEFAULT 0',
  invoice_details_json: 'TEXT',
  package_details_json: 'TEXT',
  consignor_pin: 'TEXT',
  consignee_pin: 'TEXT',
  insurance_policy: 'TEXT',
  mother_bags: 'INTEGER DEFAULT 0',
  mother_bag_weight: 'REAL DEFAULT 0',
  ncv: 'INTEGER NOT NULL DEFAULT 0',
  consignor_gst_type: 'TEXT DEFAULT \'GSTIN\'',
  consignee_gst_type: 'TEXT DEFAULT \'GSTIN\'',
  void_shipment: 'INTEGER NOT NULL DEFAULT 0',
  shipment_no: 'TEXT',
  mkt_executive: 'TEXT',
  input_dimensions: 'INTEGER NOT NULL DEFAULT 0',
  input_multiple_rate: 'INTEGER NOT NULL DEFAULT 0',
  pod_received_type: 'TEXT',
  pod_delivery_by: 'TEXT',
  pod_relation: 'TEXT',
  pod_grn_no: 'TEXT',
  pod_id_proof_type: 'TEXT',
  pod_id_proof_no: 'TEXT',
  pod_with_sign: 'INTEGER NOT NULL DEFAULT 0',
  pod_with_stamp: 'INTEGER NOT NULL DEFAULT 0',
  pod_direct_delivery: 'INTEGER NOT NULL DEFAULT 0',
};
const grColumnsNow = db.prepare('PRAGMA table_info(grs)').all();
for (const [column, definition] of Object.entries(grExtraColumns)) {
  if (!grColumnsNow.some((c) => c.name === column)) db.exec(`ALTER TABLE grs ADD COLUMN ${column} ${definition}`);
}

for (const [table, column] of [['manifests', 'metadata_json'], ['manifests', 'arrival_json'], ['lhcs', 'details_json']]) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
  }
}
if (!db.prepare('PRAGMA table_info(manifest_items)').all().some((c) => c.name === 'received_weight')) {
  db.exec('ALTER TABLE manifest_items ADD COLUMN received_weight REAL');
}
if (!db.prepare('PRAGMA table_info(lhc_payments)').all().some((c) => c.name === 'branch_id')) {
  db.exec('ALTER TABLE lhc_payments ADD COLUMN branch_id INTEGER REFERENCES branches(id)');
}

module.exports = db;
