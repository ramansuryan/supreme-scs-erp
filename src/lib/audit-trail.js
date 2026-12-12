// Audit trail (edit log) as required by Rule 3(1) of the Companies (Accounts) Rules, 2014 and the ICAI implementation guide:
// every insert, change and deletion in every table of the books is logged by database triggers with the date and time,
// the user, the IP address and the screen, and the full old and new values. The log cannot be switched off, changed
// or deleted from the ERP, and each entry carries a SHA-256 hash of the previous one, so any tampering breaks the chain.
const db = require('../db');
const ctx = require('./context');

db.exec(`CREATE TABLE IF NOT EXISTS edit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, user_id INTEGER, username TEXT, ip TEXT, path TEXT,
  tbl TEXT NOT NULL, row_id INTEGER, doc_ref TEXT, action TEXT NOT NULL, old_data TEXT, new_data TEXT, prev_hash TEXT, hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_edit_log_ref ON edit_log(doc_ref);
CREATE INDEX IF NOT EXISTS ix_edit_log_row ON edit_log(tbl, row_id);
CREATE INDEX IF NOT EXISTS ix_edit_log_at ON edit_log(at);
CREATE TRIGGER IF NOT EXISTS edit_log_no_update BEFORE UPDATE ON edit_log BEGIN SELECT RAISE(ABORT, 'The audit trail cannot be changed.'); END;
CREATE TRIGGER IF NOT EXISTS edit_log_no_delete BEFORE DELETE ON edit_log BEGIN SELECT RAISE(ABORT, 'The audit trail cannot be deleted.'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log BEGIN SELECT RAISE(ABORT, 'The activity log cannot be changed.'); END;
CREATE TRIGGER IF NOT EXISTS audit_log_no_delete BEFORE DELETE ON audit_log BEGIN SELECT RAISE(ABORT, 'The activity log cannot be deleted.'); END;
CREATE TRIGGER IF NOT EXISTS gr_events_no_update BEFORE UPDATE ON gr_events BEGIN SELECT RAISE(ABORT, 'GR tracking history cannot be changed.'); END;
CREATE TRIGGER IF NOT EXISTS gr_events_no_delete BEFORE DELETE ON gr_events BEGIN SELECT RAISE(ABORT, 'GR tracking history cannot be deleted.'); END;`);

