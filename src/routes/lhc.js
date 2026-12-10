// Lorry Hire Challan (LHC / THC) and vendor advance & balance payments
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError, branchClause } = require('../lib/auth');
const acc = require('../lib/accounts');
const bankLib = require('../lib/bank');
const controls = require('../lib/controls');
const ExcelJS = require('exceljs');

router.use(requirePerm('lhc', 'lhc_pay', 'reports'));

const lSelect = `SELECT l.*, vd.name AS vendor_name, vd.pan AS vendor_pan, vd.bank_name, vd.bank_ac, vd.bank_ifsc, vd.phone AS vendor_phone,
  v.number AS vehicle_no, v.type AS vehicle_type, v.capacity_kg, d.name AS driver_name, d.phone AS driver_phone, fb.name AS from_name, tb.name AS to_name,
  m.manifest_no, m.status AS manifest_status,
  (SELECT COALESCE(SUM(g.packages), 0) FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = l.manifest_id) AS manifest_pkgs,
  u.name AS created_by_name
  FROM lhcs l JOIN vendors vd ON vd.id = l.vendor_id LEFT JOIN vehicles v ON v.id = l.vehicle_id LEFT JOIN drivers d ON d.id = l.driver_id
  LEFT JOIN branches fb ON fb.id = l.from_branch_id LEFT JOIN branches tb ON tb.id = l.to_branch_id
  LEFT JOIN manifests m ON m.id = l.manifest_id LEFT JOIN users u ON u.id = l.created_by`;
const pendingManifestSelect = `SELECT m.*, fb.name AS from_name, tb.name AS to_name,
  v.number AS vehicle_no, v.type AS mode_type, vd.name AS vendor_name, d.name AS driver_name, d.phone AS driver_phone,
  (SELECT COUNT(*) FROM manifest_items mi WHERE mi.manifest_id = m.id) AS gr_count,
  (SELECT COALESCE(SUM(g.packages), 0) FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = m.id) AS pkgs,
  (SELECT COALESCE(SUM(g.charged_weight), 0) FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = m.id) AS weight
  FROM manifests m JOIN branches fb ON fb.id = m.from_branch_id JOIN branches tb ON tb.id = m.to_branch_id
  LEFT JOIN vehicles v ON v.id = m.vehicle_id LEFT JOIN vendors vd ON vd.id = v.vendor_id LEFT JOIN drivers d ON d.id = m.driver_id`;
