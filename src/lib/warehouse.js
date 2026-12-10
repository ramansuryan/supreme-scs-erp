// Cost centres (one per warehouse, plus any others such as branches, fleet, head office), tagging of income and
// expenses to them, and — inside a warehouse cost centre — the division among clients by space occupied or by %.
const db = require('../db');
const h = require('./helpers');

db.exec(`
CREATE TABLE IF NOT EXISTS warehouses (
  id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, branch_id INTEGER REFERENCES branches(id), address TEXT,
  total_area REAL NOT NULL DEFAULT 0, area_unit TEXT NOT NULL DEFAULT 'sq ft', active INTEGER NOT NULL DEFAULT 1, created_at TEXT DEFAULT (datetime('now','localtime')));
CREATE TABLE IF NOT EXISTS warehouse_space (
  id INTEGER PRIMARY KEY, warehouse_id INTEGER NOT NULL REFERENCES warehouses(id), customer_id INTEGER NOT NULL REFERENCES customers(id),
  area REAL NOT NULL, from_date TEXT NOT NULL, to_date TEXT, remarks TEXT, created_by INTEGER, created_at TEXT DEFAULT (datetime('now','localtime')));
CREATE TABLE IF NOT EXISTS cost_centres (
  id INTEGER PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'OTHER', parent_id INTEGER REFERENCES cost_centres(id),
  warehouse_id INTEGER UNIQUE REFERENCES warehouses(id), branch_id INTEGER REFERENCES branches(id), active INTEGER NOT NULL DEFAULT 1, created_at TEXT DEFAULT (datetime('now','localtime')));
CREATE TABLE IF NOT EXISTS cost_allocation_lines (
  id INTEGER PRIMARY KEY, allocation_id INTEGER NOT NULL REFERENCES cost_allocations(id), customer_id INTEGER REFERENCES customers(id), pct REAL NOT NULL, area REAL);
`);
// Freight income is never part of warehouse costing
const freightId = () => (db.prepare(`SELECT id FROM accounts WHERE system_key = 'FREIGHT'`).get() || {}).id;
const CATEGORY = { WAREHOUSE: 'Warehouse', BRANCH: 'Branch', FLEET: 'Fleet / vehicles', OFFICE: 'Head office', PROJECT: 'Project / contract', OTHER: 'Other' };
const BASIS = { NONE: 'Whole amount to the cost centre', SPACE: 'Divided among clients by space occupied', PERCENT: 'Divided among clients by % entered', DOCKETS: 'Spread by the dockets it carried (charged weight)', MULTI: 'Spread over cost centres' };

