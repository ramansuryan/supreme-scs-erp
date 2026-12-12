// User management (admin only)
const router = require('express').Router();
const bcrypt = require('bcryptjs');
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('users'));

router.get('/', (req, res) => {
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
// ---------- Login security: approved devices, lock-out, inactivity ----------
const sec = require('../lib/security');
router.get('/security', (req, res) => {
  const me = sec.deviceOf(req);
  res.render('users/security', { title: 'Devices & login security', s: sec.settings(), devices: sec.devicesList(), attempts: sec.attempts(40), me: me ? me.id : null,
    users: db.prepare('SELECT id, name, username, device_check, locked_until FROM users WHERE active = 1 ORDER BY name').all() });
});
router.post('/security', (req, res) => {
  const before = sec.settings().device_check;
  sec.saveSettings(req.body, req.session.user.id);
  let note = '';
  if (sec.settings().device_check === 'ON' && before !== 'ON') { const d = sec.approveCurrentFor(req, res, req.session.user); note = ` This computer (D-${d.id}) is approved for you, so you stay logged in.`; }
  h.audit(req, 'SECURITY_SETTINGS', 'security_settings', 1, sec.settings());
  req.flash('success', 'Login security saved.' + note); res.redirect('/users/security');
});
const devId = (req) => { const id = Number(req.params.did); if (!db.prepare('SELECT 1 FROM devices WHERE id = ?').get(id)) throw userError('Device not found', 404); return id; };
router.post('/devices/:did/approve', (req, res) => {
  const id = devId(req); const userId = Number(req.body.user_id) || null; const allUsers = req.body.all_users === '1';
  if (!userId && !allUsers) throw userError('Choose the user, or approve the computer for everyone.');
  sec.approve(id, { userId, allUsers, name: String(req.body.name || '').trim() || null }, req.session.user.id);
  h.audit(req, 'DEVICE_APPROVE', 'devices', id, { user_id: userId, all_users: allUsers });
  req.flash('success', `Device D-${id} approved${allUsers ? ' for everyone using it' : ''}. The user can log in from it now.`); res.redirect('/users/security');
});
router.post('/devices/:did/reject', (req, res) => {
  const id = devId(req); sec.reject(id, Number(req.body.user_id), req.session.user.id);
  h.audit(req, 'DEVICE_REJECT', 'devices', id, { user_id: Number(req.body.user_id) }); req.flash('success', `Request on D-${id} refused.`); res.redirect('/users/security');
});
router.post('/devices/:did/revoke', (req, res) => {
  const id = devId(req); sec.revoke(id, req.body.reason, req.session.user.id);
  h.audit(req, 'DEVICE_REVOKE', 'devices', id, { reason: req.body.reason });
  req.flash('success', `Device D-${id} blocked. Anyone logged in on it is logged out at their next click.`); res.redirect('/users/security');
});
router.post('/devices/:did/rename', (req, res) => { const id = devId(req); sec.rename(id, req.body.name); h.audit(req, 'DEVICE_RENAME', 'devices', id, { name: req.body.name }); res.redirect('/users/security'); });
// ---------- OTP at login ----------
const otpL = require('../lib/otp');
router.get('/otp', (req, res) => {
  const c = otpL.config(); const users = db.prepare('SELECT * FROM users WHERE active = 1 ORDER BY name').all();
  const missing = users.filter((u) => otpL.needsOtp(u) && !otpL.channelsFor(u).length);
  res.render('users/otp', { title: 'OTP at login', c: { ...c, sms_key: undefined, smtp_pass: undefined, has_key: !!c.sms_key, has_pass: !!c.smtp_pass }, PRESETS: otpL.PRESETS, missing, recent: otpL.recent(40),
    me: db.prepare('SELECT phone, email FROM users WHERE id = ?').get(req.session.user.id) });
});
router.post('/otp', (req, res) => {
  const b = req.body;
  ['sms_headers', 'sms_body'].forEach((k) => { const v = String(b[k] || '').trim(); if (v) { try { JSON.parse(v.replace(/\{\{\w+\}\}/g, 'x')); } catch (e) { throw userError(`${k === 'sms_headers' ? 'SMS headers' : 'SMS body'} must be JSON, e.g. {"authkey":"{{key}}"}.`); } } });
  if (b.sms_url && !/^https?:\/\/\S+$/.test(String(b.sms_url).trim())) throw userError('The SMS gateway address must start with https://');
  const wasOn = otpL.config().required === 'ON';
  otpL.saveConfig({ ...b, test_mode: b.test_mode || '0', sms_enabled: b.sms_enabled || '0', email_enabled: b.email_enabled || '0', smtp_secure: b.smtp_secure || '0' }, req.session.user.id);
  const c = otpL.config();
  if (c.required === 'ON' && !c.sms_enabled && !c.email_enabled && !c.test_mode) { otpL.saveConfig({ required: 'OFF' }, req.session.user.id); throw userError('Switch on SMS or email (or practice mode) before making OTP compulsory.'); }
  h.audit(req, 'OTP_SETTINGS', 'otp_config', 1, { required: c.required, sms: c.sms_enabled, email: c.email_enabled, practice: c.test_mode, provider: c.sms_provider });
  const missing = db.prepare('SELECT * FROM users WHERE active = 1').all().filter((u) => otpL.needsOtp(u) && !otpL.channelsFor(u).length);
  req.flash(missing.length ? 'error' : 'success', `OTP settings saved.${c.required === 'ON' && !wasOn ? ' Every login now asks for a code.' : ''}${missing.length ? ` ${missing.length} user${missing.length > 1 ? 's have' : ' has'} no mobile / email the code can go to and cannot log in until one is added: ${missing.map((u) => u.name).join(', ')}.` : ''}`);
  res.redirect('/users/otp');
});
router.post('/otp/test', async (req, res) => {
  const me = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user.id); const ch = req.body.channel === 'EMAIL' ? 'EMAIL' : 'SMS';
  try { const to = await otpL.testSend(me, ch); req.flash('success', `Test ${ch === 'SMS' ? 'SMS' : 'email'} sent to ${to} (code 123456). Check it arrived.`); } catch (e) { if (!(e instanceof otpL.OtpError)) throw e; req.flash('error', e.message); }
  res.redirect('/users/otp');
});
router.post('/:id/unlock', (req, res) => {
  sec.unlock(Number(req.params.id)); h.audit(req, 'USER_UNLOCK', 'users', Number(req.params.id));
  req.flash('success', 'Login unlocked.'); res.redirect(req.get('referer') && new URL(req.get('referer')).host === req.get('host') ? req.get('referer') : '/users');
});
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
    active: b.active ? 1 : 0, device_check: ['DEFAULT', 'ON', 'OFF'].includes(b.device_check) ? b.device_check : 'DEFAULT', otp_check: ['DEFAULT', 'ON', 'OFF'].includes(b.otp_check) ? b.otp_check : 'DEFAULT',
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
      db.prepare('UPDATE users SET username=?, name=?, role=?, branch_id=?, phone=?, email=?, active=?, device_check=?, otp_check=? WHERE id=?')
        .run(data.username, data.name, data.role, data.branch_id, data.phone, data.email, data.active, data.device_check, data.otp_check, id);
      if (pw) db.prepare('UPDATE users SET password_hash = ?, must_change_pw = 1 WHERE id = ?').run(bcrypt.hashSync(pw, 10), id);
      h.audit(req, 'UPDATE', 'users', id, { ...data, password_reset: !!pw });
    } else {
      const r = db.prepare('INSERT INTO users(username, password_hash, name, role, branch_id, phone, email, active, device_check, otp_check, must_change_pw) VALUES (?,?,?,?,?,?,?,?,?,?,1)')
        .run(data.username, bcrypt.hashSync(pw, 10), data.name, data.role, data.branch_id, data.phone, data.email, data.active, data.device_check, data.otp_check);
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
