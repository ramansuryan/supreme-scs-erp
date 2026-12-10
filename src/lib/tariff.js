// Customer contracts and route-wise tariff; rate lookup for booking
const db = require('../db');
const h = require('./helpers');

db.exec(`
CREATE TABLE IF NOT EXISTS contracts (
  id INTEGER PRIMARY KEY, contract_no TEXT UNIQUE NOT NULL, customer_id INTEGER NOT NULL REFERENCES customers(id), name TEXT,
  valid_from TEXT NOT NULL, valid_to TEXT, active INTEGER NOT NULL DEFAULT 1, remarks TEXT,
  created_by INTEGER REFERENCES users(id), created_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS tariff_rates (
  id INTEGER PRIMARY KEY, contract_id INTEGER NOT NULL REFERENCES contracts(id),
  from_branch_id INTEGER REFERENCES branches(id), to_branch_id INTEGER REFERENCES branches(id),
  basis TEXT NOT NULL DEFAULT 'KG', rate REAL NOT NULL, min_freight REAL DEFAULT 0, docket_charges REAL DEFAULT 0, vehicle_type TEXT, transit_days INTEGER, remarks TEXT
);
CREATE INDEX IF NOT EXISTS ix_tr ON tariff_rates(contract_id);
`);
const addCol = (t, c, d) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
addCol('grs', 'rate_basis', "TEXT DEFAULT 'KG'");
addCol('grs', 'contract_id', 'INTEGER');
addCol('grs', 'tariff_freight', 'REAL');
addCol('grs', 'min_freight', 'REAL DEFAULT 0');

const BASIS = { KG: 'Per kg (charged weight)', PKG: 'Per package', FTL: 'Per vehicle (FTL)' };
function freightFor(basis, rate, minF, chargedWt, pkgs) {
  const raw = basis === 'PKG' ? pkgs * rate : basis === 'FTL' ? rate : chargedWt * rate;
  return h.r2(Math.max(raw, minF || 0));
}
// Most specific line wins: exact route, then from-any, any-to, any-any; newer contract first
function quote(customerId, fromId, toId, date, vehicleType) {
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId);
  if (!c) return null;
  const lines = db.prepare(`SELECT t.*, k.contract_no, k.valid_from FROM tariff_rates t JOIN contracts k ON k.id = t.contract_id
    WHERE k.customer_id = ? AND k.active = 1 AND k.valid_from <= ? AND (k.valid_to IS NULL OR k.valid_to >= ?)
      AND (t.from_branch_id = ? OR t.from_branch_id IS NULL) AND (t.to_branch_id = ? OR t.to_branch_id IS NULL)`).all(customerId, date, date, fromId || 0, toId || 0);
  const score = (t) => (t.from_branch_id ? 2 : 0) + (t.to_branch_id ? 4 : 0) + (vehicleType && t.vehicle_type && t.vehicle_type === vehicleType ? 1 : 0);
  lines.sort((a, b) => score(b) - score(a) || b.valid_from.localeCompare(a.valid_from) || b.id - a.id);
  const t = lines[0];
  if (t) return { source: 'CONTRACT', contract_id: t.contract_id, contract_no: t.contract_no, basis: t.basis, rate: t.rate, min_freight: t.min_freight || 0, docket_charges: t.docket_charges || 0, transit_days: t.transit_days, line_id: t.id };
  if (c.rate_per_kg > 0) return { source: 'CUSTOMER', contract_id: null, contract_no: null, basis: 'KG', rate: c.rate_per_kg, min_freight: c.min_freight || 0, docket_charges: 0 };
  return { source: 'NONE', contract_id: null, basis: 'KG', rate: 0, min_freight: 0, docket_charges: 0 };
}
module.exports = { BASIS, quote, freightFor };
