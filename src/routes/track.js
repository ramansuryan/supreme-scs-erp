// Public consignment tracking (no login, limited details)
const router = require('express').Router();
const db = require('../db');

router.get('/', (req, res) => {
  const q = String(req.query.gr || '').trim().toUpperCase().slice(0, 40);
  let g = null; let events = [];
  if (q) {
    g = db.prepare(`SELECT g.id, g.gr_no, g.gr_date, g.status, g.packages, g.delivered_at, g.pod_status, g.cancelled,
      ob.city AS origin_city, ob.name AS origin_name, db2.city AS dest_city, db2.name AS dest_name
      FROM grs g JOIN branches ob ON ob.id = g.origin_branch_id JOIN branches db2 ON db2.id = g.dest_branch_id WHERE upper(g.gr_no) = ?`).get(q);
    if (g) events = db.prepare(`SELECT e.event, e.at, b.name AS branch_name FROM gr_events e LEFT JOIN branches b ON b.id = e.branch_id
      WHERE e.gr_id = ? AND e.event NOT IN ('EDITED') ORDER BY e.id`).all(g.id);
  }
  const live = g && !g.cancelled ? require('../lib/tracking').forGr(g.id) : null;
  res.render('track', { title: 'Track consignment', q, g, events, live: live && live.last_place ? { place: live.last_place, at: live.last_at } : null });
});
module.exports = router;
