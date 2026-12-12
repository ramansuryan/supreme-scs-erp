// Generic master CRUD: branches, customers, vendors, vehicles, drivers
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const { userError } = require('../lib/auth');
const acc = require('../lib/accounts');

const STATES = ['Andhra Pradesh', 'Assam', 'Bihar', 'Chandigarh', 'Chhattisgarh', 'Dadra and Nagar Haveli and Daman and Diu', 'Delhi', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir', 'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Madhya Pradesh', 'Maharashtra', 'Manipur', 'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Puducherry', 'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura', 'Uttar Pradesh', 'Uttarakhand', 'West Bengal'];
const branchOpts = () => db.prepare('SELECT id AS value, name AS label FROM branches WHERE active = 1 ORDER BY name').all();
const vendorOpts = () => db.prepare('SELECT id AS value, name AS label FROM vendors WHERE active = 1 ORDER BY name').all();
const list = (arr) => arr.map((x) => ({ value: x, label: x }));

const MASTERS = {
  branches: {
    title: 'Branches', singular: 'Branch', table: 'branches', order: 'name', edit: ['masters'],
    search: ['code', 'name', 'city'],
    columns: [['code', 'Code'], ['name', 'Name'], ['type', 'Type'], ['city', 'City'], ['state', 'State'], ['gstin', 'GSTIN']],
    fields: [
      { name: 'code', label: 'Code (2–5 letters/digits, used in document numbers)', required: true, upper: true, max: 5, pattern: 'code' },
      { name: 'name', label: 'Branch name', required: true, upper: true },
      { name: 'type', label: 'Type', type: 'select', options: () => list(['HO', 'RO', 'HUB', 'BRANCH', 'AGENCY']) },
      { name: 'city', label: 'City' }, { name: 'state', label: 'State', type: 'select', options: () => list(STATES) },
      { name: 'gstin', label: 'GSTIN', upper: true, pattern: 'gstin' }, { name: 'phone', label: 'Phone' }, { name: 'pin', label: 'PIN code', pattern: 'pin' },
      { name: 'address', label: 'Address', type: 'textarea', wide: true },
      { name: 'lat', label: 'Latitude (for vehicle tracking, e.g. 28.7041)', type: 'coord' }, { name: 'lng', label: 'Longitude (e.g. 77.1025)', type: 'coord' },
    ],
  },
  customers: {
    title: 'Customers', singular: 'Customer', table: 'customers', order: 'name', edit: ['masters', 'masters_ops', 'masters_acc'],
    search: ['code', 'name', 'gstin', 'city', 'phone'], autoCode: 'C',
    columns: [['code', 'Code'], ['name', 'Name'], ['gstin', 'GSTIN'], ['city', 'City'], ['phone', 'Phone'], ['credit_days', 'Credit days', 'num'], ['rate_per_kg', 'Rate/kg', 'num']],
    fields: [
      { name: 'code', label: 'Code (blank = auto)', upper: true }, { name: 'name', label: 'Customer name', required: true, upper: true },
      { name: 'gstin', label: 'GSTIN', upper: true, pattern: 'gstin' }, { name: 'pan', label: 'PAN', upper: true },
      { name: 'contact_person', label: 'Contact person' }, { name: 'phone', label: 'Phone' }, { name: 'email', label: 'Email', type: 'email' },
      { name: 'city', label: 'City' }, { name: 'state', label: 'State', type: 'select', options: () => list(STATES) }, { name: 'pin', label: 'PIN code', pattern: 'pin' },
      { name: 'billing_branch_id', label: 'Billing branch', type: 'select', options: branchOpts },
      { name: 'credit_days', label: 'Credit days', type: 'number' }, { name: 'credit_limit', label: 'Credit limit (₹)', type: 'number' },
      { name: 'rate_per_kg', label: 'Default rate per kg (₹)', type: 'number' }, { name: 'min_freight', label: 'Minimum freight per GR (₹)', type: 'number' },
      { name: 'address', label: 'Address', type: 'textarea', wide: true },
    ],
  },
  vendors: {
    title: 'Vendors', singular: 'Vendor', table: 'vendors', order: 'name', edit: ['masters', 'masters_ops', 'masters_acc'],
    search: ['code', 'name', 'pan', 'phone', 'city'], autoCode: 'V',
    columns: [['code', 'Code'], ['name', 'Name'], ['type', 'Type'], ['pan', 'PAN'], ['deductee_type', 'Deductee'], ['phone', 'Phone'], ['city', 'City'], ['tds_rate', 'Lorry TDS %', 'num']],
    fields: [
      { name: 'code', label: 'Code (blank = auto)', upper: true }, { name: 'name', label: 'Vendor name', required: true, upper: true },
      { name: 'type', label: 'Type', type: 'select', options: () => list(['TRANSPORTER', 'BROKER', 'VEHICLE OWNER', 'OTHER']) },
      { name: 'pan', label: 'PAN', upper: true, pattern: 'pan' }, { name: 'gstin', label: 'GSTIN', upper: true, pattern: 'gstin' },
      { name: 'phone', label: 'Phone' }, { name: 'city', label: 'City' },
      { name: 'deductee_type', label: 'Deductee type (for TDS)', type: 'select', options: () => list(['INDIVIDUAL', 'HUF', 'FIRM', 'COMPANY', 'OTHERS']) },
      { name: 'transporter_decl', label: 'Transporter declaration (owns ≤10 goods carriages, gave PAN) → no TDS on lorry hire', type: 'select', options: () => [{ value: 0, label: 'No' }, { value: 1, label: 'Yes — declaration received' }] },
      { name: 'bank_name', label: 'Bank name' }, { name: 'bank_ac', label: 'Bank account no.' }, { name: 'bank_ifsc', label: 'IFSC', upper: true },
      { name: 'address', label: 'Address', type: 'textarea', wide: true },
    ],
  },
  vehicles: {
    title: 'Vehicles', singular: 'Vehicle', table: 'vehicles', order: 'number', edit: ['masters', 'masters_ops'],
    search: ['number', 'type'],
    columns: [['number', 'Vehicle no.'], ['type', 'Type'], ['capacity_kg', 'Capacity (kg)', 'num'], ['ownership', 'Ownership'], ['vendor_name', 'Owner / vendor'], ['insurance_expiry', 'Insurance expiry', 'date']],
    listSql: 'SELECT v.*, vd.name AS vendor_name FROM vehicles v LEFT JOIN vendors vd ON vd.id = v.vendor_id',
    fields: [
      { name: 'number', label: 'Vehicle number', required: true, upper: true, nospace: true },
      { name: 'type', label: 'Type (e.g. 32 FT MXL)', upper: true }, { name: 'capacity_kg', label: 'Capacity (kg)', type: 'number' },
      { name: 'ownership', label: 'Ownership', type: 'select', options: () => list(['MARKET', 'OWN', 'ATTACHED']) },
      { name: 'vendor_id', label: 'Owner / vendor', type: 'select', options: vendorOpts },
      { name: 'rc_expiry', label: 'RC expiry', type: 'date' }, { name: 'insurance_expiry', label: 'Insurance expiry', type: 'date' },
      { name: 'fitness_expiry', label: 'Fitness expiry', type: 'date' }, { name: 'permit_expiry', label: 'Permit expiry', type: 'date' },
    ],
  },
  drivers: {
    title: 'Drivers', singular: 'Driver', table: 'drivers', order: 'name', edit: ['masters', 'masters_ops'],
    search: ['name', 'phone', 'license_no'],
    columns: [['name', 'Name'], ['phone', 'Phone'], ['license_no', 'Licence no.'], ['license_expiry', 'Licence expiry', 'date']],
    fields: [
      { name: 'name', label: 'Driver name', required: true }, { name: 'phone', label: 'Phone' },
      { name: 'license_no', label: 'Licence no.', upper: true }, { name: 'license_expiry', label: 'Licence expiry', type: 'date' },
      { name: 'address', label: 'Address', type: 'textarea', wide: true },
    ],
  },
};
const VIEW_PERMS = ['masters', 'masters_ops', 'masters_acc', 'ops', 'billing', 'lhc', 'lhc_pay', 'reports'];
const PATTERNS = {
  gstin: [/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, 'GSTIN must be 15 characters, e.g. 07AAACA1234A1Z5'],
  pan: [/^[A-Z]{5}[0-9]{4}[A-Z]$/, 'PAN must be 10 characters, e.g. ABCPG1234K'],
  code: [/^[A-Z0-9]{2,5}$/, 'Branch code: 2 to 5 letters or digits, no spaces or symbols'],
  pin: [/^[1-9][0-9]{5}$/, 'PIN code must be 6 digits'],
};

function getMaster(req) {
  const m = MASTERS[req.params.master];
  if (!m) throw userError('Unknown master', 404);
  if (!VIEW_PERMS.some((p) => h.can(req.session.user, p))) throw userError('Your role does not have access to masters.', 403);
  m.key = req.params.master;
  m.canEdit = m.edit.some((p) => h.can(req.session.user, p));
  return m;
}

function readForm(m, body) {
  const out = {};
  for (const f of m.fields) {
    let v = body[f.name];
    v = typeof v === 'string' ? v.trim() : '';
    if (f.upper) v = v.toUpperCase();
    if (f.nospace) v = v.replace(/[\s-]/g, '');
    if (f.required && !v) throw userError(`${f.label} is required.`);
    if (v && f.pattern && !PATTERNS[f.pattern][0].test(v)) throw userError(PATTERNS[f.pattern][1]);
    if (f.max && v.length > f.max) throw userError(`${f.label}: max ${f.max} characters.`);
    if (f.type === 'number') v = v === '' ? 0 : h.num(v);
    if (f.type === 'coord') { v = String(v).trim() === '' ? null : Number(v); if (v !== null && !(Math.abs(v) <= 180)) throw userError(`${f.label.split(' (')[0]} must be a number like 28.7041.`); }
    else if (v === '') v = null;
    out[f.name] = v;
  }
  return out;
}

router.get('/:master', (req, res) => {
  const m = getMaster(req);
  const q = String(req.query.q || '').trim();
  const showInactive = req.query.inactive === '1';
  const base = m.listSql || `SELECT * FROM ${m.table}`;
  const alias = m.listSql ? m.table[0] + '.' : '';
  const where = [showInactive ? '1=1' : `${alias}active = 1`];
  const params = [];
  if (q) { where.push('(' + m.search.map((c) => `${alias}${c} LIKE ?`).join(' OR ') + ')'); m.search.forEach(() => params.push(`%${q}%`)); }
  const rows = db.prepare(`${base} WHERE ${where.join(' AND ')} ORDER BY ${alias}${m.order} LIMIT 1000`).all(...params);
  res.render('masters/list', { title: m.title, m, rows, q, showInactive });
});

router.get('/:master/new', (req, res) => {
  const m = getMaster(req);
  if (!m.canEdit) throw userError('You cannot add records here.', 403);
  res.render('masters/form', { title: 'New ' + m.singular, m, row: {}, error: null });
});

router.get('/:master/:id', (req, res) => {
  const m = getMaster(req);
  const row = db.prepare(`SELECT * FROM ${m.table} WHERE id = ?`).get(req.params.id);
  if (!row) throw userError('Record not found', 404);
  res.render('masters/form', { title: m.singular + ': ' + (row.name || row.number), m, row, error: null });
});

function save(req, res, id) {
  const m = getMaster(req);
  if (!m.canEdit) throw userError('You cannot edit records here.', 403);
  let data;
  try {
    data = readForm(m, req.body);
    if (m.autoCode && !data.code) {
      const last = db.prepare(`SELECT code FROM ${m.table} WHERE code LIKE ? ORDER BY length(code) DESC, code DESC LIMIT 1`).get(m.autoCode + '%');
      const n = last ? parseInt(last.code.slice(1), 10) || 0 : 0;
      data.code = m.autoCode + String(n + 1).padStart(4, '0');
    }
    if (m.table === 'vendors') {
      data.transporter_decl = Number(data.transporter_decl) ? 1 : 0;
      data.deductee_type = data.deductee_type || 'OTHERS';
      if (data.transporter_decl && !data.pan) throw userError('A transporter declaration is valid only with PAN. Enter the PAN.');
      data.tds_rate = acc.vendorLorryTds(data).rate;
    }
    const cols = Object.keys(data);
    if (id) {
      db.prepare(`UPDATE ${m.table} SET ${cols.map((c) => c + ' = ?').join(', ')} WHERE id = ?`).run(...cols.map((c) => data[c]), id);
      h.audit(req, 'UPDATE', m.table, id, data);
      const kind = { customers: 'CUSTOMER', vendors: 'VENDOR' }[m.table];
      if (kind) { try { db.prepare('UPDATE accounts SET name = ?, gstin = ? WHERE kind = ? AND ref_id = ?').run(data.name, data.gstin || null, kind, id); } catch (e) { /* keep old ledger name if it clashes */ } }
    } else {
      const r = db.prepare(`INSERT INTO ${m.table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => data[c]));
      id = r.lastInsertRowid;
      h.audit(req, 'CREATE', m.table, id, data);
      if (m.table === 'customers') acc.customerAccount(id);
      if (m.table === 'vendors') acc.vendorAccount(id);
      if (m.table === 'branches') acc.branchCash(id);
    }
  } catch (e) {
    let msg = e.userMessage || e.message;
    if (/UNIQUE/.test(e.message)) msg = 'A record with this code / number already exists.';
    if (!e.userMessage && !/UNIQUE/.test(e.message)) throw e;
    return res.status(400).render('masters/form', { title: m.singular, m, row: { ...req.body, id }, error: msg });
  }
  req.flash('success', `${m.singular} saved.`);
  res.redirect(`/masters/${m.key}`);
}
router.post('/:master/new', (req, res) => save(req, res, null));
router.post('/:master/:id', (req, res) => save(req, res, Number(req.params.id)));

router.post('/:master/:id/toggle', (req, res) => {
  const m = getMaster(req);
  if (!m.canEdit) throw userError('You cannot edit records here.', 403);
  db.prepare(`UPDATE ${m.table} SET active = 1 - active WHERE id = ?`).run(req.params.id);
  h.audit(req, 'TOGGLE_ACTIVE', m.table, Number(req.params.id));
  req.flash('success', 'Status changed.');
  res.redirect(`/masters/${m.key}`);
});

module.exports = router;
