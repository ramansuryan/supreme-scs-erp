// GR (consignment note / LR) booking, enquiry, print
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError, branchClause } = require('../lib/auth');
const acc = require('../lib/accounts');
const credit = require('../lib/credit');
const tariff = require('../lib/tariff');
const ExcelJS = require('exceljs');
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

function formGR(g = {}) {
  const rowsFrom = (value) => {
    if (!value) return null;
    try { const rows = JSON.parse(value); return Array.isArray(rows) ? rows : null; }
    catch (error) { if (error instanceof SyntaxError) return null; throw error; }
  };
  const invoiceRows = rowsFrom(g.invoice_details_json)
    || [{ invoice_no: g.invoice_no || '', invoice_date: g.invoice_date || '', value: g.invoice_value || '',
      ewaybill_no: g.ewaybill_no || '', ewaybill_date: '', valid_upto: g.ewaybill_expiry || '' }];
  const packageRows = rowsFrom(g.package_details_json)
    || [{ packages: g.packages || '', content: g.goods_desc || '', packing: g.packing_type || 'BOX',
      actual_weight: g.actual_weight || '', volumetric_weight: g.volumetric_weight || '', charged_weight: g.charged_weight || '' }];
  return { ...g, invoiceRows, packageRows };
}

function postedRows(value, field) {
  if (!value) return null;
  let rows;
  try { rows = JSON.parse(value); } catch { throw userError(`Invalid ${field} rows. Please review the booking details.`); }
  if (!Array.isArray(rows) || rows.length > 100) throw userError(`Invalid ${field} rows. Please review the booking details.`);
  return rows;
}

