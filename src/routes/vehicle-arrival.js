const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError } = require('../lib/auth');
const ExcelJS = require('exceljs');

db.exec(`CREATE TABLE IF NOT EXISTS vehicle_arrivals (
  id INTEGER PRIMARY KEY,
  arrival_no TEXT NOT NULL UNIQUE,
  manifest_id INTEGER NOT NULL REFERENCES manifests(id),
  vehicle_id INTEGER REFERENCES vehicles(id),
  lhc_id INTEGER REFERENCES lhcs(id),
  branch_id INTEGER NOT NULL REFERENCES branches(id),
  arrival_for TEXT NOT NULL CHECK (arrival_for IN ('UNLOADING', 'LOADING')),
  arrival_at TEXT NOT NULL,
  arrived_at TEXT NOT NULL,
  queue_no TEXT,
  driver_name TEXT,
  new_driver TEXT,
  details_json TEXT NOT NULL DEFAULT '{}',
  departed_at TEXT,
  departure_remarks TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(manifest_id, arrival_for)
)`);
db.exec('CREATE INDEX IF NOT EXISTS ix_vehicle_arrivals_branch_time ON vehicle_arrivals(branch_id, arrived_at)');

router.use(requirePerm('ops'));

function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
function validTime(value) {
  return /^\d{2}:\d{2}$/.test(value) && Number(value.slice(0, 2)) < 24 && Number(value.slice(3, 5)) < 60;
}
function text(value, max = 250) { return String(value || '').trim().slice(0, max); }
function parseJson(value) {
  try { return JSON.parse(value || '{}'); } catch (e) { return {}; }
}
function branches() { return db.prepare('SELECT id, code, name FROM branches WHERE active = 1 ORDER BY name').all(); }
function resolveBranch(req, requested) {
  if (!h.allBranches(req.session.user)) return String(req.session.branchId);
  if (requested === 'all') return 'all';
  const id = Number(requested) || req.session.branchId;
  return db.prepare('SELECT id FROM branches WHERE id = ? AND active = 1').get(id) ? String(id) : String(req.session.branchId);
}
function arrivalFor(value) {
  const choice = String(value || 'UNLOADING').toUpperCase();
  if (!['UNLOADING', 'LOADING'].includes(choice)) throw userError('Choose Unloading or Loading.');
  return choice;
}
const manifestSelect = `SELECT m.id AS manifest_id, m.manifest_no, m.manifest_date, m.status, m.dispatched_at,
    m.from_branch_id, m.to_branch_id, m.metadata_json,
    fb.name AS from_name, fb.code AS from_code, tb.name AS to_name, tb.code AS to_code,
    v.id AS vehicle_id, v.number AS vehicle_no, v.type AS vehicle_type,
    d.name AS driver_name, d.phone AS driver_phone,
    (SELECT l.id FROM lhcs l WHERE l.manifest_id = m.id AND l.cancelled = 0 ORDER BY l.id DESC LIMIT 1) AS lhc_id,
    (SELECT l.lhc_no FROM lhcs l WHERE l.manifest_id = m.id AND l.cancelled = 0 ORDER BY l.id DESC LIMIT 1) AS lhc_no,
    (SELECT lhc_date FROM lhcs l WHERE l.manifest_id = m.id AND l.cancelled = 0 ORDER BY l.id DESC LIMIT 1) AS lhc_date
  FROM manifests m JOIN branches fb ON fb.id = m.from_branch_id JOIN branches tb ON tb.id = m.to_branch_id
  LEFT JOIN vehicles v ON v.id = m.vehicle_id LEFT JOIN drivers d ON d.id = m.driver_id`;

