// Who is doing what, for the audit trail: each web request runs inside its own context
const { AsyncLocalStorage } = require('async_hooks');
const als = new AsyncLocalStorage();
const state = { stamp: null };
function current() {
  const s = als.getStore();
  const req = s && s.req;
  const u = req && req.session && req.session.user;
  return {
    user_id: u ? u.id : null,
    username: u ? u.username : (s && s.label) || 'SYSTEM',
    ip: req ? String(req.ip || '').replace(/^::ffff:/, '') : null,
    path: req ? `${req.method} ${String(req.originalUrl || '').split('?')[0]}`.slice(0, 200) : (s && s.label) || 'SYSTEM',
  };
}
// Timestamp in Indian Standard Time, to the millisecond
function nowIST() {
  const d = new Date(Date.now() + 330 * 60000);
  return d.toISOString().replace('T', ' ').replace('Z', '') + ' IST';
}
module.exports = { als, current, nowIST, state, run: (label, fn) => als.run({ label }, fn) };
