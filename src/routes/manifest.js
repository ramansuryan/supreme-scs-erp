// Manifest (despatch) and arrival
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError, branchClause } = require('../lib/auth');
const ExcelJS = require('exceljs');

const mSelect = `SELECT m.*, fb.name AS from_name, fb.code AS from_code, tb.name AS to_name, tb.code AS to_code,
  v.number AS vehicle_no, v.ownership AS vehicle_ownership, v.type AS mode_type, v.capacity_kg, vd.name AS vendor_name,
  d.name AS driver_name, d.phone AS driver_phone,
  (SELECT COUNT(*) FROM manifest_items mi WHERE mi.manifest_id = m.id) AS gr_count,
  (SELECT COALESCE(SUM(g.packages),0) FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = m.id) AS pkgs,
  (SELECT COALESCE(SUM(g.charged_weight),0) FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = m.id) AS weight,
  (SELECT l.id FROM lhcs l WHERE l.manifest_id = m.id AND l.cancelled = 0 LIMIT 1) AS lhc_id
  FROM manifests m JOIN branches fb ON fb.id = m.from_branch_id JOIN branches tb ON tb.id = m.to_branch_id
  LEFT JOIN vehicles v ON v.id = m.vehicle_id LEFT JOIN vendors vd ON vd.id = v.vendor_id
  LEFT JOIN drivers d ON d.id = m.driver_id`;
function load(id) {
  const m = db.prepare(`${mSelect} WHERE m.id = ?`).get(id);
  if (!m) throw userError('Manifest not found', 404);
  m.items = db.prepare(`SELECT g.*, mi.received, mi.received_packages, mi.short_excess, db2.name AS dest_name, c.name AS customer_name
    FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id JOIN branches db2 ON db2.id = g.dest_branch_id
    LEFT JOIN customers c ON c.id = g.customer_id WHERE mi.manifest_id = ? ORDER BY g.gr_no`).all(id);
  return m;
}

function manifestRows(req, filters = {}) {
  const bc = branchClause(req, ['m.from_branch_id', 'm.to_branch_id']);
  const where = [bc.sql]; const params = [...bc.params];
  if (filters.cancelled) where.push('m.cancelled = 1');
  else where.push('m.cancelled = 0');
  if (filters.incoming) where.push("m.status = 'DISPATCHED' AND m.to_branch_id = ?");
  if (filters.incoming) params.push(req.session.branchId);
  if (filters.from) { where.push('m.manifest_date >= ?'); params.push(filters.from); }
  if (filters.to) { where.push('m.manifest_date <= ?'); params.push(filters.to); }
  if (filters.vendor) { where.push('v.vendor_id = ?'); params.push(Number(filters.vendor)); }
  if (filters.status && !filters.cancelled) { where.push('m.status = ?'); params.push(filters.status); }
  if (filters.branch && h.allBranches(req.session.user)) {
    where.push('(m.from_branch_id = ? OR m.to_branch_id = ?)'); params.push(Number(filters.branch), Number(filters.branch));
  }
  if (filters.q) {
    where.push('(m.manifest_no LIKE ? OR v.number LIKE ? OR d.name LIKE ? OR fb.name LIKE ? OR tb.name LIKE ?)');
    const like = `%${filters.q}%`; params.push(like, like, like, like, like);
  }
  return db.prepare(`${mSelect} WHERE ${where.join(' AND ')} ORDER BY m.id DESC LIMIT 500`).all(...params);
}

function manifestFilters(req, cancelled = false) {
  return {
    from: String(req.query.from || '').trim(), to: String(req.query.to || '').trim(),
    vendor: String(req.query.vendor || '').trim(), branch: String(req.query.branch || '').trim(),
    q: String(req.query.q || '').trim(), status: String(req.query.status || '').trim(), cancelled,
  };
}

function renderManifestList(req, res, cancelled = false) {
  const filters = manifestFilters(req, cancelled);
  res.render('manifest/list', {
    title: cancelled ? 'Cancelled Manifest' : 'Manifest Search',
    rows: manifestRows(req, filters), from: filters.from, to: filters.to, incoming: false, cancelled,
    q: filters.q, vendor: filters.vendor, branch: filters.branch, status: filters.status,
    vendors: db.prepare('SELECT id, name FROM vendors WHERE active = 1 ORDER BY name').all(),
    branchList: h.allBranches(req.session.user) ? db.prepare('SELECT id, name FROM branches WHERE active = 1 ORDER BY name').all() : [],
  });
}

