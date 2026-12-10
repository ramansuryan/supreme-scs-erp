const h = require('./helpers');

function requireLogin(req, res, next) {
  if (!req.session.user) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  if (req.session.mustChange) return res.redirect('/password?first=1');
  next();
}

function requirePerm(...perms) {
  return (req, res, next) => {
    if (perms.some((p) => h.can(req.session.user, p))) return next();
    res.status(403).render('error', { title: 'Access denied', message: 'Your role does not have access to this page.' });
  };
}

// Error that is safe to show to the user
function userError(msg, status = 400) {
  const e = new Error(msg);
  e.userMessage = msg;
  e.status = status;
  return e;
}

// SQL snippet restricting rows to the user's branch (unless they can see all branches)
function branchClause(req, cols) {
  if (h.allBranches(req.session.user)) return { sql: '1=1', params: [] };
  const b = req.session.branchId;
  return { sql: '(' + cols.map((c) => `${c} = ?`).join(' OR ') + ')', params: cols.map(() => b) };
}

module.exports = { requireLogin, requirePerm, userError, branchClause };
