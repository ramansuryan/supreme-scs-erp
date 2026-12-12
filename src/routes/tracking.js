// Vehicle tracking (SIM based): live board, start / stop a trip, trip map and trail
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const tr = require('../lib/tracking');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('tracking'));
const branches = () => db.prepare('SELECT id, name FROM branches WHERE active = 1 ORDER BY name').all();
const asUser = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) { if (!(e instanceof tr.TrackError)) throw e; req.flash('error', e.message); res.redirect(req.get('referer') && new URL(req.get('referer')).host === req.get('host') ? req.get('referer') : '/tracking'); }
};

router.get('/', (req, res) => {
  const c = tr.config();
  const pre = {};
  if (Number(req.query.manifest_id)) {
    const m = db.prepare(`SELECT m.*, v.number AS vehicle_no, d.name AS driver_name, d.phone AS driver_phone, (SELECT l.id FROM lhcs l WHERE l.manifest_id = m.id AND l.cancelled = 0 LIMIT 1) AS lhc_id
      FROM manifests m LEFT JOIN vehicles v ON v.id = m.vehicle_id LEFT JOIN drivers d ON d.id = m.driver_id WHERE m.id = ?`).get(Number(req.query.manifest_id));
    if (m) Object.assign(pre, { manifest_id: m.id, manifest_no: m.manifest_no, lhc_id: m.lhc_id, vehicle_no: m.vehicle_no, driver_name: m.driver_name, mobile: m.driver_phone, from_branch_id: m.from_branch_id, to_branch_id: m.to_branch_id });
  }
  res.render('tracking/index', { title: 'Vehicle tracking', trips: tr.active(), recent: tr.recent(20), mode: c.mode, MODE: tr.MODE, STATUS: tr.STATUS, branches: branches(), pre, today: h.today() });
});
router.post('/start', asUser(async (req, res) => {
  const b = req.body;
  const t = await tr.start({ manifestId: Number(b.manifest_id) || null, lhcId: Number(b.lhc_id) || null, vehicleNo: b.vehicle_no, driverName: b.driver_name, mobile: b.mobile,
    fromBranchId: Number(b.from_branch_id) || null, toBranchId: Number(b.to_branch_id) || null }, req.session.user.id);
  h.audit(req, 'TRACKING_START', 'tracking_trips', t.id, { mobile: t.mobile, vehicle: t.vehicle_no, manifest: t.manifest_no });
  req.flash('success', t.status === 'TRACKING' ? `Tracking started for ${t.vehicle_no || t.mobile}.` : `Consent request sent to the driver's mobile ${t.mobile}. Ask the driver to reply "Y" to the SMS (or accept the call); tracking starts as soon as they do.`);
  res.redirect('/tracking/' + t.id);
}));
router.get('/:id/points.json', (req, res) => {
  const t = tr.trip(Number(req.params.id)); if (!t) return res.status(404).json({});
  res.json({ trail: tr.pings(t.id).map((p) => [p.lat, p.lng, p.at, p.place]), from: t.from_lat != null ? [t.from_lat, t.from_lng, t.from_name] : null, to: t.to_lat != null ? [t.to_lat, t.to_lng, t.to_name] : null,
    tiles: process.env.MAP_TILES || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png' });
});
router.get('/board.json', (req, res) => res.json({ trips: tr.active().filter((t) => t.last_lat != null).map((t) => ({ id: t.id, lat: t.last_lat, lng: t.last_lng, label: `${t.vehicle_no || t.mobile} · ${t.last_place || ''} · ${t.last_at}`, alert: t.alerts.length > 0 })),
  tiles: process.env.MAP_TILES || 'https://tile.openstreetmap.org/{z}/{x}/{y}.png' }));
router.get('/:id', (req, res) => {
  const t = tr.trip(Number(req.params.id)); if (!t) throw userError('Trip not found', 404);
  const grs = t.manifest_id ? db.prepare('SELECT g.id, g.gr_no, g.consignee_name, g.status FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = ? ORDER BY g.gr_no').all(t.manifest_id) : [];
  res.render('tracking/trip', { title: 'Trip ' + (t.vehicle_no || t.mobile), t: tr.enrich(t), pings: tr.pings(t.id).reverse(), grs, STATUS: tr.STATUS, mode: tr.config().mode });
});
router.post('/:id/locate', asUser(async (req, res) => {
  const r = await tr.locate(Number(req.params.id), 'MANUAL');
  req.flash(r.point ? 'success' : 'error', r.point ? `Location: ${r.point.place || r.point.lat + ', ' + r.point.lng} at ${r.point.at}.` : r.t.status === 'TRACKING' ? 'No location this time — the phone may be switched off or out of coverage.' : `Still ${tr.STATUS[r.t.status].toLowerCase()}.`);
  res.redirect('/tracking/' + req.params.id);
}));
router.post('/:id/stop', asUser(async (req, res) => {
  const t = await tr.stop(Number(req.params.id), req.session.user.id, req.body.reason);
  h.audit(req, 'TRACKING_STOP', 'tracking_trips', t.id, { reason: t.stop_reason });
  req.flash('success', `Tracking stopped for ${t.vehicle_no || t.mobile}. The trail is kept.`); res.redirect('/tracking/' + t.id);
}));
module.exports = router;
