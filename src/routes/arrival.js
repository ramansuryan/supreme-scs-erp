const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError } = require('../lib/auth');
const att = require('../lib/attachments');
const ExcelJS = require('exceljs');

db.exec(`CREATE TABLE IF NOT EXISTS manifest_damage_claims (
  id INTEGER PRIMARY KEY,
  manifest_id INTEGER NOT NULL REFERENCES manifests(id),
  gr_id INTEGER NOT NULL REFERENCES grs(id),
  damage_packages INTEGER NOT NULL DEFAULT 0,
  claim_amount REAL NOT NULL DEFAULT 0,
  reason TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE(manifest_id, gr_id)
)`);
db.exec('CREATE INDEX IF NOT EXISTS ix_manifest_damage_claims_manifest ON manifest_damage_claims(manifest_id)');

router.use(requirePerm('ops'));
const branchRows = () => db.prepare('SELECT id, name FROM branches WHERE active = 1 ORDER BY name').all();
const manifestSelect = `SELECT m.*, fb.name AS from_name, fb.code AS from_code, tb.name AS to_name, tb.code AS to_code,
    v.number AS vehicle_no, v.type AS mode_name, v.ownership AS vehicle_ownership,
    d.name AS driver_name, d.phone AS driver_phone,
    (SELECT COUNT(*) FROM manifest_items mi WHERE mi.manifest_id = m.id) AS gr_count,
    (SELECT COALESCE(SUM(g.packages), 0) FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = m.id) AS packages,
    (SELECT COALESCE(SUM(g.charged_weight), 0) FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = m.id) AS weight,
    (SELECT COALESCE(SUM(CASE WHEN mi.received = 1 THEN MAX(g.packages - COALESCE(mi.received_packages, 0), 0) ELSE g.packages END), 0)
      FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = m.id) AS short_packages,
    (SELECT COALESCE(SUM(MAX(COALESCE(mi.received_packages, 0) - g.packages, 0)), 0)
      FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = m.id) AS excess_packages,
    (SELECT COALESCE(SUM(c.damage_packages), 0) FROM manifest_damage_claims c WHERE c.manifest_id = m.id) AS damage_packages,
    (SELECT COALESCE(SUM(mi.received_weight), 0) FROM manifest_items mi WHERE mi.manifest_id = m.id) AS received_weight,
    (SELECT GROUP_CONCAT(c.id) FROM manifest_damage_claims c WHERE c.manifest_id = m.id) AS claim_ids
  FROM manifests m JOIN branches fb ON fb.id = m.from_branch_id JOIN branches tb ON tb.id = m.to_branch_id
  LEFT JOIN vehicles v ON v.id = m.vehicle_id LEFT JOIN drivers d ON d.id = m.driver_id`;