// One cost centre per warehouse, kept in step with the warehouse master
function syncWarehouseCentres() {
  db.prepare('SELECT * FROM warehouses').all().forEach((w) => {
    const cc = db.prepare('SELECT * FROM cost_centres WHERE warehouse_id = ?').get(w.id);
    if (!cc) {
      let code = w.code; let n = 1; while (db.prepare('SELECT 1 FROM cost_centres WHERE code = ?').get(code)) code = `${w.code}-${++n}`;
      db.prepare(`INSERT INTO cost_centres(code, name, category, warehouse_id, branch_id, active) VALUES (?,?,'WAREHOUSE',?,?,?)`).run(code, w.name, w.id, w.branch_id, w.active);
    } else if (cc.name !== w.name || cc.branch_id !== w.branch_id || cc.active !== w.active) db.prepare('UPDATE cost_centres SET name = ?, branch_id = ?, active = ? WHERE id = ?').run(w.name, w.branch_id, w.active, cc.id);
  });
}
// cost_allocations: one tag per document (expense, or any voucher) → cost centre (+ optional client split)
(function migrate() {
  const cols = db.prepare('PRAGMA table_info(cost_allocations)').all();
  if (!cols.length) {
    db.exec(`CREATE TABLE cost_allocations (id INTEGER PRIMARY KEY, source TEXT NOT NULL, source_id INTEGER NOT NULL, cost_centre_id INTEGER NOT NULL REFERENCES cost_centres(id),
      warehouse_id INTEGER REFERENCES warehouses(id), basis TEXT NOT NULL, include_vacant INTEGER NOT NULL DEFAULT 0, as_on TEXT, created_by INTEGER, updated_at TEXT DEFAULT (datetime('now','localtime')), UNIQUE (source, source_id))`);
    return;
  }
  if (cols.some((c) => c.name === 'cost_centre_id')) return;
  // earlier version (warehouse only): rebuild with a cost centre per row
  syncWarehouseCentres();
  db.pragma('foreign_keys = OFF');
  db.transaction(() => {
    db.exec(`CREATE TABLE cost_allocations_new (id INTEGER PRIMARY KEY, source TEXT NOT NULL, source_id INTEGER NOT NULL, cost_centre_id INTEGER NOT NULL REFERENCES cost_centres(id),
      warehouse_id INTEGER REFERENCES warehouses(id), basis TEXT NOT NULL, include_vacant INTEGER NOT NULL DEFAULT 0, as_on TEXT, created_by INTEGER, updated_at TEXT DEFAULT (datetime('now','localtime')), UNIQUE (source, source_id))`);
    db.exec(`INSERT INTO cost_allocations_new(id, source, source_id, cost_centre_id, warehouse_id, basis, include_vacant, as_on, created_by, updated_at)
      SELECT ca.id, ca.source, ca.source_id, (SELECT id FROM cost_centres WHERE warehouse_id = ca.warehouse_id), ca.warehouse_id, ca.basis, ca.include_vacant, ca.as_on, ca.created_by, ca.updated_at FROM cost_allocations ca`);
    db.exec('DROP TABLE cost_allocations'); db.exec('ALTER TABLE cost_allocations_new RENAME TO cost_allocations');
  })();
  db.pragma('foreign_keys = ON');
}());
syncWarehouseCentres();
{ const ac = (t, c, d) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
  ac('cost_allocations', 'month', 'TEXT'); // month the cost / income belongs to (YYYY-MM)
  ac('cost_allocation_lines', 'cost_centre_id', 'INTEGER REFERENCES cost_centres(id)'); // set when one entry is spread over several cost centres
  db.prepare("UPDATE cost_allocations SET month = substr(as_on, 1, 7) WHERE month IS NULL AND as_on IS NOT NULL").run(); }
const isMonth = (m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m || '');

const centres = () => db.prepare(`SELECT c.*, p.name AS parent_name, w.total_area, w.area_unit FROM cost_centres c LEFT JOIN cost_centres p ON p.id = c.parent_id LEFT JOIN warehouses w ON w.id = c.warehouse_id
  ORDER BY CASE c.category WHEN 'WAREHOUSE' THEN 0 ELSE 1 END, c.category, c.name`).all();
const centre = (id) => db.prepare('SELECT c.*, w.name AS warehouse_name FROM cost_centres c LEFT JOIN warehouses w ON w.id = c.warehouse_id WHERE c.id = ?').get(id);
const centreOfWarehouse = (wid) => db.prepare('SELECT * FROM cost_centres WHERE warehouse_id = ?').get(wid);

