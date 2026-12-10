// Open, add and remove supporting documents of expenses and vouchers
const router = require('express').Router();
const fs = require('fs');
const db = require('../db');
const h = require('../lib/helpers');
const att = require('../lib/attachments');
const { userError } = require('../lib/auth');

function owner(req, entity, id) {
  const u = req.session.user;
  if (entity === 'expense') {
    const e = db.prepare('SELECT e.*, a.name AS head FROM expenses e JOIN accounts a ON a.id = e.account_id WHERE e.id = ?').get(id);
    if (!e) throw userError('Expense not found', 404);
    if (!['expenses', 'expense_approve', 'accounts'].some((p) => h.can(u, p))) throw userError('Your role does not have access to these documents.', 403);
    if (!h.allBranches(u) && e.branch_id !== req.session.branchId && !h.can(u, 'accounts')) throw userError('This expense belongs to another branch.', 403);
    return { title: `Expense ${e.exp_no}`, sub: `${h.fmtDate(e.exp_date)} · ${e.head} · ${e.payee || ''} · ₹${h.money(e.amount + e.gst_amount)}`, back: '/expenses#e' + e.id,
      canAdd: e.status !== 'REJECTED', canRemove: e.status === 'PENDING' || h.can(u, 'expense_approve') };
  }
  if (entity === 'voucher') {
    const v = db.prepare('SELECT * FROM vouchers WHERE id = ?').get(id);
    if (!v) throw userError('Voucher not found', 404);
    if (!h.can(u, 'accounts')) throw userError('Your role does not have access to these documents.', 403);
    return { title: `Voucher ${v.voucher_no}`, sub: `${h.fmtDate(v.vdate)} · ${v.vtype} · ₹${h.money(v.amount)} · ${v.narration || ''}`, back: '/accounts/vouchers/' + v.id, canAdd: !v.cancelled, canRemove: h.can(u, 'voucher_cancel') };
  }
  if (entity === 'agreement') {
    const a = db.prepare('SELECT a.*, w.name AS wname FROM warehouse_agreements a JOIN warehouses w ON w.id = a.warehouse_id WHERE a.id = ?').get(id);
    if (!a) throw userError('Agreement not found', 404);
    if (!h.can(u, 'agreements')) throw userError('Warehouse agreements are confidential. Ask the administrator for the "Agreements" right.', 403);
    return { title: `Agreement — ${a.wname}`, sub: `${a.party_name}${a.agreement_no ? ' · ' + a.agreement_no : ''} · ${h.fmtDate(a.start_date)} to ${h.fmtDate(a.end_date)}`, back: '/warehouse/agreement/' + a.id,
      canAdd: true, canRemove: true };
  }
  if (entity === 'arrival_claim') {
    const c = db.prepare(`SELECT c.id, c.manifest_id, m.manifest_no, m.to_branch_id, m.cancelled
      FROM manifest_damage_claims c JOIN manifests m ON m.id = c.manifest_id WHERE c.id = ?`).get(id);
    if (!c) throw userError('Arrival damage claim not found', 404);
    if (!h.can(u, 'ops')) throw userError('Your role does not have access to these documents.', 403);
    if (!h.allBranches(u) && c.to_branch_id !== req.session.branchId) throw userError('This arrival claim belongs to another branch.', 403);
    return { title: `Damage claim — ${c.manifest_no}`, sub: 'Arrival damage claim documents', back: `/arrival/inscan-long-route?tab=arrived`,
      canAdd: !c.cancelled, canRemove: h.can(u, 'manifest_cancel') };
  }
  if (entity === 'pod') {
    const g = db.prepare('SELECT * FROM grs WHERE id = ?').get(id);
    if (!g) throw userError('POD not found', 404);
    if (!h.can(u, 'ops')) throw userError('Your role does not have access to POD documents.', 403);
    if (!h.allBranches(u) && g.dest_branch_id !== req.session.branchId && g.origin_branch_id !== req.session.branchId)
      throw userError('This POD belongs to another branch.', 403);
    return { title: `POD — ${g.gr_no}`, sub: 'POD supporting documents', back: `/pod?tab=entry&id=${g.id}`,
      canAdd: true, canRemove: h.can(u, 'ops') };
  }
  throw userError('Not found', 404);
}
const entityOf = (e) => { if (!['expense', 'voucher', 'agreement', 'arrival_claim', 'pod'].includes(e)) throw userError('Not found', 404); return e; };

router.get('/file/:fid', (req, res) => {
  const a = att.get(req.params.fid);
  if (!a || a.removed) throw userError('Document not found', 404);
  owner(req, a.entity, a.entity_id);
  if (a.entity === 'agreement') h.audit(req, 'VIEW_DOC', 'warehouse_agreements', a.entity_id, { file: a.original_name });
  if (!fs.existsSync(att.filePath(a))) throw userError('The file is missing from the server. Restore the data/uploads folder from a backup.', 404);
  res.setHeader('Content-Type', a.mime || 'application/octet-stream');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const inline = /^(application\/pdf|image\/)/.test(a.mime || '');
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.original_name)}`);
  if (inline && a.mime !== 'application/pdf') res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'");
  fs.createReadStream(att.filePath(a)).pipe(res);
});
// Link used in Excel: one document opens straight away, several show the list
router.get('/:entity/:id', (req, res) => {
  const entity = entityOf(req.params.entity); const id = Number(req.params.id);
  const o = owner(req, entity, id); const files = att.list(entity, id);
  if (files.length === 1 && !req.query.list) return res.redirect('/docs/file/' + files[0].id);
  res.render('docs', { title: o.title, o, files, entity, id });
});
router.post('/:entity/:id', att.accept('docs'), (req, res) => {
  const entity = entityOf(req.params.entity); const id = Number(req.params.id);
  const o = owner(req, entity, id);
  if (!o.canAdd) throw userError('Documents cannot be added to a rejected or cancelled entry.');
  if (!req.files || !req.files.length) throw userError('Choose a PDF, image, Excel or Word file (up to 10 MB).');
  att.save(entity, id, req.files, req.session.user.id);
  h.audit(req, 'ATTACH', entity, id, { files: req.files.map((f) => f.originalname) });
  req.flash('success', `${req.files.length} document${req.files.length > 1 ? 's' : ''} attached.`);
  res.redirect(`/docs/${entity}/${id}?list=1`);
});
router.post('/file/:fid/remove', (req, res) => {
  const a = att.get(req.params.fid);
  if (!a || a.removed) throw userError('Document not found', 404);
  const o = owner(req, a.entity, a.entity_id);
  if (!o.canRemove) throw userError('Only accounts can remove a document from an approved entry.', 403);
  const why = String(req.body.reason || '').trim();
  if (!why) throw userError('Give the reason for removing the document.');
  db.prepare(`UPDATE attachments SET removed = 1, removed_by = ?, removed_at = datetime('now','localtime'), removed_reason = ? WHERE id = ?`).run(req.session.user.id, why, a.id);
  h.audit(req, 'DETACH', a.entity, a.entity_id, { file: a.original_name, reason: why });
  req.flash('success', 'Document removed from the entry (kept on the server for the audit trail).');
  res.redirect(`/docs/${a.entity}/${a.entity_id}?list=1`);
});
module.exports = router;
