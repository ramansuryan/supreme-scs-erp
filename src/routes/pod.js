// Proof of delivery (POD) entry and upload
const router = require('express').Router();
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const db = require('../db');
const h = require('../lib/helpers');
const att = require('../lib/attachments');
const { requirePerm, userError } = require('../lib/auth');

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
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const q = String(req.query.q || '').trim();
  const show = req.query.show === 'all' ? 'all' : 'pending';
  const tab = req.query.tab === 'entry' ? 'entry' : 'search';
  const allBranches = h.allBranches(req.session.user);
  const branchId = allBranches ? Number(req.query.branch) || null : req.session.branchId;
  const where = [`g.status = 'DELIVERED'`, `g.cancelled = 0`];
  const params = [];
  if (allBranches) {
    if (branchId) { where.push('g.dest_branch_id = ?'); params.push(branchId); }
  } else {
    where.push('g.dest_branch_id = ?'); params.push(req.session.branchId);
  }
  if (show === 'pending') where.push(`g.pod_status = 'PENDING'`);
  if (q) { where.push('(g.gr_no LIKE ? OR g.consignee_name LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
  if (req.query.from) { where.push(`date(g.delivered_at) >= ?`); params.push(String(req.query.from)); }
  if (req.query.to) { where.push(`date(g.delivered_at) <= ?`); params.push(String(req.query.to)); }
  const rows = db.prepare(`SELECT g.*, ob.code AS origin_code, db2.code AS dest_code, c.name AS customer_name FROM grs g
    JOIN branches ob ON ob.id = g.origin_branch_id JOIN branches db2 ON db2.id = g.dest_branch_id LEFT JOIN customers c ON c.id = g.customer_id
    WHERE ${where.join(' AND ')} ORDER BY g.delivered_at LIMIT 500`).all(...params);
  if (req.query.export === 'csv') {
    const line = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csv = ['Branch Name','GR #','POD Date','Delivery Date','Consignee','Remarks','POD Status'].join(',');
      + '\r\n' + rows.map(g => [g.dest_code,g.gr_no,g.pod_date,g.delivered_at ? g.delivered_at.slice(0,10) : '',g.consignee_name,g.pod_remarks,g.pod_status].map(line).join(',')).join('\r\n');
    res.setHeader('Content-Type','text/csv; charset=utf-8');
    res.setHeader('Content-Disposition','attachment; filename="pod-details.csv"');
    return res.send('\ufeff' + csv);
  }
  let selected = null;
  if (req.query.gr) {
    const found = db.prepare(`SELECT g.*, ob.name AS origin_name, db2.name AS dest_name, ob.code AS origin_code, db2.code AS dest_code,
      c.name AS customer_name FROM grs g JOIN branches ob ON ob.id = g.origin_branch_id JOIN branches db2 ON db2.id = g.dest_branch_id
      LEFT JOIN customers c ON c.id = g.customer_id WHERE g.gr_no = ? AND g.status = 'DELIVERED' AND g.cancelled = 0`).get(String(req.query.gr).trim());
    if (found && (allBranches || found.dest_branch_id === req.session.branchId || found.origin_branch_id === req.session.branchId)) selected = found;
  } else if (req.query.id) {
    const found = db.prepare(`SELECT g.*, ob.name AS origin_name, db2.name AS dest_name, ob.code AS origin_code, db2.code AS dest_code,
      c.name AS customer_name FROM grs g JOIN branches ob ON ob.id = g.origin_branch_id JOIN branches db2 ON db2.id = g.dest_branch_id
      LEFT JOIN customers c ON c.id = g.customer_id WHERE g.id = ? AND g.status = 'DELIVERED' AND g.cancelled = 0`).get(Number(req.query.id));
    if (found && (allBranches || found.dest_branch_id === req.session.branchId || found.origin_branch_id === req.session.branchId)) selected = found;
  }
  const branches = allBranches ? db.prepare('SELECT id, code, name FROM branches WHERE active = 1 ORDER BY name').all() : [];
  const currentBranch = db.prepare('SELECT id, code, name FROM branches WHERE id = ?').get(req.session.branchId);
  res.render('pod', { title: 'POD Entry', rows, q, show, tab, from: req.query.from || h.today(), to: req.query.to || h.today(), today: h.today(),
    selected, branches, branchId, allBranches, currentBranch, podDocs: selected ? att.list('pod', selected.id) : [] });
});