// ---------- Warehouse space ----------
function occupancy(warehouseId, date) {
  const w = db.prepare('SELECT * FROM warehouses WHERE id = ?').get(warehouseId);
  const rows = db.prepare(`SELECT s.customer_id, c.name, c.code, SUM(s.area) area FROM warehouse_space s JOIN customers c ON c.id = s.customer_id
    WHERE s.warehouse_id = ? AND s.from_date <= ? AND (s.to_date IS NULL OR s.to_date >= ?) GROUP BY s.customer_id ORDER BY area DESC, c.name`).all(warehouseId, date, date);
  const used = h.r2(rows.reduce((a, r) => a + r.area, 0));
  return { w, rows, used, vacant: h.r2(Math.max(0, (w ? w.total_area : 0) - used)) };
}
function spaceShares(warehouseId, date, includeVacant) {
  const o = occupancy(warehouseId, date);
  const base = includeVacant ? Math.max(o.w.total_area, o.used) : o.used;
  if (!base) return { lines: [], o };
  const lines = o.rows.map((r) => ({ customer_id: r.customer_id, name: r.name, area: r.area, pct: Math.round((r.area / base) * 1e6) / 1e4 }));
  if (includeVacant && o.vacant > 0) lines.push({ customer_id: null, name: 'Vacant space (company cost)', area: o.vacant, pct: Math.round((o.vacant / base) * 1e6) / 1e4 });
  const diff = Math.round((100 - lines.reduce((a, l) => a + l.pct, 0)) * 1e4) / 1e4; if (lines.length && Math.abs(diff) > 0) lines[0].pct = Math.round((lines[0].pct + diff) * 1e4) / 1e4;
  return { lines, o };
}

// ---------- What a document carries to the P&L ----------
// heads: [{ head, nature: 'INCOME'|'EXPENSE', amount }] (amount positive: income earned / cost incurred)
const DOC_CUSTOMER = {
  BILL: (id) => (db.prepare('SELECT customer_id FROM bills WHERE id = ?').get(id) || {}).customer_id,
  CN: (id) => (db.prepare('SELECT customer_id FROM credit_notes WHERE id = ?').get(id) || {}).customer_id,
  GR_PAID: (id) => (db.prepare('SELECT customer_id FROM grs WHERE id = ?').get(id) || {}).customer_id,
  GR_TOPAY: (id) => (db.prepare('SELECT customer_id FROM grs WHERE id = ?').get(id) || {}).customer_id,
};
function sourceInfo(source, id) {
  if (source === 'EXPENSE') {
    const e = db.prepare(`SELECT e.*, a.name AS head FROM expenses e JOIN accounts a ON a.id = e.account_id WHERE e.id = ?`).get(id);
    if (!e) return null;
    const cost = h.r2(e.amount + (e.gst_mode === 'NO_ITC' ? e.gst_amount : 0));
    return { source, id, date: e.exp_date, no: e.exp_no, title: `${e.exp_no} · ${e.head}${e.payee ? ' · ' + e.payee : ''}`, cost, income: 0, heads: [{ account_id: e.account_id, head: e.head, nature: 'EXPENSE', amount: cost }],
      status: e.status, counts: e.status === 'APPROVED', branch_id: e.branch_id, link: '/expenses#e' + e.id, docs: { entity: 'expense', id: e.id }, customer_id: null };
  }
  if (source === 'VOUCHER') {
    const v = db.prepare('SELECT * FROM vouchers WHERE id = ?').get(id);
    if (!v) return null;
    const heads = db.prepare(`SELECT a.id AS account_id, a.name AS head, g.nature, ROUND(SUM(CASE g.nature WHEN 'INCOME' THEN l.cr - l.dr ELSE l.dr - l.cr END), 2) amount
      FROM voucher_lines l JOIN accounts a ON a.id = l.account_id JOIN account_groups g ON g.id = a.group_id
      WHERE l.voucher_id = ? AND g.nature IN ('INCOME','EXPENSE') GROUP BY a.id HAVING ABS(amount) > 0.004 ORDER BY g.nature DESC, a.name`).all(id);
    const sum = (n) => h.r2(heads.filter((x) => x.nature === n).reduce((a, x) => a + x.amount, 0));
    return { source, id, date: v.vdate, no: v.voucher_no, title: `${v.voucher_no} · ${v.narration || ''}`, cost: sum('EXPENSE'), income: sum('INCOME'), heads, status: v.cancelled ? 'CANCELLED' : 'POSTED',
      counts: !v.cancelled, branch_id: v.branch_id, link: '/accounts/vouchers/' + v.id, docs: { entity: 'voucher', id: v.id }, voucherSource: v.source,
      customer_id: DOC_CUSTOMER[v.source] ? DOC_CUSTOMER[v.source](v.source_id) || null : null };
  }
  return null;
}
const getAllocation = (source, id) => {
  const a = db.prepare(`SELECT ca.*, c.name AS centre_name, c.code AS centre_code, c.category, w.name AS warehouse_name, w.code AS warehouse_code
    FROM cost_allocations ca JOIN cost_centres c ON c.id = ca.cost_centre_id LEFT JOIN warehouses w ON w.id = ca.warehouse_id WHERE ca.source = ? AND ca.source_id = ?`).get(source, id);
  if (a) a.lines = db.prepare(`SELECT l.*, c.name, c.code, cc.name AS centre_name FROM cost_allocation_lines l LEFT JOIN customers c ON c.id = l.customer_id LEFT JOIN cost_centres cc ON cc.id = l.cost_centre_id WHERE l.allocation_id = ? ORDER BY l.pct DESC`).all(a.id);
  return a;
};
// A posted expense's voucher is tagged through the expense itself
const tagOfVoucher = (v) => (v.source === 'EXPENSE' ? getAllocation('EXPENSE', v.source_id) : getAllocation('VOUCHER', v.id));