function pendingRows(req, filters) {
  const where = ["m.status = 'DISPATCHED'", 'm.cancelled = 0',
    'NOT EXISTS (SELECT 1 FROM vehicle_arrivals va WHERE va.manifest_id = m.id AND va.arrival_for = ?)'];
  const params = [filters.arrivalFor];
  if (filters.branch !== 'all') { where.push('m.to_branch_id = ?'); params.push(Number(filters.branch)); }
  if (filters.asOn) { where.push("substr(COALESCE(m.dispatched_at, m.manifest_date), 1, 10) <= ?"); params.push(filters.asOn); }
  if (filters.reg) { where.push('v.number LIKE ?'); params.push(`%${filters.reg}%`); }
  return db.prepare(`${manifestSelect} WHERE ${where.join(' AND ')} ORDER BY m.dispatched_at, m.id LIMIT 1000`).all(...params)
    .map((m) => {
      const meta = parseJson(m.metadata_json);
      return { ...m, manifest_type: meta.manifest_type || '', job_no: meta.trip_id || '', container_no: meta.container_no || '',
        travel_days: Math.max(0, h.daysBetween(String(m.dispatched_at || m.manifest_date).slice(0, 10), filters.asOn || h.today())) };
    });
}
function searchRows(req, filters) {
  const where = ['1=1'];
  const params = [];
  if (filters.branch !== 'all') { where.push('va.branch_id = ?'); params.push(Number(filters.branch)); }
  if (filters.from) { where.push('substr(va.arrived_at, 1, 10) >= ?'); params.push(filters.from); }
  if (filters.to) { where.push('substr(va.arrived_at, 1, 10) <= ?'); params.push(filters.to); }
  if (filters.q) {
    where.push('(va.arrival_no LIKE ? OR m.manifest_no LIKE ? OR v.number LIKE ? OR l.lhc_no LIKE ? OR b.name LIKE ?)');
    const like = `%${filters.q}%`; params.push(like, like, like, like, like);
  }
  return db.prepare(`SELECT va.*, m.manifest_no, m.manifest_date, m.metadata_json,
      v.number AS vehicle_no, l.lhc_no, b.name AS branch_name, b.code AS branch_code
    FROM vehicle_arrivals va JOIN manifests m ON m.id = va.manifest_id
    LEFT JOIN vehicles v ON v.id = va.vehicle_id LEFT JOIN lhcs l ON l.id = va.lhc_id
    JOIN branches b ON b.id = va.branch_id
    WHERE ${where.join(' AND ')} ORDER BY va.arrived_at DESC, va.id DESC LIMIT 1000`).all(...params);
}
function formFilters(req, tab) {
  const from = String(req.query.from || (tab === 'search' ? h.today() : '')).trim();
  const to = String(req.query.to || (tab === 'search' ? h.today() : '')).trim();
  const asOn = String(req.query.as_on || h.today()).trim();
  if ((from && !validDate(from)) || (to && !validDate(to)) || (asOn && !validDate(asOn))) throw userError('Enter valid dates.');
  if (from && to && from > to) throw userError('From date cannot be after To date.');
  return {
    tab, branch: resolveBranch(req, h.allBranches(req.session.user) && req.query.branch_all ? 'all' : String(req.query.branch || req.session.branchId)),
    from, to, asOn, arrivalFor: arrivalFor(req.query.arrival_for),
    reg: text(req.query.reg, 50), q: text(req.query.q, 120),
  };
}
function canAccessBranch(req, branchId) {
  return h.allBranches(req.session.user) || branchId === req.session.branchId;
}
function loadArrival(req, id) {
  const row = db.prepare(`SELECT va.*, m.manifest_no, m.manifest_date, m.metadata_json, m.from_branch_id, m.to_branch_id,
      v.number AS vehicle_no, l.lhc_no, b.name AS branch_name, b.code AS branch_code
    FROM vehicle_arrivals va JOIN manifests m ON m.id = va.manifest_id
    LEFT JOIN vehicles v ON v.id = va.vehicle_id LEFT JOIN lhcs l ON l.id = va.lhc_id
    JOIN branches b ON b.id = va.branch_id WHERE va.id = ?`).get(id);
  if (!row) throw userError('Vehicle arrival record not found.', 404);
  if (!canAccessBranch(req, row.branch_id)) throw userError('This vehicle arrival belongs to another branch.', 403);
  row.details = parseJson(row.details_json);
  return row;
}