// Tables not logged: the logs themselves (protected above), login sessions, and internal SQLite tables
const SKIP = new Set(['edit_log', 'audit_log', 'gr_events', 'sessions', 'sqlite_sequence', 'gov_api_tokens', 'gov_api_log', 'tracking_pings', 'tracking_log', 'tracking_trips', 'login_attempts', 'page_views', 'otp_challenges']); // location churn; trip start / stop go to the activity log
const SKIP_COLS = { import_batches: ['rows'] };
const MASK_COLS = { users: ['password_hash'] };
// Document number shown against each change (child rows carry their parent's number)
const REF = {
  grs: 'X.gr_no', bills: 'X.bill_no', money_receipts: 'X.mr_no', lhcs: 'X.lhc_no', lhc_payments: 'X.voucher_no', vouchers: 'X.voucher_no', expenses: 'X.exp_no',
  credit_notes: 'X.note_no', manifests: 'X.manifest_no', drs: 'X.drs_no', fpas: 'X.fpa_no', contracts: 'X.contract_no', customers: 'X.code', vendors: 'X.code',
  vehicles: 'X.number', drivers: 'X.name', branches: 'X.code', accounts: 'X.name', users: 'X.username', roles: 'X.code', account_groups: 'X.name', tds_sections: 'X.code',
  voucher_lines: '(SELECT voucher_no FROM vouchers WHERE id = X.voucher_id)', mr_allocations: '(SELECT mr_no FROM money_receipts WHERE id = X.mr_id)',
  manifest_items: '(SELECT manifest_no FROM manifests WHERE id = X.manifest_id)', drs_items: '(SELECT drs_no FROM drs WHERE id = X.drs_id)',
  fpa_lines: '(SELECT fpa_no FROM fpas WHERE id = X.fpa_id)', tariff_rates: '(SELECT contract_no FROM contracts WHERE id = X.contract_id)',
  gst_returns: "X.gstin || ' ' || X.period", gstr2b_lines: 'X.inv_no', tds_entries: "X.source || '#' || X.source_id",
};
const LABEL = {
  grs: 'GR', bills: 'Bill', money_receipts: 'Money receipt', mr_allocations: 'Receipt adjustment', lhcs: 'Lorry hire challan', lhc_payments: 'Lorry hire payment',
  vouchers: 'Voucher', voucher_lines: 'Voucher line', expenses: 'Expense / vendor bill', credit_notes: 'Credit / debit note', manifests: 'Manifest', manifest_items: 'Manifest line',
  drs: 'Delivery run sheet', drs_items: 'DRS line', fpas: 'Freight payment advice', fpa_lines: 'FPA line', contracts: 'Contract', tariff_rates: 'Tariff line',
  customers: 'Customer', vendors: 'Vendor', vehicles: 'Vehicle', drivers: 'Driver', branches: 'Branch', accounts: 'Ledger', account_groups: 'Ledger group',
  users: 'User', roles: 'Role & rights', company: 'Company settings', doc_series: 'Document numbering', tds_entries: 'TDS entry', tds_challans: 'TDS challan',
  tds_sections: 'TDS head', gov_api_config: 'Government portal API settings', gov_api_users: 'Government portal API user', ewb_updates: 'E-way bill Part B update', warehouse_agreements: 'Warehouse agreement (confidential)', warehouses: 'Warehouse', warehouse_ledgers: 'Warehouse ledger', gst_returns: 'GST return', gstr2b_lines: 'GSTR-2B line', import_batches: 'Import',
};
const q = (c) => `"${c.replace(/"/g, '""')}"`;
function triggerSql(table) {
  const cols = db.prepare(`PRAGMA table_info(${q(table)})`).all().map((c) => c.name).filter((c) => !(SKIP_COLS[table] || []).includes(c));
  const mask = MASK_COLS[table] || [];
  const obj = (pfx, other) => 'json_object(' + cols.map((c) => `'${c}', ` + (mask.includes(c)
    ? (other && pfx === 'NEW' ? `CASE WHEN ${pfx}.${q(c)} IS NOT ${other}.${q(c)} THEN '*** (changed)' ELSE '***' END` : `'***'`) : `${pfx}.${q(c)}`)).join(', ') + ')';
  const ref = (pfx) => (REF[table] ? REF[table].replace(/X\./g, pfx + '.') : 'NULL');
  const prev = '(SELECT hash FROM edit_log ORDER BY id DESC LIMIT 1)';
  const body = (action, pfx, oldJ, newJ) => `INSERT INTO edit_log(at, user_id, username, ip, path, tbl, row_id, doc_ref, action, old_data, new_data, prev_hash, hash)
    VALUES (app_stamp(), app_user_id(), app_user(), app_ip(), app_path(), '${table}', ${pfx}.rowid, ${ref(pfx)}, '${action}', ${oldJ}, ${newJ}, ${prev}, audit_hash(${prev}, '${table}', ${pfx}.rowid, '${action}', ${oldJ}, ${newJ}));`;
  const changed = cols.map((c) => `OLD.${q(c)} IS NOT NEW.${q(c)}`).join(' OR ');
  return {
    [`at_${table}_ins`]: `CREATE TRIGGER "at_${table}_ins" AFTER INSERT ON ${q(table)} BEGIN ${body('INSERT', 'NEW', 'NULL', obj('NEW'))} END`,
    [`at_${table}_upd`]: `CREATE TRIGGER "at_${table}_upd" AFTER UPDATE ON ${q(table)} WHEN ${changed} BEGIN ${body('UPDATE', 'NEW', obj('OLD', 'NEW'), obj('NEW', 'OLD'))} END`,
    [`at_${table}_del`]: `CREATE TRIGGER "at_${table}_del" AFTER DELETE ON ${q(table)} BEGIN ${body('DELETE', 'OLD', obj('OLD'), 'NULL')} END`,
  };
}
// Entries written by the ERP itself (start, schema change)
function systemEntry(action, details) {
  const prev = (db.prepare('SELECT hash FROM edit_log ORDER BY id DESC LIMIT 1').get() || {}).hash || null;
  const at = ctx.nowIST(); const data = JSON.stringify(details);
  db.prepare(`INSERT INTO edit_log(at, user_id, username, ip, path, tbl, row_id, doc_ref, action, old_data, new_data, prev_hash, hash) VALUES (?,NULL,'SYSTEM',NULL,'SYSTEM','system',NULL,NULL,?,NULL,?,?,?)`)
    .run(at, action, data, prev, db.auditHash(prev, at, null, 'system', null, action, null, data));
}
// Create or refresh the triggers for every table (run at every start, after all modules have created their tables and columns)
function install() {
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all().map((t) => t.name).filter((t) => !SKIP.has(t));
  const have = new Map(db.prepare(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'at\\_%' ESCAPE '\\'`).all().map((t) => [t.name, t.sql]));
  const first = !db.prepare('SELECT 1 FROM edit_log LIMIT 1').get();
  const changedTables = [];
  db.transaction(() => {
    tables.forEach((t) => {
      let touched = false;
      Object.entries(triggerSql(t)).forEach(([name, sql]) => {
        if (have.get(name) === sql) return;
        db.exec(`DROP TRIGGER IF EXISTS "${name}"`); db.exec(sql); touched = true;
      });
      if (touched) changedTables.push(t);
    });
    if (first) systemEntry('AUDIT_TRAIL_ENABLED', { tables: tables.length, note: 'Audit trail switched on. Changes from this point are logged.', rows: Object.fromEntries(tables.map((t) => [t, db.prepare(`SELECT COUNT(*) n FROM ${q(t)}`).get().n])) });
    else if (changedTables.length) systemEntry('AUDIT_TRIGGERS_UPDATED', { tables: changedTables, note: 'Table structure changed (software update); logging now covers the new columns.' });
    systemEntry('APP_START', { version: require('../../package.json').version });
  })();
  return { tables: tables.length, changed: changedTables };
}
// Check the hash chain and that every table is still covered
function verify() {
  let prev = null; let n = 0; let broken = null;
  for (const r of db.prepare('SELECT * FROM edit_log ORDER BY id').iterate()) {
    n++;
    if ((r.prev_hash || null) !== (prev || null) || db.auditHash(r.prev_hash, r.at, r.user_id, r.tbl, r.row_id, r.action, r.old_data, r.new_data) !== r.hash) { broken = broken || { id: r.id, at: r.at }; }
    prev = r.hash;
  }
  const seq = (db.prepare(`SELECT seq FROM sqlite_sequence WHERE name = 'edit_log'`).get() || {}).seq || 0;
  const maxId = (db.prepare('SELECT MAX(id) m FROM edit_log').get() || {}).m || 0;
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all().map((t) => t.name).filter((t) => !SKIP.has(t));
  const trig = new Set(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'trigger'`).all().map((t) => t.name));
  const uncovered = tables.filter((t) => !['ins', 'upd', 'del'].every((k) => trig.has(`at_${t}_${k}`)));
  const guards = ['edit_log_no_update', 'edit_log_no_delete', 'audit_log_no_update', 'audit_log_no_delete'].filter((g) => !trig.has(g));
  return { ok: !broken && seq === maxId && !uncovered.length && !guards.length, entries: n, broken, missingAtEnd: seq > maxId ? seq - maxId : 0, uncovered, guards, lastHash: prev, tables: tables.length };
}
// Field-level differences of one log row
function diff(r) {
  const o = r.old_data ? JSON.parse(r.old_data) : null; const nw = r.new_data ? JSON.parse(r.new_data) : null;
  if (r.action === 'UPDATE') return Object.keys(nw).filter((k) => JSON.stringify(o[k]) !== JSON.stringify(nw[k])).map((k) => ({ field: k, old: o[k], new: nw[k] }));
  const d = o || nw || {};
  return Object.keys(d).filter((k) => d[k] !== null && d[k] !== '' && d[k] !== 0).map((k) => ({ field: k, old: r.action === 'DELETE' ? d[k] : null, new: r.action === 'DELETE' ? null : d[k] }));
}
module.exports = { install, verify, diff, LABEL, systemEntry };
