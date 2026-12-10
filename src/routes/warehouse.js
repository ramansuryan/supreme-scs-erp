// Warehouses, client space, dividing warehouse costs among clients, and the allocation report
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const wh = require('../lib/warehouse');
const att = require('../lib/attachments');
const xl = require('../lib/xlsx-export');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('warehouse', 'accounts', 'expenses', 'expense_approve', 'masters', 'agreements'));
const canMaster = (req) => ['warehouse', 'masters'].some((p) => h.can(req.session.user, p));
const canAg = (req) => h.can(req.session.user, 'agreements');
const needAg = (req) => { if (!canAg(req)) throw userError('Warehouse agreements are confidential. Ask the administrator for the "Agreements" right.', 403); };
const canSplit = (req) => ['warehouse', 'accounts', 'expense_approve', 'expenses'].some((p) => h.can(req.session.user, p));
const isD = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
const customers = () => db.prepare('SELECT id, code, name FROM customers WHERE active = 1 ORDER BY name').all();
const branches = () => db.prepare('SELECT id, name FROM branches WHERE active = 1 ORDER BY name').all();
const fyStart = () => { const t = h.today(); return `${Number(t.slice(0, 4)) - (t.slice(5, 7) < '04' ? 1 : 0)}-04-01`; };

router.get('/', (req, res) => {
  const t = h.today();
  const ag = canAg(req); const alerts = ag ? wh.agreementAlerts() : [];
  const rows = db.prepare('SELECT w.*, b.name AS branch_name FROM warehouses w LEFT JOIN branches b ON b.id = w.branch_id ORDER BY w.active DESC, w.name').all()
    .map((w) => ({ ...w, occ: wh.occupancy(w.id, t), alerts: alerts.filter((x) => x.warehouse_id === w.id), lease: ag && wh.agreements({ warehouseId: w.id }).filter((x) => ['LEASE', 'LEAVE_LICENCE'].includes(x.kind) && x.state !== 'RENEWED' && x.state !== 'TERMINATED')[0] }));
  res.render('warehouse/list', { title: 'Warehouses & client space', rows, branches: branches(), canMaster: canMaster(req), canAgr: ag });
});
function readW(b) {
  return { code: String(b.code || '').trim().toUpperCase(), name: String(b.name || '').trim(), branch_id: Number(b.branch_id) || null, address: String(b.address || '').trim() || null,
    total_area: h.r2(h.num(b.total_area)), area_unit: ['sq ft', 'sq m', 'pallets'].includes(b.area_unit) ? b.area_unit : 'sq ft', active: b.active === '0' ? 0 : 1 };
}
function checkW(w, id) {
  if (!/^[A-Z0-9-]{2,12}$/.test(w.code)) throw userError('Warehouse code: 2–12 letters / digits.');
  if (!w.name) throw userError('Enter the warehouse name.');
  if (!(w.total_area > 0)) throw userError('Enter the total area of the warehouse.');
  if (db.prepare('SELECT 1 FROM warehouses WHERE code = ? AND id != ?').get(w.code, id || 0)) throw userError('Another warehouse has this code.');
}
router.post('/new', (req, res) => {
  if (!canMaster(req)) throw userError('Your role cannot add warehouses.', 403);
  const w = readW(req.body); checkW(w);
  const id = db.prepare('INSERT INTO warehouses(code, name, branch_id, address, total_area, area_unit) VALUES (?,?,?,?,?,?)').run(w.code, w.name, w.branch_id, w.address, w.total_area, w.area_unit).lastInsertRowid;
  wh.syncWarehouseCentres();
  h.audit(req, 'CREATE', 'warehouses', id, w); req.flash('success', `Warehouse ${w.name} added. Now enter the space each client occupies.`);
  res.redirect('/warehouse/' + id);
});