function load(id) {
  const l = db.prepare(`${lSelect} WHERE l.id = ?`).get(id);
  if (!l) throw userError('Lorry hire challan not found', 404);
  l.details = JSON.parse(l.details_json || '{}');
  if (l.details.pod_deposit_branch_id) {
    const branch = db.prepare('SELECT name FROM branches WHERE id = ?').get(l.details.pod_deposit_branch_id);
    l.details.pod_deposit_branch_name = branch ? branch.name : l.details.pod_deposit_branch_id;
  }
  l.payments = db.prepare(`SELECT p.*, u.name AS user_name, pb.name AS payment_branch_name FROM lhc_payments p
    LEFT JOIN users u ON u.id = p.created_by LEFT JOIN branches pb ON pb.id = p.branch_id WHERE p.lhc_id = ? ORDER BY p.id`).all(id);
  const paidByBranch = new Map();
  l.payments.filter((p) => p.pay_type === 'BALANCE' && p.branch_id).forEach((p) => {
    paidByBranch.set(p.branch_id, h.r2((paidByBranch.get(p.branch_id) || 0) + p.amount));
  });
  const branchNames = new Map(db.prepare('SELECT id, name FROM branches').all().map((b) => [b.id, b.name]));
  l.balanceAllocations = (Array.isArray(l.details.balance_payable) ? l.details.balance_payable : [])
    .filter((row) => Number(row.branch_id) > 0 && h.num(row.amount) > 0)
    .map((row) => {
      const branchId = Number(row.branch_id);
      const amount = h.r2(h.num(row.amount));
      const paid = paidByBranch.get(branchId) || 0;
      return { branch_id: branchId, branch_name: branchNames.get(branchId) || String(branchId), amount, paid, due: h.r2(amount - paid) };
    });
  l.paid = h.r2(l.advance_paid + l.balance_paid);
  l.outstanding = h.r2(l.net_payable - l.paid);
  l.balanceDue = h.r2(l.net_payable - Math.max(l.advance_amount, l.advance_paid) - l.balance_paid);
  const ps = controls.lhcPayState(l);
  l.advance_due = ps.advanceDue; l.advDone = ps.adv; l.balDone = ps.bal;
  return l;
}
function calc(d) {
  // TDS (contractors) on the whole amount credited to the lorry owner: hire + loading + other + detention − deductions
  const base = h.r2(d.hire_amount + d.loading_charges + d.other_charges + d.detention - d.deductions);
  d.tds_amount = h.r2(base * d.tds_rate / 100);
  d.net_payable = h.r2(base - d.tds_amount);
  if (d.net_payable < 0) throw userError('Net payable cannot be negative.');
  if (d.advance_amount > d.net_payable) throw userError('Advance cannot be more than the net payable.');
}
function validateBalanceAllocations(details, expected) {
  const rows = Array.isArray(details.balance_payable) ? details.balance_payable : [];
  const hasInput = rows.some((row) => row.branch_id || row.amount);
  if (!hasInput) { details.balance_payable = []; return []; }
  const normalized = rows.map((row) => ({ branch_id: Number(row.branch_id), amount: h.r2(h.num(row.amount)) }));
  if (normalized.some((row) => !row.branch_id || row.amount <= 0)) {
    throw userError('Each Balance Payable At row needs an active branch and an amount greater than zero.');
  }
  const seen = new Set();
  for (const row of normalized) {
    if (seen.has(row.branch_id)) throw userError('A branch can appear only once in Balance Payable At.');
    seen.add(row.branch_id);
    if (!db.prepare('SELECT 1 FROM branches WHERE id = ? AND active = 1').get(row.branch_id)) {
      throw userError('Choose an active branch for each balance allocation.');
    }
  }
  const total = h.r2(normalized.reduce((sum, row) => sum + row.amount, 0));
  if (Math.abs(total - expected) > 0.005) {
    throw userError(`Balance Payable At allocations must total the net balance of ₹${h.money(expected)}.`);
  }
  details.balance_payable = normalized;
  return normalized;
}
const openFpa = (lhcId) => db.prepare(`SELECT f.fpa_no FROM fpa_lines x JOIN fpas f ON f.id = x.fpa_id WHERE x.lhc_id = ? AND f.status IN ('DRAFT','APPROVED')`).get(lhcId);
function guardFpa(l) { const f = openFpa(l.id); if (f) throw userError(`This challan is in freight payment advice ${f.fpa_no}. Pay or change it through the FPA, or cancel the FPA first.`); }
function statusOf(l) {
  if (l.cancelled) return 'CANCELLED';
  if (h.r2(l.advance_paid + l.balance_paid) >= l.net_payable - 0.005 && l.net_payable > 0) return 'PAID';
  if (l.advance_paid > 0) return 'ADVANCE_PAID';
  return 'OPEN';
}
const formLists = () => ({
  vendors: db.prepare('SELECT * FROM vendors WHERE active = 1 ORDER BY name').all().map((v) => ({ ...v, auto: acc.vendorLorryTds(v) })),
  vehicles: db.prepare(`SELECT id, number, type, ownership, capacity_kg, vendor_id, rc_expiry, insurance_expiry, fitness_expiry, permit_expiry
    FROM vehicles WHERE active = 1 ORDER BY number`).all(),
  drivers: db.prepare('SELECT id, name, phone, license_no, license_expiry FROM drivers WHERE active = 1 ORDER BY name').all(),
  allBranchList: db.prepare('SELECT id, name FROM branches WHERE active = 1 ORDER BY name').all(),
});

function readDetails(body) {
  const text = (key, max = 250) => String(body[key] || '').trim().slice(0, max);
  const rows = (key, fields) => {
    if (!body[key]) return [];
    let values;
    try { values = JSON.parse(body[key]); } catch { throw userError(`Invalid ${key.replace(/_/g, ' ')} data.`); }
    if (!Array.isArray(values) || values.length > 100) throw userError(`Invalid ${key.replace(/_/g, ' ')} data.`);
    return values.map((value) => Object.fromEntries(fields.map((field) => [field, String(value[field] || '').trim().slice(0, 250)])));
  };
  return {
    lhc_time: text('lhc_time') || new Date().toTimeString().slice(0, 5), registration_no: text('registration_no'), registration_date: text('registration_date'),
    engine_no: text('engine_no'), chassis_no: text('chassis_no'), owner_name: text('owner_name'),
    owner_address: text('owner_address', 1000), owner_pan: text('owner_pan'), owner_phone: text('owner_phone'),
    financer_name: text('financer_name'), route: text('route'), estimated_arrival_date: text('estimated_arrival_date'),
    estimated_arrival_time: text('estimated_arrival_time'), empty_vehicle_weight: text('empty_vehicle_weight'),
    weighbridge_weight: text('weighbridge_weight'), charge_weight: text('charge_weight'), rate: text('rate'),
    fitness_expiry: text('fitness_expiry'), insurance_expiry: text('insurance_expiry'),
    pod_deposit_branch_id: text('pod_deposit_branch_id'), pod_submission_date: text('pod_submission_date'),
    seal_no: text('seal_no'), gps_available: body.gps_available ? 1 : 0, dl_no: text('dl_no'),
    dl_expiry: text('dl_expiry'), driver2_id: text('driver2_id'), lhc_type: text('lhc_type'), vehicle_source: text('vehicle_source'),
    broker_vendor: text('broker_vendor'), broker_pan: text('broker_pan'), vendor_code: text('vendor_code'),
    bank_ac_no: text('bank_ac_no'), paid_to: text('paid_to'), advance_payable_at: text('advance_payable_at'),
    vehicle_type: text('vehicle_type'), tds_type: text('tds_type'), tds_applicable_on: text('tds_applicable_on'),
    cash_advance: text('cash_advance'), bank_advance: text('bank_advance'), petro_card_advance: text('petro_card_advance'),
    multi_fuel_details: text('multi_fuel_details', 1000),
    lhc_not_for_payment: body.lhc_not_for_payment ? 1 : 0,
    declaration_attached: body.declaration_attached ? 1 : 0,
    print_after_save: body.print_after_save ? 1 : 0,
    balance_payable: rows('balance_payable_json', ['branch_id', 'amount']),
    items_issued: rows('items_issued_json', ['item', 'collecting_branch', 'issued', 'serial_no', 'remarks']),
    checklist: rows('checklist_json', ['particulars', 'attached', 'document_no', 'remarks']),
  };
}