function render(req, res, tab, manifestId = 0, arrivalId = 0) {
  const filters = formFilters(req, tab);
  const pendingFilters = { branch: String(req.session.branchId), asOn: filters.asOn, arrivalFor: filters.arrivalFor, reg: '' };
  const pending = pendingRows(req, pendingFilters);
  let selected = null;
  if (manifestId) {
    selected = db.prepare(`${manifestSelect} WHERE m.id = ? AND m.status = 'DISPATCHED' AND m.cancelled = 0`).get(manifestId);
    if (!selected || selected.to_branch_id !== req.session.branchId) throw userError('Choose a pending vehicle for the current branch.', 403);
    if (db.prepare('SELECT id FROM vehicle_arrivals WHERE manifest_id = ? AND arrival_for = ?').get(manifestId, filters.arrivalFor)) {
      throw userError(`Vehicle arrival for ${filters.arrivalFor.toLowerCase()} has already been recorded.`);
    }
    selected.metadata = parseJson(selected.metadata_json);
  }
  let details = null;
  if (arrivalId) details = loadArrival(req, arrivalId);
  const rows = tab === 'pending' ? pendingRows(req, filters) : tab === 'search' ? searchRows(req, filters) : [];
  res.render('arrival/vehicle-arrival', {
    title: 'Vehicle Arrival', tab, filters, rows, pending, selected, details,
    branches: h.allBranches(req.session.user) ? branches() : [],
    today: h.today(), now: new Date().toTimeString().slice(0, 5),
  });
}