function readGR(req) {
  const b = req.body;
  const s = (k) => (typeof b[k] === 'string' ? b[k].trim() : '');
  const invoiceRows = postedRows(b.invoice_details_json, 'invoice') || [{
    invoice_no: s('invoice_no'), invoice_date: s('invoice_date'), value: b.invoice_value,
    ewaybill_no: s('ewaybill_no'), valid_upto: s('ewaybill_expiry'),
  }];
  const invoices = invoiceRows.map((r) => ({
    invoice_no: String(r.invoice_no || '').trim(),
    invoice_date: String(r.invoice_date || '').trim(),
    value: h.num(r.value),
    ewaybill_no: String(r.ewaybill_no || '').replace(/\s/g, ''),
    ewaybill_date: String(r.ewaybill_date || '').trim(),
    valid_upto: String(r.valid_upto || '').trim(),
  })).filter((r) => r.invoice_no || r.invoice_date || r.value || r.ewaybill_no || r.ewaybill_date || r.valid_upto);
  const packageRows = postedRows(b.package_details_json, 'package') || [{
    packages: b.packages, content: s('goods_desc'), packing: s('packing_type'),
    actual_weight: b.actual_weight, volumetric_weight: b.volumetric_weight, charged_weight: b.charged_weight,
  }];
  const packages = packageRows.map((r) => ({
    packages: Math.round(h.num(r.packages)),
    content: String(r.content || '').trim(),
    packing: String(r.packing || '').trim(),
    actual_weight: h.num(r.actual_weight),
    volumetric_weight: h.num(r.volumetric_weight),
    charged_weight: Math.max(h.num(r.charged_weight), h.num(r.actual_weight), h.num(r.volumetric_weight)),
  })).filter((r) => r.packages || r.content || r.packing || r.actual_weight || r.volumetric_weight || r.charged_weight);
  const invoiceValue = h.r2(invoices.reduce((sum, r) => sum + r.value, 0));
  const invoiceNo = invoices[0] || {};
  const packageSummary = {
    packages: packages.reduce((sum, r) => sum + r.packages, 0),
    goods_desc: packages.map((r) => r.content).filter(Boolean).join(', ') || null,
    packing_type: packages.find((r) => r.packing)?.packing || null,
    actual_weight: h.r2(packages.reduce((sum, r) => sum + r.actual_weight, 0)),
    volumetric_weight: h.r2(packages.reduce((sum, r) => sum + r.volumetric_weight, 0)),
    charged_weight: h.r2(packages.reduce((sum, r) => sum + r.charged_weight, 0)),
  };
  const d = {
    gr_date: s('gr_date') || h.today(),
    booking_time: s('booking_time') || null,
    dest_branch_id: Number(b.dest_branch_id) || null,
    customer_id: Number(b.customer_id) || null,
    payment_type: PAYMENT_TYPES[b.payment_type] ? b.payment_type : 'TBB',
    pickup_from: s('pickup_from') || null,
    delivery_point: s('delivery_point') || null,
    export_goods: b.export_goods ? 1 : 0,
    collection_account: s('collection_account') || null,
    department: s('department') || null,
    consignor_name: s('consignor_name').toUpperCase(), consignor_gstin: s('consignor_gstin').toUpperCase() || null, consignor_address: s('consignor_address') || null,
    consignor_phone: s('consignor_phone') || null, consignor_email: s('consignor_email') || null,
    consignor_dealer_code: s('consignor_dealer_code') || null, consignor_city: s('consignor_city') || null, consignor_state: s('consignor_state') || null,
    consignor_gst_type: ['GSTIN', 'UNREGISTERED'].includes(b.consignor_gst_type) ? b.consignor_gst_type : 'GSTIN',
    consignee_name: s('consignee_name').toUpperCase(), consignee_gstin: s('consignee_gstin').toUpperCase() || null,
    consignee_address: s('consignee_address') || null, consignee_phone: s('consignee_phone') || null,
    consignee_email: s('consignee_email') || null, consignee_dealer_code: s('consignee_dealer_code') || null,
    consignee_city: s('consignee_city') || null, consignee_state: s('consignee_state') || null,
    consignee_gst_type: ['GSTIN', 'UNREGISTERED'].includes(b.consignee_gst_type) ? b.consignee_gst_type : 'GSTIN',
    void_shipment: b.void_shipment ? 1 : 0,
    consignor_pin: s('consignor_pin') || null, consignee_pin: s('consignee_pin') || null,
    iec_code: s('iec_code').toUpperCase() || null, bank_ad_no: s('bank_ad_no').toUpperCase() || null,
    private_mark_seal: s('private_mark_seal') || null, po_reference: s('po_reference') || null,
    service_product: s('service_product') || 'SURFACE',
    delivery_type: ['DOOR', 'GODOWN', 'STATION'].includes(b.delivery_type) ? b.delivery_type : 'DOOR',
    load_type: ['PART LOAD', 'FULL LOAD', 'VEHICLE'].includes(b.load_type) ? b.load_type : 'PART LOAD',
    mkt_executive: s('mkt_executive') || null, shipment_no: s('shipment_no') || null,
    vehicle_number: s('vehicle_number').toUpperCase() || null, vehicle_type: s('vehicle_type') || null,
    route: s('route') || null, distance_km: h.num(b.distance_km),
    cod_required: b.cod_required ? 1 : 0, cod_amount: h.num(b.cod_amount),
    insurance_amount: h.num(b.insurance_amount), special_instruction: s('special_instruction') || null,
    insurance_policy: s('insurance_policy') || null, mother_bags: Math.round(h.num(b.mother_bags)),
    mother_bag_weight: h.num(b.mother_bag_weight), ncv: b.ncv ? 1 : 0,
    input_dimensions: b.input_dimensions ? 1 : 0, input_multiple_rate: b.input_multiple_rate ? 1 : 0,
    supplementary_bill_no: s('supplementary_bill_no') || null,
    invoice_no: invoiceNo.invoice_no || null, invoice_date: invoiceNo.invoice_date || null, invoice_value: invoiceValue,
    ewaybill_no: invoiceNo.ewaybill_no || null, ewaybill_expiry: invoiceNo.valid_upto || null,
    invoice_details_json: JSON.stringify(invoices),
    goods_desc: packageSummary.goods_desc, packages: packageSummary.packages,
    actual_weight: packageSummary.actual_weight, charged_weight: packageSummary.charged_weight,
    volumetric_weight: packageSummary.volumetric_weight, packing_type: packageSummary.packing_type,
    package_details_json: JSON.stringify(packages), shipping_date: s('shipping_date') || null, expected_delivery_date: s('expected_delivery_date') || null,
    job_no: s('job_no') || null, cc_attached: b.cc_attached ? 1 : 0, mawb_no: s('mawb_no') || null, mawb_packages: Math.round(h.num(b.mawb_packages)),
    freight_on: ['VEHICLE', 'MANUAL'].includes(b.freight_on) ? b.freight_on : 'VEHICLE', manual_freight: b.manual_freight ? 1 : 0,
    rate: h.num(b.rate),
    freight: h.num(b.freight), docket_charges: h.num(b.docket_charges), loading_charges: h.num(b.loading_charges),
    door_delivery: h.num(b.door_delivery), other_charges: h.num(b.other_charges),
    gst_rate: [0, 5, 12, 18].includes(h.num(b.gst_rate)) ? h.num(b.gst_rate) : 0,
    gst_paid_by: ['CONSIGNOR', 'CONSIGNEE', 'TRANSPORTER'].includes(b.gst_paid_by) ? b.gst_paid_by : 'CONSIGNOR',
    remarks: s('remarks') || null,
    rate_basis: tariff.BASIS[b.rate_basis] ? b.rate_basis : 'KG', min_freight: h.num(b.min_freight),
  };
  if (b.invoice_details_json && invoices.some((r) => r.value < 0)) throw userError('Invoice values cannot be negative.');
  if (b.package_details_json && packages.some((r) => [r.packages, r.actual_weight, r.volumetric_weight, r.charged_weight].some((x) => x < 0))) {
    throw userError('Packages and weights cannot be negative.');
  }
  if (d.charged_weight < d.actual_weight) d.charged_weight = d.actual_weight;
  if (!d.dest_branch_id) throw userError('Choose the destination branch.');
  if (!d.consignor_name || !d.consignee_name) throw userError('Consignor and consignee names are required.');
  if (d.payment_type === 'TBB' && !d.customer_id) throw userError('A TBB booking needs a billing party (customer).');
  if (d.packages <= 0) throw userError('Number of packages must be at least 1.');
  if (d.invoice_value >= 50000 && invoices.some((r) => r.value > 0 && !r.ewaybill_no)) throw userError('E-way bill number is required for every invoice of ₹50,000 or more.');
  if (invoices.some((r) => r.ewaybill_no && !/^\d{12}$/.test(r.ewaybill_no))) throw userError('E-way bill number must be 12 digits.');
  if ([d.freight, d.docket_charges, d.loading_charges, d.door_delivery, d.other_charges, d.invoice_value, d.actual_weight, d.volumetric_weight,
    d.distance_km, d.cod_amount, d.insurance_amount, d.mother_bag_weight].some((x) => x < 0) || d.mother_bags < 0) {
    throw userError('Amounts and weights cannot be negative.');
  }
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
function listGRRows(req, cancelledMode) {
  const q = String(req.query.q || '').trim();
  const grNo = String(req.query.gr_no || '').trim();
  const from = String(req.query.from || '').trim();
  const to = String(req.query.to || '').trim();
  const status = cancelledMode ? 'CANCELLED' : String(req.query.status || '');
  const payment = String(req.query.payment || '');
  const bc = branchClause(req, ['g.origin_branch_id', 'g.dest_branch_id', 'g.current_branch_id']);
  const where = [bc.sql]; const params = [...bc.params];
  if (q) {
    where.push('(g.gr_no LIKE ? OR g.invoice_no LIKE ? OR g.consignee_name LIKE ? OR g.consignor_name LIKE ? OR g.ewaybill_no LIKE ?)');
    for (let i = 0; i < 5; i++) params.push(`%${q}%`);
  }
  if (grNo) { where.push('g.gr_no LIKE ?'); params.push(`%${grNo}%`); }
  if (status === 'CANCELLED') where.push('g.cancelled = 1');
  else if (status) { where.push('g.status = ? AND g.cancelled = 0'); params.push(status); }
  if (payment) { where.push('g.payment_type = ?'); params.push(payment); }
  if (from) { where.push('g.gr_date >= ?'); params.push(from); }
  if (to) { where.push('g.gr_date <= ?'); params.push(to); }
  return db.prepare(`${grSelect} WHERE ${where.join(' AND ')} ORDER BY g.id DESC LIMIT 500`).all(...params);
}

router.get('/export', async (req, res) => {
  const cancelledMode = String(req.query.status || '') === 'CANCELLED';
  const rows = listGRRows(req, cancelledMode);
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet(cancelledMode ? 'Cancelled GRs' : 'GR Register');
  sheet.columns = [
    { header: 'GR #', key: 'gr_no', width: 20 }, { header: 'Indent #', key: 'invoice_no', width: 18 },
    { header: 'GR Date', key: 'gr_date', width: 14 }, { header: 'Origin', key: 'origin_name', width: 24 },
    { header: 'Destination', key: 'dest_name', width: 24 }, { header: 'Customer', key: 'customer_name', width: 28 },
    { header: 'Consignor', key: 'consignor_name', width: 28 }, { header: 'Consignee', key: 'consignee_name', width: 28 },
    { header: 'Sale Type', key: 'payment_type', width: 14 }, { header: 'Freight', key: 'freight', width: 14 },
    { header: 'Other Charges', key: 'other_charges', width: 16 }, { header: 'Amount', key: 'total', width: 14 },
    { header: 'Status', key: 'status', width: 18 }, { header: 'Cancel Reason', key: 'cancel_reason', width: 32 },
  ];
  rows.forEach((g) => sheet.addRow(g));
  sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
  sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF73777B' } };
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${cancelledMode ? 'cancelled-grs' : 'gr-register'}-${h.today()}.xlsx"`);
  res.send(Buffer.from(await workbook.xlsx.writeBuffer()));
});

router.get('/', (req, res) => {
  const cancelledMode = String(req.query.status || '') === 'CANCELLED';
  const q = String(req.query.q || '').trim();
  const grNo = String(req.query.gr_no || '').trim();
  const from = String(req.query.from || '').trim();
  const to = String(req.query.to || '').trim();
  const status = cancelledMode ? 'CANCELLED' : String(req.query.status || '');
  const payment = String(req.query.payment || '');
  const rows = listGRRows(req, cancelledMode);
  res.render('gr/list', {
    title: cancelledMode ? 'Cancelled GRs' : 'GR Search',
    rows, q, grNo, status, from, to, payment, cancelledMode, STATUS, PAYMENT_TYPES,
  });
});

// ---------- New ----------
router.get('/new', requirePerm('ops'), (req, res) => {
  res.render('gr/form', {
    title: 'New Booking (GR)', manualMode: false,
    g: formGR({ gr_date: h.today(), gst_rate: 5, gst_paid_by: 'CONSIGNOR', payment_type: 'TBB' }),
    error: null, ...formData(),
  });
});
router.get('/manual', requirePerm('ops'), (req, res) => {
  const today = h.today();
  const invoiceRows = [{ invoice_no: '', invoice_date: today, value: '', ewaybill_no: '', ewaybill_date: today, valid_upto: today }];
  res.render('gr/form', {
    title: 'Manual Booking (GR)', manualMode: true,
    g: formGR({
      gr_date: today, booking_time: new Date().toTimeString().slice(0, 5), shipping_date: today,
      invoice_details_json: JSON.stringify(invoiceRows), gst_rate: 5, gst_paid_by: 'CONSIGNOR', payment_type: 'TBB',
    }),
    error: null, ...formData(),
  });
});
function createNewGR(req, res, manualMode) {
  let id;
  try {
    const d = readGR(req);
    if (manualMode && !d.customer_id) throw userError('A manual booking requires a customer / bill-to party.');
    if (manualMode && !d.collection_account) throw userError('Collection At is required for a manual booking.');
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
    return res.status(400).render('gr/form', {
      title: manualMode ? 'Manual Booking (GR)' : 'New Booking (GR)', manualMode,
      g: formGR(req.body), error: e.userMessage, ...formData(),
    });
  }
  req.flash('success', 'GR booked successfully.');
  res.redirect(req.body.print_after ? `/gr/${id}/print` : `/gr/${id}`);
}
router.post('/new', requirePerm('ops'), (req, res) => createNewGR(req, res, false));
router.post('/manual', requirePerm('ops'), (req, res) => createNewGR(req, res, true));

// ---------- View ----------
router.get('/:id', (req, res) => {
  const g = loadGR(req.params.id);
  const events = db.prepare(`SELECT e.*, b.name AS branch_name, u.name AS user_name FROM gr_events e
    LEFT JOIN branches b ON b.id = e.branch_id LEFT JOIN users u ON u.id = e.user_id WHERE e.gr_id = ? ORDER BY e.id`).all(g.id);
  const manifests = db.prepare(`SELECT m.*, fb.name AS from_name, tb.name AS to_name, v.number AS vehicle_no FROM manifest_items mi
    JOIN manifests m ON m.id = mi.manifest_id JOIN branches fb ON fb.id = m.from_branch_id JOIN branches tb ON tb.id = m.to_branch_id
    LEFT JOIN vehicles v ON v.id = m.vehicle_id WHERE mi.gr_id = ? ORDER BY m.id`).all(g.id);
  res.render('gr/view', { title: 'GR ' + g.gr_no, g, events, manifests, STATUS, PAYMENT_TYPES });
});

router.get('/:id/print', (req, res) => {
  const g = formGR(loadGR(req.params.id));
  res.render('gr/print', { title: 'GR ' + g.gr_no, g, PAYMENT_TYPES, copies: ['CONSIGNOR COPY', 'CONSIGNEE COPY', 'OFFICE COPY'] });
});

// ---------- Edit (only while not yet despatched or billed) ----------
function editable(g) {
  return !g.cancelled && !g.bill_id && ['BOOKED', 'ARRIVED'].includes(g.status) && g.current_branch_id === g.origin_branch_id;
}
router.get('/:id/edit', requirePerm('gr_edit'), (req, res) => {
  const g = loadGR(req.params.id);
  if (!editable(g)) throw userError('This GR can no longer be edited (it has been despatched, billed or cancelled).');
  res.render('gr/form', { title: 'Edit GR ' + g.gr_no, g: formGR(g), manualMode: false, error: null, ...formData() });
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
    return res.status(400).render('gr/form', { title: 'Edit GR ' + g.gr_no, g: formGR({ ...req.body, id: g.id, gr_no: g.gr_no }), manualMode: false, error: e.userMessage, ...formData() });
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
