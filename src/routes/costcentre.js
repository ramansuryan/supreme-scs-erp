// Cost centres: master, tagging of entries, P&L by cost centre and each centre's statement (with client break-up for warehouses)
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const cc = require('../lib/warehouse');
const att = require('../lib/attachments');
const xl = require('../lib/xlsx-export');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('accounts', 'warehouse', 'expenses', 'expense_approve', 'billing'));
const canMaster = (req) => ['accounts', 'warehouse'].some((p) => h.can(req.session.user, p));
const canReport = (req) => ['accounts', 'warehouse'].some((p) => h.can(req.session.user, p));
const isD = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
const fyStart = () => { const t = h.today(); return `${Number(t.slice(0, 4)) - (t.slice(5, 7) < '04' ? 1 : 0)}-04-01`; };
const customers = () => db.prepare('SELECT id, code, name FROM customers WHERE active = 1 ORDER BY name').all();
const need = (ok) => { if (!ok) throw userError('Your role does not have access to this page.', 403); };

router.get('/', (req, res) => {
  need(canReport(req)); cc.syncWarehouseCentres();
  const from = fyStart(); const to = h.today();
  const totals = new Map(); cc.allocatedRows({ from, to }).forEach((r) => { const t = totals.get(r.cost_centre_id) || { income: 0, cost: 0 }; if (r.nature === 'INCOME') t.income = h.r2(t.income + r.amount); else t.cost = h.r2(t.cost + r.amount); totals.set(r.cost_centre_id, t); });
  res.render('costcentre/list', { title: 'Cost centres', rows: cc.centres(), totals, CATEGORY: cc.CATEGORY, branches: db.prepare('SELECT id, name FROM branches WHERE active = 1 ORDER BY name').all(), canMaster: canMaster(req), from });
});
function readC(b) { return { code: String(b.code || '').trim().toUpperCase(), name: String(b.name || '').trim(), category: cc.CATEGORY[b.category] ? b.category : 'OTHER', parent_id: Number(b.parent_id) || null, branch_id: Number(b.branch_id) || null, active: b.active === '0' ? 0 : 1 }; }
router.post('/new', (req, res) => {
  need(canMaster(req)); const c = readC(req.body);
  if (!/^[A-Z0-9-]{2,12}$/.test(c.code)) throw userError('Code: 2–12 letters / digits.');
  if (!c.name) throw userError('Enter the cost centre name.');
  if (c.category === 'WAREHOUSE') throw userError('Warehouse cost centres are created from Warehouses (one per warehouse).');
  if (db.prepare('SELECT 1 FROM cost_centres WHERE code = ?').get(c.code)) throw userError('Another cost centre has this code.');
  const id = db.prepare('INSERT INTO cost_centres(code, name, category, parent_id, branch_id) VALUES (?,?,?,?,?)').run(c.code, c.name, c.category, c.parent_id, c.branch_id).lastInsertRowid;
  h.audit(req, 'CREATE', 'cost_centres', id, c); req.flash('success', `Cost centre ${c.name} added.`); res.redirect('/costcentre');
});
router.post('/:id/edit', (req, res) => {
  need(canMaster(req)); const ex = cc.centre(Number(req.params.id)); if (!ex) throw userError('Not found', 404);
  const c = readC(req.body);
  if (c.parent_id === ex.id) throw userError('A cost centre cannot be its own parent.');
  if (ex.warehouse_id) db.prepare('UPDATE cost_centres SET parent_id = ? WHERE id = ?').run(c.parent_id, ex.id); // name, branch and status follow the warehouse
  else {
    if (!c.name) throw userError('Enter the name.'); if (c.category === 'WAREHOUSE') c.category = 'OTHER';
    db.prepare('UPDATE cost_centres SET name = ?, category = ?, parent_id = ?, branch_id = ?, active = ? WHERE id = ?').run(c.name, c.category, c.parent_id, c.branch_id, c.active, ex.id);
  }
  h.audit(req, 'UPDATE', 'cost_centres', ex.id, c); req.flash('success', 'Cost centre saved.'); res.redirect('/costcentre');
});