function parseJson(value) {
  try { return JSON.parse(value || '{}'); } catch (e) { return {}; }
}
function isLongRoute(m) {
  return String(parseJson(m.metadata_json).manifest_type || '').toUpperCase() === 'LONG ROUTE';
}
function validDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
function validTime(value) { return /^\d{2}:\d{2}$/.test(value) && Number(value.slice(0, 2)) < 24 && Number(value.slice(3, 5)) < 60; }
function fieldText(body, key, max = 250) { return String(body[key] || '').trim().slice(0, max); }
function filteredBranch(req, value) {
  if (!h.allBranches(req.session.user)) return String(req.session.branchId);
  if (value === 'all') return 'all';
  const id = Number(value) || req.session.branchId;
  return db.prepare('SELECT id FROM branches WHERE id = ? AND active = 1').get(id) ? String(id) : String(req.session.branchId);
}
function moduleFilters(req, tab, defaultAllBranches = false) {
  const defaultDate = defaultAllBranches ? h.today() : '';
  const from = String(req.query.from === undefined ? defaultDate : req.query.from).trim();
  const to = String(req.query.to === undefined ? defaultDate : req.query.to).trim();
  if ((from && !validDate(from)) || (to && !validDate(to))) throw userError('Enter valid From and To dates.');
  if (from && to && from > to) throw userError('From date cannot be after To date.');
  return {
    branch: filteredBranch(req, h.allBranches(req.session.user) &&
      (req.query.branch_all || (defaultAllBranches && !req.query.branch)) ? 'all' : String(req.query.branch || req.session.branchId)),
    from, to,
    dispatchedFrom: String(req.query.dispatched_from || ''),
    modeType: ['ALL', 'SURFACE', 'AIR', 'RAIL'].includes(String(req.query.mode_type || 'SURFACE').toUpperCase())
      ? String(req.query.mode_type || 'SURFACE').toUpperCase() : 'SURFACE',
    vehicle: req.query.vehicle_all ? '' : String(req.query.vehicle || '').trim().slice(0, 40),
    driver: req.query.driver_all ? '' : String(req.query.driver || '').trim().slice(0, 80),
    tab,
  };
}
function listManifests(req, filters) {
  const where = ['m.cancelled = 0', "m.status = ?",
    `CASE WHEN json_valid(COALESCE(m.metadata_json, '{}')) THEN UPPER(json_extract(m.metadata_json, '$.manifest_type')) ELSE '' END = 'LONG ROUTE'`];
  const params = [filters.tab === 'arrived' ? 'ARRIVED' : 'DISPATCHED'];
  if (filters.branch !== 'all') { where.push('m.to_branch_id = ?'); params.push(Number(filters.branch)); }
  if (filters.dispatchedFrom) { where.push('m.from_branch_id = ?'); params.push(Number(filters.dispatchedFrom)); }
  if (filters.modeType !== 'ALL') {
    where.push(`COALESCE(NULLIF(json_extract(m.arrival_json, '$.mode_type'), ''), 'SURFACE') = ?`);
    params.push(filters.modeType);
  }
  if (filters.vehicle) { where.push('v.number LIKE ?'); params.push(`%${filters.vehicle}%`); }
  if (filters.driver) { where.push('d.name LIKE ?'); params.push(`%${filters.driver}%`); }
  if (filters.from) {
    where.push(filters.tab === 'arrived'
      ? `substr(COALESCE(json_extract(m.arrival_json, '$.receive_date'), m.arrived_at, m.manifest_date), 1, 10) >= ?`
      : 'm.manifest_date >= ?');
    params.push(filters.from);
  }
  if (filters.to) {
    where.push(filters.tab === 'arrived'
      ? `substr(COALESCE(json_extract(m.arrival_json, '$.receive_date'), m.arrived_at, m.manifest_date), 1, 10) <= ?`
      : 'm.manifest_date <= ?');
    params.push(filters.to);
  }
  return db.prepare(`${manifestSelect} WHERE ${where.join(' AND ')} ORDER BY m.id DESC LIMIT 1000`)
    .all(...params);
}

