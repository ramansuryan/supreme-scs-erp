const router = require('express').Router();
const bcrypt = require('bcryptjs');
const db = require('../db');
const h = require('../lib/helpers');

// Simple in-memory login throttle: 10 failed attempts per IP+username per 15 minutes
const attempts = new Map();
function throttled(key) {
  const a = attempts.get(key);
  if (!a) return false;
  if (Date.now() - a.first > 15 * 60 * 1000) { attempts.delete(key); return false; }
  return a.count >= 10;
}
function fail(key) {
  const a = attempts.get(key) || { count: 0, first: Date.now() };
  a.count++; attempts.set(key, a);
}

router.get('/login', (req, res) => {
  if (req.session.user) return res.redirect('/');
  res.render('login', { title: 'Login', error: null, next: req.query.next || '/' });
});

router.post('/login', (req, res, next) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const key = req.ip + '|' + username;
  const nextUrl = typeof req.body.next === 'string' && req.body.next.startsWith('/') && !req.body.next.startsWith('//') ? req.body.next : '/';
  if (throttled(key)) return res.status(429).render('login', { title: 'Login', error: 'Too many attempts. Try again in 15 minutes.', next: nextUrl });
  const u = db.prepare('SELECT * FROM users WHERE lower(username) = ? AND active = 1').get(username);
  if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) {
    fail(key);
    return res.status(401).render('login', { title: 'Login', error: 'Wrong username or password.', next: nextUrl });
  }
  attempts.delete(key);
  req.session.regenerate((err) => {
    if (err) return next(err);
    req.session.user = { id: u.id, username: u.username, name: u.name, role: u.role, branch_id: u.branch_id };
    req.session.branchId = u.branch_id;
    req.session.csrf = h.token();
    db.prepare(`UPDATE users SET last_login = datetime('now','localtime') WHERE id = ?`).run(u.id);
    h.audit(req, 'LOGIN', 'user', u.id);
    if (u.must_change_pw) { req.session.mustChange = true; return res.redirect('/password?first=1'); }
    res.redirect(nextUrl);
  });
});

router.post('/logout', (req, res) => {
  req.session.destroy(() => res.redirect('/login'));
});

const resetAttempts = new Map();
function resetThrottled(key) {
  const a = resetAttempts.get(key);
  if (!a) return false;
  if (Date.now() - a.first > 15 * 60 * 1000) { resetAttempts.delete(key); return false; }
  return a.count >= 5;
}
function resetFail(key) {
  const a = resetAttempts.get(key) || { count: 0, first: Date.now() };
  a.count++;
  resetAttempts.set(key, a);
}

router.get('/forgot-password', (req, res) => {
  if (req.session.user) return res.redirect('/');
  res.render('forgot-password', { title: 'Forgot password', error: null });
});

router.post('/forgot-password', (req, res) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const email = String(req.body.email || '').trim().toLowerCase();
  const phone = String(req.body.phone || '').replace(/\D/g, '');
  const key = req.ip + '|' + username;
  if (resetThrottled(key)) {
    return res.status(429).render('forgot-password', { title: 'Forgot password', error: 'Too many attempts. Try again in 15 minutes.' });
  }
  const u = db.prepare('SELECT * FROM users WHERE lower(username) = ? AND active = 1').get(username);
  const savedEmail = u && u.email ? String(u.email).trim().toLowerCase() : '';
  const savedPhone = u && u.phone ? String(u.phone).replace(/\D/g, '') : '';
  if (!u || !savedEmail || !savedPhone || email !== savedEmail || phone !== savedPhone) {
    resetFail(key);
    return res.status(400).render('forgot-password', { title: 'Forgot password', error: 'The username, email and phone do not match an active account.' });
  }
  resetAttempts.delete(key);
  req.session.passwordResetUserId = u.id;
  res.redirect('/reset-password');
});

router.get('/reset-password', (req, res) => {
  if (req.session.user) return res.redirect('/');
  if (!req.session.passwordResetUserId) return res.redirect('/forgot-password');
  res.render('reset-password', { title: 'Reset password', error: null });
});

router.post('/reset-password', (req, res) => {
  if (req.session.user) return res.redirect('/');
  const userId = Number(req.session.passwordResetUserId);
  if (!userId) return res.redirect('/forgot-password');
  const u = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(userId);
  if (!u) {
    delete req.session.passwordResetUserId;
    return res.redirect('/forgot-password');
  }
  const { password, confirm } = req.body;
  let error = null;
  if (!password || password.length < 8) error = 'New password must be at least 8 characters.';
  else if (password !== confirm) error = 'New passwords do not match.';
  else if (bcrypt.compareSync(String(password), u.password_hash)) error = 'New password must be different.';
  if (error) return res.render('reset-password', { title: 'Reset password', error });
  db.prepare('UPDATE users SET password_hash = ?, must_change_pw = 0 WHERE id = ?').run(bcrypt.hashSync(String(password), 10), u.id);
  h.audit(req, 'RESET_PASSWORD', 'user', u.id);
  delete req.session.passwordResetUserId;
  res.render('login', { title: 'Login', error: null, next: '/', success: 'Password reset successfully. Please log in.' });
});

router.get('/password', (req, res) => {
  if (!req.session.user) return res.redirect('/login');
  res.render('password', { title: 'Change password', error: null, first: !!req.query.first });
});

router.post('/password', (req, res) => {
  if (!req.session.user) return res.redirect('/login');
  const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.session.user.id);
  const { current, password, confirm } = req.body;
  let error = null;
  if (!bcrypt.compareSync(String(current || ''), u.password_hash)) error = 'Current password is wrong.';
  else if (!password || password.length < 8) error = 'New password must be at least 8 characters.';
  else if (password !== confirm) error = 'New passwords do not match.';
  else if (password === current) error = 'New password must be different.';
  if (error) return res.render('password', { title: 'Change password', error, first: !!u.must_change_pw });
  db.prepare('UPDATE users SET password_hash = ?, must_change_pw = 0 WHERE id = ?').run(bcrypt.hashSync(password, 10), u.id);
  delete req.session.mustChange;
  h.audit(req, 'CHANGE_PASSWORD', 'user', u.id);
  req.flash('success', 'Password changed.');
  res.redirect('/');
});

router.post('/switch-branch', (req, res) => {
  if (!req.session.user) return res.redirect('/login');
  const id = Number(req.body.branch_id);
  if (h.allBranches(req.session.user) && db.prepare('SELECT 1 FROM branches WHERE id = ? AND active = 1').get(id)) {
    req.session.branchId = id;
  }
  const back = req.get('referer');
  res.redirect(back && new URL(back).host === req.get('host') ? back : '/');
});

module.exports = router;
