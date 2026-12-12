// Manifest (despatch) and arrival
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError, branchClause } = require('../lib/auth');

const mSelect = `SELECT m.*, fb.name AS from_name, fb.code AS from_code, tb.name AS to_name, tb.code AS to_code,
  v.number AS vehicle_no, d.name AS driver_name, d.phone AS driver_phone,
  (SELECT COUNT(*) FROM manifest_items mi WHERE mi.manifest_id = m.id) AS gr_count,
  (SELECT COALESCE(SUM(g.packages),0) FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = m.id) AS pkgs,
  (SELECT COALESCE(SUM(g.charged_weight),0) FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = m.id) AS weight,
  (SELECT l.id FROM lhcs l WHERE l.manifest_id = m.id AND l.cancelled = 0 LIMIT 1) AS lhc_id
  FROM manifests m JOIN branches fb ON fb.id = m.from_branch_id JOIN branches tb ON tb.id = m.to_branch_id
  LEFT JOIN vehicles v ON v.id = m.vehicle_id LEFT JOIN drivers d ON d.id = m.driver_id`;
// After despatch / delivery out: send the vehicle to the e-way bill portal for every e-way bill on it (if ticked)
async function partB(req, mv, id) {
  if (!req.body.ewb_partb || !h.can(req.session.user, 'ewaybill') || require('../lib/gov-api').config('EWB').mode === 'OFF') return;
  const ewbApi = require('../lib/ewb-api');
  const r = await ewbApi.updateMany(ewbApi.forMovement(mv, id), { userId: req.session.user.id, req });
  if (r.ok.length) req.flash('success', `E-way bill Part B updated on the portal for ${r.ok.length}: ${r.ok.map((x) => x.gr_no).join(', ')}.`);
  if (r.failed.length) req.flash('error', `E-way bill Part B NOT updated for ${r.failed.length} — ${r.failed.map((x) => `${x.gr_no}: ${x.error}`).join(' | ')}. Retry from E-way bill Part B.`);
}
function load(id) {
  const m = db.prepare(`${mSelect} WHERE m.id = ?`).get(id);
  if (!m) throw userError('Manifest not found', 404);
  m.items = db.prepare(`SELECT g.*, mi.received, mi.received_packages, mi.short_excess, db2.name AS dest_name, c.name AS customer_name
    FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id JOIN branches db2 ON db2.id = g.dest_branch_id
    LEFT JOIN customers c ON c.id = g.customer_id WHERE mi.manifest_id = ? ORDER BY g.gr_no`).all(id);
  return m;
}

router.get('/', requirePerm('ops', 'lhc', 'reports'), (req, res) => {
  const bc = branchClause(req, ['m.from_branch_id', 'm.to_branch_id']);
  const { from = '', to = '' } = req.query;
  const where = [bc.sql]; const params = [...bc.params];
  if (from) { where.push('m.manifest_date >= ?'); params.push(from); }
  if (to) { where.push('m.manifest_date <= ?'); params.push(to); }
  const rows = db.prepare(`${mSelect} WHERE ${where.join(' AND ')} ORDER BY m.id DESC LIMIT 300`).all(...params);
  res.render('manifest/list', { title: 'Manifests', rows, from, to, incoming: false });
});

router.get('/incoming', requirePerm('ops'), (req, res) => {
  const rows = db.prepare(`${mSelect} WHERE m.to_branch_id = ? AND m.status = 'DISPATCHED' AND m.cancelled = 0 ORDER BY m.id`).all(req.session.branchId);
  res.render('manifest/list', { title: 'Arrival — incoming vehicles', rows, from: '', to: '', incoming: true });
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
    title: 'New manifest', pending, dest, today: h.today(),
    vehicles: db.prepare('SELECT id, number, type FROM vehicles WHERE active = 1 ORDER BY number').all(),
    drivers: db.prepare('SELECT id, name, phone FROM drivers WHERE active = 1 ORDER BY name').all(),
    toBranches: db.prepare('SELECT id, name FROM branches WHERE active = 1 AND id != ? ORDER BY name').all(req.session.branchId),
  });
});

router.post('/new', requirePerm('ops'), async (req, res) => {
  const from = req.session.branchId;
  const to = Number(req.body.to_branch_id);
  const ids = [].concat(req.body.gr_ids || []).map(Number).filter(Boolean);
  const date = req.body.manifest_date || h.today();
  if (!to || to === from) throw userError('Choose a destination branch different from your branch.');
  if (!ids.length) throw userError('Select at least one GR to load.');
  if (!req.body.vehicle_id) throw userError('Choose the vehicle.');
  const id = db.transaction(() => {
    const manifest_no = h.nextDocNo('MF', from, date);
    const r = db.prepare(`INSERT INTO manifests(manifest_no, manifest_date, from_branch_id, to_branch_id, vehicle_id, driver_id, status, dispatched_at, remarks, created_by)
      VALUES (?,?,?,?,?,?, 'DISPATCHED', datetime('now','localtime'), ?, ?)`)
      .run(manifest_no, date, from, to, Number(req.body.vehicle_id), Number(req.body.driver_id) || null, (req.body.remarks || '').trim() || null, req.session.user.id);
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
  await partB(req, 'MANIFEST', id);
  res.redirect(req.body.make_lhc ? `/lhc/new?manifest_id=${id}` : `/manifest/${id}`);
});

router.get('/:id', requirePerm('ops', 'lhc', 'reports'), (req, res) => {
  res.render('manifest/view', { title: 'Manifest', m: load(req.params.id), ewbRows: h.can(req.session.user, 'ewaybill') ? require('../lib/ewb-api').movements({ movement: 'MANIFEST', movementId: Number(req.params.id), status: 'ALL' }) : [],
    trips: h.can(req.session.user, 'tracking') ? require('../lib/tracking').forManifest(Number(req.params.id)) : null });
});
router.get('/:id/print', requirePerm('ops', 'lhc', 'reports'), (req, res) => {
  res.render('manifest/print', { title: 'Manifest', m: load(req.params.id) });
});

// ---------- Arrival ----------
router.get('/:id/arrive', requirePerm('ops'), (req, res) => {
  const m = load(req.params.id);
  if (m.status !== 'DISPATCHED' || m.cancelled) throw userError('This manifest has already been received or cancelled.');
  if (m.to_branch_id !== req.session.branchId) throw userError(`This vehicle is going to ${m.to_name}. Switch to that branch to receive it.`);
  res.render('manifest/arrive', { title: 'Receive vehicle', m });
});
router.post('/:id/arrive', requirePerm('ops'), (req, res) => {
  const m = load(req.params.id);
  if (m.status !== 'DISPATCHED' || m.cancelled) throw userError('This manifest has already been received or cancelled.');
  if (m.to_branch_id !== req.session.branchId) throw userError('Switch to the destination branch to receive this vehicle.');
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

router.partB = partB;
module.exports = router;
