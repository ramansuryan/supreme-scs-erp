// SUPREME SCS ERP — application entry point
const path = require('path');
const express = require('express');
const session = require('express-session');
const helmet = require('helmet');
const SqliteStore = require('better-sqlite3-session-store')(session);
const db = require('./db');
const h = require('./lib/helpers');
const { requireLogin } = require('./lib/auth');

require('./seed').ensureBaseData();
const acc = require('./lib/accounts');
require('./lib/notes'); require('./lib/tariff'); require('./lib/credit'); require('./lib/gstr2b'); require('./lib/imports'); require('./lib/imports-history'); require('./lib/controls'); require('./lib/bank'); require('./lib/warehouse');
acc.ensureChart();
const posted = acc.postMissing();
if (posted) console.log(`Accounts: posted ${posted} existing documents to the ledgers.`);

const app = express();
const PORT = process.env.PORT || 3000;

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.set('trust proxy', 1);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      fontSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
      upgradeInsecureRequests: null,
    },
  },
}));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));
app.use(express.json({ limit: '2mb' }));
app.use('/static', express.static(path.join(__dirname, '..', 'public'), { maxAge: '1d' }));
// Bootstrap and icons are served locally so the ERP also works on an office network without internet
app.use('/vendor/bootstrap', express.static(path.join(__dirname, '..', 'node_modules', 'bootstrap', 'dist'), { maxAge: '7d' }));
app.use('/vendor/icons', express.static(path.join(__dirname, '..', 'node_modules', 'bootstrap-icons', 'font'), { maxAge: '7d' }));

if (!process.env.SESSION_SECRET) {
  console.warn('WARNING: SESSION_SECRET is not set. Set it in production (see README).');
}
app.use(session({
  store: new SqliteStore({ client: db, expired: { clear: true, intervalMs: 15 * 60 * 1000 } }),
  secret: process.env.SESSION_SECRET || 'dev-only-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true, sameSite: 'lax', maxAge: 12 * 60 * 60 * 1000,
    secure: process.env.COOKIE_SECURE === 'true',
  },
}));

// Every request runs in its own context so the audit trail knows the user, IP and screen behind each change
const reqCtx = require('./lib/context');
app.use((req, res, next) => reqCtx.als.run({ req }, next));

// CSRF protection + common template locals
app.use((req, res, next) => {
  if (!req.session.csrf) req.session.csrf = h.token();
  if (req.method === 'POST') {
    const t = req.body?._csrf || req.query._csrf || req.get('x-csrf-token');
    if (t !== req.session.csrf) return res.status(403).send('Form expired or invalid. Go back, refresh the page and try again.');
  }
  const user = req.session.user || null;
  res.locals.user = user;
  res.locals.csrf = req.session.csrf;
  res.locals.h = h;
  res.locals.acc_drcr = acc.drcr;
  res.locals.can = (p) => h.can(user, p);
  res.locals.path = req.path;
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  res.locals.company = db.prepare('SELECT * FROM company WHERE id = 1').get();
  res.locals.agreementAlerts = user && h.can(user, 'agreements') && req.method === 'GET' ? require('./lib/warehouse').agreementAlerts() : [];
  if (user) {
    res.locals.branches = db.prepare('SELECT id, code, name FROM branches WHERE active = 1 ORDER BY name').all();
    res.locals.workingBranch = db.prepare('SELECT * FROM branches WHERE id = ?').get(req.session.branchId);
    res.locals.allBranches = h.allBranches(user);
  }
  req.flash = (type, msg) => { req.session.flash = { type, msg }; };
  next();
});

// Public routes
app.use('/', require('./routes/auth'));
app.use('/track', require('./routes/track'));

// Everything else needs a login
app.use(requireLogin);
app.use('/', require('./routes/dashboard'));
app.use('/masters', require('./routes/masters'));
app.use('/users', require('./routes/users'));
app.use('/gr', require('./routes/gr'));
app.use('/manifest', require('./routes/manifest'));
app.use('/arrival/vehicle-arrival', require('./routes/vehicle-arrival'));
app.use('/arrival', require('./routes/arrival'));
app.use('/drs', require('./routes/drs'));
app.use('/pod', require('./routes/pod'));
app.use('/lhc', require('./routes/lhc'));
app.use('/fpa', require('./routes/fpa'));
app.use('/credit', require('./routes/credit'));
app.use('/tariff', require('./routes/tariff'));
app.use('/notes', require('./routes/notes'));
app.use('/einvoice', require('./routes/einvoice'));
app.use('/billing', require('./routes/billing'));
app.use('/receipts', require('./routes/receipts'));
app.use('/reports', require('./routes/reports'));
app.use('/settings', require('./routes/settings'));
app.use('/import', require('./routes/import'));
app.use('/accounts', require('./routes/accounts'));
app.use('/expenses', require('./routes/expenses'));
app.use('/gst', require('./routes/gst'));
app.use('/tds', require('./routes/tds'));
app.use('/audit', require('./routes/audit'));
app.use('/docs', require('./routes/docs'));
app.use('/brs', require('./routes/brs'));
app.use('/warehouse', require('./routes/warehouse'));
app.use('/costcentre', require('./routes/costcentre'));

// Audit trail: triggers on every table, refreshed after all modules have created their tables (cannot be switched off)
const trail = require('./lib/audit-trail').install();
if (trail.changed.length) console.log(`Audit trail: logging ${trail.tables} tables (updated: ${trail.changed.length}).`);
// Daily backup of the books (Rule 3(5)): kept in data/backups (or BACKUP_DIR)
if (process.env.AUTO_BACKUP !== 'off') require('./lib/backup').schedule();

app.use((req, res) => res.status(404).render('error', { title: 'Not found', message: 'This page does not exist.' }));
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (!err.userMessage) console.error(err);
  const message = err.userMessage || (process.env.NODE_ENV === 'production' ? 'Something went wrong.' : err.message);
  res.status(err.status || 500).render('error', { title: 'Error', message });
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`SUPREME SCS ERP running on http://localhost:${PORT}`));
}
module.exports = app;