// ---------- Dividing one entry: now part of cost centres ----------
router.get('/allocate/:source/:id', (req, res) => res.redirect(`/costcentre/tag/${req.params.source}/${req.params.id}${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`));
router.post('/allocate/:source/:id', (req, res) => {
  const b = req.body; const c = wh.centreOfWarehouse(Number(b.warehouse_id));
  const lines = Object.keys(b).filter((k) => /^pct_(\d+|vacant)$/.test(k) && String(b[k]).trim() !== '').map((k) => ({ customer_id: k === 'pct_vacant' ? null : Number(k.slice(4)), pct: h.num(b[k]) }));
  wh.saveAllocation({ source: req.params.source, id: Number(req.params.id), costCentreId: c && c.id, basis: b.basis, includeVacant: b.include_vacant === '1', lines, userId: req.session.user.id });
  req.flash('success', 'Warehouse cost divided among clients.'); res.redirect(`/costcentre/tag/${req.params.source}/${req.params.id}`);
});

// ---------- Report ----------
router.get('/report', async (req, res, next) => {
  try {
    const q = req.query; const from = isD(q.from) ? q.from : fyStart(); const to = isD(q.to) ? q.to : h.today();
    const warehouseId = Number(q.warehouse) || null; const customerId = Number(q.customer) || null;
    const all = wh.allocatedRows({ from, to, warehouseId, customerId }).filter((r) => r.warehouse_id);
    const rows = all.filter((r) => r.nature === 'EXPENSE');
    const heads = [...new Set(rows.map((r) => r.head))].sort();
    const byClient = new Map();
    rows.forEach((r) => { const k = r.customer_id || 0; if (!byClient.has(k)) byClient.set(k, { customer_id: r.customer_id, client: r.client, total: 0, heads: {} }); const c = byClient.get(k); c.total = h.r2(c.total + r.amount); c.heads[r.head] = h.r2((c.heads[r.head] || 0) + r.amount); });
    const clients = [...byClient.values()].sort((x, y) => y.total - x.total);

    const total = h.r2(rows.reduce((a, r) => a + r.amount, 0));
    const whBranches = db.prepare(`SELECT DISTINCT branch_id FROM warehouses WHERE active = 1 AND branch_id IS NOT NULL ${warehouseId ? 'AND id = ' + warehouseId : ''}`).all().map((x) => x.branch_id);
    const pending = customerId ? [] : wh.unallocated({ from, to, branchIds: whBranches });
    if (q.format === 'xlsx' || q.format === 'zip') {
      const docs = att.maps(); const opts = { title: 'Warehouse cost allocation', subtitle: `${h.fmtDate(from)} to ${h.fmtDate(to)} · total ₹${h.money(total)}`, base: att.baseUrl(req),
        rows: rows.map((r) => ({ ...r, __folder: r.no })),
        docs: (r) => (r.docs.entity === 'expense' ? (docs.expense.get(r.docs.id) ? { entity: 'expense', id: r.docs.id, n: docs.expense.get(r.docs.id) } : null) : (docs.voucher.get(r.docs.id) ? { entity: 'voucher', id: r.docs.id, n: docs.voucher.get(r.docs.id) } : null)),
        columns: [{ header: 'Date', key: 'date', type: 'date', width: 11 }, { header: 'Entry', key: 'no', width: 20 }, { header: 'Warehouse', key: 'warehouse', width: 20 }, { header: 'Expense head', key: 'head', width: 22 },
          { header: 'Entry cost', key: 'cost', type: 'money', width: 13 }, { header: 'Basis', key: 'basis', width: 9 }, { header: 'Client', key: 'client', width: 28 }, { header: 'Area', key: 'area', width: 9 },
          { header: '%', key: 'pct', width: 8 }, { header: 'Client share', key: 'amount', type: 'money', width: 13 }, { header: 'Particulars', key: 'title', width: 40 }] };
      return q.format === 'zip' ? await xl.sendZip(res, `Warehouse-cost-${from}-to-${to}`, opts) : await xl.sendXlsx(res, `Warehouse-cost-${from}-to-${to}`, opts);
    }
    res.render('warehouse/report', { title: 'Warehouse cost allocation', rows, heads, clients, total, pending, from, to, q, warehouses: db.prepare('SELECT id, name FROM warehouses ORDER BY name').all(), customers: customers() });
  } catch (e) { next(e); }
});

