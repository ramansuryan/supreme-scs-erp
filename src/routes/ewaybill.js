// E-way bill Part B: list of consignments moved on a vehicle, update the vehicle on the portal, check validity
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const gov = require('../lib/gov-api');
const ewbApi = require('../lib/ewb-api');
const acc = require('../lib/accounts');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('ewaybill'));
const isD = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
const scope = (req) => (h.allBranches(req.session.user) ? null : [req.session.branchId]);
const needOn = () => { if (gov.config('EWB').mode === 'OFF') throw userError('The e-way bill API is switched off. An administrator can set it up under Settings → Government portals.'); };
const back = (req, fallback) => { const r = req.get('referer') || ''; return /^https?:\/\/[^/]+\/(ewaybill|manifest|drs|gr)\b/.test(r) ? r : fallback; };
function flashResult(req, r) {
  if (r.ok.length) req.flash('success', `Part B updated on the e-way bill portal for ${r.ok.length} e-way bill${r.ok.length > 1 ? 's' : ''}: ${r.ok.map((x) => `${x.gr_no} (${x.ewbNo} → ${x.vehicleNo}${x.validUpto ? ', valid till ' + x.validUpto : ''})`).join(', ')}.`);
  if (r.failed.length) req.flash('error', `${r.failed.length} not updated — ${r.failed.map((x) => `${x.gr_no} ${x.ewbNo}: ${x.error}`).join(' | ')}`);
  if (!r.ok.length && !r.failed.length) req.flash('success', 'Nothing pending — every e-way bill on it already carries this vehicle.');
}
const overrides = (b) => ({ reason_code: ['1', '2', '3', '4'].includes(b.reason_code) ? b.reason_code : undefined, reason_rem: String(b.reason_rem || '').trim() || undefined,
  from_place: String(b.from_place || '').trim() || undefined });