// ---------- Tag one entry ----------
const srcOf = (s) => { if (!['EXPENSE', 'VOUCHER'].includes(s)) throw userError('Not found', 404); return s; };
router.get('/tag/:source/:id', (req, res) => {
  const source = srcOf(req.params.source); const id = Number(req.params.id);
  const s = cc.sourceInfo(source, id); if (!s) throw userError('Entry not found', 404);
  if (source === 'VOUCHER' && s.voucherSource === 'EXPENSE') { const v = db.prepare('SELECT source_id FROM vouchers WHERE id = ?').get(id); return res.redirect(`/costcentre/tag/EXPENSE/${v.source_id}`); }
  const cur = cc.getAllocation(source, id); const list = cc.centres().filter((c) => c.active || (cur && cur.cost_centre_id === c.id));
  const ccId = Number(req.query.cc) || Number(req.query.warehouse && (cc.centreOfWarehouse(Number(req.query.warehouse)) || {}).id) || (cur && cur.cost_centre_id)
    || (list.find((c) => c.category === 'WAREHOUSE' && c.branch_id === s.branch_id) || list.find((c) => c.branch_id === s.branch_id) || list[0] || {}).id;
  const sel = ccId ? cc.centre(ccId) : null;
  let basis = req.query.basis || (cur && cur.cost_centre_id === ccId ? cur.basis : (sel && sel.warehouse_id && s.cost > 0 && !s.income ? 'SPACE' : 'NONE'));
  if (basis === 'SPACE' && !(sel && sel.warehouse_id)) basis = 'NONE';
  if (['DOCKETS', 'MULTI'].includes(basis)) basis = 'NONE';
  const incl = req.query.vacant !== undefined ? req.query.vacant === '1' : !!(cur && cur.include_vacant);
  const preview = sel && sel.warehouse_id ? cc.spaceShares(sel.warehouse_id, s.date, incl) : { lines: [], o: null };
  const pctOf = new Map((cur && cur.basis === 'PERCENT' ? cur.lines : preview.lines).map((l) => [String(l.customer_id), l.pct]));
  res.render('costcentre/tag', { title: 'Cost centre', month: cc.isMonth(req.query.month) ? req.query.month : (cur && cur.month) || s.date.slice(0, 7), s, cur, list, ccId, sel, incl, preview, pctOf, customers: customers(), basis, BASIS: cc.BASIS, CATEGORY: cc.CATEGORY, back: req.query.back || s.link });
});
router.post('/tag/:source/:id', (req, res) => {
  const source = srcOf(req.params.source); const id = Number(req.params.id); const b = req.body;
  const lines = Object.keys(b).filter((k) => /^pct_(\d+|vacant)$/.test(k) && String(b[k]).trim() !== '').map((k) => ({ customer_id: k === 'pct_vacant' ? null : Number(k.slice(4)), pct: h.num(b[k]) }));
  if (b.extra_customer && String(b.extra_pct).trim()) lines.push({ customer_id: Number(b.extra_customer), pct: h.num(b.extra_pct) });
  if (!cc.isMonth(b.month)) throw userError('Choose the month this entry belongs to.');
  cc.saveAllocation({ source, id, costCentreId: Number(b.cost_centre_id), basis: b.basis, includeVacant: b.include_vacant === '1', lines, month: b.month, userId: req.session.user.id });
  h.audit(req, 'COST_CENTRE', source === 'EXPENSE' ? 'expenses' : 'vouchers', id, { cost_centre: b.cost_centre_id, basis: b.basis, lines });
  req.flash('success', 'Cost centre saved.'); res.redirect(`/costcentre/tag/${source}/${id}${b.back ? '?back=' + encodeURIComponent(b.back) : ''}`);
});
router.post('/tag/:source/:id/remove', (req, res) => {
  const source = srcOf(req.params.source); const id = Number(req.params.id);
  cc.removeAllocation(source, id); h.audit(req, 'COST_CENTRE_REMOVE', source === 'EXPENSE' ? 'expenses' : 'vouchers', id);
  req.flash('success', 'Cost centre removed from the entry.'); res.redirect(`/costcentre/tag/${source}/${id}`);
});

