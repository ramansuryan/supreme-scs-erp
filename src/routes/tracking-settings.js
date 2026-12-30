// Settings → Vehicle tracking: connection to the SIM-tracking provider
const router = require('express').Router();
const h = require('../lib/helpers');
const tr = require('../lib/tracking');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('users'));
router.get('/', (req, res) => {
  const c = tr.config();
  res.render('settings/tracking', { title: 'Vehicle tracking settings', c: { ...c, auth_value: undefined, has_auth: !!c.auth_value }, MODE: tr.MODE, log: tr.log(40),
    hookUrl: `${req.protocol}://${req.get('host')}/tracking/hook/${c.webhook_secret}` });
});
router.post('/', (req, res) => {
  const b = req.body;
  const url = String(b.base_url || '').trim();
  const strictUrl = b.mode === 'LIVE' && process.env.NODE_ENV === 'production';
  if (url && (strictUrl ? !h.isSafeApiUrl(url, { requireHttps: true }) : !/^https?:\/\/\S+$/.test(url))) throw userError('API address must be a valid public https:// URL.');
  if (b.mode === 'LIVE' && !url) throw userError('Enter the provider\'s API address for live mode.');
  ['consent_body', 'location_body', 'stop_body'].forEach((k) => { const v = String(b[k] || '').trim(); if (v) { try { JSON.parse(v.replace(/\{\{\w+\}\}/g, 'x')); } catch (e) { throw userError(`The ${k.replace('_', ' ')} must be JSON (placeholders like {{mobile}} allowed).`); } } });
  tr.saveConfig(b.base_url === undefined ? b : { ...b, base_url: url.replace(/\/+$/, '') }, req.session.user.id);
  h.audit(req, 'TRACKING_SETTINGS', 'tracking_config', 1, { mode: b.mode, provider: b.provider, base_url: url });
  req.flash('success', 'Vehicle tracking settings saved.'); res.redirect('/settings/tracking');
});
router.post('/new-webhook', (req, res) => { tr.newWebhookSecret(); h.audit(req, 'TRACKING_WEBHOOK_RESET', 'tracking_config', 1); req.flash('success', 'New webhook address made. Give it to the provider; the old one stops working.'); res.redirect('/settings/tracking'); });
module.exports = router;