// ---------- Agreements ----------
const att2 = require('../lib/attachments');
router.get('/agreements', (req, res) => {
  needAg(req);
  const state = ['ALERT', 'DUE', 'EXPIRED', 'ACTIVE', 'RENEWED', 'TERMINATED'].includes(req.query.state) ? req.query.state : (req.query.state === 'all' ? null : 'ALERT');
  const all = wh.agreements({});
  res.render('warehouse/agreements', { title: 'Warehouse agreements', rows: state ? wh.agreements({ state }) : all, state: state || 'all', KIND: wh.AGREEMENT_KIND,
    counts: { ALERT: all.filter((a) => ['DUE', 'EXPIRED'].includes(a.state)).length, ACTIVE: all.filter((a) => a.state === 'ACTIVE').length, all: all.length } });
});
function readA(b) {
  const n = (v) => (String(v ?? '').trim() === '' ? null : h.num(v));
  return { kind: wh.AGREEMENT_KIND[b.kind] ? b.kind : 'LEASE', party_name: String(b.party_name || '').trim(), vendor_id: Number(b.vendor_id) || null, customer_id: Number(b.customer_id) || null,
    agreement_no: String(b.agreement_no || '').trim() || null, start_date: b.start_date, end_date: b.end_date, monthly_rent: h.r2(h.num(b.monthly_rent)), escalation_pct: n(b.escalation_pct),
    escalation_every_months: n(b.escalation_every_months), security_deposit: h.r2(h.num(b.security_deposit)), lock_in_months: n(b.lock_in_months), notice_days: n(b.notice_days),
    alert_days: Math.max(1, Math.round(h.num(b.alert_days) || 60)), area: n(b.area), remarks: String(b.remarks || '').trim() || null };
}
function checkA(a) {
  if (a.vendor_id && !a.party_name) a.party_name = (db.prepare('SELECT name FROM vendors WHERE id = ?').get(a.vendor_id) || {}).name || '';
  if (a.customer_id && !a.party_name) a.party_name = (db.prepare('SELECT name FROM customers WHERE id = ?').get(a.customer_id) || {}).name || '';
  if (!a.party_name) throw userError('Enter the other party (landlord, client or contractor).');
  if (!isD(a.start_date) || !isD(a.end_date)) throw userError('Enter the start and expiry dates.');
  if (a.end_date <= a.start_date) throw userError('Expiry must be after the start date.');
  if (a.monthly_rent < 0 || a.security_deposit < 0) throw userError('Amounts cannot be negative.');
}
const vendorsList = () => db.prepare('SELECT id, name FROM vendors WHERE active = 1 ORDER BY name').all();
function agreementForm(res, w, a, error) {
  res.status(error ? 400 : 200).render('warehouse/agreement-form', { title: a.id ? 'Agreement' : 'New agreement', w, a, error, KIND: wh.AGREEMENT_KIND, vendors: vendorsList(), customers: customers(),
    docs: a.id ? att2.list('agreement', a.id) : [], state: a.id ? wh.agreementState(a) : null, renewedFrom: a.renewed_from ? db.prepare('SELECT * FROM warehouse_agreements WHERE id = ?').get(a.renewed_from) : null,
    renewedBy: a.id ? db.prepare('SELECT * FROM warehouse_agreements WHERE renewed_from = ?').get(a.id) : null, canMaster: true });
}
router.get('/agreement/:aid', (req, res) => {
  needAg(req);
  const a = db.prepare('SELECT * FROM warehouse_agreements WHERE id = ?').get(req.params.aid); if (!a) throw userError('Agreement not found', 404);
  h.audit(req, 'VIEW', 'warehouse_agreements', a.id, { party: a.party_name });
  agreementForm(res, db.prepare('SELECT * FROM warehouses WHERE id = ?').get(a.warehouse_id), a, null);
});
router.post('/agreement/:aid', (req, res) => {
  needAg(req);
  const ex = db.prepare('SELECT * FROM warehouse_agreements WHERE id = ?').get(req.params.aid); if (!ex) throw userError('Agreement not found', 404);
  const a = readA(req.body);
  try { checkA(a); } catch (e) { if (!e.userMessage) throw e; return agreementForm(res, db.prepare('SELECT * FROM warehouses WHERE id = ?').get(ex.warehouse_id), { ...ex, ...a }, e.userMessage); }
  const cols = Object.keys(a);
  db.prepare(`UPDATE warehouse_agreements SET ${cols.map((c) => c + ' = ?').join(', ')} WHERE id = ?`).run(...cols.map((c) => a[c]), ex.id);
  h.audit(req, 'UPDATE', 'warehouse_agreements', ex.id, a); req.flash('success', 'Agreement saved.'); res.redirect('/warehouse/agreement/' + ex.id);
});
router.post('/agreement/:aid/close', (req, res) => {
  needAg(req);
  const ex = db.prepare('SELECT * FROM warehouse_agreements WHERE id = ?').get(req.params.aid); if (!ex) throw userError('Agreement not found', 404);
  const why = String(req.body.reason || '').trim(); if (!why) throw userError('Give the reason for closing the agreement.');
  db.prepare(`UPDATE warehouse_agreements SET status = 'TERMINATED', closed_reason = ? WHERE id = ?`).run(why, ex.id);
  h.audit(req, 'CLOSE', 'warehouse_agreements', ex.id, { reason: why }); req.flash('success', 'Agreement closed; no more renewal alerts for it.'); res.redirect('/warehouse/' + ex.warehouse_id);
});
router.get('/:id/agreement/new', (req, res) => {
  needAg(req);
  const w = db.prepare('SELECT * FROM warehouses WHERE id = ?').get(req.params.id); if (!w) throw userError('Warehouse not found', 404);
  const old = Number(req.query.renew) ? db.prepare('SELECT * FROM warehouse_agreements WHERE id = ? AND warehouse_id = ?').get(Number(req.query.renew), w.id) : null;
  let a = { kind: 'LEASE', alert_days: 60, start_date: h.today() };
  if (old) {
    const months = Math.max(1, Math.round((Date.parse(old.end_date) - Date.parse(old.start_date)) / (30.44 * 86400000)));
    const start = h.addDays(old.end_date, 1); const end = h.addDays(new Date(Date.UTC(+start.slice(0, 4), +start.slice(5, 7) - 1 + months, +start.slice(8, 10))).toISOString().slice(0, 10), -1);
    const rent = old.escalation_pct ? h.r2(old.monthly_rent * (1 + old.escalation_pct / 100)) : old.monthly_rent;
    a = { ...old, id: null, agreement_no: null, start_date: start, end_date: end, monthly_rent: rent, status: 'ACTIVE', renewed_from: old.id, remarks: null, closed_reason: null };
  }
  agreementForm(res, w, a, null);
});
router.post('/:id/agreement/new', (req, res, next) => { try { needAg(req); next(); } catch (e) { next(e); } }, att2.accept('docs'), (req, res) => {
  const w = db.prepare('SELECT * FROM warehouses WHERE id = ?').get(req.params.id); if (!w) throw userError('Warehouse not found', 404);
  const a = readA(req.body); const renew = Number(req.body.renewed_from) || null;
  try { checkA(a); } catch (e) { if (!e.userMessage) throw e; return agreementForm(res, w, { ...a, renewed_from: renew }, e.userMessage + ((req.files || []).length ? ' (Attach the documents again.)' : '')); }
  const id = db.transaction(() => {
    const cols = Object.keys(a);
    const nid = db.prepare(`INSERT INTO warehouse_agreements(warehouse_id, renewed_from, created_by, ${cols.join(',')}) VALUES (?,?,?,${cols.map(() => '?').join(',')})`).run(w.id, renew, req.session.user.id, ...cols.map((c) => a[c])).lastInsertRowid;
    if (renew) db.prepare(`UPDATE warehouse_agreements SET status = 'RENEWED' WHERE id = ? AND warehouse_id = ?`).run(renew, w.id);
    att2.save('agreement', nid, req.files, req.session.user.id);
    return nid;
  })();
  h.audit(req, renew ? 'RENEW' : 'CREATE', 'warehouse_agreements', id, a);
  req.flash('success', `${renew ? 'Agreement renewed' : 'Agreement added'}${(req.files || []).length ? ` with ${req.files.length} document(s)` : ''}.${(req.files || []).length ? '' : ' Attach the signed copy from the agreement page.'}`);
  res.redirect('/warehouse/agreement/' + id);
});