router.get('/', requirePerm('ops', 'lhc', 'reports'), (req, res) => {
  renderManifestList(req, res, String(req.query.status || '').toUpperCase() === 'CANCELLED');
});

router.get('/export', requirePerm('ops', 'lhc', 'reports'), async (req, res) => {
  const cancelled = String(req.query.status || '').toUpperCase() === 'CANCELLED';
  const rows = manifestRows(req, manifestFilters(req, cancelled));
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(cancelled ? 'Cancelled Manifest' : 'Manifest Register');
  sheet.columns = [
    { header: 'Manifest #', key: 'manifest_no', width: 20 }, { header: 'Date', key: 'manifest_date', width: 14 },
    { header: 'Type', key: 'vehicle_ownership', width: 16 }, { header: 'From Station', key: 'from_name', width: 24 },
    { header: 'To Station', key: 'to_name', width: 24 }, { header: 'Vehicle #', key: 'vehicle_no', width: 18 },
    { header: 'Vendor', key: 'vendor_name', width: 28 }, { header: 'Driver', key: 'driver_name', width: 24 },
    { header: 'GRs', key: 'gr_count', width: 10 }, { header: 'Dispatched Pkgs', key: 'pkgs', width: 16 },
    { header: 'Dispatched Wt', key: 'weight', width: 16 }, { header: 'Status', key: 'status', width: 16 },
  ];
  rows.forEach((row) => sheet.addRow(row));
  sheet.getRow(1).font = { bold: true };
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${cancelled ? 'cancelled-manifests' : 'manifest-register'}-${h.today()}.xlsx"`);
  res.send(Buffer.from(await workbook.xlsx.writeBuffer()));
});

router.get('/incoming', requirePerm('ops'), (req, res) => {
  res.redirect('/arrival/vehicle-arrival?tab=pending');
});

router.get('/new', requirePerm('ops'), (req, res) => {
  const dest = Number(req.query.dest) || null;
  const params = [req.session.branchId];
  let extra = '';
  if (dest) { extra = ' AND g.dest_branch_id = ?'; params.push(dest); }
  const pending = db.prepare(`SELECT g.*, db2.name AS dest_name, c.name AS customer_name FROM grs g
    JOIN branches db2 ON db2.id = g.dest_branch_id LEFT JOIN customers c ON c.id = g.customer_id
    WHERE g.current_branch_id = ? AND g.status IN ('BOOKED','AT_BRANCH') AND g.cancelled = 0 ${extra}
    ORDER BY g.dest_branch_id, g.gr_no`).all(...params);
  res.render('manifest/new', {
    title: 'New manifest', pending, dest, today: h.today(), now: new Date().toTimeString().slice(0, 5),
    vehicles: db.prepare(`SELECT v.id, v.number, v.type, v.ownership, v.capacity_kg, v.vendor_id, vd.name AS vendor_name
      FROM vehicles v LEFT JOIN vendors vd ON vd.id = v.vendor_id WHERE v.active = 1 ORDER BY v.number`).all(),
    drivers: db.prepare('SELECT id, name, phone FROM drivers WHERE active = 1 ORDER BY name').all(),
    toBranches: db.prepare('SELECT id, name FROM branches WHERE active = 1 AND id != ? ORDER BY name').all(req.session.branchId),
    origin: db.prepare('SELECT name FROM branches WHERE id = ?').get(req.session.branchId).name,
  });
});

