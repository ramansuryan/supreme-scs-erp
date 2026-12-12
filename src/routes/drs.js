// Delivery Run Sheet (door delivery) and godown delivery (gate pass)
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError, branchClause } = require('../lib/auth');
const acc = require('../lib/accounts');

router.use(requirePerm('ops', 'reports'));

const dSelect = `SELECT d.*, b.name AS branch_name, (SELECT COUNT(*) FROM drs_items i WHERE i.drs_id = d.id) AS gr_count,
  (SELECT COUNT(*) FROM drs_items i WHERE i.drs_id = d.id AND i.result = 'DELIVERED') AS delivered_count
  FROM drs d JOIN branches b ON b.id = d.branch_id`;
function load(id) {
  const d = db.prepare(`${dSelect} WHERE d.id = ?`).get(id);
  if (!d) throw userError('DRS not found', 404);
  d.items = db.prepare(`SELECT g.*, i.result, i.received_by, i.remarks AS drs_remarks FROM drs_items i JOIN grs g ON g.id = i.gr_id WHERE i.drs_id = ? ORDER BY g.gr_no`).all(id);
  return d;
}
const stockAtBranch = (branchId) => db.prepare(`SELECT g.*, ob.name AS origin_name FROM grs g JOIN branches ob ON ob.id = g.origin_branch_id
  WHERE g.current_branch_id = ? AND g.dest_branch_id = ? AND g.status = 'ARRIVED' AND g.cancelled = 0 ORDER BY g.gr_no`).all(branchId, branchId);

router.get('/', (req, res) => {
  const bc = branchClause(req, ['d.branch_id']);
  const rows = db.prepare(`${dSelect} WHERE ${bc.sql} ORDER BY d.id DESC LIMIT 300`).all(...bc.params);
  res.render('drs/list', { title: 'Delivery Run Sheets', rows, stock: stockAtBranch(req.session.branchId) });
});

router.get('/new', requirePerm('ops'), (req, res) => {
  res.render('drs/new', { title: 'New DRS', pending: stockAtBranch(req.session.branchId), today: h.today() });
});
router.post('/new', requirePerm('ops'), async (req, res) => {
  const br = req.session.branchId;
  const ids = [].concat(req.body.gr_ids || []).map(Number).filter(Boolean);
  if (!ids.length) throw userError('Select at least one GR.');
  const date = req.body.drs_date || h.today();
  const id = db.transaction(() => {
    const drs_no = h.nextDocNo('DRS', br, date);
    const r = db.prepare(`INSERT INTO drs(drs_no, drs_date, branch_id, vehicle_no, delivery_person, remarks, created_by) VALUES (?,?,?,?,?,?,?)`)
      .run(drs_no, date, br, (req.body.vehicle_no || '').trim().toUpperCase() || null, (req.body.delivery_person || '').trim() || null, (req.body.remarks || '').trim() || null, req.session.user.id);
    for (const gid of ids) {
      const ok = db.prepare(`UPDATE grs SET status = 'OUT_FOR_DELIVERY' WHERE id = ? AND current_branch_id = ? AND status = 'ARRIVED' AND cancelled = 0`).run(gid, br);
      if (!ok.changes) throw userError('A selected GR is no longer available for delivery. Refresh and try again.');
      db.prepare('INSERT INTO drs_items(drs_id, gr_id) VALUES (?,?)').run(r.lastInsertRowid, gid);
      h.grEvent(req, gid, 'OUT_FOR_DELIVERY', br, drs_no);
    }
    h.audit(req, 'CREATE', 'drs', r.lastInsertRowid, { drs_no });
    return r.lastInsertRowid;
  })();
  req.flash('success', 'Delivery run sheet created.');
  await require('./manifest').partB(req, 'DRS', id);
  res.redirect('/drs/' + id);
});

router.get('/:id', (req, res) => res.render('drs/view', { title: 'DRS', d: load(req.params.id), ewbRows: h.can(req.session.user, 'ewaybill') ? require('../lib/ewb-api').movements({ movement: 'DRS', movementId: Number(req.params.id), status: 'ALL' }) : [] }));
router.get('/:id/print', (req, res) => res.render('drs/print', { title: 'DRS', d: load(req.params.id) }));

router.post('/:id/close', requirePerm('ops'), (req, res) => {
  const d = load(req.params.id);
  if (d.status !== 'OUT') throw userError('This DRS is already closed.');
  if (d.branch_id !== req.session.branchId && !h.allBranches(req.session.user)) throw userError('Only the delivering branch can close this DRS.', 403);
  db.transaction(() => {
    for (const g of d.items) {
      const result = req.body['result_' + g.id] === 'DELIVERED' ? 'DELIVERED' : 'UNDELIVERED';
      const recv = (req.body['recv_' + g.id] || '').trim() || null;
      const rem = (req.body['rem_' + g.id] || '').trim() || null;
      db.prepare('UPDATE drs_items SET result = ?, received_by = ?, remarks = ? WHERE drs_id = ? AND gr_id = ?').run(result, recv, rem, d.id, g.id);
      if (result === 'DELIVERED') {
        db.prepare(`UPDATE grs SET status = 'DELIVERED', delivered_at = datetime('now','localtime'), delivered_to = ? WHERE id = ?`).run(recv, g.id);
        h.grEvent(req, g.id, 'DELIVERED', d.branch_id, `${d.drs_no}${recv ? ' · received by ' + recv : ''}`);
        acc.postGR(g.id);
      } else {
        db.prepare(`UPDATE grs SET status = 'ARRIVED' WHERE id = ?`).run(g.id);
        h.grEvent(req, g.id, 'UNDELIVERED', d.branch_id, `${d.drs_no}${rem ? ' · ' + rem : ''}`);
      }
    }
    db.prepare(`UPDATE drs SET status = 'CLOSED', closed_at = datetime('now','localtime') WHERE id = ?`).run(d.id);
    h.audit(req, 'CLOSE', 'drs', d.id);
  })();
  req.flash('success', 'DRS closed. Delivered GRs are now pending POD.');
  res.redirect('/drs/' + d.id);
});

// Godown delivery: customer collects from the branch (gate pass)
router.post('/gatepass', requirePerm('ops'), (req, res) => {
  const br = req.session.branchId;
  const gid = Number(req.body.gr_id);
  const recv = (req.body.received_by || '').trim();
  if (!recv) throw userError('Enter the name of the person collecting the goods.');
  const ok = db.prepare(`UPDATE grs SET status = 'DELIVERED', delivered_at = datetime('now','localtime'), delivered_to = ?
    WHERE id = ? AND current_branch_id = ? AND status = 'ARRIVED' AND cancelled = 0`).run(recv, gid, br);
  if (!ok.changes) throw userError('This GR is not available for delivery at your branch.');
  h.grEvent(req, gid, 'DELIVERED', br, 'Godown delivery (gate pass) · collected by ' + recv);
  acc.postGR(gid);
  h.audit(req, 'GATEPASS', 'grs', gid);
  req.flash('success', 'Marked as delivered from godown.');
  res.redirect('/drs');
});

module.exports = router;
