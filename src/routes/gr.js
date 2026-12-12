// GR (consignment note / LR) booking, enquiry, print
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError, branchClause } = require('../lib/auth');
const acc = require('../lib/accounts');
const credit = require('../lib/credit');
const tariff = require('../lib/tariff');
// Credit control for TBB bookings: blocked unless the user has the override right and gives a reason
function checkCredit(req, d, excludeGrId) {
  if (d.payment_type !== 'TBB' || !d.customer_id) return null;
  const st = credit.status(d.customer_id, d.total, excludeGrId);
  if (st.ok) return null;
  const reason = String(req.body.override_reason || '').trim();
  if (!h.can(req.session.user, 'credit_override')) throw userError(`Booking blocked: ${st.reasons.join('; ')}. Ask accounts to collect payment or raise the limit, or a user with credit-override right can book it with a reason.`);
  if (!reason) throw userError(`Credit check: ${st.reasons.join('; ')}. To book anyway, enter the override reason.`);
  return `Credit override: ${st.reasons.join('; ')} — reason: ${reason}`;
}

const STATUS = {
  BOOKED: ['Booked', 'secondary'], IN_TRANSIT: ['In transit', 'primary'], AT_BRANCH: ['At transit branch', 'info'],
  ARRIVED: ['Arrived at destination', 'warning'], OUT_FOR_DELIVERY: ['Out for delivery', 'primary'],
  DELIVERED: ['Delivered', 'success'], CANCELLED: ['Cancelled', 'dark'],
};
require('../lib/gt-import'); // adds docket columns (pickup / delivery point, load type…)
const PAYMENT_TYPES = { TBB: 'TBB (To be billed)', PAID: 'Paid', TOPAY: 'To pay' };
router.STATUS = STATUS;

const grSelect = `SELECT g.*, ob.name AS origin_name, ob.code AS origin_code, db2.name AS dest_name, db2.code AS dest_code,
  cb.name AS current_name, c.name AS customer_name, c.code AS customer_code, u.name AS created_by_name, bl.bill_no
  FROM grs g JOIN branches ob ON ob.id = g.origin_branch_id JOIN branches db2 ON db2.id = g.dest_branch_id
  LEFT JOIN branches cb ON cb.id = g.current_branch_id LEFT JOIN customers c ON c.id = g.customer_id
  LEFT JOIN users u ON u.id = g.created_by LEFT JOIN bills bl ON bl.id = g.bill_id`;
function loadGR(id) {
  const g = db.prepare(`${grSelect} WHERE g.id = ?`).get(id);
  if (!g) throw userError('GR not found', 404);
  return g;
}
router.loadGR = loadGR;

function formData() {
  return {
    customers: db.prepare('SELECT id, code, name, gstin, rate_per_kg, min_freight FROM customers WHERE active = 1 ORDER BY name').all(),
    allBranchList: db.prepare('SELECT id, code, name FROM branches WHERE active = 1 ORDER BY name').all(),
    PAYMENT_TYPES,
  };
}