// ---------- Lorry hire → cost centres (many challans in one go) ----------
router.get('/lhc', (req, res) => {
  need(['accounts', 'warehouse', 'lhc'].some((p) => h.can(req.session.user, p)) || canReport(req));
  const q = req.query; const month = cc.isMonth(q.month) ? q.month : h.today().slice(0, 7);
  const from = isD(q.from) ? q.from : (q.bill ? '2000-01-01' : month + '-01'); const to = isD(q.to) ? q.to : (q.bill ? '2999-12-31' : h.addDays(h.addDays(month + '-28', 4).slice(0, 7) + '-01', -1));
  const w = ['l.cancelled = 0', 'l.is_opening = 0', 'l.lhc_date BETWEEN ? AND ?']; const p = [from, to];
  if (Number(q.branch)) { w.push('l.from_branch_id = ?'); p.push(Number(q.branch)); }
  if (Number(q.vendor)) { w.push('l.vendor_id = ?'); p.push(Number(q.vendor)); }
  if (Number(q.customer)) { w.push('EXISTS (SELECT 1 FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = l.manifest_id AND g.customer_id = ?)'); p.push(Number(q.customer)); }
  if (Number(q.bill)) { w.push('EXISTS (SELECT 1 FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = l.manifest_id AND g.bill_id = ?)'); p.push(Number(q.bill)); }
  const status = ['untagged', 'tagged', 'all'].includes(q.status) ? q.status : 'untagged';
  let rows = db.prepare(`SELECT l.*, v.name AS vendor_name, vh.number AS vehicle_no, fb.code AS from_code, tb.code AS to_code, (SELECT COUNT(*) FROM manifest_items mi WHERE mi.manifest_id = l.manifest_id) AS dockets
    FROM lhcs l JOIN vendors v ON v.id = l.vendor_id LEFT JOIN vehicles vh ON vh.id = l.vehicle_id LEFT JOIN branches fb ON fb.id = l.from_branch_id LEFT JOIN branches tb ON tb.id = l.to_branch_id
    WHERE ${w.join(' AND ')} ORDER BY l.lhc_date, l.id`).all(...p).map((l) => {
    const v = cc.lhcVoucher(l.id); const cur = v ? cc.getAllocation('VOUCHER', v.id) : null; const sug = cc.lhcSuggestion(l.id);
    const names = new Map(cc.centres().map((c) => [c.id, c.name])); const cust = (id) => (id ? (db.prepare('SELECT name FROM customers WHERE id = ?').get(id) || {}).name : '');
    return { ...l, voucher_id: v && v.id, cost: v ? cc.sourceInfo('VOUCHER', v.id).cost : 0, cur, sug, sugText: sug.lines.map((x) => `${names.get(x.cost_centre_id)}${x.customer_id ? ' / ' + cust(x.customer_id) : ''} ${x.pct.toFixed(2)}%`).join('; ') };
  });
  const counts = { untagged: rows.filter((r) => !r.cur).length, tagged: rows.filter((r) => r.cur).length, all: rows.length };
  if (status === 'untagged') rows = rows.filter((r) => !r.cur); if (status === 'tagged') rows = rows.filter((r) => r.cur);
  const bill = Number(q.bill) ? db.prepare('SELECT id, bill_no FROM bills WHERE id = ?').get(Number(q.bill)) : null;
  res.render('costcentre/lhc', { title: 'Lorry hire → cost centres', rows, counts, status, q, month, from, to, bill, list: cc.centres().filter((c) => c.active), CATEGORY: cc.CATEGORY,
    branches: db.prepare('SELECT id, name FROM branches WHERE active = 1 ORDER BY name').all(), vendors: db.prepare('SELECT id, name FROM vendors WHERE active = 1 ORDER BY name').all(), customers: customers() });
});
router.post('/lhc', (req, res) => {
  need(['accounts', 'warehouse', 'lhc'].some((p) => h.can(req.session.user, p)));
  const b = req.body; const ids = [].concat(b.lhc || []).map(Number).filter(Boolean);
  if (!ids.length) throw userError('Tick the lorry hire challans to map.');
  if (!cc.isMonth(b.month)) throw userError('Choose the month these challans belong to.');
  const mode = b.mode; let done = 0; const skipped = [];
  db.transaction(() => ids.forEach((lid) => {
    const l = db.prepare('SELECT lhc_no FROM lhcs WHERE id = ?').get(lid); const v = cc.lhcVoucher(lid); if (!l || !v) return;
    try {
      if (mode === 'follow') {
        const sug = cc.lhcSuggestion(lid); if (!sug.lines.length) { skipped.push(`${l.lhc_no}: ${sug.reason}`); return; }
        cc.saveAllocation({ source: 'VOUCHER', id: v.id, basis: 'DOCKETS', lines: sug.lines, month: b.month, userId: req.session.user.id });
      } else {
        const target = Number(b.cost_centre_id); if (!target) throw userError('Choose the cost centre.');
        if (b.by_client === '1') { // same cost centre, divided among the clients of the dockets by weight
          const sug = cc.lhcSuggestion(lid); const grs = db.prepare(`SELECT g.customer_id, COALESCE(NULLIF(g.charged_weight, 0), g.actual_weight, 0) w FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id JOIN lhcs x ON x.manifest_id = mi.manifest_id WHERE x.id = ? AND g.cancelled = 0`).all(lid);
          const tot = grs.reduce((a, g) => a + g.w, 0) || grs.length; const m = new Map(); grs.forEach((g) => m.set(g.customer_id, (m.get(g.customer_id) || 0) + (tot === grs.length && !grs.some((x) => x.w) ? 1 : g.w)));
          const lines = [...m].map(([cu, wt]) => ({ cost_centre_id: target, customer_id: cu, pct: Math.round(wt / tot * 1e8) / 1e6 })); void sug;
          if (!lines.length) { skipped.push(`${l.lhc_no}: no dockets`); return; }
          const d = Math.round((100 - lines.reduce((a, x) => a + x.pct, 0)) * 1e6) / 1e6; lines[0].pct = Math.round((lines[0].pct + d) * 1e6) / 1e6;
          cc.saveAllocation({ source: 'VOUCHER', id: v.id, basis: 'MULTI', lines, month: b.month, userId: req.session.user.id });
        } else cc.saveAllocation({ source: 'VOUCHER', id: v.id, costCentreId: target, basis: 'NONE', month: b.month, userId: req.session.user.id });
      }
      done++;
    } catch (e) { if (!e.userMessage) throw e; skipped.push(`${l.lhc_no}: ${e.userMessage}`); }
  }))();
  h.audit(req, 'COST_CENTRE_LHC', 'lhcs', null, { mode, month: b.month, done, skipped: skipped.length });
  req.flash(skipped.length ? 'error' : 'success', `${done} lorry hire challan${done === 1 ? '' : 's'} mapped for ${b.month}.${skipped.length ? ' Not mapped: ' + skipped.slice(0, 10).join(' | ') + (skipped.length > 10 ? ` … and ${skipped.length - 10} more` : '') : ''}`);
  res.redirect('/costcentre/lhc?' + new URLSearchParams(Object.fromEntries(['month', 'from', 'to', 'branch', 'vendor', 'customer', 'bill', 'status'].filter((k) => b['f_' + k]).map((k) => [k, b['f_' + k]]))).toString());
});