// ---------- Ledgers of a warehouse (rent, security deposit, …) ----------
router.post('/:id/ledger', (req, res) => {
  if (!canMaster(req) && !h.can(req.session.user, 'accounts')) throw userError('Your role cannot change this.', 403);
  const w = db.prepare('SELECT * FROM warehouses WHERE id = ?').get(req.params.id); if (!w) throw userError('Warehouse not found', 404);
  const role = wh.LEDGER_ROLE[req.body.role] ? req.body.role : 'OTHER';
  let accountId = Number(req.body.account_id);
  if (req.body.create) { // new ledger named after the warehouse
    const g = role === 'DEPOSIT' ? 'Deposits (Asset)' : 'Direct Expenses';
    const name = `${wh.LEDGER_ROLE[role]} — ${w.name}`;
    const ex = db.prepare('SELECT id FROM accounts WHERE name = ?').get(name);
    accountId = ex ? ex.id : db.prepare(`INSERT INTO accounts(name, group_id, kind, branch_id, opening, active) VALUES (?, (SELECT id FROM account_groups WHERE name = ?), 'GENERAL', ?, 0, 1)`).run(name, g, w.branch_id).lastInsertRowid;
  }
  const acct = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!acct) throw userError('Choose the ledger.');
  if (['CASH', 'BANK', 'CUSTOMER'].includes(acct.kind) || acct.system_key) throw userError('That ledger cannot belong to a warehouse.');
  const other = db.prepare('SELECT w.name FROM warehouse_ledgers wl JOIN warehouses w ON w.id = wl.warehouse_id WHERE wl.account_id = ? AND wl.warehouse_id != ?').get(acct.id, w.id);
  if (other) throw userError(`${acct.name} is already attached to ${other.name}.`);
  db.prepare('INSERT INTO warehouse_ledgers(warehouse_id, account_id, role, created_by) VALUES (?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET role = excluded.role').run(w.id, acct.id, role, req.session.user.id);
  h.audit(req, 'LEDGER_LINK', 'warehouses', w.id, { account: acct.name, role }); req.flash('success', `${acct.name} attached to ${w.name}.`); res.redirect('/warehouse/' + w.id + '#ledgers');
});
router.post('/:id/ledger/:lid/remove', (req, res) => {
  if (!canMaster(req) && !h.can(req.session.user, 'accounts')) throw userError('Your role cannot change this.', 403);
  db.prepare('DELETE FROM warehouse_ledgers WHERE id = ? AND warehouse_id = ?').run(req.params.lid, req.params.id);
  h.audit(req, 'LEDGER_UNLINK', 'warehouses', Number(req.params.id), { link: req.params.lid }); req.flash('success', 'Ledger detached (the ledger itself is kept).'); res.redirect('/warehouse/' + req.params.id + '#ledgers');
});

