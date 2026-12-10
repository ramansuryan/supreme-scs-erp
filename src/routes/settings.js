// Company settings (shown on prints)
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm } = require('../lib/auth');

router.use(requirePerm('users'));
const FIELDS = ['name', 'address', 'pin', 'gstin', 'pan', 'phone', 'email', 'bank_name', 'bank_ac', 'bank_ifsc', 'terms'];
router.get('/', (req, res) => {
  const audit = db.prepare(`SELECT a.*, u.username FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 100`).all();
  res.render('settings', { title: 'Company settings', audit });
});
router.post('/', (req, res) => {
  const vals = FIELDS.map((f) => String(req.body[f] || '').trim());
  if (!vals[0]) { req.flash('error', 'Company name is required.'); return res.redirect('/settings'); }
  db.prepare(`UPDATE company SET ${FIELDS.map((f) => f + ' = ?').join(', ')} WHERE id = 1`).run(...vals);
  db.prepare('UPDATE company SET expense_docs_required = ? WHERE id = 1').run(req.body.expense_docs_required ? 1 : 0);
  h.audit(req, 'UPDATE', 'company', 1);
  req.flash('success', 'Company settings saved.');
  res.redirect('/settings');
});
module.exports = router;
