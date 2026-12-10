// User management (admin only)
const router = require('express').Router();
const bcrypt = require('bcryptjs');
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('users'));

router.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  const rows = db.prepare(`SELECT u.*, b.name AS branch_name FROM users u LEFT JOIN branches b ON b.id = u.branch_id ORDER BY u.active DESC, u.name`).all();
  res.render('users/list', { title: 'Users & Roles', rows });
});
// ---------- Roles & rights ----------
const rights = require('../lib/rights');
router.get('/roles', (req, res) => {
  const counts = new Map(db.prepare('SELECT role, COUNT(*) n FROM users WHERE active = 1 GROUP BY role').all().map((r) => [r.role, r.n]));
  res.render('users/roles', { title: 'Roles & rights', roles: [...rights.roles().values()], counts, RIGHTS: rights.RIGHTS });
});
router.get('/roles/new', (req, res) => res.render('users/role-form', { title: 'New role', r: { code: '', label: '', perms: [], all_branches: 0 }, isNew: true, RIGHTS: rights.RIGHTS, error: null }));
router.get('/roles/:code', (req, res) => {
  const r = rights.getRole(req.params.code);
  if (!r) throw userError('Role not found', 404);
  res.render('users/role-form', { title: 'Role: ' + r.label, r, isNew: false, RIGHTS: rights.RIGHTS, error: null });
});
router.post('/roles/:code', (req, res) => {
  const isNew = req.params.code === 'new';
  const code = isNew ? String(req.body.code || '').trim().toUpperCase().replace(/[^A-Z0-9_]/g, '') : req.params.code;
  const ex = rights.getRole(code);
  const perms = rights.ALL_KEYS.filter((k) => req.body['p_' + k]);
  const r = { code, label: String(req.body.label || '').trim(), perms, all_branches: req.body.all_branches ? 1 : 0 };
  try {
    if (code === 'ADMIN') throw userError('The Administrator role always has every right and cannot be changed.');
    if (!r.label) throw userError('Enter the role name.');
    if (isNew) {
      if (!/^[A-Z0-9_]{3,20}$/.test(code)) throw userError('Role code: 3–20 letters, numbers or _.');
      if (ex) throw userError('A role with this code already exists.');
      db.prepare('INSERT INTO roles(code, label, all_branches, perms) VALUES (?,?,?,?)').run(code, r.label, r.all_branches, JSON.stringify(perms));
    } else {
      if (!ex) throw userError('Role not found', 404);
      db.prepare(`UPDATE roles SET label = ?, all_branches = ?, perms = ?, updated_at = datetime('now','localtime') WHERE code = ?`).run(r.label, r.all_branches, JSON.stringify(perms), code);
    }
    rights.clearCache();
    h.audit(req, isNew ? 'CREATE' : 'UPDATE', 'roles', null, r);
  } catch (e) {
    if (!e.userMessage) throw e;
    return res.status(400).render('users/role-form', { title: 'Role', r, isNew, RIGHTS: rights.RIGHTS, error: e.userMessage });
  }
  req.flash('success', `Role "${r.label}" saved. Users with this role get the new rights on their next page.`);
  res.redirect('/users/roles');
});
router.post('/roles/:code/delete', (req, res) => {
  const r = rights.getRole(req.params.code);
  if (!r || r.system) throw userError('Built-in roles cannot be deleted.');
  if (db.prepare('SELECT 1 FROM users WHERE role = ?').get(r.code)) throw userError('Move its users to another role first.');
  db.prepare('DELETE FROM roles WHERE code = ?').run(r.code); rights.clearCache();
  h.audit(req, 'DELETE', 'roles', null, { code: r.code });
  req.flash('success', 'Role deleted.'); res.redirect('/users/roles');
});

router.get('/new', (req, res) => res.render('users/form', { title: 'New user', row: { active: 1 }, error: null }));
router.get('/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
  if (!row) throw userError('User not found', 404);
  res.render('users/form', { title: 'User: ' + row.name, row, error: null });
});

function save(req, res, id) {
  const b = req.body;
  const data = {
    username: String(b.username || '').trim().toLowerCase(),
    name: String(b.name || '').trim(),
    role: b.role, branch_id: Number(b.branch_id) || null,
    phone: (b.phone || '').trim() || null, email: (b.email || '').trim() || null,
    active: b.active ? 1 : 0,
  };
  try {
    if (!/^[a-z0-9._-]{3,30}$/.test(data.username)) throw userError('Username: 3–30 characters, letters, numbers, dot, dash or underscore.');
    if (!data.name) throw userError('Name is required.');
    if (!h.ROLES[data.role]) throw userError('Choose a role.');
    if (!data.branch_id) throw userError('Choose a branch.');
    if (id && id === req.session.user.id && (!data.active || data.role !== 'ADMIN')) throw userError('You cannot deactivate yourself or remove your own admin role.');
    const pw = String(b.password || '');
    if (!id && pw.length < 8) throw userError('Password must be at least 8 characters.');
    if (pw && pw.length < 8) throw userError('Password must be at least 8 characters.');
    if (id) {
      db.prepare('UPDATE users SET username=?, name=?, role=?, branch_id=?, phone=?, email=?, active=? WHERE id=?')
        .run(data.username, data.name, data.role, data.branch_id, data.phone, data.email, data.active, id);
      if (pw) db.prepare('UPDATE users SET password_hash = ?, must_change_pw = 1 WHERE id = ?').run(bcrypt.hashSync(pw, 10), id);
      h.audit(req, 'UPDATE', 'users', id, { ...data, password_reset: !!pw });
    } else {
      const r = db.prepare('INSERT INTO users(username, password_hash, name, role, branch_id, phone, email, active, must_change_pw) VALUES (?,?,?,?,?,?,?,?,0)')
        .run(data.username, bcrypt.hashSync(pw, 10), data.name, data.role, data.branch_id, data.phone, data.email, data.active);
      h.audit(req, 'CREATE', 'users', r.lastInsertRowid, data);
    }
  } catch (e) {
    const msg = e.userMessage || (/UNIQUE/.test(e.message) ? 'That username is taken.' : null);
    if (!msg) throw e;
    return res.status(400).render('users/form', { title: 'User', row: { ...data, id }, error: msg });
  }
  req.flash('success', 'User saved.');
  res.redirect('/users');
}
router.post('/new', (req, res) => save(req, res, null));
router.post('/:id', (req, res) => save(req, res, Number(req.params.id)));

module.exports = router;