// ---------- P&L by cost centre ----------
router.get('/report', async (req, res, next) => {
  try {
    need(canReport(req));
    const q = req.query; const from = isD(q.from) ? q.from : fyStart(); const to = isD(q.to) ? q.to : h.today();
    let list = cc.centres(); if (q.category) list = list.filter((c) => c.category === q.category);
    const ids = new Set(list.map((c) => c.id));
    const by = q.by === 'date' ? 'date' : 'month';
    const rows = cc.allocatedRows({ from, to, by }).filter((r) => ids.has(r.cost_centre_id));
    const shift = by === 'month' && !q.category ? h.r2(rows.reduce((a, r) => a + (r.nature === 'INCOME' ? r.amount : -r.amount), 0) - cc.allocatedRows({ from, to, by: 'date' }).filter((r) => ids.has(r.cost_centre_id)).reduce((a, r) => a + (r.nature === 'INCOME' ? r.amount : -r.amount), 0)) : 0;
    const un = q.category ? [] : cc.untagged({ from, to });
    const heads = { INCOME: new Set(), EXPENSE: new Set() };
    const cell = new Map(); const add = (k, head, nat, amt) => { const key = `${k}|${nat}|${head}`; cell.set(key, h.r2((cell.get(key) || 0) + amt)); heads[nat].add(head); };
    rows.forEach((r) => add(r.cost_centre_id, r.head, r.nature, r.amount)); un.forEach((r) => add('U', r.head, r.nature, r.amount));
    const used = list.filter((c) => rows.some((r) => r.cost_centre_id === c.id) || c.active);
    const cols = [...used.map((c) => ({ key: c.id, name: c.name, category: c.category })), ...(q.category ? [] : [{ key: 'U', name: 'Not tagged' }])];
    const H = { INCOME: [...heads.INCOME].sort(), EXPENSE: [...heads.EXPENSE].sort() };
    const tot = (k, nat) => h.r2(H[nat].reduce((a, hd) => a + (cell.get(`${k}|${nat}|${hd}`) || 0), 0));
    cols.forEach((c) => { c.income = tot(c.key, 'INCOME'); c.cost = tot(c.key, 'EXPENSE'); c.net = h.r2(c.income - c.cost); });
    const grand = { income: h.r2(cols.reduce((a, c) => a + c.income, 0)), cost: h.r2(cols.reduce((a, c) => a + c.cost, 0)) }; grand.net = h.r2(grand.income - grand.cost);
    if (q.format === 'xlsx') {
      const out = [{ head: 'INCOME' }, ...H.INCOME.map((hd) => ({ head: '  ' + hd, ...Object.fromEntries(cols.map((c) => [String(c.key), cell.get(`${c.key}|INCOME|${hd}`) || null])), total: h.r2(cols.reduce((a, c) => a + (cell.get(`${c.key}|INCOME|${hd}`) || 0), 0)) })),
        { head: 'Total income', ...Object.fromEntries(cols.map((c) => [String(c.key), c.income])), total: grand.income }, {}, { head: 'EXPENSES' },
        ...H.EXPENSE.map((hd) => ({ head: '  ' + hd, ...Object.fromEntries(cols.map((c) => [String(c.key), cell.get(`${c.key}|EXPENSE|${hd}`) || null])), total: h.r2(cols.reduce((a, c) => a + (cell.get(`${c.key}|EXPENSE|${hd}`) || 0), 0)) })),
        { head: 'Total expenses', ...Object.fromEntries(cols.map((c) => [String(c.key), c.cost])), total: grand.cost }, {},
        { head: 'Profit / (loss)', ...Object.fromEntries(cols.map((c) => [String(c.key), c.net])), total: grand.net }];
      return await xl.sendXlsx(res, `PL-by-cost-centre-${from}-to-${to}`, { title: 'Profit & loss by cost centre', subtitle: `${h.fmtDate(from)} to ${h.fmtDate(to)} · ${by === 'month' ? 'tagged entries by the month they belong to' : 'by entry date'}`, rows: out, base: '', docs: () => null,
        columns: [{ header: 'Head', key: 'head', width: 30 }, ...cols.map((c) => ({ header: c.name, key: String(c.key), type: 'money', width: 16 })), { header: 'Total', key: 'total', type: 'money', width: 16 }] });
    }
    res.render('costcentre/report', { title: 'P&L by cost centre', by, shift, cols, H, cell, grand, from, to, q, CATEGORY: cc.CATEGORY, unCount: new Set(un.map((r) => r.id)).size, un: un.slice(0, 300) });
  } catch (e) { next(e); }
});