function readGR(req) {
  const b = req.body;
  const s = (k) => (typeof b[k] === 'string' ? b[k].trim() : '');
  const d = {
    gr_date: s('gr_date') || h.today(),
    dest_branch_id: Number(b.dest_branch_id) || null,
    customer_id: Number(b.customer_id) || null,
    payment_type: PAYMENT_TYPES[b.payment_type] ? b.payment_type : 'TBB',
    consignor_name: s('consignor_name').toUpperCase(), consignor_gstin: s('consignor_gstin').toUpperCase() || null, consignor_address: s('consignor_address') || null,
    consignee_name: s('consignee_name').toUpperCase(), consignee_gstin: s('consignee_gstin').toUpperCase() || null,
    consignee_address: s('consignee_address') || null, consignee_phone: s('consignee_phone') || null,
    invoice_no: s('invoice_no') || null, invoice_value: h.num(b.invoice_value),
    ewaybill_no: s('ewaybill_no').replace(/\s/g, '') || null, ewaybill_expiry: s('ewaybill_expiry') || null,
    goods_desc: s('goods_desc') || null, packages: Math.round(h.num(b.packages)),
    actual_weight: h.num(b.actual_weight), charged_weight: h.num(b.charged_weight), rate: h.num(b.rate),
    freight: h.num(b.freight), docket_charges: h.num(b.docket_charges), loading_charges: h.num(b.loading_charges),
    door_delivery: h.num(b.door_delivery), other_charges: h.num(b.other_charges),
    gst_rate: [0, 5, 12, 18].includes(h.num(b.gst_rate)) ? h.num(b.gst_rate) : 0,
    gst_paid_by: ['CONSIGNOR', 'CONSIGNEE', 'TRANSPORTER'].includes(b.gst_paid_by) ? b.gst_paid_by : 'CONSIGNOR',
    remarks: s('remarks') || null,
    pickup_point: s('pickup_point').toUpperCase() || null, dest_station: s('dest_station').toUpperCase() || null, delivery_point: s('delivery_point').toUpperCase() || null,
    load_type: ['FTL', 'PART LOAD'].includes(s('load_type')) ? s('load_type') : null, delivery_type: ['Door', 'Godown'].includes(s('delivery_type')) ? s('delivery_type') : 'Door',
    invoice_date: /^\d{4}-\d{2}-\d{2}$/.test(s('invoice_date')) ? s('invoice_date') : null, packing: s('packing').toUpperCase().slice(0, 30) || null,
    rate_basis: tariff.BASIS[b.rate_basis] ? b.rate_basis : 'KG', min_freight: h.num(b.min_freight),
  };
  if (d.charged_weight < d.actual_weight) d.charged_weight = d.actual_weight;
  if (!d.dest_branch_id) throw userError('Choose the destination branch.');
  if (!d.consignor_name || !d.consignee_name) throw userError('Consignor and consignee names are required.');
  if (d.payment_type === 'TBB' && !d.customer_id) throw userError('A TBB booking needs a billing party (customer).');
  if (d.packages <= 0) throw userError('Number of packages must be at least 1.');
  if (d.invoice_value >= 50000 && !d.ewaybill_no) throw userError('E-way bill number is required when invoice value is ₹50,000 or more.');
  if (d.ewaybill_no && !/^\d{12}$/.test(d.ewaybill_no)) throw userError('E-way bill number must be 12 digits.');
  if ([d.freight, d.docket_charges, d.loading_charges, d.door_delivery, d.other_charges, d.actual_weight].some((x) => x < 0)) throw userError('Amounts and weights cannot be negative.');
  // Tariff: the freight as per the customer's contract is stored, to report bookings below tariff
  if (d.customer_id) {
    const q = tariff.quote(d.customer_id, req.session.branchId, d.dest_branch_id, d.gr_date);
    d.contract_id = q.contract_id;
    d.tariff_freight = q.rate > 0 ? tariff.freightFor(q.basis, q.rate, q.min_freight, d.charged_weight, d.packages) : null;
    if (b.auto_freight && q.rate > 0) { d.rate_basis = q.basis; d.rate = q.rate; d.min_freight = q.min_freight; d.freight = d.tariff_freight; }
  } else { d.contract_id = null; d.tariff_freight = null; }
  d.sub_total = h.r2(d.freight + d.docket_charges + d.loading_charges + d.door_delivery + d.other_charges);
  d.gst_amount = d.gst_paid_by === 'TRANSPORTER' ? h.r2(d.sub_total * d.gst_rate / 100) : 0;
  d.total = h.r2(d.sub_total + d.gst_amount);
  return d;
}

