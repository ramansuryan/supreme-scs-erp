// Settings → Government portals: e-invoice and e-way bill API connection, users per GSTIN, test, call log
const router = require('express').Router();
const multer = require('multer');
const db = require('../db');
const h = require('../lib/helpers');
const gov = require('../lib/gov-api');
const tax = require('../lib/tax');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('users'));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 64 * 1024 } });
const KINDS = ['EINV', 'EWB'];
const kindOf = (k) => { if (!KINDS.includes(k)) throw userError('Not found', 404); return k; };

router.get('/', (req, res) => {
  const regs = tax.registrations().filter((r) => /^[0-9]{2}[A-Z0-9]{13}$/.test(r.gstin || ''));
  const cfg = {}; const users = {};
  KINDS.forEach((k) => { const c = gov.config(k); cfg[k] = { ...c, has_secret: !!c.client_secret, client_secret: undefined }; users[k] = gov.users(k); });
  const keyWarning = !process.env.GOV_API_KEY && (!process.env.SESSION_SECRET || process.env.SESSION_SECRET === 'dev-only-change-me');
  res.render('settings/gov-api', { title: 'Government portals (API)', cfg, users, regs, KIND: gov.KIND, MODE: gov.MODE, DEFAULTS: gov.DEFAULTS, keyWarning,
    log: gov.recentLog(30), testIrns: require('../lib/einvoice-api').testIrns().length });
});
router.post('/clear-test-irns', (req, res) => {
  const n = require('../lib/einvoice-api').clearTestIrns();
  h.audit(req, 'CLEAR_TEST_IRNS', 'bills', null, { n });
  req.flash('success', `${n} test IRN${n === 1 ? '' : 's'} (simulator / sandbox) removed from bills and notes. Generate them again in production.`); res.redirect('/settings/gov-api');
});
router.post('/:kind', upload.single('public_key_file'), (req, res) => {
  const kind = kindOf(req.params.kind); const b = req.body;
  let extra = String(b.extra_headers || '').trim();
  if (extra) { try { const o = JSON.parse(extra); if (typeof o !== 'object' || Array.isArray(o)) throw new Error(); extra = JSON.stringify(o); } catch (e) { throw userError('Extra headers must be JSON, e.g. {"x-api-key":"…"}'); } }
  const pk = req.file ? req.file.buffer.toString('utf8') : (String(b.public_key || '').trim() || undefined);
  if (pk) { try { require('crypto').createPublicKey(gov._crypto.normalisePem(pk)); } catch (e) { throw userError('That public key could not be read. Upload the publickey.pem (or .cer) file from the portal.'); } }
  const url = String(b.base_url || '').trim().replace(/\/+$/, '');
  const strictUrl = b.mode === 'PRODUCTION' || process.env.NODE_ENV === 'production';
  if (url && (strictUrl ? !h.isSafeApiUrl(url, { requireHttps: true }) : !/^https?:\/\/[^\s]+$/.test(url))) throw userError('API address must be a valid public https:// URL.');
  if (b.mode === 'PRODUCTION' && !url) throw userError('Enter the production API address given with your production credentials.');
  gov.saveConfig(kind, { mode: b.mode, base_url: url, auth_path: String(b.auth_path || '').trim() || gov.DEFAULTS[kind].SANDBOX.auth_path, api_path: String(b.api_path || '').trim() || gov.DEFAULTS[kind].SANDBOX.api_path,
    client_id: String(b.client_id || '').trim(), client_secret: String(b.client_secret || ''), public_key: pk, extra_headers: extra || null }, req.session.user.id);
  h.audit(req, 'GOV_API_SETTINGS', 'gov_api_config', null, { kind, mode: b.mode, base_url: url });
  req.flash('success', `${gov.KIND[kind]} API settings saved (${gov.MODE[b.mode] || 'Off'}).`); res.redirect('/settings/gov-api#' + kind);
});
router.post('/:kind/user', (req, res) => {
  const kind = kindOf(req.params.kind); const gstin = String(req.body.gstin || '').trim().toUpperCase();
  if (!/^[0-9]{2}[A-Z0-9]{13}$/.test(gstin)) throw userError('Choose the GSTIN.');
  if (req.body.remove) { gov.removeUser(kind, gstin); h.audit(req, 'GOV_API_USER_REMOVE', 'gov_api_users', null, { kind, gstin }); req.flash('success', `API user for ${gstin} removed.`); return res.redirect('/settings/gov-api#' + kind); }
  const username = String(req.body.username || '').trim();
  if (!username) throw userError('Enter the API user name created on the portal.');
  try { gov.saveUser(kind, gstin, username, String(req.body.password || '')); } catch (e) { throw userError(e.message); }
  h.audit(req, 'GOV_API_USER', 'gov_api_users', null, { kind, gstin, username });
  req.flash('success', `API user saved for ${gstin}. Press Test to check the login.`); res.redirect('/settings/gov-api#' + kind);
});
router.post('/:kind/test', async (req, res) => {
  const kind = kindOf(req.params.kind); const gstin = String(req.body.gstin || '');
  try { const r = await gov.testConnection(kind, gstin, req.session.user.id); req.flash('success', `${gov.KIND[kind]}: login for ${gstin} works (${gov.MODE[r.mode]}).`); } catch (e) { req.flash('error', e.userMessage || e.message); }
  res.redirect('/settings/gov-api#' + kind);
});
router.get('/log', (req, res) => {
  const w = []; const p = [];
  if (KINDS.includes(req.query.kind)) { w.push('l.kind = ?'); p.push(req.query.kind); }
  if (req.query.ref) { w.push('l.ref LIKE ?'); p.push('%' + req.query.ref.trim() + '%'); }
  if (req.query.failed) w.push('l.ok = 0');
  res.render('settings/gov-api-log', { title: 'Portal call log', rows: gov.recentLog(500, w.length ? 'WHERE ' + w.join(' AND ') : '', p), q: req.query, KIND: gov.KIND });
});
module.exports = router;
