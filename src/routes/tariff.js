// Tariff / contract master
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const tariff = require('../lib/tariff');
const { requirePerm, userError } = require('../lib/auth');

router.get('/quote', requirePerm('ops', 'billing', 'tariff'), (req, res) => {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : h.today();
  res.json(tariff.quote(Number(req.query.customer_id) || 0, Number(req.query.from) || req.session.branchId, Number(req.query.to) || null, date));
});

router.use(requirePerm('tariff', 'ops', 'billing', 'masters', 'masters_ops', 'masters_acc'));
const branchList = () => db.prepare('SELECT id, code, name FROM branches WHERE active = 1 ORDER BY name').all();

router.get('/', (req, res) => {
  const cid = Number(req.query.customer_id) || null;
  const rows = db.prepare(`SELECT k.*, c.name AS customer_name, c.code AS customer_code, (SELECT COUNT(*) FROM tariff_rates t WHERE t.contract_id = k.id) lines,
      (SELECT COUNT(*) FROM grs g WHERE g.contract_id = k.id AND g.cancelled = 0) grs
    FROM contracts k JOIN customers c ON c.id = k.customer_id ${cid ? 'WHERE k.customer_id = ?' : ''} ORDER BY c.name, k.valid_from DESC`).all(...(cid ? [cid] : []));
  const t = h.today();
  rows.forEach((r) => { r.state = !r.active ? 'INACTIVE' : r.valid_from > t ? 'FUTURE' : (r.valid_to && r.valid_to < t ? 'EXPIRED' : 'ACTIVE'); });
  const noContract = db.prepare(`SELECT c.id, c.name, c.rate_per_kg FROM customers c WHERE c.active = 1 AND NOT EXISTS (SELECT 1 FROM contracts k WHERE k.customer_id = c.id AND k.active = 1 AND k.valid_from <= ? AND (k.valid_to IS NULL OR k.valid_to >= ?)) ORDER BY c.name`).all(t, t);
  res.render('tariff/list', { title: 'Tariff / contract master', rows, cid, noContract, customers: db.prepare('SELECT id, name FROM customers ORDER BY name').all() });
});

function form(res, k, lines, error) {
  res.status(error ? 400 : 200).render('tariff/form', { title: k.id ? 'Contract ' + k.contract_no : 'New contract', k, lines, error, BASIS: tariff.BASIS, branches: branchList(),
    customers: db.prepare('SELECT id, name, code FROM customers WHERE active = 1 ORDER BY name').all() });
}
router.get('/new', requirePerm('tariff'), (req, res) => {
  const from = req.query.copy ? db.prepare('SELECT * FROM contracts WHERE id = ?').get(req.query.copy) : null;
  const lines = from ? db.prepare('SELECT * FROM tariff_rates WHERE contract_id = ? ORDER BY id').all(from.id) : [];
  form(res, { customer_id: Number(req.query.customer_id) || (from && from.customer_id) || null, valid_from: h.today(), active: 1, name: from ? from.name + ' (revised)' : '' }, lines, null);
});
router.get('/:id', (req, res) => {
  const k = db.prepare('SELECT * FROM contracts WHERE id = ?').get(req.params.id);
  if (!k) throw userError('Contract not found', 404);
  form(res, k, db.prepare('SELECT * FROM tariff_rates WHERE contract_id = ? ORDER BY id').all(k.id), null);
});
function save(req, res, id) {
  const b = req.body;
  const k = { id, customer_id: Number(b.customer_id) || null, name: (b.name || '').trim() || null, valid_from: b.valid_from, valid_to: b.valid_to || null, active: b.active ? 1 : 0, remarks: (b.remarks || '').trim() || null };
  const lines = [];
  for (let i = 0; i < 60; i++) {
    if (b['rate_' + i] === undefined) continue;
    const rate = h.num(b['rate_' + i]);
    if (!rate && !b['to_' + i] && !b['from_' + i]) continue;
    lines.push({ from_branch_id: Number(b['from_' + i]) || null, to_branch_id: Number(b['to_' + i]) || null, basis: tariff.BASIS[b['basis_' + i]] ? b['basis_' + i] : 'KG', rate,
      min_freight: h.num(b['min_' + i]), docket_charges: h.num(b['dk_' + i]), vehicle_type: (b['vt_' + i] || '').trim().toUpperCase() || null, transit_days: Math.round(h.num(b['td_' + i])) || null });
  }
  try {
    if (!k.customer_id) throw userError('Choose the customer.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(k.valid_from || '')) throw userError('Enter the valid-from date.');
    if (k.valid_to && k.valid_to < k.valid_from) throw userError('Valid-to date is before valid-from.');
    if (!lines.length) throw userError('Enter at least one rate line.');
    if (lines.some((l) => l.rate <= 0)) throw userError('Every rate line needs a rate above zero.');
    const dup = new Set(); lines.forEach((l) => { const key = [l.from_branch_id, l.to_branch_id, l.basis, l.vehicle_type].join('|'); if (dup.has(key)) throw userError('The same route and basis appears twice.'); dup.add(key); });
    id = db.transaction(() => {
      if (id) db.prepare('UPDATE contracts SET customer_id=?, name=?, valid_from=?, valid_to=?, active=?, remarks=? WHERE id=?').run(k.customer_id, k.name, k.valid_from, k.valid_to, k.active, k.remarks, id);
      else id = db.prepare('INSERT INTO contracts(contract_no, customer_id, name, valid_from, valid_to, active, remarks, created_by) VALUES (?,?,?,?,?,?,?,?)')
        .run(h.nextDocNo('CTR', req.session.branchId, k.valid_from), k.customer_id, k.name, k.valid_from, k.valid_to, k.active, k.remarks, req.session.user.id).lastInsertRowid;
      db.prepare('DELETE FROM tariff_rates WHERE contract_id = ?').run(id);
      const ins = db.prepare('INSERT INTO tariff_rates(contract_id, from_branch_id, to_branch_id, basis, rate, min_freight, docket_charges, vehicle_type, transit_days) VALUES (?,?,?,?,?,?,?,?,?)');
      lines.forEach((l) => ins.run(id, l.from_branch_id, l.to_branch_id, l.basis, l.rate, l.min_freight, l.docket_charges, l.vehicle_type, l.transit_days));
      h.audit(req, k.id ? 'UPDATE' : 'CREATE', 'contracts', id, { lines: lines.length });
      return id;
    })();
  } catch (e) {
    if (!e.userMessage) throw e;
    return form(res, k, lines, e.userMessage);
  }
  req.flash('success', 'Contract saved.');
  res.redirect('/tariff/' + id);
}
router.post('/new', requirePerm('tariff'), (req, res) => save(req, res, null));
router.post('/:id', requirePerm('tariff'), (req, res) => save(req, res, Number(req.params.id)));
module.exports = router;