function lhcRows(req, filters = {}) {
  const bc = branchClause(req, ['l.from_branch_id', 'l.to_branch_id']);
  const where = [bc.sql]; const params = [...bc.params];
  where.push(filters.cancelled ? 'l.cancelled = 1' : 'l.cancelled = 0');
  if (filters.status && !filters.cancelled) { where.push('l.status = ?'); params.push(filters.status); }
  if (filters.from) { where.push('l.lhc_date >= ?'); params.push(filters.from); }
  if (filters.to) { where.push('l.lhc_date <= ?'); params.push(filters.to); }
  if (filters.vendor) { where.push('l.vendor_id = ?'); params.push(Number(filters.vendor)); }
  if (filters.branch && h.allBranches(req.session.user)) {
    where.push('(l.from_branch_id = ? OR l.to_branch_id = ?)'); params.push(Number(filters.branch), Number(filters.branch));
  }
  if (filters.q) {
    where.push('(l.lhc_no LIKE ? OR vd.name LIKE ? OR v.number LIKE ? OR m.manifest_no LIKE ?)');
    const like = `%${filters.q}%`; params.push(like, like, like, like);
  }
  return db.prepare(`${lSelect} WHERE ${where.join(' AND ')} ORDER BY l.id DESC LIMIT 500`).all(...params);
}

function lhcFilters(req, cancelled = false) {
  return {
    status: String(req.query.status || '').trim(), from: String(req.query.from || '').trim(),
    to: String(req.query.to || '').trim(), vendor: String(req.query.vendor || '').trim(),
    branch: String(req.query.branch || '').trim(), q: String(req.query.q || '').trim(), cancelled,
  };
}

function renderLhcList(req, res, cancelled = false) {
  const filters = lhcFilters(req, cancelled);
  res.render('lhc/list', {
    title: cancelled ? 'Cancelled List' : 'Search LHC', rows: lhcRows(req, filters), ...filters,
    vendors: db.prepare('SELECT id, name FROM vendors WHERE active = 1 ORDER BY name').all(),
    branchList: h.allBranches(req.session.user) ? db.prepare('SELECT id, name FROM branches WHERE active = 1 ORDER BY name').all() : [],
  });
}

function availableManifests() {
  return db.prepare(`SELECT m.id, m.manifest_no, m.manifest_date, m.from_branch_id, m.to_branch_id,
      fb.name AS from_name, tb.name AS to_name, v.number AS vehicle_no
    FROM manifests m JOIN branches fb ON fb.id = m.from_branch_id JOIN branches tb ON tb.id = m.to_branch_id
    LEFT JOIN vehicles v ON v.id = m.vehicle_id
    WHERE m.status = 'DISPATCHED' AND m.cancelled = 0 AND NOT EXISTS (SELECT 1 FROM lhcs x WHERE x.manifest_id = m.id AND x.cancelled = 0)
    ORDER BY m.id DESC`).all();
}