function loadManifest(id) {
  const m = db.prepare(`${manifestSelect} WHERE m.id = ?`).get(id);
  if (!m || m.cancelled || !isLongRoute(m)) throw userError('Long-route manifest not found.', 404);
  m.metadata = parseJson(m.metadata_json);
  m.arrival = parseJson(m.arrival_json);
  m.items = db.prepare(`SELECT g.*, ob.name AS origin_name, db2.name AS destination_name,
      mi.received, mi.received_packages, mi.received_weight, mi.short_excess,
      c.damage_packages, c.claim_amount, c.reason AS damage_reason, c.id AS claim_id,
      (SELECT COUNT(*) FROM attachments a WHERE a.entity = 'arrival_claim' AND a.entity_id = c.id AND a.removed = 0) AS claim_docs
    FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id
    JOIN branches ob ON ob.id = g.origin_branch_id JOIN branches db2 ON db2.id = g.dest_branch_id
    LEFT JOIN manifest_damage_claims c ON c.manifest_id = mi.manifest_id AND c.gr_id = mi.gr_id
    WHERE mi.manifest_id = ? ORDER BY g.gr_no`).all(id);
  return m;
}
function renderModule(req, res, tab, selectedId = 0, module = {}) {
  const modulePath = module.path || '/arrival/inscan-long-route';
  const moduleTitle = module.title || '1. INSCAN LONG ROUTE';
  const isGoodsArrival = Boolean(module.isGoodsArrival);
  const filters = moduleFilters(req, tab, isGoodsArrival);
  const rows = tab === 'entry' ? [] : listManifests(req, filters);
  let selected = null;
  if (selectedId) {
    selected = loadManifest(selectedId);
    const expectedStatus = tab === 'arrived' ? 'ARRIVED' : 'DISPATCHED';
    const branchAllowed = tab === 'arrived' && h.allBranches(req.session.user)
      ? true : selected.to_branch_id === req.session.branchId;
    if (selected.status !== expectedStatus || !branchAllowed) {
      throw userError(tab === 'arrived'
        ? 'Select an arrived long-route manifest that belongs to an accessible branch.'
        : 'Select a pending long-route manifest for the current destination branch.');
    }
  }
  const pending = db.prepare(`${manifestSelect}
    WHERE m.to_branch_id = ? AND m.status = 'DISPATCHED' AND m.cancelled = 0
      AND CASE WHEN json_valid(COALESCE(m.metadata_json, '{}'))
        THEN UPPER(json_extract(m.metadata_json, '$.manifest_type')) ELSE '' END = 'LONG ROUTE'
    ORDER BY m.manifest_date, m.id`).all(req.session.branchId);
  const warehouses = db.prepare('SELECT id, code, name FROM warehouses WHERE active = 1 AND branch_id = ? ORDER BY name').all(req.session.branchId);
  res.render('arrival/inscan-long-route', {
    title: isGoodsArrival ? 'Goods Arrival' : 'Inscan Long Route',
    modulePath, moduleTitle, isGoodsArrival, tab, rows, pending, selected, filters,
    branches: h.allBranches(req.session.user) ? branchRows() : [],
    warehouses, today: h.today(), now: new Date().toTimeString().slice(0, 5),
  });
}

router.get('/', (req, res) => res.redirect('/arrival/inscan-long-route'));
router.get('/inscan-long-route', (req, res) => {
  const tab = ['arrived', 'pending', 'entry'].includes(String(req.query.tab || 'pending')) ? String(req.query.tab || 'pending') : 'pending';
  renderModule(req, res, tab, Number(req.query.manifest_id) || 0);
});

const exportArrivalModule = async (req, res) => {
  const tab = ['arrived', 'entry'].includes(String(req.query.tab)) ? String(req.query.tab) : 'pending';
  const workbook = new ExcelJS.Workbook();
  if (tab === 'entry') {
    const m = loadManifest(Number(req.query.manifest_id));
    if (m.to_branch_id !== req.session.branchId) throw userError('This manifest belongs to another destination branch.', 403);
    const isGoodsArrival = req.path.startsWith('/goods/');
    const sheet = workbook.addWorksheet(isGoodsArrival ? 'Goods Arrival GR Details' : 'Inscan GR Details');
    sheet.columns = [
      { header: 'GR #', key: 'gr_no', width: 20 }, { header: 'GR Date', key: 'gr_date', width: 14 },
      { header: 'Origin', key: 'origin_name', width: 22 }, { header: 'Destination', key: 'destination_name', width: 22 },
      { header: 'Consignor', key: 'consignor_name', width: 25 }, { header: 'Consignee', key: 'consignee_name', width: 25 },
      { header: 'Cargo Type', key: 'goods_desc', width: 25 }, { header: 'Despatched Pkgs', key: 'packages', width: 16 },
      { header: 'Despatched Wt (kg)', key: 'charged_weight', width: 18 },
      { header: 'Received Pkgs', key: 'received_packages', width: 15 }, { header: 'Received Wt (kg)', key: 'received_weight', width: 17 },
      { header: 'Damage Pkgs', key: 'damage_packages', width: 14 }, { header: 'Claim Amount', key: 'claim_amount', width: 14 },
      { header: 'Damage Reason', key: 'damage_reason', width: 28 },
    ];
    sheet.addRows(m.items);
    sheet.getRow(1).font = { bold: true };
    const filePrefix = isGoodsArrival ? 'goods-arrival' : 'inscan';
    res.setHeader('Content-Disposition', `attachment; filename="${filePrefix}-${m.manifest_no.replace(/[^A-Za-z0-9-]/g, '-')}.xlsx"`);
  } else {
    const filters = moduleFilters(req, tab, req.path.startsWith('/goods/'));
    const rows = listManifests(req, filters);
    const sheet = workbook.addWorksheet(tab === 'arrived' ? 'Arrived' : 'Pending Arrival');
    sheet.columns = [
      { header: 'Manifest #', key: 'manifest_no', width: 20 }, { header: 'Manifest Date', key: 'manifest_date', width: 14 },
      { header: 'From Station', key: 'from_name', width: 24 }, { header: 'To Station', key: 'to_name', width: 24 },
      { header: 'Vehicle #', key: 'vehicle_no', width: 18 }, { header: 'Driver', key: 'driver_name', width: 24 },
      { header: 'GRs', key: 'gr_count', width: 10 }, { header: 'Despatched Pkgs', key: 'packages', width: 16 },
      { header: 'Despatched Wt (kg)', key: 'weight', width: 18 }, { header: 'Received Wt (kg)', key: 'received_weight', width: 17 },
      { header: 'Short Pkgs', key: 'short_packages', width: 12 }, { header: 'Excess Pkgs', key: 'excess_packages', width: 12 },
      { header: 'Damage Pkgs', key: 'damage_packages', width: 13 }, { header: 'Arrival Date', key: 'arrived_at', width: 20 },
    ];
    sheet.addRows(rows);
    sheet.getRow(1).font = { bold: true };
    const filePrefix = req.path.startsWith('/goods/') ? 'goods-arrival' : 'inscan';
    res.setHeader('Content-Disposition', `attachment; filename="${filePrefix}-${tab}-${h.today()}.xlsx"`);
  }
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.send(Buffer.from(await workbook.xlsx.writeBuffer()));
};
router.get('/inscan-long-route/export', exportArrivalModule);
router.get('/goods/export', exportArrivalModule);