// ---------- One cost centre ----------
router.get('/:id', async (req, res, next) => {
  try {
    need(canReport(req));
    const c = cc.centre(Number(req.params.id)); if (!c) throw userError('Cost centre not found', 404);
    const q = req.query; const from = isD(q.from) ? q.from : fyStart(); const to = isD(q.to) ? q.to : h.today();
    const by = q.by === 'date' ? 'date' : 'month';
    const rows = cc.allocatedRows({ from, to, by, costCentreId: c.id, customerId: Number(q.customer) || null });
    const byClient = new Map();
    rows.forEach((r) => { const k = r.customer_id || 0; const x = byClient.get(k) || { customer_id: r.customer_id, client: r.client, income: 0, cost: 0 }; if (r.nature === 'INCOME') x.income = h.r2(x.income + r.amount); else x.cost = h.r2(x.cost + r.amount); byClient.set(k, x); });
    const clients = [...byClient.values()].map((x) => ({ ...x, net: h.r2(x.income - x.cost) })).sort((a, b) => (b.income + b.cost) - (a.income + a.cost));
    const byHead = new Map(); rows.forEach((r) => { const k = r.nature + '|' + r.head; byHead.set(k, { nature: r.nature, head: r.head, amount: h.r2(((byHead.get(k) || {}).amount || 0) + r.amount) }); });
    const heads = [...byHead.values()].sort((a, b) => a.nature.localeCompare(b.nature) * -1 || b.amount - a.amount);
    const income = h.r2(rows.filter((r) => r.nature === 'INCOME').reduce((a, r) => a + r.amount, 0)); const cost = h.r2(rows.filter((r) => r.nature === 'EXPENSE').reduce((a, r) => a + r.amount, 0));
    if (q.format === 'xlsx' || q.format === 'zip') {
      const m = att.maps(); const opts = { title: `Cost centre ${c.name}`, subtitle: `${h.fmtDate(from)} to ${h.fmtDate(to)} · income ₹${h.money(income)} · expenses ₹${h.money(cost)} · net ₹${h.money(income - cost)}`, base: att.baseUrl(req),
        rows: rows.map((r) => ({ ...r, inc: r.nature === 'INCOME' ? r.amount : null, exp: r.nature === 'EXPENSE' ? r.amount : null, __folder: r.no })),
        docs: (r) => { const n = r.docs.entity === 'expense' ? m.expense.get(r.docs.id) : m.voucher.get(r.docs.id); return n ? { entity: r.docs.entity, id: r.docs.id, n } : null; },
        columns: [{ header: 'Date', key: 'date', type: 'date', width: 11 }, { header: 'For month', key: 'month', width: 9 }, { header: 'Entry', key: 'no', width: 20 }, { header: 'Head', key: 'head', width: 22 }, { header: 'Client', key: 'client', width: 28 },
          { header: 'Basis', key: 'basis', width: 9 }, { header: '%', key: 'pct', width: 8 }, { header: 'Income', key: 'inc', type: 'money', width: 13 }, { header: 'Expense', key: 'exp', type: 'money', width: 13 }, { header: 'Particulars', key: 'title', width: 40 }] };
      const name = `Cost-centre-${c.code}-${from}-to-${to}`;
      return q.format === 'zip' ? await xl.sendZip(res, name, opts) : await xl.sendXlsx(res, name, opts);
    }
    res.render('costcentre/view', { title: c.name, by, c, rows, clients, heads, income, cost, from, to, q, customers: customers(), CATEGORY: cc.CATEGORY, occ: c.warehouse_id ? cc.occupancy(c.warehouse_id, to) : null });
  } catch (e) { next(e); }
});
module.exports = router;
