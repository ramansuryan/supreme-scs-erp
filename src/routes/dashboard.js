const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');

router.get('/', (req, res) => {
  const br = req.session.branchId;
  const all = h.allBranches(req.session.user);
  const t = h.today();
  const monthStart = t.slice(0, 8) + '01';
  const scope = all ? '1=1' : '(g.origin_branch_id = ? OR g.dest_branch_id = ?)';
  const sp = all ? [] : [br, br];
  const one = (sql, ...p) => db.prepare(sql).get(...p);

  const s = {
    todayGR: one(`SELECT COUNT(*) n, COALESCE(SUM(sub_total),0) amt FROM grs g WHERE ${scope} AND gr_date = ? AND cancelled = 0`, ...sp, t),
    monthGR: one(`SELECT COUNT(*) n, COALESCE(SUM(sub_total),0) amt, COALESCE(SUM(charged_weight),0) wt FROM grs g WHERE ${scope} AND gr_date >= ? AND cancelled = 0`, ...sp, monthStart),
    stock: one(`SELECT COUNT(*) n FROM grs WHERE current_branch_id = ? AND status IN ('BOOKED','AT_BRANCH') AND cancelled = 0`, br),
    incoming: one(`SELECT COUNT(*) n FROM manifests WHERE to_branch_id = ? AND status = 'DISPATCHED' AND cancelled = 0`, br),
    godown: one(`SELECT COUNT(*) n FROM grs WHERE current_branch_id = ? AND status = 'ARRIVED' AND cancelled = 0`, br),
    pendingPod: one(`SELECT COUNT(*) n FROM grs g WHERE ${scope} AND status = 'DELIVERED' AND pod_status = 'PENDING'`, ...sp),
    unbilled: one(`SELECT COUNT(*) n, COALESCE(SUM(total),0) amt FROM grs WHERE payment_type = 'TBB' AND bill_id IS NULL AND acc_hold = 0 AND cancelled = 0`),
    outstanding: one(`SELECT COALESCE(SUM(total - received),0) amt, COALESCE(SUM(CASE WHEN due_date < ? THEN total - received ELSE 0 END),0) overdue FROM bills WHERE cancelled = 0`, t),
    lhcDue: one(`SELECT COALESCE(SUM(net_payable - advance_paid - balance_paid),0) amt, COUNT(*) n FROM lhcs WHERE cancelled = 0 AND acc_hold = 0 AND net_payable - advance_paid - balance_paid > 0.005`),
  };
  const trend = db.prepare(`SELECT gr_date d, COUNT(*) n, COALESCE(SUM(sub_total),0) amt FROM grs g WHERE ${scope} AND cancelled = 0 AND gr_date >= ? GROUP BY gr_date ORDER BY gr_date`).all(...sp, h.addDays(t, -13));
  const days = []; for (let i = 13; i >= 0; i--) { const d = h.addDays(t, -i); const r = trend.find((x) => x.d === d); days.push({ d, n: r ? r.n : 0, amt: r ? r.amt : 0 }); }
  const topCustomers = db.prepare(`SELECT c.name, COUNT(*) n, SUM(g.sub_total) amt FROM grs g JOIN customers c ON c.id = g.customer_id
    WHERE ${scope} AND g.cancelled = 0 AND g.gr_date >= ? GROUP BY c.id ORDER BY amt DESC LIMIT 5`).all(...sp, monthStart);
  const in30 = h.addDays(t, 30);
  const alerts = [
    ...db.prepare(`SELECT number AS what, 'Insurance' AS doc, insurance_expiry AS exp FROM vehicles WHERE active = 1 AND insurance_expiry IS NOT NULL AND insurance_expiry <= ?
      UNION ALL SELECT number, 'Fitness', fitness_expiry FROM vehicles WHERE active = 1 AND fitness_expiry IS NOT NULL AND fitness_expiry <= ?
      UNION ALL SELECT number, 'Permit', permit_expiry FROM vehicles WHERE active = 1 AND permit_expiry IS NOT NULL AND permit_expiry <= ?
      UNION ALL SELECT name, 'Driving licence', license_expiry FROM drivers WHERE active = 1 AND license_expiry IS NOT NULL AND license_expiry <= ?
      ORDER BY exp LIMIT 20`).all(in30, in30, in30, in30),
  ];
  const ewb = db.prepare(`SELECT id, gr_no, ewaybill_no, ewaybill_expiry FROM grs g WHERE ${scope} AND cancelled = 0 AND status NOT IN ('DELIVERED','CANCELLED')
    AND ewaybill_expiry IS NOT NULL AND ewaybill_expiry <= ? ORDER BY ewaybill_expiry LIMIT 20`).all(...sp, h.addDays(t, 1));
  const defaultPw = db.prepare(`SELECT must_change_pw FROM users WHERE id = ?`).get(req.session.user.id);
  if (h.can(req.session.user, 'users')) { const n = require('../lib/security').pendingCount(); if (n) alerts.push({ text: `${n} computer${n > 1 ? 's' : ''} waiting for approval to use the ERP`, link: '/users/security', icon: 'pc-display' }); }
  if (h.can(req.session.user, 'tracking')) require('../lib/tracking').active().filter((t) => t.alerts.length).forEach((t) => alerts.push({ text: `Tracking — ${t.vehicle_no || t.mobile}: ${t.alerts.join('; ')}`, link: '/tracking/' + t.id }));
  if (h.can(req.session.user, 'agreements')) require('../lib/warehouse').agreementAlerts().forEach((a) => alerts.push({ what: `${a.warehouse_name} (${a.party_name})`, doc: 'Warehouse agreement', exp: a.end_date, link: '/warehouse/agreement/' + a.id }));
  res.render('dashboard', { title: 'Dashboard', s, days, topCustomers, alerts, ewb, maxDay: Math.max(1, ...days.map((d) => d.amt)), defaultPw });
});

module.exports = router;