function pendingManifestData(req) {
  const bc = branchClause(req, ['m.from_branch_id', 'm.to_branch_id']);
  const from = String(req.query.from || '2019-06-25').trim();
  const to = String(req.query.to || h.today()).trim();
  const mode = String(req.query.mode || '').trim(); const q = String(req.query.q || '').trim();
  const vendor = String(req.query.vendor || '').trim(); const vehicle = String(req.query.vehicle || '').trim();
  const branch = String(req.query.branch || '').trim();
  const types = [].concat(req.query.type || []).map((t) => String(t));
  const where = [bc.sql, "m.status = 'DISPATCHED'", 'm.cancelled = 0',
    'NOT EXISTS (SELECT 1 FROM lhcs l WHERE l.manifest_id = m.id AND l.cancelled = 0)'];
  const params = [...bc.params];
  if (from) { where.push('m.manifest_date >= ?'); params.push(from); }
  if (to) { where.push('m.manifest_date <= ?'); params.push(to); }
  if (mode) { where.push('v.type = ?'); params.push(mode); }
  if (vendor) { where.push('v.vendor_id = ?'); params.push(Number(vendor)); }
  if (vehicle) { where.push('v.number LIKE ?'); params.push(`%${vehicle}%`); }
  if (branch && h.allBranches(req.session.user)) { where.push('(m.from_branch_id = ? OR m.to_branch_id = ?)'); params.push(Number(branch), Number(branch)); }
  if (q) {
    where.push('(m.manifest_no LIKE ? OR v.number LIKE ? OR d.name LIKE ? OR tb.name LIKE ?)');
    const like = `%${q}%`; params.push(like, like, like, like);
  }
  const allRows = db.prepare(`${pendingManifestSelect} WHERE ${where.join(' AND ')} ORDER BY m.manifest_date DESC, m.id DESC`).all(...params);
  const rows = allRows.filter((m) => {
    const details = JSON.parse(m.metadata_json || '{}');
    return !types.length || types.includes(details.manifest_type || 'LOCAL');
  });
  return { rows, from, to, mode, q, types, vendor, vehicle, branch };
}

router.get('/', (req, res) => {
  renderLhcList(req, res, String(req.query.status || '').toUpperCase() === 'CANCELLED');
});

router.get('/export', async (req, res) => {
  const cancelled = String(req.query.status || '').toUpperCase() === 'CANCELLED';
  const rows = lhcRows(req, lhcFilters(req, cancelled));
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(cancelled ? 'Cancelled LHC' : 'LHC Register');
  sheet.columns = [
    { header: 'LHC #', key: 'lhc_no', width: 20 }, { header: 'Date', key: 'lhc_date', width: 14 },
    { header: 'Branch', key: 'from_name', width: 24 }, { header: 'Vendor', key: 'vendor_name', width: 28 },
    { header: 'Vehicle #', key: 'vehicle_no', width: 18 }, { header: 'Manifest #', key: 'manifest_no', width: 20 },
    { header: 'Mode Type', key: 'vehicle_type', width: 18 }, { header: 'Pkgs', key: 'manifest_pkgs', width: 12 },
    { header: 'Hire Amount', key: 'hire_amount', width: 16 }, { header: 'Net Payable', key: 'net_payable', width: 16 },
    { header: 'Status', key: 'status', width: 18 },
  ];
  rows.forEach((row) => sheet.addRow(row));
  sheet.getRow(1).font = { bold: true };
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${cancelled ? 'cancelled-lhc' : 'lhc-register'}-${h.today()}.xlsx"`);
  res.send(Buffer.from(await workbook.xlsx.writeBuffer()));
});