router.get('/', (req, res) => {
  const t = h.today(); const q = req.query;
  const from = isD(q.from) ? q.from : h.addDays(t, -7); const to = isD(q.to) ? q.to : t;
  const status = ['PENDING', 'DONE', 'ALL'].includes(q.status) ? q.status : 'PENDING';
  let rows = ewbApi.movements({ from, to, status, branchIds: scope(req) });
  if (q.q) { const s = q.q.trim().toUpperCase(); rows = rows.filter((r) => [r.gr_no, r.ewaybill_no, r.movement_no, r.vehicle_no].some((v) => String(v || '').toUpperCase().includes(s))); }
  const plans = new Map(rows.map((r) => [`${r.movement}:${r.movement_id}:${r.gr_id}`, ewbApi.plan(r)]));
  res.render('ewaybill/index', { title: 'E-way bill Part B', rows, plans, from, to, status, q, mode: gov.config('EWB').mode, MODE: gov.MODE, REASON: ewbApi.REASON, check: ewbApi.check });
});
// Ticked rows
router.post('/update', async (req, res) => {
  needOn();
  const keys = [].concat(req.body.row || []).map(String).filter((k) => /^(MANIFEST|DRS):\d+:\d+$/.test(k));
  if (!keys.length) throw userError('Tick the e-way bills to update.');
  if (keys.length > 200) throw userError('Update at most 200 at a time.');
  const sc = scope(req); const over = overrides(req.body);
  const plans = keys.map((k) => { const [mv, mid, gid] = k.split(':'); const r = ewbApi.movements({ movement: mv, movementId: Number(mid), grId: Number(gid), status: 'ALL', branchIds: sc })[0]; return r ? ewbApi.plan(r, over) : null; }).filter(Boolean);
  if (!plans.length) throw userError('Those consignments are not at your branch.');
  const r = await ewbApi.updateMany(plans, { userId: req.session.user.id, req });
  h.audit(req, 'EWB_PART_B', 'grs', null, { ok: r.ok.map((x) => x.ewbNo), failed: r.failed.length });
  flashResult(req, r); res.redirect(back(req, '/ewaybill'));
});
// Everything pending on one manifest or delivery run sheet
router.post('/movement/:mv/:id', async (req, res) => {
  needOn();
  const mv = req.params.mv === 'DRS' ? 'DRS' : req.params.mv === 'MANIFEST' ? 'MANIFEST' : null; if (!mv) throw userError('Not found', 404);
  const sc = scope(req);
  const plans = ewbApi.movements({ movement: mv, movementId: Number(req.params.id), status: 'PENDING', branchIds: sc }).map((r) => ewbApi.plan(r, overrides(req.body)));
  const r = await ewbApi.updateMany(plans, { userId: req.session.user.id, req });
  h.audit(req, 'EWB_PART_B', mv === 'DRS' ? 'drs' : 'manifests', Number(req.params.id), { ok: r.ok.map((x) => x.ewbNo), failed: r.failed.length });
  flashResult(req, r); res.redirect(back(req, mv === 'DRS' ? '/drs/' + req.params.id : '/manifest/' + req.params.id));
});
// One GR, details typed in (e.g. vehicle changed after a breakdown on the road)
router.post('/gr/:id', async (req, res) => {
  needOn();
  const g = db.prepare('SELECT * FROM grs WHERE id = ?').get(req.params.id); if (!g) throw userError('GR not found', 404);
  const sc = scope(req); const br = g.current_branch_id || g.origin_branch_id;
  if (sc && !sc.includes(br) && !sc.includes(g.origin_branch_id)) throw userError('This GR is not at your branch.', 403);
  const b = req.body; const branch = db.prepare('SELECT * FROM branches WHERE id = ?').get(Number(b.branch_id) || br);
  const last = db.prepare("SELECT COUNT(*) n FROM ewb_updates WHERE gr_id = ? AND ok = 1 AND COALESCE(action, 'PARTB') = 'PARTB'").get(g.id).n;
  const x = ewbApi.plan({ gr_id: g.id, gr_no: g.gr_no, gr_date: g.gr_date, ewaybill_no: g.ewaybill_no, vehicle_no: b.vehicle_no, branch_id: branch.id, updates_before: last, movement: null, movement_id: null },
    { ...overrides(b), vehicle_no: b.vehicle_no, from_state: Number(b.from_state) || undefined, trans_mode: ['1', '2', '3', '4'].includes(b.trans_mode) ? b.trans_mode : '1', trans_doc_no: b.trans_doc_no, vehicle_type: b.vehicle_type });
  const r = await ewbApi.updateMany([x], { userId: req.session.user.id, req });
  h.audit(req, 'EWB_PART_B', 'grs', g.id, { ok: r.ok.length, vehicle: x.vehicleNo, reason: x.reasonCode });
  flashResult(req, r); res.redirect(back(req, '/gr/' + g.id));
});
router.post('/gr/:id/details', async (req, res) => {
  needOn();
  try {
    const d = await ewbApi.details(Number(req.params.id), { userId: req.session.user.id });
    req.flash('success', `E-way bill on the portal: ${d.status === 'ACT' ? 'active' : d.status === 'CNL' ? 'CANCELLED' : d.status}${d.validUpto ? ', valid till ' + d.validUpto : ', Part B not yet entered'}${d.vehicles.length ? '; last vehicle ' + d.vehicles[d.vehicles.length - 1].vehicleNo : ''}.`);
  } catch (e) { if (!(e instanceof gov.ApiError)) throw e; req.flash('error', e.message); }
  res.redirect(back(req, '/gr/' + req.params.id));
});
// ---------- validity extension ----------
const DAY = { today: 0, tomorrow: 1 };
function expiringRows(req) {
  const t = ewbApi.istDate(new Date()); const day = req.query.day === 'tomorrow' ? 'tomorrow' : 'today';
  // "today" also shows yesterday's, which can still be extended until 8 AM
  const dates = day === 'tomorrow' ? [h.addDays(t, 1)] : [h.addDays(t, -1), t];
  return { day, rows: ewbApi.expiring({ dates, branchIds: scope(req) }) };
}
function countsOf(req) {
  const t = ewbApi.istDate(new Date());
  return { today: ewbApi.expiring({ dates: [h.addDays(t, -1), t], branchIds: scope(req) }).length, tomorrow: ewbApi.expiring({ dates: [h.addDays(t, 1)], branchIds: scope(req) }).length };
}
router.get('/expiring', (req, res) => {
  const { day, rows } = expiringRows(req);
  const plans = rows.map((r) => ({ r, x: ewbApi.extensionPlan(r, { remark: 'x' }) }));
  res.render('ewaybill/expiring', { title: 'E-way bills expiring', day, plans, mode: gov.config('EWB').mode, MODE: gov.MODE, EXT_REASON: ewbApi.EXT_REASON, check: ewbApi.checkExt, fmtIst: ewbApi.fmtIst,
    queue: ewbApi.queueList(30), counts: countsOf(req) });
});
router.post('/extend', async (req, res) => {
  needOn();
  const b = req.body; const ids = [].concat(b.gr || []).map(Number).filter(Boolean);
  if (!ids.length) throw userError('Tick the e-way bills to extend.');
  if (!ewbApi.EXT_REASON[Number(b.reason)]) throw userError('Choose the reason for the extension.');
  const remark = String(b.remark || '').trim(); if (!remark) throw userError('Give the remark (why the goods could not reach in time) — the portal requires it.');
  const t = ewbApi.istDate(new Date());
  const all = ewbApi.expiring({ dates: [h.addDays(t, -1), t, h.addDays(t, 1)], branchIds: scope(req) });
  const plans = ids.map((id) => all.find((r) => r.g.id === id)).filter(Boolean)
    .map((r) => ewbApi.extensionPlan(r, { reason: b.reason, remark, km: b['km_' + r.g.id], pincode: b['pin_' + r.g.id], vehicle_no: b['veh_' + r.g.id] }));
  if (!plans.length) throw userError('Those e-way bills are not in your list any more. Refresh the page.');
  const bad = plans.map((x) => ({ x, bad: ewbApi.checkExt(x) })).filter((p) => p.bad.length);
  if (bad.length) throw userError(`Fix these first — ${bad.map((p) => `${p.x.gr_no}: ${p.bad.join(', ')}`).join(' | ')}`);
  const now = plans.filter((x) => ewbApi.windowOf(x.expiry).state === 'OPEN'); const later = plans.filter((x) => ewbApi.windowOf(x.expiry).state === 'NOT_YET');
  const closed = plans.filter((x) => ewbApi.windowOf(x.expiry).state === 'CLOSED');
  if (now.length) {
    const r = await ewbApi.extendMany(now, { userId: req.session.user.id, req });
    if (r.ok.length) req.flash('success', `Extended on the e-way bill portal: ${r.ok.map((x) => `${x.gr_no} (${x.ewbNo}) till ${x.validUpto}`).join(', ')}.`);
    if (r.failed.length) req.flash('error', `${r.failed.length} not extended — ${r.failed.map((x) => `${x.gr_no} ${x.ewbNo}: ${x.error}`).join(' | ')}`);
  }
  if (later.length) {
    const q = ewbApi.queueExtensions(later, req.session.user.id);
    req.flash('success', `${q.length} e-way bill${q.length > 1 ? 's' : ''} will be extended automatically when the portal opens the window: ${q.map((x) => `${x.gr_no} at ${x.at}`).join(', ')}. Keep the ERP server running; the result shows on this page.`);
  }
  if (closed.length) req.flash('error', `${closed.map((x) => x.gr_no).join(', ')}: the 8-hour window after expiry has passed — the portal no longer allows extension.`);
  h.audit(req, 'EWB_EXTEND', 'grs', null, { now: now.map((x) => x.ewbNo), queued: later.map((x) => x.ewbNo), reason: b.reason, remark });
  res.redirect('/ewaybill/expiring?day=' + (req.body.day === 'tomorrow' ? 'tomorrow' : 'today'));
});
router.post('/queue/:id/cancel', (req, res) => {
  if (!ewbApi.cancelQueued(Number(req.params.id))) throw userError('Already done or cancelled.');
  h.audit(req, 'EWB_EXTEND_UNQUEUE', 'grs', null, { queue: Number(req.params.id) }); req.flash('success', 'Automatic extension cancelled.'); res.redirect('/ewaybill/expiring');
});
// Re-read validity from the portal for every e-way bill in the list (in case it was extended or updated outside the ERP)
router.post('/expiring/refresh', async (req, res) => {
  needOn();
  const t = ewbApi.istDate(new Date()); const rows = ewbApi.expiring({ dates: [h.addDays(t, -1), t, h.addDays(t, 1)], branchIds: scope(req) });
  let n = 0; const errs = [];
  for (const r of rows) { try { await ewbApi.details(r.g.id, { userId: req.session.user.id }); n++; } catch (e) { errs.push(`${r.g.gr_no}: ${e.message}`); if (e.network) break; } }
  req.flash(errs.length ? 'error' : 'success', `Validity read from the portal for ${n} e-way bill${n === 1 ? '' : 's'}.${errs.length ? ' Not read: ' + errs.join(' | ') : ''}`);
  res.redirect('/ewaybill/expiring?day=' + (req.body.day === 'tomorrow' ? 'tomorrow' : 'today'));
});
router.get('/states.json', (req, res) => res.json(acc.STATE_CODES));
module.exports = router;