const receiveArrival = (req, res) => {
  const m = loadManifest(Number(req.params.id));
  if (m.status !== 'DISPATCHED') throw userError('This manifest has already been received or cancelled.');
  if (m.to_branch_id !== req.session.branchId) throw userError(`Receive this vehicle from its destination branch, ${m.to_name}.`, 403);

  const receiveDate = fieldText(req.body, 'receive_date', 10);
  const receiveTime = fieldText(req.body, 'receive_time', 5);
  const vehicleArrivalDate = fieldText(req.body, 'vehicle_arrival_date', 10);
  const vehicleArrivalTime = fieldText(req.body, 'vehicle_arrival_time', 5);
  const unloadingDate = fieldText(req.body, 'unloading_date', 10);
  const unloadingTime = fieldText(req.body, 'unloading_time', 5);
  if (!validDate(receiveDate) || !validTime(receiveTime)) throw userError('Enter a valid receive date and time.');
  if (!validDate(vehicleArrivalDate) || !validTime(vehicleArrivalTime)) throw userError('Enter a valid vehicle arrival date and time.');
  if (!validDate(unloadingDate) || !validTime(unloadingTime)) throw userError('Enter a valid unloading date and time.');
  const unloadingPerson = fieldText(req.body, 'unloading_person', 100);
  if (!unloadingPerson) throw userError('Enter the unloading person.');
  const godown = fieldText(req.body, 'godown', 30);
  let godownDetails;
  if (godown === `branch:${req.session.branchId}`) {
    godownDetails = { type: 'branch', id: req.session.branchId, name: `${m.to_name} Main Godown` };
  } else if (/^warehouse:\d+$/.test(godown)) {
    const w = db.prepare('SELECT id, name, code FROM warehouses WHERE id = ? AND branch_id = ? AND active = 1').get(Number(godown.split(':')[1]), req.session.branchId);
    if (!w) throw userError('Choose an active godown for this destination branch.');
    godownDetails = { type: 'warehouse', id: w.id, name: w.name, code: w.code };
  } else throw userError('Choose a godown for this destination branch.');

  const selected = new Set([].concat(req.body.received || []).map(Number));
  const lineItems = [];
  for (const g of m.items) {
    const received = selected.has(g.id);
    const readNumber = (key, fallback, integer = false) => {
      const raw = req.body[key] === undefined || req.body[key] === '' ? fallback : req.body[key];
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0 || (integer && !Number.isInteger(value))) throw userError(`Enter a valid ${key.startsWith('pkgs_') ? 'received package' : key.startsWith('weight_') ? 'received weight' : 'damage'} value for ${g.gr_no}.`);
      return value;
    };
    const packages = received ? readNumber(`pkgs_${g.id}`, g.packages, true) : 0;
    const weight = received ? h.r2(readNumber(`weight_${g.id}`, g.actual_weight || g.charged_weight)) : 0;
    const damage = received ? readNumber(`damage_${g.id}`, 0, true) : 0;
    const claimAmount = received ? h.r2(readNumber(`claim_${g.id}`, 0)) : 0;
    const reason = fieldText(req.body, `reason_${g.id}`, 500);
    if (damage > packages) throw userError(`Damage packages cannot exceed received packages for ${g.gr_no}.`);
    if (damage > 0 && !reason) throw userError(`Enter a damage reason for ${g.gr_no}.`);
    lineItems.push({ g, received, packages, weight, damage, claimAmount, reason });
  }

  const extras = [];
  if (req.body.excess_without_gr) {
    const extraRows = ['extra_gr_no', 'extra_packages', 'extra_weight', 'extra_consignor', 'extra_consignee', 'extra_cargo', 'extra_reason']
      .map((key) => [].concat(req.body[key] === undefined ? [] : req.body[key]));
    const count = Math.max(...extraRows.map((values) => values.length));
    for (let i = 0; i < count; i++) {
      const get = (column, max) => String(extraRows[column][i] || '').trim().slice(0, max);
      const grNo = get(0, 40);
      const rawPackages = get(1, 20);
      const rawWeight = get(2, 20);
      const consignor = get(3, 100);
      const consignee = get(4, 100);
      const cargo = get(5, 120);
      const reason = get(6, 300);
      if (![grNo, rawPackages, rawWeight, consignor, consignee, cargo, reason].some(Boolean)) continue;
      const packages = Number(rawPackages);
      const weight = Number(rawWeight);
      if (!grNo || !Number.isInteger(packages) || packages < 1 || !Number.isFinite(weight) || weight < 0) {
        throw userError('For excess receipt without a manifest GR, enter the GR number, a positive package count, and a valid weight.');
      }
      if (m.items.some((item) => item.gr_no.toUpperCase() === grNo.toUpperCase())) throw userError(`${grNo} is already listed on this manifest.`);
      extras.push({ gr_no: grNo, packages, weight: h.r2(weight), consignor, consignee, cargo, reason });
    }
    if (!extras.length) throw userError('Add at least one GR in the excess receipt section, or turn the option off.');
  }

  const filesByGr = new Map();
  for (const file of req.files || []) {
    const match = /^damage_doc_(\d+)$/.exec(file.fieldname);
    const grId = match ? Number(match[1]) : 0;
    const line = lineItems.find((item) => item.g.id === grId);
    if (!line || line.damage < 1) throw userError('Attach damage documents only to a GR with recorded damaged packages.');
    if (filesByGr.has(grId)) throw userError('Attach only one document per damaged GR in this entry.');
    filesByGr.set(grId, file);
  }

  const metadata = m.metadata;
  const scheduleDate = String(metadata.estimated_arrival_date || m.manifest_date);
  const scheduleTime = String(metadata.estimated_arrival_time || metadata.manifest_time || '00:00');
  const arrivalDelta = validDate(scheduleDate) && validTime(scheduleTime)
    ? Math.round((new Date(`${vehicleArrivalDate}T${vehicleArrivalTime}:00`).getTime() - new Date(`${scheduleDate}T${scheduleTime}:00`).getTime()) / 60000) : null;
  const totalPackages = lineItems.reduce((sum, item) => sum + item.packages, 0);
  const totalWeight = h.r2(lineItems.reduce((sum, item) => sum + item.weight, 0));
  const summary = {
    manifest_grs: m.items.length, arrived_grs: lineItems.filter((item) => item.received).length,
    manifest_packages: m.items.reduce((sum, item) => sum + item.packages, 0), arrived_packages: totalPackages,
    manifest_weight: h.r2(m.items.reduce((sum, item) => sum + item.charged_weight, 0)), arrived_weight: totalWeight,
    damage_packages: lineItems.reduce((sum, item) => sum + item.damage, 0),
    short_packages: lineItems.reduce((sum, item) => sum + Math.max(item.g.packages - item.packages, 0), 0),
    excess_packages: lineItems.reduce((sum, item) => sum + Math.max(item.packages - item.g.packages, 0), 0),
  };
  const unloadingHours = Number(req.body.unloading_hours) || 0;
  const unloadingMinutes = Number(req.body.unloading_minutes) || 0;
  if (!Number.isInteger(unloadingHours) || unloadingHours < 0 || unloadingHours > 999 ||
      !Number.isInteger(unloadingMinutes) || unloadingMinutes < 0 || unloadingMinutes > 59) {
    throw userError('Enter a valid unloading duration.');
  }
  const arrival = {
    arrival_no: h.nextDocNo('INS', req.session.branchId, receiveDate),
    receive_date: receiveDate, receive_time: receiveTime,
    unloading_person: unloadingPerson,
    route: fieldText(req.body, 'route', 200) || `${m.from_name} - ${m.to_name}`,
    scheduled_arrival_date: scheduleDate, scheduled_arrival_time: scheduleTime,
    vehicle_arrival_date: vehicleArrivalDate, vehicle_arrival_time: vehicleArrivalTime,
    unloading_date: unloadingDate, unloading_time: unloadingTime,
    dharam_kanta_weight: req.body.dharam_kanta_weight === '' || req.body.dharam_kanta_weight === undefined ? 0 : Number(req.body.dharam_kanta_weight),
    godown: godownDetails, mode_type: 'SURFACE', mode_name: m.mode_name || '',
    mobile: m.driver_phone || '', unloading_hours: unloadingHours, unloading_minutes: unloadingMinutes,
    tat_minutes: arrivalDelta, vehicle_queue_no: fieldText(req.body, 'vehicle_queue_no', 40),
    deviation: fieldText(req.body, 'deviation', 300), seal_no: fieldText(req.body, 'seal_no', 80),
    seal_ok: req.body.seal_ok ? 1 : 0, remarks: fieldText(req.body, 'remarks', 1000),
    excess_without_gr: extras.length > 0 ? 1 : 0, extras, summary,
  };
  if (!Number.isFinite(arrival.dharam_kanta_weight) || arrival.dharam_kanta_weight < 0) throw userError('Enter a valid Dharam Kanta weight.');
  arrival.dharam_kanta_weight = h.r2(arrival.dharam_kanta_weight);

  db.transaction(() => {
    const arrivedAt = `${receiveDate} ${receiveTime}:00`;
    const receivedManifest = db.prepare(`UPDATE manifests SET status = 'ARRIVED', arrived_at = ?, arrival_remarks = ?, arrival_json = ?
      WHERE id = ? AND status = 'DISPATCHED' AND cancelled = 0`).run(arrivedAt, arrival.remarks || null, JSON.stringify(arrival), m.id);
    if (receivedManifest.changes !== 1) throw userError('This manifest has already been received or cancelled.');
    const updateItem = db.prepare(`UPDATE manifest_items
      SET received = ?, received_packages = ?, received_weight = ?, short_excess = ?
      WHERE manifest_id = ? AND gr_id = ?`);
    const claimUpsert = db.prepare(`INSERT INTO manifest_damage_claims(manifest_id, gr_id, damage_packages, claim_amount, reason, created_by)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(manifest_id, gr_id) DO UPDATE SET damage_packages = excluded.damage_packages,
        claim_amount = excluded.claim_amount, reason = excluded.reason
      RETURNING id`);
    for (const line of lineItems) {
      const diff = line.packages - line.g.packages;
      const status = !line.received ? 'NOT RECEIVED' : diff < 0 ? `SHORT ${-diff}` : diff > 0 ? `EXCESS ${diff}` : null;
      updateItem.run(line.received ? 1 : 0, line.packages, line.weight, status, m.id, line.g.id);
      if (line.damage > 0) {
        const claim = claimUpsert.get(m.id, line.g.id, line.damage, line.claimAmount, line.reason, req.session.user.id);
        const file = filesByGr.get(line.g.id);
        if (file) {
          const ids = att.save('arrival_claim', claim.id, [file], req.session.user.id);
          h.audit(req, 'ATTACH', 'arrival_claim', claim.id, { files: [file.originalname] });
          if (!ids.length) throw userError(`Could not save the damage document for ${line.g.gr_no}.`);
        }
      }
      if (line.received) {
        const atDestination = line.g.dest_branch_id === m.to_branch_id;
        db.prepare('UPDATE grs SET current_branch_id = ?, status = ? WHERE id = ?')
          .run(m.to_branch_id, atDestination ? 'ARRIVED' : 'AT_BRANCH', line.g.id);
        h.grEvent(req, line.g.id, atDestination ? 'ARRIVED' : 'ARRIVED_AT_TRANSIT', m.to_branch_id,
          `Manifest ${m.manifest_no}${status ? ` · ${status} pkgs` : ''}${line.damage ? ` · ${line.damage} damaged` : ''}`);
      } else {
        const wasBooked = line.g.origin_branch_id === m.from_branch_id;
        db.prepare('UPDATE grs SET current_branch_id = ?, status = ? WHERE id = ?')
          .run(m.from_branch_id, wasBooked ? 'BOOKED' : 'AT_BRANCH', line.g.id);
        h.grEvent(req, line.g.id, 'NOT_RECEIVED', m.to_branch_id, `Missing from manifest ${m.manifest_no}; returned to ${m.from_name} stock`);
      }
    }
    h.audit(req, 'ARRIVE', 'manifests', m.id, { arrival_no: arrival.arrival_no, summary });
  })();
  req.flash('success', `Vehicle received under arrival ${arrival.arrival_no}. Extra GR details are saved for reconciliation and are not posted to GR stock.`);
  res.redirect(`${req.path.startsWith('/goods/') ? '/arrival/goods' : '/arrival/inscan-long-route'}?tab=arrived`);
};
router.post('/inscan-long-route/:id', att.acceptAny(), receiveArrival);
router.post('/goods/:id', att.acceptAny(), receiveArrival);