router.get('/pending/export', async (req, res) => {
  const { rows } = pendingManifestData(req);
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Pending Manifest');
  sheet.columns = [
    { header: 'Manifest #', key: 'manifest_no', width: 20 }, { header: 'Date', key: 'manifest_date', width: 14 },
    { header: 'Manifest Type', key: 'metadata_json', width: 22 }, { header: 'Mode Type', key: 'mode_type', width: 18 },
    { header: 'From', key: 'from_name', width: 24 }, { header: 'To', key: 'to_name', width: 24 },
    { header: 'Vehicle #', key: 'vehicle_no', width: 18 }, { header: 'Vendor', key: 'vendor_name', width: 28 },
    { header: 'Driver', key: 'driver_name', width: 24 }, { header: 'GRs', key: 'gr_count', width: 10 },
    { header: 'Packages', key: 'pkgs', width: 12 }, { header: 'Weight', key: 'weight', width: 14 },
  ];
  rows.forEach((row) => {
    const data = { ...row, metadata_json: JSON.parse(row.metadata_json || '{}').manifest_type || '' };
    sheet.addRow(data);
  });
  sheet.getRow(1).font = { bold: true };
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="pending-manifests-${h.today()}.xlsx"`);
  res.send(Buffer.from(await workbook.xlsx.writeBuffer()));
});

router.get('/pending', (req, res) => {
  const filters = pendingManifestData(req);
  res.render('lhc/pending', {
    title: 'Pending Manifest', ...filters,
    manifestTypes: ['PICKUP', 'LOCAL', 'LONG ROUTE', 'CROSSING', 'DELIVERY TRIP SHEET'],
    modes: db.prepare(`SELECT DISTINCT type FROM vehicles WHERE active = 1 AND type IS NOT NULL AND type != '' ORDER BY type`).all().map((x) => x.type),
    vendors: db.prepare('SELECT id, name FROM vendors WHERE active = 1 ORDER BY name').all(),
    branchList: h.allBranches(req.session.user) ? db.prepare('SELECT id, name FROM branches WHERE active = 1 ORDER BY name').all() : [],
  });
});

router.get('/payments', requirePerm('lhc_pay', 'reports'), (req, res) => {
  const bc = branchClause(req, ['l.from_branch_id', 'l.to_branch_id']);
  const NOPAY = (t) => `NOT EXISTS (SELECT 1 FROM lhc_payments p WHERE p.lhc_id = l.id AND p.pay_type = '${t}')`;
  const advance = db.prepare(`${lSelect} WHERE ${bc.sql} AND l.cancelled = 0 AND COALESCE(json_extract(l.details_json, '$.lhc_not_for_payment'), 0) = 0
    AND l.advance_amount > 0.005 AND l.advance_paid < 0.005 AND l.balance_paid < 0.005 AND ${NOPAY('ADVANCE')} AND ${NOPAY('BALANCE')} ORDER BY l.lhc_date`).all(...bc.params);
  const balanceCandidates = db.prepare(`${lSelect} WHERE ${bc.sql} AND l.cancelled = 0 AND COALESCE(json_extract(l.details_json, '$.lhc_not_for_payment'), 0) = 0
    AND l.advance_paid + l.balance_paid < l.net_payable - 0.005
    AND (l.advance_amount < 0.005 OR l.advance_paid > 0.005) ORDER BY l.lhc_date`).all(...bc.params);
  const balance = [];
  for (const l of balanceCandidates) {
    const details = JSON.parse(l.details_json || '{}');
    const allocations = (Array.isArray(details.balance_payable) ? details.balance_payable : [])
      .filter((row) => Number(row.branch_id) > 0 && h.num(row.amount) > 0);
    if (allocations.length) {
      for (const row of allocations) {
        const branchId = Number(row.branch_id);
        const paid = db.prepare(`SELECT COALESCE(SUM(amount), 0) AS amount FROM lhc_payments
          WHERE lhc_id = ? AND pay_type = 'BALANCE' AND branch_id = ?`).get(l.id, branchId).amount;
        const due = h.r2(h.num(row.amount) - paid);
        if (due > 0.005) {
          const branch = db.prepare('SELECT name FROM branches WHERE id = ?').get(branchId);
          balance.push({ ...l, payment_branch_id: branchId, payment_branch_name: branch ? branch.name : '', payment_due: due });
        }
      }
    } else if (l.balance_paid < 0.005 && db.prepare("SELECT 1 FROM lhc_payments WHERE lhc_id = ? AND pay_type = 'BALANCE'").get(l.id) === undefined) {
      balance.push({ ...l, payment_branch_id: null, payment_branch_name: l.from_name, payment_due: h.r2(l.net_payable - l.advance_paid - l.balance_paid) });
    }
  }
  res.render('lhc/payments', { title: 'Pending lorry hire payments', advance, balance });
});

router.get('/new', requirePerm('lhc'), (req, res) => {
  const l = { lhc_date: h.today(), lhc_time: new Date().toTimeString().slice(0, 5), from_branch_id: req.session.branchId, tds_rate: 1, details: {} };
  let m = null;
  if (req.query.manifest_id) {
    m = db.prepare('SELECT m.*, v.vendor_id FROM manifests m LEFT JOIN vehicles v ON v.id = m.vehicle_id WHERE m.id = ? AND m.cancelled = 0').get(req.query.manifest_id);
    if (!m) throw userError('Manifest not found');
    if (db.prepare('SELECT 1 FROM lhcs WHERE manifest_id = ? AND cancelled = 0').get(m.id)) throw userError('This manifest already has a lorry hire challan.');
    Object.assign(l, { manifest_id: m.id, vehicle_id: m.vehicle_id, driver_id: m.driver_id, from_branch_id: m.from_branch_id, to_branch_id: m.to_branch_id, vendor_id: m.vendor_id });
    const vehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(m.vehicle_id);
    const driver = db.prepare('SELECT * FROM drivers WHERE id = ?').get(m.driver_id);
    if (vehicle) Object.assign(l.details, { registration_no: vehicle.number, registration_date: '', engine_no: '', chassis_no: '', estimated_arrival_date: '', dl_no: driver ? driver.license_no : '', dl_expiry: driver ? driver.license_expiry : '' });
    if (m.vendor_id) l.tds_rate = acc.vendorLorryTds(db.prepare('SELECT * FROM vendors WHERE id = ?').get(m.vendor_id)).rate;
  }
  res.render('lhc/form', { title: 'New lorry hire challan', l, m, availableManifests: availableManifests(), error: null, ...formLists() });
});

router.post('/new', requirePerm('lhc'), (req, res) => {
  const b = req.body;
  const d = {
    lhc_date: b.lhc_date || h.today(), manifest_id: Number(b.manifest_id) || null, vendor_id: Number(b.vendor_id) || null,
    vehicle_id: Number(b.vehicle_id) || null, driver_id: Number(b.driver_id) || null,
    from_branch_id: Number(b.from_branch_id) || null, to_branch_id: Number(b.to_branch_id) || null,
    hire_amount: h.num(b.hire_amount), loading_charges: h.num(b.loading_charges), other_charges: h.num(b.other_charges),
    detention: h.num(b.detention), deductions: h.num(b.deductions), tds_rate: h.num(b.tds_rate), advance_amount: h.num(b.advance_amount),
    remarks: (b.remarks || '').trim() || null, details_json: null,
  };
  let id;
  try {
    const details = readDetails(b);
    if (!details.vehicle_type && d.vehicle_id) {
      const selectedVehicle = db.prepare('SELECT ownership FROM vehicles WHERE id = ?').get(d.vehicle_id);
      details.vehicle_type = selectedVehicle ? selectedVehicle.ownership : '';
    }
    if (d.manifest_id) {
      const linkedManifest = db.prepare('SELECT * FROM manifests WHERE id = ? AND cancelled = 0 AND status = ?').get(d.manifest_id, 'DISPATCHED');
      if (!linkedManifest) throw userError('Choose an active, dispatched manifest.');
      if (linkedManifest.from_branch_id !== d.from_branch_id || linkedManifest.to_branch_id !== d.to_branch_id) {
        throw userError('The LHC branches must match the linked manifest.');
      }
      const manifestDetails = JSON.parse(linkedManifest.metadata_json || '{}');
      details.manifest_type = manifestDetails.manifest_type || '';
    }
    d.details_json = JSON.stringify(details);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d.lhc_date) || !/^\d{2}:\d{2}$/.test(details.lhc_time)) throw userError('Enter a valid LHC date and time.');
    if (!db.prepare('SELECT 1 FROM branches WHERE id = ? AND active = 1').get(d.from_branch_id)) throw userError('Choose an active branch.');
    if (!db.prepare('SELECT 1 FROM branches WHERE id = ? AND active = 1').get(d.to_branch_id)) throw userError('Choose an active destination branch.');
    if (!d.vendor_id) throw userError('Choose the vendor (lorry owner / transporter).');
    if (!db.prepare('SELECT 1 FROM vehicles WHERE id = ? AND active = 1').get(d.vehicle_id)) throw userError('Choose an active vehicle.');
    if (!db.prepare('SELECT 1 FROM drivers WHERE id = ? AND active = 1').get(d.driver_id)) throw userError('Choose Driver 1.');
    if (d.hire_amount <= 0) throw userError('Enter the lorry hire amount.');
    if (['hire_amount', 'loading_charges', 'other_charges', 'detention', 'deductions', 'advance_amount', 'tds_rate'].some((k) => d[k] < 0)) throw userError('Amounts cannot be negative.');
    if (d.manifest_id && db.prepare('SELECT 1 FROM lhcs WHERE manifest_id = ? AND cancelled = 0').get(d.manifest_id)) throw userError('This manifest already has a lorry hire challan.');
    calc(d);
    validateBalanceAllocations(details, h.r2(d.net_payable - d.advance_amount));
    d.details_json = JSON.stringify(details);
    const vend = db.prepare('SELECT * FROM vendors WHERE id = ?').get(d.vendor_id);
    const auto = acc.vendorLorryTds(vend);
    d.tds_section = auto.section;
    d.tds_reason = d.tds_rate === 0 ? (vend.transporter_decl && vend.pan ? 'TRANSPORTER' : 'BELOW_THRESHOLD') : (!vend.pan ? 'NO_PAN' : (d.tds_rate < auto.rate ? 'LOWER_RATE' : null));
    id = db.transaction(() => {
      const lhc_no = h.nextDocNo('LHC', d.from_branch_id || req.session.branchId, d.lhc_date);
      const cols = Object.keys(d);
      const r = db.prepare(`INSERT INTO lhcs(lhc_no, created_by, ${cols.join(',')}) VALUES (?, ?, ${cols.map(() => '?').join(',')})`)
        .run(lhc_no, req.session.user.id, ...cols.map((c) => d[c]));
      h.audit(req, 'CREATE', 'lhcs', r.lastInsertRowid, { lhc_no });
      acc.postLHC(r.lastInsertRowid);
      return r.lastInsertRowid;
    })();
  } catch (e) {
    if (!e.userMessage) throw e;
    const m = d.manifest_id ? db.prepare('SELECT * FROM manifests WHERE id = ?').get(d.manifest_id) : null;
    return res.status(400).render('lhc/form', {
      title: 'New lorry hire challan', l: { ...d, details: JSON.parse(d.details_json || '{}') }, m,
      availableManifests: availableManifests(), error: e.userMessage, ...formLists(),
    });
  }
  req.flash('success', 'Lorry hire challan created.');
  res.redirect(JSON.parse(d.details_json).print_after_save ? `/lhc/${id}/print` : '/lhc/' + id);
});

router.get('/:id', (req, res) => {
  const l = load(req.params.id); const whL = require('../lib/warehouse'); const v = whL.lhcVoucher(l.id);
  l.cc = v ? { link: `/costcentre/tag/VOUCHER/${v.id}?back=/lhc/${l.id}`, a: whL.getAllocation('VOUCHER', v.id), sug: whL.lhcSuggestion(l.id), names: new Map(whL.centres().map((c) => [c.id, c.name])) } : null;
  res.render('lhc/view', { title: 'LHC', fpa: openFpa(l.id), l, today: h.today(), cashBank: acc.cashBankAccounts(),
    defCash: acc.branchCash(req.session.branchId), allBranchList: db.prepare('SELECT id, name FROM branches WHERE active = 1 ORDER BY name').all() });
});
router.get('/:id/print', (req, res) => res.render('lhc/print', { title: 'LHC', l: load(req.params.id) }));

// Adjust detention / deductions before the balance is paid
router.post('/:id/adjust', requirePerm('lhc_adjust'), (req, res) => {
  const l = load(req.params.id);
  if (l.cancelled || l.balance_paid > 0) throw userError('Charges cannot be changed after balance payment has started.');
  guardFpa(l);
  const d = { ...l, detention: h.num(req.body.detention), deductions: h.num(req.body.deductions), other_charges: h.num(req.body.other_charges) };
  if (d.detention < 0 || d.deductions < 0 || d.other_charges < 0) throw userError('Amounts cannot be negative.');
  const details = { ...l.details };
  if (Object.prototype.hasOwnProperty.call(req.body, 'balance_branch_id')) {
    const branchIds = [].concat(req.body.balance_branch_id || []);
    const amounts = [].concat(req.body.balance_branch_amount || []);
    details.balance_payable = branchIds.map((branch_id, i) => ({ branch_id, amount: amounts[i] || '' }));
  }
  calc(d);
  if (d.net_payable < l.advance_paid) throw userError('Net payable would fall below the advance already paid.');
  validateBalanceAllocations(details, h.r2(d.net_payable - d.advance_amount));
  db.prepare('UPDATE lhcs SET detention = ?, deductions = ?, other_charges = ?, tds_amount = ?, net_payable = ?, details_json = ? WHERE id = ?')
    .run(d.detention, d.deductions, d.other_charges, d.tds_amount, d.net_payable, JSON.stringify(details), l.id);
  const fresh = load(l.id);
  db.prepare('UPDATE lhcs SET status = ? WHERE id = ?').run(statusOf(fresh), l.id);
  h.audit(req, 'ADJUST', 'lhcs', l.id, { detention: d.detention, deductions: d.deductions, other: d.other_charges });
  acc.postLHC(l.id);
  req.flash('success', 'Charges updated.');
  res.redirect('/lhc/' + l.id);
});

router.post('/:id/pay', requirePerm('lhc_pay'), (req, res) => {
  const l = load(req.params.id);
  if (l.cancelled) throw userError('This challan is cancelled.');
  if (l.details.lhc_not_for_payment) throw userError('This challan is marked LHC Not For Payment.');
  guardFpa(l);
  const type = req.body.pay_type === 'BALANCE' ? 'BALANCE' : 'ADVANCE';
  const amount = h.r2(h.num(req.body.amount));
  const date = req.body.pay_date || h.today();
  let paymentBranchId = req.session.branchId;
  if (amount <= 0) throw userError('Enter an amount.');
  if (!req.body.mode) throw userError('Choose the payment mode.');
  if (req.body.mode !== 'CASH' && (req.body.ref_no || '').trim()) bankLib.assertUtrFree(req.body.ref_no);
  if (type === 'ADVANCE') {
    if (l.advDone) throw userError(`Advance on this challan is already paid (${l.advDone.voucher_no}, ${h.fmtDate(l.advDone.pay_date)}, ₹${h.money(l.advDone.amount)}). Only one advance is allowed per challan — pay the rest as the balance.`);
    if (l.balDone) throw userError('The balance of this challan is already paid; no advance can be paid now.');
    if (!(l.advance_amount > 0)) throw userError('No advance was agreed on this challan. Pay the balance instead.');
    if (amount > l.advance_due + 0.005) throw userError(`Advance agreed is ₹${h.money(l.advance_due)}.`);
  }
  if (type === 'BALANCE') {
    if (l.advance_due > 0.005) throw userError('Pay the advance first, or record the whole amount as one balance payment after the advance.');
    if (l.manifest_id && l.manifest_status !== 'ARRIVED') throw userError('Balance can be paid only after the vehicle has arrived at destination.');
    const allocations = l.balanceAllocations;
    if (allocations.length) {
      const allocatedOutstanding = h.r2(allocations.reduce((sum, row) => sum + row.due, 0));
      if (Math.abs(allocatedOutstanding - l.balanceDue) > 0.005) {
        throw userError('Branch allocations do not match the outstanding balance. Update the allocations before paying.');
      }
      paymentBranchId = Number(req.body.balance_branch_id);
      const allocation = allocations.find((row) => row.branch_id === paymentBranchId);
      if (!allocation) throw userError('Choose a branch with a saved balance allocation.');
      if (!h.allBranches(req.session.user) && paymentBranchId !== req.session.branchId) {
        throw userError(`Switch to ${allocation.branch_name} branch to record this allocation payment.`);
      }
      if (allocation.due <= 0.005) throw userError(`${allocation.branch_name} allocation is already paid.`);
      if (Math.abs(amount - allocation.due) > 0.005) throw userError(`Pay this branch's allocated balance in full: ₹${h.money(allocation.due)}.`);
    } else {
      if (l.balDone) throw userError(`Balance on this challan is already paid (${l.balDone.voucher_no}, ${h.fmtDate(l.balDone.pay_date)}, ₹${h.money(l.balDone.amount)}). Only one balance payment is allowed per challan.`);
      if (Math.abs(amount - l.outstanding) > 0.005) throw userError(`The balance is paid once, in full: ₹${h.money(l.outstanding)}. Any shortage or claim goes in as a deduction (Adjust charges) before paying.`);
    }
  }
  db.transaction(() => {
    const voucher_no = h.nextDocNo(type === 'ADVANCE' ? 'ATH' : 'BTH', paymentBranchId, date);
    const payAcc = Number(req.body.account_id) || acc.defaultReceiptAccount(req.body.mode === 'CASH' ? 'CASH' : 'BANK', paymentBranchId);
    const payAccount = acc.cashBankAccounts().find((a) => a.id === payAcc);
    if (!payAccount) throw userError('Choose the cash or bank account the payment is made from.');
    if (type === 'BALANCE' && l.balanceAllocations.length && payAccount.branch_id && payAccount.branch_id !== paymentBranchId) {
      throw userError('Choose a cash or bank ledger belonging to the payable branch, or a shared bank ledger.');
    }
    if (type === 'ADVANCE' && db.prepare("SELECT 1 FROM lhc_payments WHERE lhc_id = ? AND pay_type = 'ADVANCE'").get(l.id)) {
      throw userError('Advance is already paid on this challan.');
    }
    if (type === 'BALANCE' && !l.balanceAllocations.length && db.prepare("SELECT 1 FROM lhc_payments WHERE lhc_id = ? AND pay_type = 'BALANCE'").get(l.id)) {
      throw userError('Balance is already paid on this challan.');
    }
    if (type === 'BALANCE' && l.balanceAllocations.length &&
      db.prepare("SELECT 1 FROM lhc_payments WHERE lhc_id = ? AND pay_type = 'BALANCE' AND branch_id = ?").get(l.id, paymentBranchId)) {
      throw userError('This branch allocation is already paid.');
    }
    const pr = db.prepare('INSERT INTO lhc_payments(voucher_no, lhc_id, pay_type, pay_date, amount, mode, ref_no, remarks, created_by, account_id, branch_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(voucher_no, l.id, type, date, amount, req.body.mode, (req.body.ref_no || '').trim() || null, (req.body.remarks || '').trim() || null, req.session.user.id, payAcc, paymentBranchId);
    acc.postLHCPayment(pr.lastInsertRowid);
    db.prepare(`UPDATE lhcs SET ${type === 'ADVANCE' ? 'advance_paid' : 'balance_paid'} = ${type === 'ADVANCE' ? 'advance_paid' : 'balance_paid'} + ? WHERE id = ?`).run(amount, l.id);
    const fresh = load(l.id);
    db.prepare('UPDATE lhcs SET status = ? WHERE id = ?').run(statusOf(fresh), l.id);
    h.audit(req, 'PAY_' + type, 'lhcs', l.id, { voucher_no, amount, branch_id: paymentBranchId });
  })();
  req.flash('success', `${type === 'ADVANCE' ? 'Advance' : 'Balance'} payment recorded.`);
  res.redirect('/lhc/' + l.id);
});

router.post('/:id/cancel', requirePerm('lhc'), (req, res) => {
  const l = load(req.params.id);
  if (l.cancelled) throw userError('Already cancelled.');
  if (l.payments.length) throw userError('This challan has payments and cannot be cancelled.');
  guardFpa(l);
  db.prepare(`UPDATE lhcs SET cancelled = 1, status = 'CANCELLED' WHERE id = ?`).run(l.id);
  h.audit(req, 'CANCEL', 'lhcs', l.id);
  acc.postLHC(l.id);
  req.flash('success', 'Challan cancelled.');
  res.redirect('/lhc/' + l.id);
});

module.exports = router;