router.post('/:id', requirePerm('ops'), upload.single('pod_file'), (req, res) => {
  const g = db.prepare(`SELECT * FROM grs WHERE id = ? AND status = 'DELIVERED'`).get(req.params.id);
  if (!g) throw userError('GR is not delivered yet.');
  if (!h.allBranches(req.session.user) && g.dest_branch_id !== req.session.branchId && g.origin_branch_id !== req.session.branchId)
    throw userError('POD entry is outside your branch access.', 403);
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
  const text = (v) => String(v || '').trim() || null;
  db.prepare(`UPDATE grs SET pod_status = 'RECEIVED', pod_date = ?, pod_remarks = ?, pod_file = ?,
    pod_received_packages = ?, pod_lost_packages = ?, pod_damaged_packages = ?, pod_received_type = ?,
    pod_delivery_by = ?, pod_relation = ?, pod_grn_no = ?, pod_id_proof_type = ?, pod_id_proof_no = ?,
    pod_with_sign = ?, pod_with_stamp = ?, pod_direct_delivery = ?, consignee_phone = COALESCE(?, consignee_phone),
    consignee_email = COALESCE(?, consignee_email), delivered_to = COALESCE(?, delivered_to) WHERE id = ?`)
    .run(date, text(req.body.pod_remarks), file, received, lost, damaged, text(req.body.pod_received_type),
      text(req.body.pod_delivery_by), text(req.body.pod_relation), text(req.body.pod_grn_no), text(req.body.pod_id_proof_type),
      text(req.body.pod_id_proof_no), req.body.pod_with_sign ? 1 : 0, req.body.pod_with_stamp ? 1 : 0,
      req.body.pod_direct_delivery ? 1 : 0, text(req.body.mobile), text(req.body.consignee_email),
      text(req.body.received_by), g.id);
  h.grEvent(req, g.id, 'POD_RECEIVED', req.session.branchId, req.file ? 'POD uploaded' : null);
  h.audit(req, 'POD', 'grs', g.id);
  req.flash('success', `POD saved for ${g.gr_no}.`);
  res.redirect('/pod?tab=entry&id=' + g.id);
});

router.get('/:id/file', (req, res) => {
  const g = db.prepare('SELECT * FROM grs WHERE id = ?').get(req.params.id);
  if (!g || !g.pod_file) throw userError('No POD file', 404);
  if (!h.allBranches(req.session.user) && g.dest_branch_id !== req.session.branchId && g.origin_branch_id !== req.session.branchId)
    throw userError('POD file is outside your branch access.', 403);
  res.sendFile(path.join(DIR, path.basename(g.pod_file)));
});

router.post('/:id/file-delete', requirePerm('ops'), (req, res) => {
  const g = db.prepare('SELECT * FROM grs WHERE id = ?').get(req.params.id);
  if (!g) throw userError('POD not found', 404);
  if (!h.allBranches(req.session.user) && g.dest_branch_id !== req.session.branchId && g.origin_branch_id !== req.session.branchId)
    throw userError('POD file is outside your branch access.', 403);
  if (g.pod_file) fs.rm(path.join(DIR, g.pod_file), () => {});
  db.prepare('UPDATE grs SET pod_file = NULL WHERE id = ?').run(g.id);
  h.audit(req, 'DELETE_POD_IMAGE', 'grs', g.id);
  req.flash('success', 'POD image deleted.');
  res.redirect('/pod?tab=entry&id=' + g.id);
});

router.post('/:id/docs', requirePerm('ops'), att.accept('docs'), (req, res) => {
  const g = db.prepare('SELECT * FROM grs WHERE id = ?').get(req.params.id);
  if (!g) throw userError('POD not found', 404);
  if (!h.allBranches(req.session.user) && g.dest_branch_id !== req.session.branchId && g.origin_branch_id !== req.session.branchId)
    throw userError('POD documents are outside your branch access.', 403);
  if (!req.files || !req.files.length) throw userError('Choose at least one POD document.');
  att.save('pod', g.id, req.files, req.session.user.id);
  h.audit(req, 'ATTACH_POD_DOC', 'grs', g.id, { files: req.files.map(f => f.originalname) });
  req.flash('success', `${req.files.length} POD document(s) added.`);
  res.redirect('/pod?tab=entry&id=' + g.id);
});

module.exports = router;