// ---------- List / enquiry ----------
router.get('/', (req, res) => {
  const q = String(req.query.q || '').trim();
  const { status = '', from = '', to = '', payment = '' } = req.query;
  const bc = branchClause(req, ['g.origin_branch_id', 'g.dest_branch_id', 'g.current_branch_id']);
  const where = [bc.sql]; const params = [...bc.params];
  if (q) {
    where.push('(g.gr_no LIKE ? OR g.invoice_no LIKE ? OR g.consignee_name LIKE ? OR g.consignor_name LIKE ? OR g.ewaybill_no LIKE ?)');
    for (let i = 0; i < 5; i++) params.push(`%${q}%`);
  }
  if (status === 'CANCELLED') where.push('g.cancelled = 1');
  else if (status) { where.push('g.status = ? AND g.cancelled = 0'); params.push(status); }
  if (payment) { where.push('g.payment_type = ?'); params.push(payment); }
  if (from) { where.push('g.gr_date >= ?'); params.push(from); }
  if (to) { where.push('g.gr_date <= ?'); params.push(to); }
  const rows = db.prepare(`${grSelect} WHERE ${where.join(' AND ')} ORDER BY g.id DESC LIMIT 500`).all(...params);
  if (req.query.format === 'xlsx') {
    return require('../lib/xlsx-export').sendXlsx(res, 'docket-list', { title: 'Docket list', subtitle: from || to ? `${from ? h.fmtDate(from) : ''} to ${to ? h.fmtDate(to) : ''}` : '',
      columns: [{ header: 'Docket #', key: 'gr_no', width: 18 }, { header: 'Docket Date', key: 'gr_date', type: 'date', width: 12 }, { header: 'Origin', key: 'origin_name', width: 20 }, { header: 'Destination', key: 'dest_name', width: 20 },
        { header: 'To Station', key: 'dest_station', width: 16 }, { header: 'GR Type', key: 'payment_type', width: 8 }, { header: 'Bill To', key: 'customer_name', width: 28 }, { header: 'Consignor', key: 'consignor_name', width: 28 },
        { header: 'Consignee', key: 'consignee_name', width: 28 }, { header: 'Invoice #', key: 'invoice_no', width: 18 }, { header: 'Goods Value', key: 'invoice_value', type: 'money', width: 14 }, { header: 'E-Way Bill #', key: 'ewaybill_no', width: 15 },
        { header: 'Pkgs', key: 'packages', width: 7 }, { header: 'Actual Wt', key: 'actual_weight', width: 10 }, { header: 'Charge Wt', key: 'charged_weight', width: 10 }, { header: 'Freight', key: 'freight', type: 'money', width: 12 },
        { header: 'Total Amount', key: 'total', type: 'money', width: 14 }, { header: 'Status', key: 'status', width: 14 }], rows });
  }
  if (q && rows.length === 1 && rows[0].gr_no.toUpperCase() === q.toUpperCase()) return res.redirect('/gr/' + rows[0].id);
  res.render('gr/list', { title: 'GR List / Enquiry', rows, q, status, from, to, payment, STATUS, PAYMENT_TYPES });
});

// ---------- New ----------
router.get('/new', requirePerm('ops'), (req, res) => {
  res.render('gr/form', { title: 'New Booking (GR)', g: { gr_date: h.today(), gst_rate: 5, gst_paid_by: 'CONSIGNOR', payment_type: 'TBB' }, error: null, ...formData() });
});
router.post('/new', requirePerm('ops'), (req, res) => {
  let id;
  try {
    const d = readGR(req);
    const origin = req.session.branchId;
    const override = checkCredit(req, d, null);
    id = db.transaction(() => {
      const gr_no = h.nextDocNo('GR', origin, d.gr_date);
      const cols = Object.keys(d);
      const r = db.prepare(`INSERT INTO grs (gr_no, origin_branch_id, current_branch_id, created_by, status, ${cols.join(',')})
        VALUES (?, ?, ?, ?, ?, ${cols.map(() => '?').join(',')})`)
        .run(gr_no, origin, origin, req.session.user.id, d.dest_branch_id === origin ? 'ARRIVED' : 'BOOKED', ...cols.map((c) => d[c]));
      h.grEvent(req, r.lastInsertRowid, 'BOOKED', origin, `${d.packages} pkgs, ${d.actual_weight} kg`);
      if (override) { h.grEvent(req, r.lastInsertRowid, 'CREDIT_OVERRIDE', origin, override); h.audit(req, 'CREDIT_OVERRIDE', 'grs', r.lastInsertRowid, override); }
      h.audit(req, 'CREATE', 'grs', r.lastInsertRowid, { gr_no });
      acc.postGR(r.lastInsertRowid);
      return r.lastInsertRowid;
    })();
  } catch (e) {
    if (!e.userMessage) throw e;
    return res.status(400).render('gr/form', { title: 'New Booking (GR)', g: req.body, error: e.userMessage, ...formData() });
  }
  req.flash('success', 'GR booked successfully.');
  res.redirect(req.body.print_after ? `/gr/${id}/print` : `/gr/${id}`);
});

