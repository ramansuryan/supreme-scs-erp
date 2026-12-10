// Proof of delivery (POD) entry and upload
const router = require('express').Router();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError, branchClause } = require('../lib/auth');

const DIR = path.join(process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data'), 'uploads', 'pod');
fs.mkdirSync(DIR, { recursive: true });
const TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'application/pdf': '.pdf' };
const upload = multer({
  storage: multer.diskStorage({
    destination: DIR,
    filename: (req, file, cb) => cb(null, `${req.params.id}-${crypto.randomBytes(6).toString('hex')}${TYPES[file.mimetype]}`),
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(TYPES[file.mimetype] ? null : userError('POD must be a JPG, PNG or PDF file.'), !!TYPES[file.mimetype]),
});

router.get('/', requirePerm('ops', 'reports'), (req, res) => {
  const q = String(req.query.q || '').trim();
  const show = req.query.show === 'all' ? 'all' : 'pending';
  const bc = branchClause(req, ['g.dest_branch_id', 'g.origin_branch_id']);
  const where = [bc.sql, `g.status = 'DELIVERED'`]; const params = [...bc.params];
  if (show === 'pending') where.push(`g.pod_status = 'PENDING'`);
  if (q) { where.push('(g.gr_no LIKE ? OR g.consignee_name LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
  const rows = db.prepare(`SELECT g.*, ob.code AS origin_code, db2.code AS dest_code, c.name AS customer_name FROM grs g
    JOIN branches ob ON ob.id = g.origin_branch_id JOIN branches db2 ON db2.id = g.dest_branch_id LEFT JOIN customers c ON c.id = g.customer_id
    WHERE ${where.join(' AND ')} ORDER BY g.delivered_at LIMIT 500`).all(...params);
  res.render('pod', { title: 'POD Entry', rows, q, show, today: h.today() });
});

router.post('/:id', requirePerm('ops'), upload.single('pod_file'), (req, res) => {
  const g = db.prepare(`SELECT * FROM grs WHERE id = ? AND status = 'DELIVERED'`).get(req.params.id);
  if (!g) throw userError('GR is not delivered yet.');
  const date = req.body.pod_date || h.today();
  if (date < String(g.delivered_at || '').slice(0, 10)) throw userError('POD date cannot be before the delivery date.');
  const received = req.body.pod_received_packages === undefined ? g.packages : Math.max(0, Math.round(h.num(req.body.pod_received_packages)));
  const lost = Math.max(0, Math.round(h.num(req.body.pod_lost_packages)));
  const damaged = Math.max(0, Math.round(h.num(req.body.pod_damaged_packages)));
  if (received > g.packages) throw userError(`Received packages cannot exceed booked packages (${g.packages}).`);
  if (lost > g.packages) throw userError(`Lost packages cannot exceed booked packages (${g.packages}).`);
  if (damaged > received) throw userError('Damaged packages cannot exceed received packages.');
  if (received + lost > g.packages) throw userError('Received and lost packages together cannot exceed booked packages.');
  const file = req.file ? req.file.filename : g.pod_file;
  if (req.file && g.pod_file) fs.rm(path.join(DIR, g.pod_file), () => {});
  db.prepare(`UPDATE grs SET pod_status = 'RECEIVED', pod_date = ?, pod_remarks = ?, pod_file = ?,
    pod_received_packages = ?, pod_lost_packages = ?, pod_damaged_packages = ? WHERE id = ?`)
    .run(date, (req.body.pod_remarks || '').trim() || null, file, received, lost, damaged, g.id);
  h.grEvent(req, g.id, 'POD_RECEIVED', req.session.branchId, req.file ? 'POD uploaded' : null);
  h.audit(req, 'POD', 'grs', g.id);
  req.flash('success', `POD saved for ${g.gr_no}.`);
  res.redirect('/pod' + (req.query.back ? '?' + new URLSearchParams({ q: req.query.back }) : ''));
});

router.get('/:id/file', (req, res) => {
  const g = db.prepare('SELECT pod_file FROM grs WHERE id = ?').get(req.params.id);
  if (!g || !g.pod_file) throw userError('No POD file', 404);
  res.sendFile(path.join(DIR, path.basename(g.pod_file)));
});

module.exports = router;