router.get('/', (req, res) => {
  const tab = ['search', 'pending', 'entry'].includes(String(req.query.tab)) ? String(req.query.tab) : 'pending';
  render(req, res, tab, Number(req.query.manifest_id) || 0, Number(req.query.arrival_id) || 0);
});
router.get('/export', async (req, res) => {
  const tab = ['pending', 'entry'].includes(String(req.query.tab)) ? String(req.query.tab) : 'search';
  const workbook = new ExcelJS.Workbook();
  if (tab === 'entry') {
    const manifestId = Number(req.query.manifest_id);
    const m = db.prepare(`${manifestSelect} WHERE m.id = ? AND m.status = 'DISPATCHED' AND m.cancelled = 0`).get(manifestId);
    if (!m || m.to_branch_id !== req.session.branchId) throw userError('Choose a pending vehicle for the current branch.', 403);
    const meta = parseJson(m.metadata_json);
    const categoryNames = { assets: 'Assets', duty: 'Duty', seal: 'Seal Detail' };
    const sheet = workbook.addWorksheet(categoryNames[String(req.query.category)] || 'Vehicle');
    sheet.columns = [
      { header: 'Reg #', key: 'vehicle_no', width: 18 }, { header: 'Manifest #', key: 'manifest_no', width: 20 },
      { header: 'Manifest Date', key: 'manifest_date', width: 16 }, { header: 'Manifest Type', key: 'manifest_type', width: 22 },
      { header: 'LHC #', key: 'lhc_no', width: 20 }, { header: 'Despatch From', key: 'from_name', width: 24 },
      { header: 'Despatch To', key: 'to_name', width: 24 },
    ];
    sheet.addRow({ ...m, manifest_type: meta.manifest_type || '' });
    sheet.getRow(1).font = { bold: true };
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="vehicle-arrival-entry-${m.manifest_no.replace(/[^A-Za-z0-9-]/g, '-')}.xlsx"`);
    return res.send(Buffer.from(await workbook.xlsx.writeBuffer()));
  }
  const filters = formFilters(req, tab === 'entry' ? 'pending' : tab);
  const rows = tab === 'entry' || tab === 'pending' ? pendingRows(req, filters) : searchRows(req, filters);
  const sheet = workbook.addWorksheet(tab === 'search' ? 'Vehicle Arrival' : 'Pending Vehicles');
  if (tab === 'search') {
    sheet.columns = [
      { header: 'Transaction #', key: 'arrival_no', width: 22 }, { header: 'Reg #', key: 'vehicle_no', width: 18 },
      { header: 'At', key: 'arrival_at', width: 18 }, { header: 'For', key: 'arrival_for', width: 16 },
      { header: 'Branch / Border', key: 'branch_name', width: 24 }, { header: 'Arrival Date & Time', key: 'arrived_at', width: 22 },
      { header: 'Departure Date & Time', key: 'departed_at', width: 22 }, { header: 'LHC No.', key: 'lhc_no', width: 20 },
      { header: 'Manifest #', key: 'manifest_no', width: 20 }, { header: 'Queue #', key: 'queue_no', width: 14 },
    ];
  } else {
    sheet.columns = [
      { header: 'Reg #', key: 'vehicle_no', width: 18 }, { header: 'LHC #', key: 'lhc_no', width: 20 },
      { header: 'Manifest #', key: 'manifest_no', width: 20 }, { header: 'Manifest Date', key: 'manifest_date', width: 14 },
      { header: 'Manifest Type', key: 'manifest_type', width: 22 }, { header: 'Despatch From', key: 'from_name', width: 24 },
      { header: 'Despatch To', key: 'to_name', width: 24 }, { header: 'Travel Days', key: 'travel_days', width: 14 },
      { header: 'Job #', key: 'job_no', width: 18 }, { header: 'Container #', key: 'container_no', width: 18 },
    ];
  }
  if (tab === 'search') sheet.addRows(rows);
  else {
    rows.forEach((m) => {
      const meta = parseJson(m.metadata_json);
      sheet.addRow({ ...m, manifest_type: meta.manifest_type || '', job_no: meta.trip_id || '', container_no: meta.container_no || '',
        travel_days: Math.max(0, h.daysBetween(String(m.dispatched_at || m.manifest_date).slice(0, 10), filters.asOn || h.today())) });
    });
  }
  sheet.getRow(1).font = { bold: true };
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="vehicle-arrival-${tab}-${h.today()}.xlsx"`);
  res.send(Buffer.from(await workbook.xlsx.writeBuffer()));
});
router.get('/screen', (req, res) => {
  const tab = ['search', 'pending', 'entry'].includes(String(req.query.tab)) ? String(req.query.tab) : 'search';
  render(req, res, tab, Number(req.query.manifest_id) || 0, Number(req.query.arrival_id) || 0);
});
router.post('/:id/departure', (req, res) => {
  const id = Number(req.params.id);
  const record = db.prepare('SELECT id, branch_id, departed_at, arrival_no FROM vehicle_arrivals WHERE id = ?').get(id);
  if (!record) throw userError('Vehicle arrival record not found.', 404);
  if (!canAccessBranch(req, record.branch_id)) throw userError('This vehicle arrival belongs to another branch.', 403);
  if (record.departed_at) throw userError('Departure has already been recorded.');
  const date = text(req.body.departure_date, 10);
  const time = text(req.body.departure_time, 5);
  if (!validDate(date) || !validTime(time)) throw userError('Enter a valid departure date and time.');
  db.transaction(() => {
    const result = db.prepare(`UPDATE vehicle_arrivals SET departed_at = ?, departure_remarks = ?
      WHERE id = ? AND departed_at IS NULL`).run(`${date} ${time}:00`, text(req.body.departure_remarks, 300) || null, id);
    if (result.changes !== 1) throw userError('Departure has already been recorded.');
    h.audit(req, 'DEPART', 'vehicle_arrivals', id, { arrival_no: record.arrival_no, departed_at: `${date} ${time}:00` });
  })();
  req.flash('success', 'Vehicle departure recorded.');
  res.redirect('/arrival/vehicle-arrival?tab=search');
});
router.post('/:id', (req, res) => {
  const manifestId = Number(req.params.id);
  const m = db.prepare(`${manifestSelect} WHERE m.id = ? AND m.status = 'DISPATCHED' AND m.cancelled = 0`).get(manifestId);
  if (!m || m.to_branch_id !== req.session.branchId) throw userError('Choose a pending vehicle for the current branch.', 403);
  const forType = arrivalFor(req.body.arrival_for);
  const existing = db.prepare('SELECT id FROM vehicle_arrivals WHERE manifest_id = ? AND arrival_for = ?').get(manifestId, forType);
  if (existing) throw userError(`Vehicle arrival for ${forType.toLowerCase()} has already been recorded.`);
  const branchId = Number(req.body.branch_id);
  if (branchId !== req.session.branchId || branchId !== m.to_branch_id) throw userError('Select the current destination branch.');
  const arrivalAt = text(req.body.arrival_at, 30);
  if (!['BRANCH / HUB', 'BORDER'].includes(arrivalAt)) throw userError('Select a valid arrival location.');
  const arrivalDate = text(req.body.arrival_date, 10);
  const arrivalTime = text(req.body.arrival_time, 5);
  if (!validDate(arrivalDate) || !validTime(arrivalTime)) throw userError('Enter a valid arrival date and time.');
  const queueNo = text(req.body.queue_no, 50);
  const newDriver = text(req.body.new_driver, 120);
  const readRows = (prefix) => {
    const fields = ['item', 'serial', 'issue', 'received', 'remarks'];
    const values = fields.map((field) => [].concat(req.body[`${prefix}_${field}`] === undefined ? [] : req.body[`${prefix}_${field}`]));
    const count = Math.max(...values.map((list) => list.length));
    if (count > 100) throw userError('Add no more than 100 detail rows per tab.');
    const result = [];
    for (let i = 0; i < count; i++) {
      const row = Object.fromEntries(fields.map((field, index) => [field, text(values[index][i], field === 'issue' || field === 'remarks' ? 300 : 120)]));
      if (Object.values(row).some(Boolean)) result.push({ ...row, received: row.received === 'YES' });
    }
    return result;
  };
  const details = { assets: readRows('asset'), duty: readRows('duty'), seal: readRows('seal') };
  const id = db.transaction(() => {
    const arrivalNo = h.nextDocNo('VA', branchId, arrivalDate);
    const inserted = db.prepare(`INSERT INTO vehicle_arrivals(arrival_no, manifest_id, vehicle_id, lhc_id, branch_id,
        arrival_for, arrival_at, arrived_at, queue_no, driver_name, new_driver, details_json, created_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(manifest_id, arrival_for) DO NOTHING RETURNING id`)
      .get(arrivalNo, manifestId, m.vehicle_id, m.lhc_id, branchId, forType, arrivalAt,
        `${arrivalDate} ${arrivalTime}:00`, queueNo || null, m.driver_name || null, newDriver || null,
        JSON.stringify(details), req.session.user.id);
    if (!inserted) throw userError(`Vehicle arrival for ${forType.toLowerCase()} has already been recorded.`);
    h.audit(req, 'CREATE', 'vehicle_arrivals', inserted.id, {
      arrival_no: arrivalNo, manifest_no: m.manifest_no, arrival_for: forType, branch_id: branchId,
    });
    return inserted.id;
  })();
  req.flash('success', `Vehicle arrival ${db.prepare('SELECT arrival_no FROM vehicle_arrivals WHERE id = ?').get(id).arrival_no} recorded. GR stock is updated separately through Inscan/Goods Arrival.`);
  res.redirect('/arrival/vehicle-arrival?tab=search');
});

module.exports = router;