function goodsStock(req, res) {
  const rows = db.prepare(`SELECT g.id, g.gr_no, g.gr_date, g.goods_desc, g.consignee_name,
      g.packages, g.actual_weight, g.charged_weight, g.status,
      ob.name AS origin_name, db2.name AS destination_name,
      mi.received_packages, m.manifest_no, m.arrived_at
    FROM grs g
    JOIN branches ob ON ob.id = g.origin_branch_id
    JOIN branches db2 ON db2.id = g.dest_branch_id
    LEFT JOIN manifest_items mi ON mi.gr_id = g.id AND mi.manifest_id = (
      SELECT MAX(mi2.manifest_id)
      FROM manifest_items mi2 JOIN manifests m2 ON m2.id = mi2.manifest_id
      WHERE mi2.gr_id = g.id AND m2.cancelled = 0
    )
    LEFT JOIN manifests m ON m.id = mi.manifest_id
    WHERE g.current_branch_id = ? AND g.status IN ('ARRIVED', 'AT_BRANCH') AND g.cancelled = 0
    ORDER BY m.arrived_at DESC, g.gr_date, g.gr_no`).all(req.session.branchId);
  res.render('arrival/goods', { title: 'Goods in Godown', rows });
}
router.get('/goods/stock', goodsStock);
router.get('/goods', (req, res) => {
  if (String(req.query.tab || '') === 'stock') return res.redirect('/arrival/goods/stock');
  const tab = ['arrived', 'pending', 'entry'].includes(String(req.query.tab || 'pending')) ? String(req.query.tab || 'pending') : 'pending';
  renderModule(req, res, tab, Number(req.query.manifest_id) || 0, {
    path: '/arrival/goods', title: '2. GOODS ARRIVAL', isGoodsArrival: true,
  });
});

module.exports = router;
