const router = require('express').Router();
const bcrypt = require('bcryptjs');
const db = require('../db');
const h = require('../lib/helpers');
const sec = require('../lib/security');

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
  const why = req.query.idle ? `You were logged out after ${sec.settings().idle_minutes} minutes without activity. Please log in again.`
    : req.query.device ? 'This computer is no longer approved for the ERP. Ask the administrator.' : req.query.off ? 'Your login has been switched off.' : null;
  res.render('login', { title: 'Login', error: why, next: req.query.next || '/' });
});

const otp = require('../lib/otp');
// Logged in: a fresh session for the user
function finishLogin(req, res, next, u, nextUrl, deviceId) {
  sec.goodLogin(u);
  sec.logAttempt({ username: u.username, userId: u.id, ip: req.ip, deviceId: deviceId || null, ok: true, reason: req.session.otp ? 'OTP_OK' : null });
  req.session.regenerate((err) => {
    if (err) return next(err);
    req.session.user = { id: u.id, username: u.username, name: u.name, role: u.role, branch_id: u.branch_id };
    req.session.branchId = u.branch_id;
    req.session.csrf = h.token();
    req.session.lastSeen = Date.now();
    db.prepare(`UPDATE users SET last_login = datetime('now','localtime') WHERE id = ?`).run(u.id);
    h.audit(req, 'LOGIN', 'user', u.id);
    if (u.must_change_pw) { req.session.mustChange = true; return res.redirect('/password?first=1'); }
    res.redirect(nextUrl);
  });
}

router.post('/login', async (req, res, next) => {
  const username = String(req.body.username || '').trim().toLowerCase();
  const key = req.ip + '|' + username;
  const nextUrl = typeof req.body.next === 'string' && req.body.next.startsWith('/') && !req.body.next.startsWith('//') ? req.body.next : '/';
  if (throttled(key)) return res.status(429).render('login', { title: 'Login', error: 'Too many attempts. Try again in 15 minutes.', next: nextUrl });
  const u = db.prepare('SELECT * FROM users WHERE lower(username) = ? AND active = 1').get(username);
  const dev0 = sec.deviceOf(req);
  const logA = (ok, reason, dev = dev0) => sec.logAttempt({ username, userId: u && u.id, ip: req.ip, deviceId: dev && dev.id, ok, reason });
  if (u && sec.isLocked(u)) {
    logA(false, 'LOCKED');
    return res.status(423).render('login', { title: 'Login', error: `This login is locked until ${u.locked_until.slice(11, 16)} after too many wrong passwords. Try again then, or ask the administrator to unlock it.`, next: nextUrl });
  }
  if (!u || !bcrypt.compareSync(String(req.body.password || ''), u.password_hash)) {
    fail(key);
    let msg = 'Wrong username or password.';
    if (u) { const w = sec.wrongPassword(u); if (w.locked) msg = `Too many wrong passwords. This login is locked for ${w.minutes} minutes.`; }
    logA(false, u ? 'WRONG_PASSWORD' : 'UNKNOWN_USER');
    return res.status(401).render('login', { title: 'Login', error: msg, next: nextUrl });
  }
  attempts.delete(key);
  // Approved devices only (for this user, or for everyone by company setting)
  let d = null;
  if (sec.needsDevice(u)) {
    d = sec.ensureDevice(req, res);
    if (d.status === 'REVOKED') { logA(false, 'DEVICE_BLOCKED', d); return res.status(403).render('login', { title: 'Login', error: 'This computer is blocked for the ERP. Contact the administrator.', next: nextUrl }); }
    if (!sec.allowed(d, u.id)) {
      const st = sec.requestAccess(d, u.id); logA(false, 'DEVICE_NOT_APPROVED', d);
      return res.status(403).render('device-pending', { title: 'Device not approved', d, u, rejected: st === 'REJECTED' });
    }
    sec.touch(d, req, u.id);
  }
  // One-time code by SMS or email
  if (otp.needsOtp(u)) {
    try {
      const ch = await otp.issue(u, null, req.ip);
      req.session.otp = { userId: u.id, challengeId: ch.id, nextUrl, deviceId: d ? d.id : null, started: Date.now() };
      logA(false, 'OTP_SENT', d);
      return res.redirect('/login/otp');
    } catch (e) {
      if (!(e instanceof otp.OtpError)) throw e;
      logA(false, 'OTP_NOT_SENT', d);
      return res.status(503).render('login', { title: 'Login', error: e.message, next: nextUrl });
    }
  }
  finishLogin(req, res, next, u, nextUrl, d ? d.id : null);
});