// ---------- View ----------
router.get('/:id', (req, res) => {
  const g = loadGR(req.params.id);
  const events = db.prepare(`SELECT e.*, b.name AS branch_name, u.name AS user_name FROM gr_events e
    LEFT JOIN branches b ON b.id = e.branch_id LEFT JOIN users u ON u.id = e.user_id WHERE e.gr_id = ? ORDER BY e.at, e.id`).all(g.id);
  const manifests = db.prepare(`SELECT m.*, fb.name AS from_name, tb.name AS to_name, v.number AS vehicle_no FROM manifest_items mi
    JOIN manifests m ON m.id = mi.manifest_id JOIN branches fb ON fb.id = m.from_branch_id JOIN branches tb ON tb.id = m.to_branch_id
    LEFT JOIN vehicles v ON v.id = m.vehicle_id WHERE mi.gr_id = ? ORDER BY m.id`).all(g.id);
  const ewb = h.can(req.session.user, 'ewaybill') && g.ewaybill_no ? { history: require('../lib/ewb-api').history(g.id), REASON: require('../lib/ewb-api').REASON, TRANS_MODE: require('../lib/ewb-api').TRANS_MODE,
    branches: db.prepare('SELECT id, name, city FROM branches WHERE active = 1 ORDER BY name').all(), states: require('../lib/accounts').STATE_CODES } : null;
  const live = h.can(req.session.user, 'tracking') ? require('../lib/tracking').forGr(g.id) : null;
  const gt = g.gt_import ? { ref: (() => { try { return JSON.parse(g.gt_ref || '{}'); } catch (e) { return {}; } })(), docs: require('../lib/gt-import').grDocs(g.id),
    drs: db.prepare('SELECT d.id, d.drs_no, d.drs_date, d.status, i.result, i.remarks FROM drs_items i JOIN drs d ON d.id = i.drs_id WHERE i.gr_id = ? ORDER BY d.id').all(g.id) } : null;
  res.render('gr/view', { title: 'GR ' + g.gr_no, g, events, manifests, STATUS, PAYMENT_TYPES, ewb, live, gt });
});

router.get('/:id/print', (req, res) => {
  const g = loadGR(req.params.id);
  res.render('gr/print', { title: 'GR ' + g.gr_no, g, PAYMENT_TYPES, copies: ['CONSIGNOR COPY', 'CONSIGNEE COPY', 'OFFICE COPY'] });
});

// ---------- Edit (only while not yet despatched or billed) ----------
function editable(g) {
  return !g.cancelled && !g.bill_id && ['BOOKED', 'ARRIVED'].includes(g.status) && g.current_branch_id === g.origin_branch_id;
}
router.get('/:id/edit', requirePerm('gr_edit'), (req, res) => {
  const g = loadGR(req.params.id);
  if (!editable(g)) throw userError('This GR can no longer be edited (it has been despatched, billed or cancelled).');
  res.render('gr/form', { title: 'Edit GR ' + g.gr_no, g, error: null, ...formData() });
});
router.post('/:id/edit', requirePerm('gr_edit'), (req, res) => {
  const g = loadGR(req.params.id);
  if (!editable(g)) throw userError('This GR can no longer be edited.');
  try {
    const d = readGR(req);
    const override = checkCredit(req, d, g.id);
    if (override) { h.grEvent(req, g.id, 'CREDIT_OVERRIDE', req.session.branchId, override); h.audit(req, 'CREDIT_OVERRIDE', 'grs', g.id, override); }
    const cols = Object.keys(d);
    db.prepare(`UPDATE grs SET ${cols.map((c) => c + ' = ?').join(', ')}, status = ? WHERE id = ?`)
      .run(...cols.map((c) => d[c]), d.dest_branch_id === g.origin_branch_id ? 'ARRIVED' : 'BOOKED', g.id);
    h.grEvent(req, g.id, 'EDITED', req.session.branchId);
    acc.postGR(g.id);
    h.audit(req, 'UPDATE', 'grs', g.id, d);
  } catch (e) {
    if (!e.userMessage) throw e;
    return res.status(400).render('gr/form', { title: 'Edit GR ' + g.gr_no, g: { ...req.body, id: g.id, gr_no: g.gr_no }, error: e.userMessage, ...formData() });
  }
  req.flash('success', 'GR updated.');
  res.redirect('/gr/' + g.id);
});

router.post('/:id/cancel', requirePerm('gr_edit'), (req, res) => {
  const g = loadGR(req.params.id);
  if (!editable(g)) throw userError('Only GRs that are not despatched or billed can be cancelled.');
  const reason = String(req.body.reason || '').trim();
  if (!reason) throw userError('Give a reason for cancelling.');
  db.prepare(`UPDATE grs SET cancelled = 1, status = 'CANCELLED', cancel_reason = ? WHERE id = ?`).run(reason, g.id);
  h.grEvent(req, g.id, 'CANCELLED', req.session.branchId, reason);
  h.audit(req, 'CANCEL', 'grs', g.id, reason);
  acc.postGR(g.id);
  req.flash('success', 'GR cancelled.');
  res.redirect('/gr/' + g.id);
});

module.exports = router;