router.post('/new', requirePerm('ops'), (req, res) => {
  const from = req.session.branchId;
  const to = Number(req.body.to_branch_id);
  const ids = [].concat(req.body.gr_ids || []).map(Number).filter(Boolean);
  const date = req.body.manifest_date || h.today();
  const vehicle = db.prepare('SELECT * FROM vehicles WHERE id = ? AND active = 1').get(Number(req.body.vehicle_id));
  const driver = db.prepare('SELECT id FROM drivers WHERE id = ? AND active = 1').get(Number(req.body.driver_id));
  const driver2 = Number(req.body.driver2_id) ? db.prepare('SELECT id FROM drivers WHERE id = ? AND active = 1').get(Number(req.body.driver2_id)) : null;
  const destination = db.prepare('SELECT id FROM branches WHERE id = ? AND active = 1').get(to);
  const text = (key, max = 250) => String(req.body[key] || '').trim().slice(0, max);
  const metadata = {
    manifest_time: text('manifest_time') || new Date().toTimeString().slice(0, 5), delivery_location: text('delivery_location'),
    trip_id: text('trip_id'), loading_point: text('loading_point'), delivery_point: text('delivery_point'),
    driver2_id: Number(req.body.driver2_id) || null, consolidated_ewaybill_no: text('consolidated_ewaybill_no'),
    consolidated_ewaybill_date: text('consolidated_ewaybill_date'), loaded_by: text('loaded_by') || req.session.user.name || '',
    loading_time: text('loading_time'), estimated_arrival_date: text('estimated_arrival_date'),
    estimated_arrival_time: text('estimated_arrival_time'), direct_delivery: req.body.direct_delivery ? 1 : 0,
    vehicle_type: text('vehicle_type') || (vehicle && vehicle.ownership) || '',
    manifest_type: text('manifest_type') || 'LOCAL', remarks: text('remarks', 1000),
  };
  if (!destination || to === from) throw userError('Choose an active destination branch different from your branch.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(metadata.manifest_time)) throw userError('Enter a valid manifest date and time.');
  if (!ids.length) throw userError('Select at least one GR to load.');
  if (!vehicle) throw userError('Choose an active vehicle.');
  if (!driver) throw userError('Choose Driver 1.');
  if (req.body.driver2_id && !driver2) throw userError('Choose an active Driver 2.');
  if (!metadata.loaded_by) throw userError('Enter who loaded the vehicle.');
  if (!['OWN', 'ATTACHED', 'MARKET'].includes(metadata.vehicle_type) || metadata.vehicle_type !== vehicle.ownership) {
    throw userError('Select the vehicle type that matches the selected vehicle.');
  }
  if (!['PICKUP', 'LOCAL', 'LONG ROUTE', 'CROSSING', 'DELIVERY TRIP SHEET'].includes(metadata.manifest_type)) {
    throw userError('Choose a manifest type.');
  }
  const id = db.transaction(() => {
    const manifest_no = h.nextDocNo('MF', from, date);
    const r = db.prepare(`INSERT INTO manifests(manifest_no, manifest_date, from_branch_id, to_branch_id, vehicle_id, driver_id, status, dispatched_at, remarks, metadata_json, created_by)
      VALUES (?,?,?,?,?,?, 'DISPATCHED', datetime('now','localtime'), ?, ?, ?)`)
      .run(manifest_no, date, from, to, vehicle.id, driver.id, metadata.remarks || null, JSON.stringify(metadata), req.session.user.id);
    const mid = r.lastInsertRowid;
    const check = db.prepare(`SELECT id, gr_no FROM grs WHERE id = ? AND current_branch_id = ? AND status IN ('BOOKED','AT_BRANCH') AND cancelled = 0`);
    const addItem = db.prepare('INSERT INTO manifest_items(manifest_id, gr_id) VALUES (?,?)');
    const upd = db.prepare(`UPDATE grs SET status = 'IN_TRANSIT', current_branch_id = NULL WHERE id = ?`);
    for (const gid of ids) {
      const g = check.get(gid, from);
      if (!g) throw userError('One of the selected GRs is no longer available at this branch. Refresh and try again.');
      addItem.run(mid, gid); upd.run(gid);
      h.grEvent(req, gid, 'DESPATCHED', from, `Manifest ${manifest_no}`);
    }
    h.audit(req, 'CREATE', 'manifests', mid, { manifest_no, grs: ids.length });
    return mid;
  })();
  req.flash('success', 'Manifest created and vehicle despatched.');
  res.redirect(req.body.make_lhc ? `/lhc/new?manifest_id=${id}` : `/manifest/${id}`);
});

router.get('/:id', requirePerm('ops', 'lhc', 'reports'), (req, res) => {
  res.render('manifest/view', { title: 'Manifest', m: load(req.params.id) });
});
router.get('/:id/print', requirePerm('ops', 'lhc', 'reports'), (req, res) => {
  res.render('manifest/print', { title: 'Manifest', m: load(req.params.id) });
});

// ---------- Arrival ----------
router.get('/:id/arrive', requirePerm('ops'), (req, res) => {
  const m = load(req.params.id);
  if (m.status !== 'DISPATCHED' || m.cancelled) throw userError('This manifest has already been received or cancelled.');
  if (m.from_branch_id !== req.session.branchId && m.to_branch_id !== req.session.branchId) {
    throw userError(`This arrival can be recorded from ${m.from_name} or ${m.to_name}. Switch to one of those branches.`);
  }
  res.render('manifest/arrive', { title: 'Receive vehicle', m });
});
router.post('/:id/arrive', requirePerm('ops'), (req, res) => {
  const m = load(req.params.id);
  if (m.status !== 'DISPATCHED' || m.cancelled) throw userError('This manifest has already been received or cancelled.');
  if (m.from_branch_id !== req.session.branchId && m.to_branch_id !== req.session.branchId) {
    throw userError('Arrival can be recorded only from the start or destination branch.');
  }
  const received = new Set([].concat(req.body.received || []).map(Number));
  db.transaction(() => {
    const updItem = db.prepare('UPDATE manifest_items SET received = ?, received_packages = ?, short_excess = ? WHERE manifest_id = ? AND gr_id = ?');
    for (const g of m.items) {
      const got = received.has(g.id);
      const pk = got ? Math.round(h.num(req.body['pkgs_' + g.id] ?? g.packages)) : 0;
      const diff = pk - g.packages;
      const se = diff === 0 ? null : (diff < 0 ? `SHORT ${-diff}` : `EXCESS ${diff}`);
      updItem.run(got ? 1 : 0, pk, se, m.id, g.id);
      if (got) {
        const atDest = g.dest_branch_id === m.to_branch_id;
        db.prepare('UPDATE grs SET current_branch_id = ?, status = ? WHERE id = ?').run(m.to_branch_id, atDest ? 'ARRIVED' : 'AT_BRANCH', g.id);
        h.grEvent(req, g.id, atDest ? 'ARRIVED' : 'ARRIVED_AT_TRANSIT', m.to_branch_id, `Manifest ${m.manifest_no}${se ? ' · ' + se + ' pkgs' : ''}`);
      } else {
        // Not found in the vehicle: put it back in the despatching branch's stock so it can be traced and re-sent
        const wasBooked = g.origin_branch_id === m.from_branch_id;
        db.prepare('UPDATE grs SET current_branch_id = ?, status = ? WHERE id = ?').run(m.from_branch_id, wasBooked ? 'BOOKED' : 'AT_BRANCH', g.id);
        h.grEvent(req, g.id, 'NOT_RECEIVED', m.to_branch_id, `Missing from manifest ${m.manifest_no}; returned to ${m.from_name} stock`);
      }
    }
    db.prepare(`UPDATE manifests SET status = 'ARRIVED', arrived_at = datetime('now','localtime'), arrival_remarks = ? WHERE id = ?`)
      .run((req.body.arrival_remarks || '').trim() || null, m.id);
    h.audit(req, 'ARRIVE', 'manifests', m.id);
  })();
  req.flash('success', 'Vehicle received.');
  res.redirect('/manifest/' + m.id);
});

router.post('/:id/cancel', requirePerm('manifest_cancel'), (req, res) => {
  const m = load(req.params.id);
  if (m.status !== 'DISPATCHED' || m.cancelled) throw userError('Only a despatched manifest that has not arrived can be cancelled.');
  if (m.lhc_id) throw userError('Cancel the lorry hire challan for this manifest first.');
  if (m.from_branch_id !== req.session.branchId && !h.allBranches(req.session.user)) throw userError('Only the despatching branch can cancel.');
  db.transaction(() => {
    for (const g of m.items) {
      const atOrigin = g.origin_branch_id === m.from_branch_id;
      db.prepare('UPDATE grs SET current_branch_id = ?, status = ? WHERE id = ?').run(m.from_branch_id, atOrigin ? 'BOOKED' : 'AT_BRANCH', g.id);
      h.grEvent(req, g.id, 'MANIFEST_CANCELLED', m.from_branch_id, m.manifest_no);
    }
    db.prepare(`UPDATE manifests SET cancelled = 1, status = 'CANCELLED' WHERE id = ?`).run(m.id);
    h.audit(req, 'CANCEL', 'manifests', m.id);
  })();
  req.flash('success', 'Manifest cancelled; GRs are back in stock.');
  res.redirect('/manifest/' + m.id);
});

module.exports = router;