// ---------- OTP step ----------
function pending(req) {
  const p = req.session.otp;
  if (!p || Date.now() - p.started > 15 * 60000) { delete req.session.otp; return null; }
  const u = db.prepare('SELECT * FROM users WHERE id = ? AND active = 1').get(p.userId);
  if (!u) { delete req.session.otp; return null; }
  return { p, u };
}
function otpPage(res, x, extra = {}) {
  const c = otp.challenge(x.p.challengeId);
  res.status(extra.status || 200).render('login-otp', { title: 'Enter the code', c, u: x.u, channels: otp.channelsFor(x.u), conf: otp.config(), error: extra.error || null, info: extra.info || null });
}
router.get('/login/otp', (req, res) => {
  const x = pending(req); if (!x) return res.redirect('/login');
  const info = req.session.otpInfo; delete req.session.otpInfo;
  otpPage(res, x, { info });
});
router.post('/login/otp', (req, res, next) => {
  const x = pending(req); if (!x) return res.redirect('/login');
  const v = otp.verify(x.p.challengeId, x.u.id, req.body.code);
  if (v.result === 'WRONG') { sec.logAttempt({ username: x.u.username, userId: x.u.id, ip: req.ip, deviceId: x.p.deviceId, ok: false, reason: 'OTP_WRONG' }); return otpPage(res, x, { status: 401, error: `Wrong code. ${v.left} tr${v.left === 1 ? 'y' : 'ies'} left.` }); }
  if (v.result === 'DEAD') {
    sec.logAttempt({ username: x.u.username, userId: x.u.id, ip: req.ip, deviceId: x.p.deviceId, ok: false, reason: 'OTP_FAILED' });
    if (/Too many wrong/.test(v.why)) { delete req.session.otp; const w = sec.wrongPassword(x.u); return res.status(401).render('login', { title: 'Login', error: w.locked ? `Too many wrong codes. This login is locked for ${w.minutes} minutes.` : v.why, next: '/' }); }
    return otpPage(res, x, { status: 401, error: v.why });
  }
  // the computer may have been blocked meanwhile
  if (sec.needsDevice(x.u) && !sec.allowed(sec.deviceOf(req), x.u.id)) { delete req.session.otp; return res.redirect('/login?device=1'); }
  const { nextUrl, deviceId } = x.p;
  finishLogin(req, res, next, x.u, nextUrl, deviceId);
});
router.post('/login/otp/resend', async (req, res) => {
  const x = pending(req); if (!x) return res.redirect('/login');
  try {
    const ch = await otp.issue(x.u, ['SMS', 'EMAIL'].includes(req.body.channel) ? req.body.channel : null, req.ip);
    req.session.otp.challengeId = ch.id;
    req.session.otpInfo = `A new code has been sent ${ch.channel === 'SMS' ? 'by SMS to' : 'by email to'} ${ch.masked}.`;
  } catch (e) { if (!(e instanceof otp.OtpError)) throw e; req.session.otpInfo = e.message; }
  res.redirect('/login/otp');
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
  if (resetThrottled(key)) return res.status(429).render('forgot-password', { title: 'Forgot password', error: 'Too many attempts. Try again in 15 minutes.' });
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
  res.render('login', { title: 'Login', error: null, success: 'Password reset successfully. Please log in.', next: '/' });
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