// ---------- One warehouse: details and client space ----------
router.get('/:id', (req, res) => {
  const w = db.prepare('SELECT * FROM warehouses WHERE id = ?').get(req.params.id); if (!w) throw userError('Warehouse not found', 404);
  const asOn = isD(req.query.as_on) ? req.query.as_on : h.today();
  const space = db.prepare(`SELECT s.*, c.name, c.code, u.name AS user_name FROM warehouse_space s JOIN customers c ON c.id = s.customer_id LEFT JOIN users u ON u.id = s.created_by WHERE s.warehouse_id = ? ORDER BY (s.to_date IS NULL) DESC, s.from_date DESC`).all(w.id);
  const ledgers = wh.warehouseLedgers(w.id); const canAgr = canAg(req); const ags = canAgr ? wh.agreements({ warehouseId: w.id }) : [];
  const depositAgreed = h.r2(ags.filter((x) => ['ACTIVE', 'DUE', 'EXPIRED'].includes(x.state) && ['LEASE', 'LEAVE_LICENCE'].includes(x.kind)).reduce((t, x) => t + x.security_deposit, 0));
  const depositBooks = h.r2(ledgers.filter((l) => l.role === 'DEPOSIT').reduce((t, l) => t + l.balance, 0));
  const ledgerChoices = db.prepare(`SELECT a.id, a.name, g.name AS group_name FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE a.active = 1 AND a.kind IN ('GENERAL','VENDOR') AND a.system_key IS NULL
    AND a.id NOT IN (SELECT account_id FROM warehouse_ledgers) ORDER BY g.sort, a.name`).all();
  const cc = wh.centreOfWarehouse(w.id);
  res.render('warehouse/view', { title: w.name, w, space, occ: wh.occupancy(w.id, asOn), asOn, customers: customers(), branches: branches(), canMaster: canMaster(req), today: h.today(),
    ags, canAgr, ledgers, depositAgreed, depositBooks, ledgerChoices, KIND: wh.AGREEMENT_KIND, ROLE: wh.LEDGER_ROLE, cc });
});
router.post('/:id', (req, res) => {
  if (!canMaster(req)) throw userError('Your role cannot change warehouses.', 403);
  const id = Number(req.params.id); const w = readW(req.body); checkW(w, id);
  db.prepare('UPDATE warehouses SET code = ?, name = ?, branch_id = ?, address = ?, total_area = ?, area_unit = ?, active = ? WHERE id = ?').run(w.code, w.name, w.branch_id, w.address, w.total_area, w.area_unit, w.active, id);
  wh.syncWarehouseCentres();
  h.audit(req, 'UPDATE', 'warehouses', id, w); req.flash('success', 'Warehouse saved.'); res.redirect('/warehouse/' + id);
});
router.post('/:id/space', (req, res) => {
  if (!canMaster(req)) throw userError('Your role cannot change client space.', 403);
  const w = db.prepare('SELECT * FROM warehouses WHERE id = ?').get(req.params.id); if (!w) throw userError('Warehouse not found', 404);
  const b = req.body; const cid = Number(b.customer_id); const area = h.r2(h.num(b.area)); const from = b.from_date;
  if (!db.prepare('SELECT 1 FROM customers WHERE id = ?').get(cid)) throw userError('Choose the client.');
  if (!(area > 0)) throw userError('Enter the area occupied.');
  if (!isD(from)) throw userError('Enter the date from which the client occupies this space.');
  db.transaction(() => {
    // a new area for a client already in the warehouse closes the earlier entry the day before
    const open = db.prepare('SELECT * FROM warehouse_space WHERE warehouse_id = ? AND customer_id = ? AND to_date IS NULL').get(w.id, cid);
    if (open) { if (from <= open.from_date) throw userError(`This client already has space from ${h.fmtDate(open.from_date)}. Give a later date for the change.`); db.prepare('UPDATE warehouse_space SET to_date = ? WHERE id = ?').run(h.addDays(from, -1), open.id); }
    const after = wh.occupancy(w.id, from).used - (open ? open.area : 0) + area;
    if (after > w.total_area + 0.001) throw userError(`That makes ${h.r2(after)} ${w.area_unit} occupied, more than the warehouse's ${w.total_area} ${w.area_unit}.`);
    db.prepare('INSERT INTO warehouse_space(warehouse_id, customer_id, area, from_date, remarks, created_by) VALUES (?,?,?,?,?,?)').run(w.id, cid, area, from, (b.remarks || '').trim() || null, req.session.user.id);
  })();
  h.audit(req, 'SPACE', 'warehouses', w.id, { customer_id: cid, area, from });
  req.flash('success', 'Client space saved.'); res.redirect('/warehouse/' + w.id);
});
router.post('/:id/space/:sid/end', (req, res) => {
  if (!canMaster(req)) throw userError('Your role cannot change client space.', 403);
  const s = db.prepare('SELECT * FROM warehouse_space WHERE id = ? AND warehouse_id = ?').get(req.params.sid, req.params.id); if (!s) throw userError('Not found', 404);
  const d = req.body.to_date; if (!isD(d) || d < s.from_date) throw userError('Enter the last day the client used this space (not before the start date).');
  db.prepare('UPDATE warehouse_space SET to_date = ? WHERE id = ?').run(d, s.id); h.audit(req, 'SPACE_END', 'warehouses', s.warehouse_id, { space: s.id, to: d });
  req.flash('success', 'Space vacated from ' + h.fmtDate(h.addDays(d, 1)) + '.'); res.redirect('/warehouse/' + s.warehouse_id);
});
module.exports = router;