const fail = (m) => { throw Object.assign(new Error(m), { userMessage: m }); };
// Tag a document to a cost centre. basis NONE (whole amount; client = the document's customer if it has one), SPACE or PERCENT (clients).
function saveAllocation({ source, id, costCentreId, warehouseId, basis, includeVacant, lines, userId, month }) {
  const s = sourceInfo(source, id); if (!s) fail('Entry not found.');
  if (s.status === 'CANCELLED' || s.status === 'REJECTED') fail('This entry is cancelled or rejected.');
  if (!(s.cost > 0 || s.income > 0)) fail('This entry has no income or expense to put in a cost centre.');
  if (source === 'VOUCHER' && s.voucherSource === 'EXPENSE') fail('Tag this through its expense entry.');
  month = month || s.date.slice(0, 7);
  if (!isMonth(month)) fail('Choose the month this entry belongs to.');
  let cc = costCentreId ? centre(costCentreId) : null;
  if (basis === 'DOCKETS' || basis === 'MULTI') { // lines carry their own cost centre
    lines = (lines || []).filter((l) => l.pct > 0);
    if (!lines.length) fail('Nothing to spread.');
    lines.forEach((l) => { const c2 = centre(l.cost_centre_id); if (!c2) fail('Unknown cost centre in the split.'); });
    const tot = Math.round(lines.reduce((a, l) => a + l.pct, 0) * 1e4) / 1e4; if (Math.abs(tot - 100) > 0.01) fail(`The split adds up to ${tot}%, not 100%.`);
    const main = [...lines.reduce((m, l) => m.set(l.cost_centre_id, (m.get(l.cost_centre_id) || 0) + l.pct), new Map())].sort((x, y) => y[1] - x[1])[0][0];
    cc = centre(main);
  }
  if (!cc && warehouseId) { syncWarehouseCentres(); cc = centreOfWarehouse(warehouseId); }
  if (!cc || !cc.active) fail('Choose the cost centre.');
  basis = basis || 'NONE';
  if (!BASIS[basis]) fail('Choose how to divide.');
  const multi = basis === 'DOCKETS' || basis === 'MULTI';
  if (basis === 'SPACE') {
    if (!cc.warehouse_id) fail('Division by space is for warehouse cost centres only.');
    const sh = spaceShares(cc.warehouse_id, s.date, includeVacant);
    if (!sh.lines.length) fail(`No client space is recorded in ${cc.name} on ${h.fmtDate(s.date)}. Enter the space occupied (Warehouses → ${cc.name}) or divide by %.`);
    lines = sh.lines;
  } else if (basis === 'PERCENT') {
    lines = (lines || []).map((l) => ({ customer_id: l.customer_id || null, pct: Math.round(Number(l.pct) * 1e4) / 1e4, area: null })).filter((l) => l.pct > 0);
    if (!lines.length) fail('Enter the % for at least one client.');
    if (lines.some((l) => l.pct < 0 || l.pct > 100)) fail('Each % must be between 0 and 100.');
    const seen = new Set(); lines.forEach((l) => { const k = String(l.customer_id); if (seen.has(k)) fail('A client appears twice.'); seen.add(k); });
    const tot = Math.round(lines.reduce((a, l) => a + l.pct, 0) * 1e4) / 1e4;
    if (Math.abs(tot - 100) > 0.001) fail(`The % add up to ${tot}%. They must total exactly 100%.`);
  } else if (!multi) lines = [{ customer_id: s.customer_id || null, pct: 100, area: null }];
  return db.transaction(() => {
    const ex = db.prepare('SELECT id FROM cost_allocations WHERE source = ? AND source_id = ?').get(source, id);
    let aid;
    if (ex) {
      aid = ex.id; db.prepare('DELETE FROM cost_allocation_lines WHERE allocation_id = ?').run(aid);
      db.prepare(`UPDATE cost_allocations SET cost_centre_id = ?, warehouse_id = ?, basis = ?, include_vacant = ?, as_on = ?, month = ?, created_by = ?, updated_at = datetime('now','localtime') WHERE id = ?`)
        .run(cc.id, cc.warehouse_id, basis, includeVacant ? 1 : 0, s.date, month, userId, aid);
    } else aid = db.prepare('INSERT INTO cost_allocations(source, source_id, cost_centre_id, warehouse_id, basis, include_vacant, as_on, month, created_by) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(source, id, cc.id, cc.warehouse_id, basis, includeVacant ? 1 : 0, s.date, month, userId).lastInsertRowid;
    lines.forEach((l) => db.prepare('INSERT INTO cost_allocation_lines(allocation_id, customer_id, pct, area, cost_centre_id) VALUES (?,?,?,?,?)').run(aid, l.customer_id || null, Math.round(l.pct * 1e6) / 1e6, l.area ?? null, multi ? l.cost_centre_id : null));
    return aid;
  })();
}
function removeAllocation(source, id) {
  const a = db.prepare('SELECT id FROM cost_allocations WHERE source = ? AND source_id = ?').get(source, id); if (!a) return;
  db.transaction(() => { db.prepare('DELETE FROM cost_allocation_lines WHERE allocation_id = ?').run(a.id); db.prepare('DELETE FROM cost_allocations WHERE id = ?').run(a.id); })();
}

// ---------- Rows for reports: document × head × client, income and expense ----------
function allocatedRows({ from, to, warehouseId, costCentreId, customerId, nature, by = 'date' }) {
  const fm = from.slice(0, 7); const tm = to.slice(0, 7);
  const out = [];
  db.prepare(`SELECT ca.* FROM cost_allocations ca`).all().forEach((a) => {
    const s = sourceInfo(a.source, a.source_id); if (!s || !s.counts) return;
    const month = a.month || s.date.slice(0, 7);
    if (by === 'month' ? (month < fm || month > tm) : (s.date < from || s.date > to)) return;
    const lines = db.prepare(`SELECT l.*, c.name, COALESCE(l.cost_centre_id, ?) AS ccid, cc.name AS centre, cc.category, cc.warehouse_id AS wid, wh.name AS warehouse_name
      FROM cost_allocation_lines l LEFT JOIN customers c ON c.id = l.customer_id JOIN cost_centres cc ON cc.id = COALESCE(l.cost_centre_id, ?) LEFT JOIN warehouses wh ON wh.id = cc.warehouse_id
      WHERE l.allocation_id = ? ORDER BY l.id`).all(a.cost_centre_id, a.cost_centre_id, a.id);
    s.heads.forEach((hd) => {
      if (nature && hd.nature !== nature) return;
      let left = hd.amount;
      lines.forEach((l, i) => {
        const amt = i === lines.length - 1 ? h.r2(left) : h.r2(hd.amount * l.pct / 100); left = h.r2(left - amt);
        if (customerId && l.customer_id !== customerId) return;
        if (costCentreId && l.ccid !== costCentreId) return;
        if (warehouseId && l.wid !== warehouseId) return;
        out.push({ date: s.date, month, no: s.no, title: s.title, link: s.link, docs: s.docs, source: a.source, source_id: a.source_id, cost_centre_id: l.ccid, centre: l.centre, category: l.category,
          warehouse: l.warehouse_name || l.centre, warehouse_id: l.wid, basis: a.basis, head: hd.head, nature: hd.nature, cost: hd.amount, customer_id: l.customer_id,
          client: l.customer_id ? l.name : (['NONE', 'DOCKETS', 'MULTI'].includes(a.basis) ? 'Not divided among clients' : 'Vacant space / company'), pct: l.pct, area: l.area, amount: amt });
      });
    });
  });
  return out.sort((x, y) => x.date.localeCompare(y.date) || x.no.localeCompare(y.no));
}
// Income and expense of the period not tagged to any cost centre (so the cost centre report adds up to the P&L)
function untagged({ from, to }) {
  const rows = db.prepare(`SELECT v.id, v.voucher_no, v.vdate, v.narration, v.source, v.source_id, a.name AS head, g.nature,
      ROUND(SUM(CASE g.nature WHEN 'INCOME' THEN l.cr - l.dr ELSE l.dr - l.cr END), 2) amount
    FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id JOIN accounts a ON a.id = l.account_id JOIN account_groups g ON g.id = a.group_id
    WHERE v.cancelled = 0 AND v.vdate BETWEEN ? AND ? AND g.nature IN ('INCOME','EXPENSE')
      AND NOT EXISTS (SELECT 1 FROM cost_allocations ca WHERE (ca.source = 'VOUCHER' AND ca.source_id = v.id) OR (v.source = 'EXPENSE' AND ca.source = 'EXPENSE' AND ca.source_id = v.source_id))
    GROUP BY v.id, a.id HAVING ABS(amount) > 0.004 ORDER BY v.vdate, v.id`).all(from, to);
  return rows.map((r) => ({ ...r, tagLink: r.source === 'EXPENSE' ? `/costcentre/tag/EXPENSE/${r.source_id}` : `/costcentre/tag/VOUCHER/${r.id}` }));
}
// Expenses at branches with a warehouse not yet tagged (to remind)
function unallocated({ from, to, branchIds }) {
  if (!branchIds.length) return [];
  return db.prepare(`SELECT e.id, e.exp_no, e.exp_date, e.amount, e.gst_amount, e.gst_mode, e.payee, a.name AS head, b.name AS branch_name FROM expenses e JOIN accounts a ON a.id = e.account_id JOIN branches b ON b.id = e.branch_id
    WHERE e.status = 'APPROVED' AND e.exp_date BETWEEN ? AND ? AND e.branch_id IN (${branchIds.join(',')})
      AND NOT EXISTS (SELECT 1 FROM cost_allocations ca WHERE ca.source = 'EXPENSE' AND ca.source_id = e.id) ORDER BY e.exp_date`).all(from, to);
}
// ---------- Agreements of a warehouse (lease with the landlord, client storage agreements …) ----------
db.exec(`CREATE TABLE IF NOT EXISTS warehouse_agreements (
  id INTEGER PRIMARY KEY, warehouse_id INTEGER NOT NULL REFERENCES warehouses(id), kind TEXT NOT NULL, party_name TEXT NOT NULL, vendor_id INTEGER REFERENCES vendors(id), customer_id INTEGER REFERENCES customers(id),
  agreement_no TEXT, start_date TEXT NOT NULL, end_date TEXT NOT NULL, monthly_rent REAL NOT NULL DEFAULT 0, escalation_pct REAL, escalation_every_months INTEGER, security_deposit REAL NOT NULL DEFAULT 0,
  lock_in_months INTEGER, notice_days INTEGER, alert_days INTEGER NOT NULL DEFAULT 60, area REAL, status TEXT NOT NULL DEFAULT 'ACTIVE', renewed_from INTEGER REFERENCES warehouse_agreements(id),
  remarks TEXT, closed_reason TEXT, created_by INTEGER, created_at TEXT DEFAULT (datetime('now','localtime')));
CREATE TABLE IF NOT EXISTS warehouse_ledgers (
  id INTEGER PRIMARY KEY, warehouse_id INTEGER NOT NULL REFERENCES warehouses(id), account_id INTEGER NOT NULL REFERENCES accounts(id), role TEXT NOT NULL,
  created_by INTEGER, created_at TEXT DEFAULT (datetime('now','localtime')), UNIQUE (account_id));`);
const AGREEMENT_KIND = { LEASE: 'Lease / rent agreement with landlord', LEAVE_LICENCE: 'Leave & licence', CLIENT: 'Client storage / service agreement', MAINTENANCE: 'Maintenance / AMC', SECURITY: 'Security / housekeeping contract', OTHER: 'Other' };
const LEDGER_ROLE = { RENT: 'Rent', DEPOSIT: 'Security deposit', MAINTENANCE: 'Maintenance', ELECTRICITY: 'Electricity', OTHER: 'Other' };
// Status worked out from the dates: ACTIVE, DUE (inside the alert window), EXPIRED; RENEWED / TERMINATED are set by the user
function agreementState(a, today = h.today()) {
  if (a.status === 'RENEWED' || a.status === 'TERMINATED') return a.status;
  if (a.end_date < today) return 'EXPIRED';
  if (h.addDays(today, a.alert_days || 60) >= a.end_date) return 'DUE';
  return 'ACTIVE';
}
function agreements({ warehouseId, state } = {}) {
  const rows = db.prepare(`SELECT a.*, w.name AS warehouse_name, w.code AS warehouse_code, (SELECT COUNT(*) FROM attachments t WHERE t.entity = 'agreement' AND t.entity_id = a.id AND t.removed = 0) AS docs
    FROM warehouse_agreements a JOIN warehouses w ON w.id = a.warehouse_id ${warehouseId ? 'WHERE a.warehouse_id = ?' : ''} ORDER BY a.end_date`).all(...(warehouseId ? [warehouseId] : []));
  const t = h.today();
  return rows.map((a) => ({ ...a, state: agreementState(a, t), days_left: Math.round((Date.parse(a.end_date) - Date.parse(t)) / 86400000) }))
    .filter((a) => !state || (state === 'ALERT' ? ['DUE', 'EXPIRED'].includes(a.state) : a.state === state));
}
const agreementAlerts = () => agreements({ state: 'ALERT' });
function warehouseLedgers(warehouseId) {
  const acc = require('./accounts');
  return db.prepare(`SELECT wl.*, a.name, g.name AS group_name FROM warehouse_ledgers wl JOIN accounts a ON a.id = wl.account_id JOIN account_groups g ON g.id = a.group_id WHERE wl.warehouse_id = ? ORDER BY wl.role, a.name`).all(warehouseId)
    .map((l) => ({ ...l, balance: acc.accountBalance(l.account_id, h.today()) }));
}
// Expense ledgers linked to a warehouse put their expenses in that warehouse's cost centre by default
const warehouseOfLedger = (accountId) => (db.prepare('SELECT warehouse_id, role FROM warehouse_ledgers WHERE account_id = ?').get(accountId) || null);

// ---------- Lorry hire follows its dockets ----------
// The cost centre of a docket: the cost centre its bill is in (TBB), or its own cash voucher (paid / to-pay)
function docketCentre(g) {
  const v = g.bill_id ? db.prepare(`SELECT id FROM vouchers WHERE source = 'BILL' AND source_id = ? AND cancelled = 0`).get(g.bill_id)
    : db.prepare(`SELECT id FROM vouchers WHERE source IN ('GR_PAID','GR_TOPAY') AND source_id = ? AND cancelled = 0`).get(g.id);
  if (!v) return null;
  const a = getAllocation('VOUCHER', v.id); if (!a) return null;
  if (a.lines.length && a.lines.every((l) => l.cost_centre_id)) { // bill spread over cost centres: take the biggest share
    return [...a.lines].sort((x, y) => y.pct - x.pct)[0].cost_centre_id;
  }
  return a.cost_centre_id;
}
// Suggested split of a lorry hire challan: cost centre × client, by the charged weight of the dockets on its manifest
function lhcSuggestion(lhcId) {
  const l = db.prepare('SELECT * FROM lhcs WHERE id = ?').get(lhcId);
  if (!l || !l.manifest_id) return { dockets: 0, unresolved: [], lines: [], reason: 'No manifest on this challan' };
  const grs = db.prepare(`SELECT g.id, g.gr_no, g.customer_id, g.charged_weight, g.actual_weight, g.sub_total, g.bill_id, g.payment_type FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = ? AND g.cancelled = 0`).all(l.manifest_id);
  if (!grs.length) return { dockets: 0, unresolved: [], lines: [], reason: 'No dockets on the manifest' };
  const w = (g) => g.charged_weight || g.actual_weight || 0; const useW = grs.some((g) => w(g) > 0); const useF = !useW && grs.some((g) => g.sub_total > 0);
  const weight = (g) => (useW ? w(g) : useF ? g.sub_total : 1);
  const unresolved = []; const m = new Map(); let tot = 0;
  grs.forEach((g) => { const c = docketCentre(g); if (!c) { unresolved.push(g.gr_no); return; } const k = `${c}|${g.customer_id || ''}`; m.set(k, (m.get(k) || 0) + weight(g)); tot += weight(g); });
  if (unresolved.length) return { dockets: grs.length, unresolved, lines: [], reason: `${unresolved.length} of ${grs.length} dockets are not billed or their bill has no cost centre` };
  const lines = [...m].map(([k, v]) => { const [c, cu] = k.split('|'); return { cost_centre_id: Number(c), customer_id: cu ? Number(cu) : null, pct: Math.round((v / tot) * 1e8) / 1e6 }; }).sort((x, y) => y.pct - x.pct);
  const diff = Math.round((100 - lines.reduce((a, x) => a + x.pct, 0)) * 1e6) / 1e6; if (lines.length) lines[0].pct = Math.round((lines[0].pct + diff) * 1e6) / 1e6;
  return { dockets: grs.length, unresolved, lines, basis: useW ? 'charged weight' : useF ? 'freight' : 'number of dockets' };
}
const lhcVoucher = (lhcId) => db.prepare(`SELECT id FROM vouchers WHERE source = 'LHC' AND source_id = ? AND cancelled = 0`).get(lhcId);
module.exports = { AGREEMENT_KIND, LEDGER_ROLE, agreementState, agreements, agreementAlerts, warehouseLedgers, warehouseOfLedger, isMonth, docketCentre, lhcSuggestion, lhcVoucher, freightId, CATEGORY, BASIS, centres, centre, centreOfWarehouse, syncWarehouseCentres, occupancy, spaceShares, sourceInfo, getAllocation, tagOfVoucher, saveAllocation, removeAllocation, allocatedRows, untagged, unallocated };
