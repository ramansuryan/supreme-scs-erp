// End-to-end smoke test: runs the full booking → delivery → billing → receipt flow against a fresh database.
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
process.env.DATA_DIR = process.env.TEST_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'erp-test-'));
process.env.SESSION_SECRET = 'test-secret';
process.env.AUTO_BACKUP = 'off';
const app = require('../src/server');
const { seedDemo } = require('../src/seed');
const db = require('../src/db');
seedDemo();
db.prepare('UPDATE company SET expense_docs_required = 0 WHERE id = 1').run();

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
let pass = 0;
const ok = (msg) => { pass++; console.log('  ✓ ' + msg); };

function client() {
  let cookie = '';
  let csrf = '';
  async function req(method, url, body, opts = {}) {
    const headers = { cookie };
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body instanceof URLSearchParams) { headers['content-type'] = 'application/x-www-form-urlencoded'; body.set('_csrf', csrf); payload = body.toString(); }
    else if (body) { headers['content-type'] = 'application/x-www-form-urlencoded'; payload = new URLSearchParams({ _csrf: csrf, ...body }).toString(); }
    const r = await fetch(base + url, { method, headers, body: payload, redirect: 'manual' });
    const sc = r.headers.getSetCookie();
    if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
    const text = await r.text();
    const m = text.match(/name="_csrf" value="([0-9a-f]+)"/);
    if (m) csrf = m[1];
    if (!opts.allowError && r.status >= 400) throw new Error(`${method} ${url} → ${r.status}\n${text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 400)}`);
    return { status: r.status, location: r.headers.get('location'), text };
  }
  return {
    get: (u, o) => req('GET', u, null, o),
    post: async (u, b, o) => { if (!csrf) await req('GET', '/login'); return req('POST', u, b, o); },
    raw: async (u) => Buffer.from(await (await fetch(base + u, { headers: { cookie } })).arrayBuffer()),
    get csrf() { return csrf; },
  };
}
const idFrom = (loc) => Number(String(loc).match(/\/(\d+)(?:$|\?|\/)/)[1]);
const br = (code) => db.prepare('SELECT id FROM branches WHERE code = ?').get(code).id;

(async () => {
  try {
    const a = client();
    console.log('Auth');
    await a.get('/login');
    let r = await a.post('/login', { username: 'admin', password: 'wrong' }, { allowError: true });
    assert.equal(r.status, 401); ok('wrong password rejected');
    db.prepare(`UPDATE users SET email = 'admin@example.com', phone = '9811111111' WHERE username = 'admin'`).run();
    r = await a.post('/forgot-password', { username: 'admin', email: 'wrong@example.com', phone: '9811111111' }, { allowError: true });
    assert.equal(r.status, 400); ok('forgot-password verification rejects mismatched details');
    r = await a.post('/forgot-password', { username: 'admin', email: 'admin@example.com', phone: '9811111111' });
    assert.equal(r.location, '/reset-password'); ok('forgot-password verification opens reset form');
    r = await a.post('/reset-password', { password: 'Reset#2026', confirm: 'Reset#2026' });
    assert.equal(r.status, 200); ok('forgot-password updates the database password');
    db.prepare(`UPDATE users SET password_hash = ?, must_change_pw = 1 WHERE username = 'admin'`).run(require('bcryptjs').hashSync('admin123', 10));
    r = await a.post('/login', { username: 'admin', password: 'admin123' });
    assert.match(r.location, /\/password\?first=1/); ok('first login forces password change');
    r = await a.get('/');
    assert.match(r.location, /\/password/); ok('app blocked until password changed');
    await a.get('/password?first=1');
    r = await a.post('/password', { current: 'admin123', password: 'NewPass#2026', confirm: 'NewPass#2026' });
    assert.equal(r.location, '/'); ok('password changed');
    r = await fetch(base + '/masters/customers/new', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=x', redirect: 'manual' });
    assert.ok([302, 403].includes(r.status)); ok('POST without session/CSRF refused');

    console.log('Masters');
    await a.get('/masters/customers/new');
    r = await a.post('/masters/customers/new', { name: 'test logistics', gstin: 'BADGSTIN' }, { allowError: true });
    assert.match(r.text, /GSTIN must be 15/); ok('GSTIN validated');
    r = await a.post('/masters/customers/new', { name: 'test logistics', credit_days: '20', rate_per_kg: '5', min_freight: '300' });
    const cust = db.prepare(`SELECT * FROM customers WHERE name = 'TEST LOGISTICS'`).get();
    assert.equal(cust.code, 'C0004'); ok('customer created with auto code ' + cust.code);
    for (const m of ['branches', 'customers', 'vendors', 'vehicles', 'drivers']) { await a.get('/masters/' + m); await a.get('/masters/' + m + '/1'); }
    ok('all master pages render');

    console.log('Booking');
    await a.post('/switch-branch', { branch_id: br('DEL') });
    r = await a.get('/gr/new');
    assert.match(r.text, /Consignor/); assert.match(r.text, /Consignee/); assert.match(r.text, /Add more/);
    assert.match(r.text, /id="openEwayBooking"/); assert.match(r.text, /id="ewayBookingModal"/); assert.match(r.text, /No\. of Eway Bill/);
    assert.match(r.text, /id="grBookingMode"/); assert.match(r.text, /value="\/gr\/new" selected>Booking Computerize/); assert.match(r.text, /value="\/gr\/manual"[^>]*>Booking Manual/);
    ok('GR booking form has mode selector, screenshot-style tabs, E-way Bill selector and repeatable invoice/package rows');
    r = await a.post('/gr/new', { dest_branch_id: br('MUM'), payment_type: 'TBB', customer_id: 1, consignor_name: 'acme', consignee_name: 'buyer', packages: '10', invoice_value: '80000' }, { allowError: true });
    assert.match(r.text, /E-way bill number is required/); ok('e-way bill enforced for ≥ ₹50,000');
    const c1 = db.prepare(`SELECT id FROM customers WHERE code = 'C0001'`).get().id;
    const grBody = { gr_date: '2026-12-06', dest_branch_id: br('MUM'), payment_type: 'TBB', customer_id: c1, consignor_name: 'acme auto parts', consignee_name: 'bharat motors',
      consignee_phone: '9800000000', invoice_no: 'INV-77', invoice_value: '120000', ewaybill_no: '123456789012', ewaybill_expiry: '2026-12-10', goods_desc: 'Auto parts',
      packages: '12', actual_weight: '480', charged_weight: '500', rate: '8', freight: '4000', docket_charges: '100', gst_rate: '12', gst_paid_by: 'TRANSPORTER' };
    const multiRowBody = { ...grBody,
      invoice_details_json: JSON.stringify([
        { invoice_no: 'INV-77', invoice_date: '2026-12-06', value: 80000, ewaybill_no: '123456789012', valid_upto: '2026-12-10' },
        { invoice_no: 'INV-78', invoice_date: '2026-12-06', value: 40000, ewaybill_no: '987654321098', valid_upto: '2026-12-10' },
      ]),
      package_details_json: JSON.stringify([
        { packages: 8, content: 'Auto parts', packing: 'BOX', actual_weight: 320, volumetric_weight: 310, charged_weight: 320 },
        { packages: 4, content: 'Spare parts', packing: 'CRATE', actual_weight: 160, volumetric_weight: 180, charged_weight: 180 },
      ]) };
    r = await a.post('/gr/new', multiRowBody);
    const grId = idFrom(r.location);
    let g = db.prepare('SELECT * FROM grs WHERE id = ?').get(grId);
    assert.equal(g.gr_no, 'GRDEL/2627/00001'); assert.equal(g.sub_total, 4100); assert.equal(g.gst_amount, 492); assert.equal(g.total, 4592);
    assert.equal(JSON.parse(g.invoice_details_json).length, 2); assert.equal(JSON.parse(g.package_details_json).length, 2);
    assert.equal(g.packages, 12); assert.equal(g.actual_weight, 480); assert.equal(g.charged_weight, 500);
    ok(`GR ${g.gr_no} booked: taxable 4100 + GST 492 = 4592`);
    r = await a.get(`/gr?gr_no=${encodeURIComponent(g.gr_no)}`);
    assert.match(r.text, /legacy-register-table/); assert.match(r.text, new RegExp(g.gr_no.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    ok('GR search register shows matching bookings');
    r = await a.get('/gr?status=CANCELLED');
    assert.match(r.text, /legacy-cancelled-table/); assert.match(r.text, /Cancelled List/);
    ok('cancelled GR tab renders its own register');
    const exportFile = await a.raw(`/gr/export?gr_no=${encodeURIComponent(g.gr_no)}`);
    assert.equal(exportFile.subarray(0, 2).toString(), 'PK');
    ok('filtered GR register exports to Excel');
    r = await a.post('/gr/new', { ...grBody, gst_rate: '5', gst_paid_by: 'CONSIGNOR', packages: '3', freight: '1500', docket_charges: '0' });
    const gr2 = idFrom(r.location);
    assert.equal(db.prepare('SELECT gst_amount FROM grs WHERE id = ?').get(gr2).gst_amount, 0); ok('RCM GR carries no GST on our side');
    await a.get(`/gr/${grId}`); r = await a.get(`/gr/${grId}/print`);
    assert.match(r.text, /INV-78/); assert.match(r.text, /Spare parts/);
    await a.get('/gr?q=INV-77'); ok('GR view and print include every invoice and package row; search renders');
    await a.get(`/gr/${gr2}/edit`);
    await a.post(`/gr/${gr2}/edit`, { ...grBody, gst_rate: '5', gst_paid_by: 'CONSIGNOR', packages: '4', freight: '1600',
      package_details_json: JSON.stringify([{ packages: 4, content: 'Auto parts', packing: 'BOX', actual_weight: 480, volumetric_weight: 0, charged_weight: 500 }]) });
    assert.equal(db.prepare('SELECT packages FROM grs WHERE id = ?').get(gr2).packages, 4); ok('GR edit works before despatch');

    console.log('Manifest & lorry hire');
    r = await a.get('/manifest/new');
    assert.match(r.text, /GRDEL\/2627\/00001/); assert.match(r.text, /Exact Loading Point/); assert.match(r.text, /Direct Delivery To Customer/);
    const vehicle = db.prepare(`SELECT id, ownership FROM vehicles WHERE number = 'DL01AB1234'`).get();
    const veh = vehicle.id;
    const fd = new URLSearchParams({ _csrf: a.csrf, manifest_date: '2026-12-06', manifest_time: '15:46', manifest_type: 'LONG ROUTE',
      vehicle_type: vehicle.ownership, loaded_by: 'Warehouse team', to_branch_id: br('MUM'), vehicle_id: veh, driver_id: 1, make_lhc: '1' });
    fd.append('gr_ids', grId); fd.append('gr_ids', gr2);
    r = await a.post('/manifest/new', fd);
    const mId = Number(r.location.match(/manifest_id=(\d+)/)[1]);
    const manifestMeta = JSON.parse(db.prepare('SELECT metadata_json FROM manifests WHERE id = ?').get(mId).metadata_json);
    assert.equal(manifestMeta.loaded_by, 'Warehouse team'); assert.equal(manifestMeta.manifest_type, 'LONG ROUTE');
    await a.post('/switch-branch', { branch_id: br('MUM') });
    r = await a.get('/arrival/inscan-long-route');
    assert.match(r.text, /03\. ARRIVAL/); assert.match(r.text, /1\. INSCAN LONG ROUTE/);
    assert.match(r.text, /1\. VEHICLE ARRIVAL/); assert.match(r.text, /2\. GOODS ARRIVAL/);
    assert.match(r.text, /Pending Arrival/); assert.match(r.text, /OUT STATION/); assert.match(r.text, /Entry/);
    r = await a.get(`/arrival/inscan-long-route?tab=entry&manifest_id=${mId}`);
    assert.match(r.text, /Unloading Person/); assert.match(r.text, /Dharam Kanta Weight/); assert.match(r.text, /Damage Reason/);
    assert.match(r.text, /Excess Receipt Without GR In Manifest/);
    const pendingArrivalExport = await a.raw('/arrival/inscan-long-route/export?tab=pending&branch=' + br('MUM'));
    assert.equal(pendingArrivalExport.subarray(0, 2).toString(), 'PK');
    r = await a.get('/arrival/goods?tab=pending'); assert.match(r.text, /2\. GOODS ARRIVAL/); assert.match(r.text, /Pending Arrival/);
    assert.match(r.text, /Vehicle #/); assert.match(r.text, /Driver Name/); assert.match(r.text, /Manifest Period/);
    r = await a.get(`/arrival/goods?tab=entry&manifest_id=${mId}`);
    assert.match(r.text, /Dispatch On/); assert.match(r.text, /Select Godown/); assert.match(r.text, /Damage GR For Claim/);
    assert.match(r.text, /Unloading Time \(In Hours\)/);
    const goodsArrivalExport = await a.raw(`/arrival/goods/export?tab=entry&manifest_id=${mId}`);
    assert.equal(goodsArrivalExport.subarray(0, 2).toString(), 'PK');
    r = await a.get('/manifest/incoming'); assert.equal(r.status, 302); assert.equal(r.location, '/arrival/vehicle-arrival?tab=pending');
    r = await a.get(r.location); assert.match(r.text, /Vehicle Arrival/); assert.match(r.text, /Pending Vehicles/);
    r = await a.get('/arrival/vehicle-arrival?tab=pending&branch=all&branch_all=1');
    assert.match(r.text, /Pending Vehicles/); assert.match(r.text, /DL01AB1234/);
    r = await a.get(`/arrival/vehicle-arrival?tab=entry&manifest_id=${mId}`);
    assert.match(r.text, /Assets/); assert.match(r.text, /Duty/); assert.match(r.text, /Seal Detail/);
    const vehicleArrivalExport = await a.raw(`/arrival/vehicle-arrival/export?tab=entry&manifest_id=${mId}&category=assets`);
    assert.equal(vehicleArrivalExport.subarray(0, 2).toString(), 'PK');
    r = await a.post(`/arrival/vehicle-arrival/${mId}`, {
      arrival_date: h_today(), arrival_time: '10:00', arrival_for: 'UNLOADING', arrival_at: 'BORDER',
      branch_id: String(br('MUM')), queue_no: 'Q-17', new_driver: 'Arrival Driver',
      asset_item: 'Spare key', asset_serial: 'KEY-17', asset_issue: 'Seal intact', asset_received: 'YES', asset_remarks: 'Received',
    });
    const vehicleArrival = db.prepare('SELECT * FROM vehicle_arrivals WHERE manifest_id = ? AND arrival_for = ?').get(mId, 'UNLOADING');
    assert.ok(vehicleArrival); assert.equal(vehicleArrival.arrival_at, 'BORDER'); assert.equal(vehicleArrival.queue_no, 'Q-17');
    assert.equal(JSON.parse(vehicleArrival.details_json).assets[0].received, true);
    r = await a.post(`/arrival/vehicle-arrival/${mId}`, {
      arrival_date: h_today(), arrival_time: '10:00', arrival_for: 'UNLOADING', arrival_at: 'BRANCH / HUB', branch_id: String(br('MUM')),
    }, { allowError: true });
    assert.equal(r.status, 400); assert.match(r.text, /already been recorded/);
    r = await a.get(`/arrival/vehicle-arrival?tab=search&arrival_id=${vehicleArrival.id}`);
    assert.match(r.text, /Arrival Driver/); assert.match(r.text, /Spare key/);
    r = await a.post(`/arrival/vehicle-arrival/${vehicleArrival.id}/departure`, { departure_date: h_today(), departure_time: '11:00' });
    assert.equal(db.prepare('SELECT departed_at FROM vehicle_arrivals WHERE id = ?').get(vehicleArrival.id).departed_at.slice(11, 16), '11:00');
    const vehicleArrivalSearchExport = await a.raw('/arrival/vehicle-arrival/export?tab=search');
    assert.equal(vehicleArrivalSearchExport.subarray(0, 2).toString(), 'PK');
    ok('Vehicle Arrival pending filters, entry/detail rows, duplicate protection, departure and Excel exports');
    await a.post('/switch-branch', { branch_id: br('DEL') });
    ok('Arrival menu has long-route inscan, vehicle arrival and goods arrival screens');
    r = await a.get('/manifest'); assert.match(r.text, /Manifest Search/); assert.match(r.text, />Cancel</);
    r = await a.get('/manifest?status=CANCELLED'); assert.match(r.text, /Cancelled Manifest/);
    const manifestExport = await a.raw('/manifest/export'); assert.equal(manifestExport.subarray(0, 2).toString(), 'PK');
    ok('manifest metadata, Search/Cancel registers and filtered Excel export');
    assert.equal(db.prepare('SELECT status FROM grs WHERE id = ?').get(grId).status, 'IN_TRANSIT'); ok('manifest created; GR in transit');
    r = await a.get(`/gr/${grId}/edit`, { allowError: true }); assert.equal(r.status, 400); ok('GR locked after despatch');
    r = await a.get('/lhc/pending'); assert.match(r.text, /Pending Manifest/); assert.match(r.text, /PROCEED/);
    assert.ok((await a.raw('/lhc/pending/export')).subarray(0, 2).toString() === 'PK');
    r = await a.get(`/lhc/new?manifest_id=${mId}`);
    assert.match(r.text, /Owner Details/); assert.match(r.text, /Additional Expense/); assert.match(r.text, /Check List/);
    assert.match(r.text, /<select name="vehicle_type" id="lhcVehicleType">/); assert.match(r.text, /<option value="ATTACHED"/); assert.match(r.text, /legacy-table-scroll"><table class="legacy-data-table"><thead><tr><th>S#<\/th><th>Item<\/th>/);
    r = await a.post('/lhc/new', { manifest_id: mId, lhc_date: '2026-12-06', lhc_time: '15:48', vendor_id: 1, vehicle_id: veh, driver_id: 1, from_branch_id: br('DEL'), to_branch_id: br('MUM'),
      hire_amount: '20000', loading_charges: '500', tds_rate: '1', advance_amount: '15000', vehicle_type: vehicle.ownership, engine_no: 'ENG-001', chassis_no: 'CH-001',
      owner_name: 'Test Owner', balance_payable_json: JSON.stringify([{ branch_id: String(br('MUM')), amount: '5295' }]),
      items_issued_json: JSON.stringify([{ item: 'PETRO CARD', collecting_branch: 'DEL', issued: '1', serial_no: 'P-01', remarks: 'Test' }]),
      checklist_json: JSON.stringify([{ particulars: 'RC', attached: '1', document_no: 'RC-01', remarks: '' }]) });
    const lId = idFrom(r.location);
    let l = db.prepare('SELECT * FROM lhcs WHERE id = ?').get(lId);
    assert.equal(l.tds_amount, 205); assert.equal(l.net_payable, 20295); assert.equal(l.tds_section, 'C_IND'); ok('LHC: 20500 − TDS 1% (contractor, individual) 205 = 20295');
    const lhcDetails = JSON.parse(l.details_json);
    assert.equal(lhcDetails.engine_no, 'ENG-001'); assert.equal(lhcDetails.vehicle_type, vehicle.ownership); assert.equal(lhcDetails.balance_payable[0].branch_id, String(br('MUM')));
    assert.equal(lhcDetails.items_issued[0].serial_no, 'P-01'); assert.equal(lhcDetails.checklist[0].document_no, 'RC-01');
    r = await a.get('/lhc'); assert.match(r.text, /Search/); assert.match(r.text, /Pending Manifest/);
    r = await a.get('/lhc?status=CANCELLED'); assert.match(r.text, /Cancelled List/);
    assert.equal((await a.raw('/lhc/export')).subarray(0, 2).toString(), 'PK');
    ok('LHC entry details, pending/Search/Cancelled tabs and Excel registers');
    r = await a.post(`/lhc/${lId}/pay`, { pay_type: 'BALANCE', amount: '100', mode: 'UPI' }, { allowError: true });
    assert.match(r.text, /Pay the advance first/); ok('balance blocked before advance');
    r = await a.post(`/lhc/${lId}/pay`, { pay_type: 'ADVANCE', amount: '15001', mode: 'NEFT/RTGS', ref_no: 'UTR0' }, { allowError: true }); assert.match(r.text, /Advance agreed is/);
    await a.post(`/lhc/${lId}/pay`, { pay_type: 'ADVANCE', amount: '15000', mode: 'NEFT/RTGS', ref_no: 'UTR1', pay_date: '2026-12-06' });
    r = await a.post(`/lhc/${lId}/pay`, { pay_type: 'ADVANCE', amount: '100', mode: 'CASH' }, { allowError: true });
    assert.equal(r.status, 400); assert.match(r.text, /Only one advance is allowed per challan/); ok('second advance on the same challan refused');
    r = await a.post(`/lhc/${lId}/pay`, { pay_type: 'BALANCE', balance_branch_id: br('MUM'), amount: '5300', mode: 'UPI' }, { allowError: true });
    assert.match(r.text, /after the vehicle has arrived/); ok('balance blocked until vehicle arrives');

    console.log('Arrival, delivery, POD');
    await a.post('/switch-branch', { branch_id: br('AMD') });
    r = await a.get(`/arrival/inscan-long-route?tab=entry&manifest_id=${mId}`, { allowError: true }); assert.equal(r.status, 400); ok('cannot receive from wrong destination branch');
    await a.post('/switch-branch', { branch_id: br('DEL') });
    await a.get(`/manifest/${mId}/arrive`);
    await a.post('/switch-branch', { branch_id: br('MUM') });
    r = await a.get('/manifest/incoming'); assert.equal(r.status, 302); assert.equal(r.location, '/arrival/vehicle-arrival?tab=pending');
    await a.get(`/manifest/${mId}/arrive`);
    const arrivalForm = new FormData();
    arrivalForm.append('_csrf', a.csrf);
    arrivalForm.append('unloading_person', 'Ravi Kumar');
    arrivalForm.append('receive_date', '2026-12-07'); arrivalForm.append('receive_time', '10:30');
    arrivalForm.append('vehicle_arrival_date', '2026-12-07'); arrivalForm.append('vehicle_arrival_time', '10:00');
    arrivalForm.append('unloading_date', '2026-12-07'); arrivalForm.append('unloading_time', '11:00');
    arrivalForm.append('godown', 'branch:' + br('MUM'));
    arrivalForm.append('received', String(grId));
    arrivalForm.append('pkgs_' + grId, '11'); arrivalForm.append('weight_' + grId, '470.5');
    arrivalForm.append('damage_' + grId, '1'); arrivalForm.append('claim_' + grId, '125');
    arrivalForm.append('reason_' + grId, 'Outer carton torn');
    arrivalForm.append('excess_without_gr', '1');
    arrivalForm.append('extra_gr_no', 'UNLISTED-001'); arrivalForm.append('extra_packages', '2');
    arrivalForm.append('extra_weight', '52.5'); arrivalForm.append('extra_consignor', 'Walk-in sender');
    arrivalForm.append('extra_consignee', 'Local receiver'); arrivalForm.append('extra_cargo', 'Spare parts');
    arrivalForm.append('extra_reason', 'Found in vehicle without manifest GR');
    arrivalForm.append('damage_doc_' + grId, new Blob(['%PDF-1.4 test damage evidence'], { type: 'application/pdf' }), 'damage.pdf');
    r = await a.post(`/arrival/goods/${mId}?_csrf=${encodeURIComponent(a.csrf)}`, arrivalForm);
    assert.equal(r.status, 302); assert.match(r.location, /tab=arrived/);
    g = db.prepare('SELECT * FROM grs WHERE id = ?').get(grId);
    assert.equal(g.status, 'ARRIVED'); assert.equal(db.prepare('SELECT short_excess FROM manifest_items WHERE gr_id = ?').get(grId).short_excess, 'SHORT 1');
    assert.equal(db.prepare('SELECT received_weight FROM manifest_items WHERE manifest_id = ? AND gr_id = ?').get(mId, grId).received_weight, 470.5);
    const savedArrival = JSON.parse(db.prepare('SELECT arrival_json FROM manifests WHERE id = ?').get(mId).arrival_json);
    assert.equal(savedArrival.extras[0].gr_no, 'UNLISTED-001');
    assert.equal(db.prepare("SELECT COUNT(*) n FROM grs WHERE gr_no = 'UNLISTED-001'").get().n, 0);
    const arrivalClaim = db.prepare('SELECT * FROM manifest_damage_claims WHERE manifest_id = ? AND gr_id = ?').get(mId, grId);
    assert.equal(arrivalClaim.damage_packages, 1); assert.equal(arrivalClaim.claim_amount, 125);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM attachments WHERE entity = 'arrival_claim' AND entity_id = ?").get(arrivalClaim.id).n, 1);
    r = await a.get(`/docs/arrival_claim/${arrivalClaim.id}`);
    assert.equal(r.status, 302); assert.match(r.location, /^\/docs\/file\//);
    r = await a.get(`/arrival/inscan-long-route?tab=arrived&manifest_id=${mId}`);
    assert.match(r.text, /Outer carton torn/); assert.match(r.text, /Open documents/);
    const otherBranch = client();
    await otherBranch.get('/login'); await otherBranch.post('/login', { username: 'ops.del', password: 'demo123' });
    r = await otherBranch.get(`/docs/arrival_claim/${arrivalClaim.id}`, { allowError: true });
    assert.equal(r.status, 403);
    const arrivedExport = await a.raw('/arrival/inscan-long-route/export?tab=arrived&branch=' + br('MUM'));
    assert.equal(arrivedExport.subarray(0, 2).toString(), 'PK');
    r = await a.get('/arrival/goods?tab=arrived&manifest_id=' + mId); assert.match(r.text, /Outer carton torn/);
    r = await a.get('/arrival/goods/stock'); assert.match(r.text, new RegExp(g.gr_no)); assert.match(r.text, /11 \/ 12/);
    ok('Inscan arrival saves receipt weights, short/excess totals, damage claims, secured documents and Excel registers');
    await a.post(`/lhc/${lId}/adjust`, { detention: '1000', deductions: '500', other_charges: '0', balance_branch_id: String(br('MUM')), balance_branch_amount: '5790' });
    l = db.prepare('SELECT * FROM lhcs WHERE id = ?').get(lId); assert.equal(l.net_payable, 20790); ok('detention/deduction adjusted: TDS 210, net 20790');
    r = await a.post(`/lhc/${lId}/pay`, { pay_type: 'BALANCE', balance_branch_id: br('MUM'), amount: '3000', mode: 'UPI', ref_no: 'UPI8' }, { allowError: true }); assert.match(r.text, /allocated balance in full: ₹5,790/); ok('part branch allocation refused; balance must match the branch allocation');
    await a.post(`/lhc/${lId}/pay`, { pay_type: 'BALANCE', balance_branch_id: br('MUM'), amount: '5790', mode: 'UPI', ref_no: 'UPI9' });
    l = db.prepare('SELECT * FROM lhcs WHERE id = ?').get(lId); assert.equal(l.status, 'PAID'); ok('LHC fully paid');
    r = await a.post(`/lhc/${lId}/pay`, { pay_type: 'BALANCE', balance_branch_id: br('MUM'), amount: '1', mode: 'UPI', ref_no: 'UPI10' }, { allowError: true }); assert.match(r.text, /allocation is already paid/);
    assert.throws(() => db.prepare(`INSERT INTO lhc_payments(voucher_no, lhc_id, pay_type, pay_date, amount, branch_id) VALUES ('X1', ?, 'BALANCE', '2026-12-07', 1, ?)`).run(lId, br('MUM')), /UNIQUE|exceed outstanding|must match a branch allocation/);
    ok('second payment at the same branch refused — also by the database itself');
    await a.get('/drs/new');
    r = await a.post('/drs/new', { gr_ids: grId, vehicle_no: 'mh01 x 1', delivery_person: 'Ravi' });
    const dId = idFrom(r.location);
    await a.get(`/drs/${dId}`); await a.get(`/drs/${dId}/print`);
    await a.post(`/drs/${dId}/close`, { ['result_' + grId]: 'DELIVERED', ['recv_' + grId]: 'Store keeper' });
    assert.equal(db.prepare('SELECT status FROM grs WHERE id = ?').get(grId).status, 'DELIVERED'); ok('DRS closed; GR delivered');
    await a.get('/pod');
    const form = new FormData();
    form.append('pod_date', h_today()); form.append('pod_remarks', 'clean');
    form.append('pod_received_packages', '6');
    form.append('pod_lost_packages', '0');
    form.append('pod_damaged_packages', '0');
    form.append('pod_file', new Blob([Buffer.from('%PDF-1.4 test')], { type: 'application/pdf' }), 'pod.pdf');
    r = await a.post(`/pod/${grId}?_csrf=${a.csrf}`, form);
    g = db.prepare('SELECT * FROM grs WHERE id = ?').get(grId);
    assert.equal(g.pod_status, 'RECEIVED'); assert.ok(g.pod_file); ok('POD uploaded');
    r = await a.get(`/pod/${grId}/file`); ok('POD file downloadable');

    console.log('Billing & receipts');
    r = await a.get(`/billing/new?customer_id=${c1}`); assert.match(r.text, /GRDEL\/2627\/00001/);
    r = await a.post('/billing/new', { customer_id: c1, gr_ids: grId, bill_date: '2026-12-06' });
    const bId = idFrom(r.location);
    let b = db.prepare('SELECT * FROM bills WHERE id = ?').get(bId);
    assert.equal(b.total, 4592); assert.equal(b.due_date, '2027-01-05'); ok(`bill ${b.bill_no} ₹4592 due ${b.due_date}`);
    await a.get(`/billing/${bId}`); r = await a.get(`/billing/${bId}/print`);
    assert.match(r.text, /Four Thousand Five Hundred Ninety Two/); ok('bill print with amount in words');
    await a.get(`/receipts/new?customer_id=${c1}`);
    r = await a.post('/receipts/new', { customer_id: c1, amount: '4000', tds_amount: '82', mode: 'NEFT/RTGS', ref_no: 'UTR55', ['alloc_' + bId]: '5000' }, { allowError: true });
    assert.match(r.text, /more than amount/); ok('over-allocation blocked');
    r = await a.post('/receipts/new', { customer_id: c1, amount: '4000', tds_amount: '82', mode: 'NEFT/RTGS', ref_no: 'UTR55', ['alloc_' + bId]: '4082' });
    const mrId = idFrom(r.location);
    b = db.prepare('SELECT * FROM bills WHERE id = ?').get(bId); assert.equal(b.status, 'PART'); assert.equal(b.received, 4082); ok('part payment adjusted');
    r = await a.post(`/billing/${bId}/cancel`, {}, { allowError: true }); assert.match(r.text, /Cancel those money receipts/); ok('bill with receipts cannot be cancelled');
    await a.post(`/receipts/${mrId}/cancel`, {});
    b = db.prepare('SELECT * FROM bills WHERE id = ?').get(bId); assert.equal(b.received, 0); assert.equal(b.status, 'OPEN'); ok('receipt cancel restores bill');
    await a.post('/receipts/new', { customer_id: c1, amount: '5000', mode: 'UPI', ref_no: 'U1', ['alloc_' + bId]: '4592' });
    b = db.prepare('SELECT * FROM bills WHERE id = ?').get(bId); assert.equal(b.status, 'PAID');
    assert.equal(db.prepare('SELECT unallocated FROM money_receipts ORDER BY id DESC').get().unallocated, 408); ok('bill paid; ₹408 kept on account');

    console.log('Reports & pages');
    r = await a.get('/'); assert.match(r.text, /Dashboard/);
    for (const u of ['/gr', '/manifest', '/drs', '/lhc', '/lhc/payments', '/billing', '/receipts', '/reports', '/users', '/users/1', '/settings', `/manifest/${mId}`, `/manifest/${mId}/print`, `/lhc/${lId}`, `/lhc/${lId}/print`, `/receipts/${mrId}`, `/receipts/${mrId}/print`]) await a.get(u);
    const keys = [...(await a.get('/reports')).text.matchAll(/href="\/reports\/([a-z-]+)"/g)].map((m) => m[1]);
    for (const k of new Set(keys)) { await a.get(`/reports/${k}?from=2026-12-01&to=2026-12-31`); const c = await a.get(`/reports/${k}?from=2026-12-01&to=2026-12-31&format=csv`); assert.ok(c.text.length > 10); }
    ok(`${new Set(keys).size} reports render and export CSV`);
    r = await a.get('/reports/trip-profit?from=2026-12-01&to=2026-12-31'); assert.match(r.text, /21,000\.00/); assert.match(r.text, /4,100\.00/); ok('trip profitability: freight of received GRs vs lorry cost');
    r = await a.get('/track?gr=GRDEL/2627/00001'); assert.match(r.text, /DELIVERED/); assert.doesNotMatch(r.text, /4,592/); ok('public tracking works without showing amounts');

    console.log('Roles');
    const o = client();
    await o.get('/login'); await o.post('/login', { username: 'ops.mum', password: 'demo123' });
    r = await o.get('/billing', { allowError: true }); assert.equal(r.status, 403); ok('operations user blocked from billing');
    r = await o.get('/users', { allowError: true }); assert.equal(r.status, 403); ok('operations user blocked from users');
    r = await o.get('/gr'); assert.match(r.text, /GRDEL\/2627\/00001/); ok('operations user sees GRs of their branch');
    const o2 = client();
    await o2.get('/login'); await o2.post('/login', { username: 'ops.del', password: 'demo123' }); await o2.get('/');
    await o2.post('/switch-branch', { branch_id: br('MUM') });
    r = await o2.get('/drs/new'); assert.doesNotMatch(r.text, /MUM_BHIWANDI/); ok('branch user cannot switch branch');

    console.log('Accounts');
    const accl = require('../src/lib/accounts');
    const bal = (id) => accl.accountBalance(id, '9999-12-31');
    const ledgerOf = (kind, ref) => db.prepare('SELECT id FROM accounts WHERE kind = ? AND ref_id = ?').get(kind, ref).id;
    const tb = () => { const r = accl.balances({ to: '9999-12-31' }); return Math.round(r.reduce((s, a) => s + a.bal, 0) * 100) / 100; };
    assert.equal(tb(), 0); ok('trial balance: total debits = total credits');
    assert.equal(bal(ledgerOf('CUSTOMER', c1)), -408); ok('customer ledger shows ₹408 advance (Cr)');
    assert.equal(bal(ledgerOf('VENDOR', 1)), 0); ok('lorry owner ledger settled to zero');
    assert.equal(bal(accl.sys('TDS_194C')), -210); ok('TDS payable ₹210 posted from LHC');
    assert.equal(bal(accl.sys('LORRY_HIRE')), 21000); ok('lorry hire expense ₹21,000 (hire + loading + detention − deduction)');
    assert.equal(bal(accl.sys('FREIGHT')), -4100); assert.equal(bal(accl.sys('CGST_OUT')), -246); assert.equal(bal(accl.sys('SGST_OUT')), -246);
    ok('freight income 4100 with CGST 246 + SGST 246 (Delhi to Delhi customer)');
    assert.equal(bal(accl.sys('BANK')), -15790); ok('bank book: +5000 receipt − 20790 lorry payments');
    await a.get('/accounts/vouchers/new?type=PAYMENT');
    const rent = db.prepare(`SELECT id FROM accounts WHERE name = 'Rent'`).get().id;
    r = await a.post('/accounts/vouchers/new', { vtype: 'PAYMENT', vdate: '2026-12-06', narration: 'Office rent', acc_0: rent, dr_0: '10000', acc_1: accl.sys('BANK'), cr_1: '9000' }, { allowError: true });
    assert.match(r.text, /does not balance/); ok('unbalanced voucher rejected');
    r = await a.post('/accounts/vouchers/new', { vtype: 'JOURNAL', vdate: '2026-12-06', narration: 'x', acc_0: rent, dr_0: '100', acc_1: accl.sys('BANK'), cr_1: '100' }, { allowError: true });
    assert.match(r.text, /Use a payment, receipt or contra/); ok('journal with bank ledger rejected');
    r = await a.post('/accounts/vouchers/new', { vtype: 'PAYMENT', vdate: '2026-12-06', narration: 'Office rent Dec', acc_0: rent, dr_0: '10000', acc_1: accl.sys('BANK'), cr_1: '10000' });
    const vId = idFrom(r.location); await a.get('/accounts/vouchers/' + vId);
    assert.equal(bal(rent), 10000); ok('payment voucher posted');
    await a.post(`/accounts/vouchers/${vId}/cancel`, {}); assert.equal(bal(rent), 0); ok('manual voucher cancelled');
    await o.get('/expenses/new');
    const mumCash = accl.branchCash(br('MUM'));
    r = await o.post('/expenses/new', { exp_date: h_today(), account_id: rent, pay_account_id: mumCash, amount: '2000', payee: 'Landlord' });
    const expId = db.prepare('SELECT id FROM expenses ORDER BY id DESC').get().id;
    r = await o.post(`/expenses/${expId}/approve`, {}, { allowError: true }); assert.equal(r.status, 403); ok('operations user cannot approve expenses');
    await a.get('/expenses');
    r = await a.post(`/expenses/${expId}/approve`, {}, { allowError: true }); assert.match(r.text, /Fund petty cash first/); ok('approval blocked when petty cash is short');
    await a.post('/expenses/fund', { cash_id: mumCash, bank_id: accl.sys('BANK'), amount: '5000' });
    await a.post(`/expenses/${expId}/approve`, {});
    assert.equal(bal(mumCash), 3000); assert.equal(bal(rent), 2000); ok('petty cash funded 5000, expense 2000 approved → 3000 left');
    await a.post('/switch-branch', { branch_id: br('DEL') }); await a.get('/gr/new');
    r = await a.post('/gr/new', { ...grBody, payment_type: 'PAID', customer_id: '', gst_paid_by: 'TRANSPORTER', gst_rate: '12', packages: '2', freight: '1000', docket_charges: '0', invoice_value: '10000', ewaybill_no: '' });
    assert.equal(bal(accl.branchCash(br('DEL'))), 1120); ok('paid GR posts ₹1120 cash sale to Delhi cash book');
    const paidId = idFrom(r.location);
    await a.post(`/gr/${paidId}/cancel`, { reason: 'test' }); assert.equal(bal(accl.branchCash(br('DEL'))), 0); ok('cancelling the GR reverses the cash sale');
    const cancelledGrNo = db.prepare('SELECT gr_no FROM grs WHERE id = ?').get(paidId).gr_no;
    r = await a.get(`/gr?status=CANCELLED&gr_no=${encodeURIComponent(cancelledGrNo)}`);
    assert.match(r.text, new RegExp(cancelledGrNo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    ok('cancelled bookings appear in the cancelled GR register');
    assert.equal(tb(), 0); ok('trial balance still balanced after all entries');
    for (const u of ['/accounts', '/accounts/ledgers', '/accounts/books', '/accounts/vouchers', '/accounts/trial-balance', '/accounts/pl', '/accounts/pl?view=branches', '/accounts/balance-sheet', '/expenses', `/accounts/ledger/${accl.sys('BANK')}`, '/accounts/ledgers/new', `/accounts/ledgers/${rent}/edit`]) {
      r = await a.get(u); assert.doesNotMatch(r.text, /differ by/);
    }
    r = await a.get('/accounts/gst?from=2026-12-01&to=2026-12-31&format=csv'); assert.match(r.text, /GSTIN\/UIN of Recipient/);
    r = await a.get(`/accounts/ledger/${accl.sys('BANK')}?format=csv`); assert.match(r.text, /Opening balance/);
    ok('all accounting pages render; balance sheet balances; GSTR-1 CSV exports');
    r = await o.get('/accounts', { allowError: true }); assert.equal(r.status, 403); ok('operations user blocked from books of account');

    console.log('GST & TDS');
    const tax = require('../src/lib/tax');
    db.prepare(`UPDATE company SET gstin = '07AAKCS1234M1Z2'`).run();
    db.prepare(`UPDATE branches SET gstin = '27AAKCS1234M1Z0' WHERE code = 'MUM'`).run();
    const DEL_GSTIN = '07AAKCS1234M1Z2';
    assert.equal(tax.registrations().length, 2); ok('two GST registrations: Delhi (company) and Maharashtra (Mumbai branch)');
    let g1 = tax.gstr1(DEL_GSTIN, '2026-12');
    const inv = g1.b2bReg.find((x) => x.gstin === '07AAACA1234A1Z5');
    assert.ok(inv); assert.equal(inv.taxable, 4100); assert.equal(inv.cgst, 246); assert.equal(inv.igst, 0); ok('GSTR-1 B2B: bill to Delhi customer, ₹4,100 with CGST 246 + SGST 246');
    // A professional with PAN, an ITC bill and a reverse-charge bill with TDS
    await a.get('/masters/vendors/new');
    await a.post('/masters/vendors/new', { name: 'sharma & associates', type: 'OTHER', pan: 'ABCPS9999Q', deductee_type: 'INDIVIDUAL', transporter_decl: '0' });
    const prof = db.prepare(`SELECT * FROM vendors WHERE name = 'SHARMA & ASSOCIATES'`).get();
    await a.get('/expenses/new');
    const head = (n) => db.prepare('SELECT id FROM accounts WHERE name = ?').get(n).id;
    r = await a.post('/expenses/new', { exp_date: h_today(), account_id: head('Printing & Stationery'), pay_account_id: accl.sys('BANK'), amount: '1000', gst_mode: 'ITC', gst_type: 'INTRA', gst_amount: '180' }, { allowError: true });
    assert.match(r.text, /GSTIN to claim input tax credit/); ok('input credit needs supplier GSTIN');
    await a.post('/expenses/new', { exp_date: h_today(), account_id: head('Printing & Stationery'), pay_account_id: accl.sys('BANK'), amount: '1000', gst_mode: 'ITC', gst_type: 'INTRA', gst_amount: '180', supplier_gstin: '07AABCP1234Q1Z5', bill_no: 'PH/101' });
    r = await a.get(`/expenses/suggest-tds?section=J_PROF&vendor_id=${prof.id}&amount=10000&date=${h_today()}`); assert.match(r.text, /BELOW_THRESHOLD/); ok('TDS suggestion: ₹10,000 professional fee is below the ₹50,000 yearly limit');
    await a.post('/expenses/new', { exp_date: h_today(), account_id: head('Professional Fees'), pay_account_id: accl.sys('BANK'), amount: '10000', bill_no: 'TST/1', vendor_id: prof.id, tds_section: 'J_PROF', tds_amount: '1000', gst_mode: 'RCM', gst_type: 'INTRA', gst_rate: '18' });
    const newExp = db.prepare(`SELECT id FROM expenses WHERE status = 'PENDING' ORDER BY id`).all();
    await a.get('/expenses');
    for (const e of newExp) await a.post(`/expenses/${e.id}/approve`, {});
    assert.equal(bal(accl.sys('INPUT_CGST')), 990); assert.equal(bal(accl.sys('RCM_CGST')), -900); assert.equal(bal(accl.sys('TDS_J')), -1000);
    ok('expenses posted: input CGST 90 + 900 (RCM), RCM payable 900, TDS on professional fee 1000');
    let g3 = tax.gstr3b(DEL_GSTIN, '2026-12');
    assert.equal(g3.d.taxable, 10000); assert.equal(g3.d.cgst, 900); assert.equal(g3.itcOther.cgst, 90);
    assert.equal(g3.liab.CGST, 246); assert.equal(g3.so.cash.CGST, 0); assert.equal(g3.rcmCash.CGST, 900); assert.equal(g3.cashTotal, 1800); assert.equal(g3.so.carry.CGST, 744);
    ok('GSTR-3B: 3.1(d) RCM ₹10,000; CGST 246 set off from credit; ₹1,800 RCM cash; ₹744 CGST credit carried forward');
    await a.get(`/gst/gstr3b?gstin=${DEL_GSTIN}&period=2026-12`);
    await a.post('/gst/gstr3b/pay', { gstin: DEL_GSTIN, period: '2026-12', paid_on: h_today(), bank_account_id: accl.sys('BANK'), cin: 'HDFC26120600001' });
    assert.equal(bal(accl.sys('CGST_OUT')), 0); assert.equal(bal(accl.sys('RCM_CGST')), 0); assert.equal(bal(accl.sys('INPUT_CGST')), 744);
    ok('set-off journal and GST cash payment posted; output and RCM ledgers cleared');
    await a.post('/gst/gstr3b/undo', { gstin: DEL_GSTIN, period: '2026-12' }); assert.equal(bal(accl.sys('CGST_OUT')), -246);
    await a.post('/gst/gstr3b/pay', { gstin: DEL_GSTIN, period: '2026-12', paid_on: h_today(), bank_account_id: accl.sys('BANK'), cin: 'HDFC26120600002' }); assert.equal(bal(accl.sys('CGST_OUT')), 0);
    ok('undo and re-post work');
    await a.post('/gst/filed', { gstin: DEL_GSTIN, period: '2026-12', form: '1', arn: 'AA0712260000001', filed_on: h_today() });
    // GSTR-2B: the portal Excel layout is read correctly
    const g2b = require('../src/lib/gstr2b');
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('B2B');
    ws.addRow(['Goods and Services Tax - GSTR-2B']); ws.addRow(['GSTIN', DEL_GSTIN]); ws.addRow([]);
    ws.addRow(['GSTIN of supplier', 'Trade/Legal name', 'Invoice Details', '', '', '', 'Place of supply', 'Supply Attract Reverse Charge', 'Taxable Value (₹)', 'Tax Amount', '', '', '', 'GSTR-1/IFF/GSTR-5 Period', 'GSTR-1/IFF/GSTR-5 Filing Date', 'ITC Availability', 'Reason']);
    ws.addRow(['', '', 'Invoice number', 'Invoice type', 'Invoice Date', 'Invoice Value(₹)', '', '', '', 'Integrated Tax(₹)', 'Central Tax(₹)', 'State/UT Tax(₹)', 'Cess(₹)']);
    ws.addRow(['07AABCP1234Q1Z5', 'PAPER HOUSE', 'PH-101', 'Regular', '06-12-2026', 1180, 'Delhi', 'No', 1000, 0, 90, 90, 0, 'Dec-26', '10-12-2026', 'Yes', '']);
    const px = await g2b.parse(Buffer.from(await wb.xlsx.writeBuffer()), '2b.xlsx');
    assert.equal(px.gstin, DEL_GSTIN); assert.equal(px.lines.length, 1); assert.equal(px.lines[0].cgst, 90); assert.equal(px.lines[0].inv_date, '2026-12-06'); assert.equal(px.lines[0].taxable, 1000);
    ok('GSTR-2B portal Excel layout parsed (two-row header, GSTIN, dates, amounts)');
    const csv2b = 'GSTIN of supplier,Trade/Legal name,Invoice number,Invoice Date,Invoice Value,Taxable Value,Integrated Tax,Central Tax,State/UT Tax,ITC Availability\r\n' +
      '07AABCP1234Q1Z5,PAPER HOUSE,PH-101,06-12-2026,1180,1000,0,90,90,Yes\r\n07AAACT5555R1Z2,TONER WORLD,TW/778,04-12-2026,2360,2000,0,180,180,Yes\r\n27AAGCM4444L1ZX,MAHA TYRES,MT-0091,02-12-2026,2360,2000,360,0,0,Yes\r\n';
    const fd2 = new FormData(); fd2.append('gstin', DEL_GSTIN); fd2.append('period', '2026-12'); fd2.append('file', new Blob([csv2b], { type: 'text/csv' }), '2b.csv');
    await a.get(`/gst/2b?gstin=${DEL_GSTIN}&period=2026-12`);
    await a.post(`/gst/2b/upload?_csrf=${a.csrf}`, fd2);
    const regDel = tax.registrations().find((x) => x.gstin === DEL_GSTIN).branches;
    let rc = g2b.reconcile(DEL_GSTIN, '2026-12', regDel);
    assert.equal(rc.matched.length, 1); assert.equal(rc.notBooked.length, 2); ok('2B reconciliation: PH/101 matched to PH-101; 2 invoices on portal not booked');
    // Paid on the portal using credit from an invoice not yet booked (IGST credit used for CGST)
    await a.post('/gst/gstr3b/undo', { gstin: DEL_GSTIN, period: '2026-12' });
    await a.get(`/gst/gstr3b?gstin=${DEL_GSTIN}&period=2026-12`);
    r = await a.post('/gst/gstr3b/pay', { gstin: DEL_GSTIN, period: '2026-12', liab_IGST: '0', liab_CGST: '246', liab_SGST: '246', use_IGST_CGST: '300', use_SGST_SGST: '246', paid_on: h_today(), bank_account_id: accl.sys('BANK'), cin: 'X1' }, { allowError: true });
    assert.match(r.text, /more than the CGST tax payable/); ok('knock-off refuses credit used beyond tax payable');
    await a.post('/gst/gstr3b/pay', { gstin: DEL_GSTIN, period: '2026-12', liab_IGST: '0', liab_CGST: '246', liab_SGST: '246', use_IGST_CGST: '246', use_CGST_CGST: '0', use_SGST_SGST: '246', paid_on: h_today(), bank_account_id: accl.sys('BANK'), cin: 'HDFC26120600003' });
    assert.equal(bal(accl.sys('CGST_OUT')), 0); assert.equal(bal(accl.sys('INPUT_IGST')), -246); assert.equal(bal(accl.sys('RCM_CGST')), 0);
    r = await a.get(`/gst/gstr3b?gstin=${DEL_GSTIN}&period=2026-12`); assert.match(r.text, /Credit used on the portal is more than the credit booked/);
    ok('portal figures knocked off; ERP flags IGST credit used on portal but not booked (₹246)');
    const mt = db.prepare(`SELECT id FROM gstr2b_lines WHERE inv_no = 'MT-0091'`).get().id;
    r = await a.get(`/gst/2b/${mt}/book`); assert.match(r.location, /from2b=/);
    const mtv = db.prepare(`SELECT * FROM vendors WHERE gstin = '27AAGCM4444L1ZX'`).get(); assert.ok(mtv); assert.equal(mtv.pan, 'AAGCM4444L'); assert.equal(mtv.deductee_type, 'COMPANY');
    r = await a.get(r.location); assert.match(r.text, /MT-0091/); assert.match(r.text, /value="2000"/);
    await a.post('/expenses/new', { exp_date: '2026-12-02', account_id: head('Repairs & Maintenance'), pay_account_id: '-1', vendor_id: mtv.id, amount: '2000', gst_mode: 'ITC', gst_type: 'INTER', gst_amount: '360', supplier_gstin: '27AAGCM4444L1ZX', bill_no: 'MT-0091' });
    const mte = db.prepare(`SELECT id FROM expenses WHERE bill_no = 'MT-0091'`).get().id;
    await a.get('/expenses'); await a.post(`/expenses/${mte}/approve`, {});
    assert.equal(bal(accl.sys('INPUT_IGST')), 114); assert.equal(bal(accl.vendorAccount(mtv.id)), -2360);
    r = await a.get(`/gst/gstr3b?gstin=${DEL_GSTIN}&period=2026-12`); assert.match(r.text, /Books agree with the portal/);
    ok('bill booked from 2B (vendor created, credit to party): IGST credit back to ₹114, books agree with portal');
    const tw = db.prepare(`SELECT id FROM gstr2b_lines WHERE inv_no = 'TW/778'`).get().id;
    await a.get(`/gst/2b?gstin=${DEL_GSTIN}&period=2026-12`);
    await a.post(`/gst/2b/${tw}/action`, { action: 'DEFER', note: 'Bill not received' });
    rc = g2b.reconcile(DEL_GSTIN, '2026-12', regDel);
    assert.equal(rc.matched.length, 2); assert.equal(rc.deferred.length, 1); assert.equal(rc.notBooked.length, 0);
    const fd3 = new FormData(); fd3.append('gstin', DEL_GSTIN); fd3.append('period', '2026-12'); fd3.append('file', new Blob([csv2b], { type: 'text/csv' }), '2b.csv');
    await a.post(`/gst/2b/upload?_csrf=${a.csrf}`, fd3);
    assert.equal(g2b.reconcile(DEL_GSTIN, '2026-12', regDel).deferred.length, 1);
    ok('invoice kept aside; decision survives re-upload of 2B');
    const fd4 = new FormData(); fd4.append('gstin', DEL_GSTIN); fd4.append('period', '2026-11'); fd4.append('file', new Blob([Buffer.from(await wb.xlsx.writeBuffer())]), '2b.xlsx');
    r = await a.post(`/gst/2b/upload?_csrf=${a.csrf}`, fd4, { allowError: true }); assert.equal(r.status, 302);
    r = await a.get(`/gst/2b?gstin=${DEL_GSTIN}&period=2026-12`); assert.match(r.text, /TONER WORLD/);
    // TDS
    const ent = db.prepare(`SELECT * FROM tds_entries WHERE cancelled = 0 ORDER BY id`).all();
    assert.ok(ent.some((e) => e.section_code === 'C_IND' && e.tds_amount === 210 && e.base_amount === 21000)); assert.ok(ent.some((e) => e.section_code === 'J_PROF' && e.tds_amount === 1000 && e.pan === 'ABCPS9999Q'));
    ok('TDS register: lorry hire 1% on ₹21,000 = 210; professional fee ₹1,000 with PAN');
    await a.get('/tds/challans');
    r = await a.post('/tds/challans', { period: '2026-12', section_code: 'C_IND', challan_date: h_today(), bsr_code: '123', challan_serial: '1', bank_account_id: accl.sys('BANK') }, { allowError: true });
    assert.match(r.text, /BSR code must be 7 digits/); ok('BSR code validated');
    await a.post('/tds/challans', { period: '2026-12', section_code: 'C_IND', challan_date: h_today(), bsr_code: '0510308', challan_serial: '00421', bank_account_id: accl.sys('BANK') });
    assert.equal(bal(accl.sys('TDS_194C')), 0); assert.ok(db.prepare(`SELECT challan_id FROM tds_entries WHERE section_code = 'C_IND'`).get().challan_id);
    ok('TDS challan recorded: contractor TDS ledger cleared, deductions linked to challan');
    r = await a.get('/tds/heads?from=2026-12-01&to=2026-12-31'); assert.match(r.text, /Fees for professional services/); assert.match(r.text, /1027/);
    r = await a.get('/tds/quarterly?fy=2627&q=3&format=csv'); assert.match(r.text, /ABCPS9999Q/); assert.match(r.text, /0510308/);
    ok('head-wise report and Form 140 deductee CSV (with challan details)');
    for (const u of ['/tds', '/tds/register', '/tds/register?format=csv', '/tds/heads?format=csv', '/tds/quarterly', '/tds/challans', '/tds/sections', '/tds/receivable', '/gst', `/gst/gstr1?gstin=${DEL_GSTIN}&period=2026-12`, `/gst/gstr3b?gstin=${DEL_GSTIN}&period=2026-12`,
      '/gst/state-wise?from=2026-12-01&to=2026-12-31', '/gst/state-wise?format=csv', '/gst/2b/template.csv', ...['b2b', 'b2cl', 'b2cs', 'hsn', 'docs'].map((t) => `/gst/gstr1?gstin=${DEL_GSTIN}&period=2026-12&table=${t}&format=csv`)]) await a.get(u);
    r = await a.get('/gst/state-wise?from=2026-12-01&to=2026-12-31'); assert.match(r.text, /27AAKCS1234M1Z0/);
    r = await a.get('/expenses/new'); 
    ok('all GST and TDS pages and CSV exports work');
    assert.equal(tb(), 0); ok('trial balance balanced after GST and TDS postings');

    console.log('Freight Payment Advice');
    await a.post('/switch-branch', { branch_id: br('DEL') });
    const mk = async (hire, adv) => {
      await a.get('/gr/new');
      const gid = idFrom((await a.post('/gr/new', { ...grBody, invoice_value: '10000', ewaybill_no: '', packages: '3', gst_paid_by: 'CONSIGNOR', gst_rate: '5' })).location);
      await a.get('/manifest/new');
      const mp = new URLSearchParams({ manifest_date: h_today(), to_branch_id: br('MUM'), vehicle_id: veh, driver_id: 1 }); mp.append('gr_ids', gid);
      const mid = idFrom((await a.post('/manifest/new', mp)).location);
      await a.get(`/lhc/new?manifest_id=${mid}`);
      const lid = idFrom((await a.post('/lhc/new', { manifest_id: mid, lhc_date: h_today(), vendor_id: 1, vehicle_id: veh, driver_id: 1, from_branch_id: br('DEL'), to_branch_id: br('MUM'), hire_amount: String(hire), tds_rate: '1', advance_amount: String(adv) })).location);
      if (adv) { await a.get(`/lhc/${lid}`); await a.post(`/lhc/${lid}/pay`, { pay_type: 'ADVANCE', amount: String(adv), mode: 'NEFT/RTGS', ref_no: 'ADV' + lid }); }
      return { mid, lid };
    };
    const A = await mk(30000, 0); const B = await mk(20000, 10000); const C = await mk(15000, 0);
    await a.get('/lhc/new');
    const notForPayment = idFrom((await a.post('/lhc/new', {
      lhc_date: h_today(), vendor_id: 2, vehicle_id: veh, driver_id: 1, from_branch_id: br('DEL'),
      to_branch_id: br('MUM'), hire_amount: '12000', tds_rate: '0', lhc_not_for_payment: '1',
    })).location);
    await a.post('/switch-branch', { branch_id: br('MUM') });
    for (const x of [A, B]) { await a.get(`/manifest/${x.mid}/arrive`); const ap = new URLSearchParams(); db.prepare('SELECT gr_id FROM manifest_items WHERE manifest_id = ?').all(x.mid).forEach((g) => ap.append('received', g.gr_id)); await a.post(`/manifest/${x.mid}/arrive`, ap); }
    r = await a.get('/fpa/new?vendor_id=2'); assert.doesNotMatch(r.text, new RegExp(db.prepare('SELECT lhc_no FROM lhcs WHERE id = ?').get(notForPayment).lhc_no));
    r = await a.get('/lhc/payments'); assert.doesNotMatch(r.text, new RegExp(db.prepare('SELECT lhc_no FROM lhcs WHERE id = ?').get(notForPayment).lhc_no));
    r = await a.post(`/lhc/${notForPayment}/pay`, { pay_type: 'ADVANCE', amount: '100', mode: 'CASH' }, { allowError: true });
    assert.match(r.text, /marked LHC Not For Payment/); ok('LHC Not For Payment is excluded from FPA and payment queues and direct payment is refused');
    await o2.get('/fpa/new?vendor_id=1');
    r = await o2.get('/fpa/new?vendor_id=1'); assert.match(r.text, new RegExp(db.prepare('SELECT lhc_no FROM lhcs WHERE id = ?').get(A.lid).lhc_no)); assert.doesNotMatch(r.text, new RegExp(db.prepare('SELECT lhc_no FROM lhcs WHERE id = ?').get(C.lid).lhc_no));
    ok('FPA lists only challans whose vehicle has arrived');
    const fpaBody = () => { const p = new URLSearchParams({ vendor_id: '1', fpa_date: h_today(), ['ded_' + A.lid]: '1000', ['why_' + A.lid]: 'Shortage 2 cartons' }); p.append('lhc_ids', A.lid); p.append('lhc_ids', B.lid); return p; };
    r = await o2.post('/fpa/new', new URLSearchParams({ vendor_id: '1', lhc_ids: String(A.lid), ['ded_' + A.lid]: '500' }), { allowError: true }); assert.match(r.text, /give the reason/);
    let fid = idFrom((await o2.post('/fpa/new', fpaBody())).location);
    let f = db.prepare('SELECT * FROM fpas WHERE id = ?').get(fid);
    assert.equal(f.net_amount, 38510); assert.equal(f.deduction, 1000); ok('FPA prepared: 28,710 (29,700 less ₹1,000 deduction net of TDS) + 9,800 balance = 38,510');
    await a.get(`/lhc/${A.lid}`);
    r = await a.post(`/lhc/${A.lid}/pay`, { pay_type: 'BALANCE', amount: '100', mode: 'UPI', ref_no: 'x' }, { allowError: true }); assert.match(r.text, /freight payment advice/); ok('challan in an FPA cannot be paid separately');
    r = await o2.post(`/fpa/${fid}/approve`, {}, { allowError: true }); assert.equal(r.status, 403); ok('operations user cannot approve FPA');
    await a.get(`/fpa/${fid}`); await a.post(`/fpa/${fid}/approve`, {});
    let lA = db.prepare('SELECT * FROM lhcs WHERE id = ?').get(A.lid);
    assert.equal(lA.deductions, 1000); assert.equal(lA.tds_amount, 290); assert.equal(lA.net_payable, 28710);
    assert.equal(db.prepare(`SELECT tds_amount FROM tds_entries WHERE source = 'LHC' AND source_id = ?`).get(A.lid).tds_amount, 290); ok('approval applies deduction to the challan; TDS re-worked to ₹290');
    await a.post(`/fpa/${fid}/cancel`, { reason: 'test' });
    lA = db.prepare('SELECT * FROM lhcs WHERE id = ?').get(A.lid); assert.equal(lA.net_payable, 29700); assert.equal(lA.deductions, 0); ok('cancelling an approved FPA reverses its deductions');
    await o2.get('/fpa/new?vendor_id=1');
    fid = idFrom((await o2.post('/fpa/new', fpaBody())).location);
    await a.get(`/fpa/${fid}`); await a.post(`/fpa/${fid}/approve`, {});
    r = await a.get(`/fpa/${fid}/bank.csv`); assert.match(r.text, /30012345678/); assert.match(r.text, /38510\.00/);
    const bankBefore = bal(accl.sys('BANK'));
    r = await a.post(`/fpa/${fid}/pay`, { paid_on: h_today(), bank_account_id: accl.sys('BANK'), mode: 'NEFT/RTGS' }, { allowError: true }); assert.match(r.text, /UTR/);
    await a.post(`/fpa/${fid}/pay`, { paid_on: h_today(), bank_account_id: accl.sys('BANK'), mode: 'NEFT/RTGS', utr: 'UTR77001' });
    f = db.prepare('SELECT * FROM fpas WHERE id = ?').get(fid);
    assert.equal(f.status, 'PAID'); assert.equal(db.prepare('SELECT status FROM lhcs WHERE id = ?').get(A.lid).status, 'PAID'); assert.equal(db.prepare('SELECT status FROM lhcs WHERE id = ?').get(B.lid).status, 'PAID');
    assert.equal(Math.round((bankBefore - bal(accl.sys('BANK'))) * 100) / 100, 38510);
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM vouchers WHERE source = 'FPA' AND source_id = ?`).get(fid).n, 1);
    assert.equal(bal(accl.vendorAccount(1)), -db.prepare('SELECT net_payable FROM lhcs WHERE id = ?').get(C.lid).net_payable);
    ok('FPA paid: one bank voucher ₹38,510, both challans PAID, lorry owner ledger shows only the unpaid challan');
    for (const u of ['/fpa', `/fpa/${fid}`, `/fpa/${fid}/print`, `/lhc/${A.lid}`]) await a.get(u);
    assert.equal(tb(), 0); ok('trial balance balanced after FPA');

    console.log('Tariff / contract master');
    await a.post('/switch-branch', { branch_id: br('DEL') });
    const c2 = db.prepare(`SELECT id FROM customers WHERE code = 'C0002'`).get().id;
    await a.get('/tariff/new');
    r = await a.post('/tariff/new', { customer_id: c2, name: 'Annual 26-27', valid_from: '2026-04-01', valid_to: '2027-03-31', active: '1',
      from_0: br('DEL'), to_0: br('MUM'), basis_0: 'KG', rate_0: '10', min_0: '2000', dk_0: '150', td_0: '4', rate_1: '9', basis_1: 'KG' });
    const ctId = idFrom(r.location);
    r = await a.get(`/tariff/quote?customer_id=${c2}&from=${br('DEL')}&to=${br('MUM')}`); let q = JSON.parse(r.text);
    assert.equal(q.source, 'CONTRACT'); assert.equal(q.rate, 10); assert.equal(q.min_freight, 2000);
    q = JSON.parse((await a.get(`/tariff/quote?customer_id=${c2}&from=${br('DEL')}&to=${br('AMD')}`)).text); assert.equal(q.rate, 9);
    ok('contract rate picked for the exact route, any-route line used elsewhere');
    await a.get('/tariff'); await a.get('/tariff/' + ctId); await a.get('/reports/below-tariff', { allowError: false }).catch(() => {});

    console.log('Credit limit control');
    await a.get('/credit');
    await a.post('/credit/' + c2, { credit_limit: '1000', credit_days: '45' });
    const tbb2 = { ...grBody, customer_id: c2, invoice_value: '10000', ewaybill_no: '', packages: '5', actual_weight: '250', charged_weight: '250', rate: '10', freight: '2500', docket_charges: '150', gst_rate: '18', gst_paid_by: 'TRANSPORTER' };
    await o2.post('/switch-branch', { branch_id: br('DEL') });
    await o2.get('/gr/new');
    r = await o2.post('/gr/new', tbb2, { allowError: true }); assert.equal(r.status, 400); assert.match(r.text, /Booking blocked/); ok('booking over the credit limit blocked for a user without override right');
    await a.get('/gr/new');
    r = await a.post('/gr/new', tbb2, { allowError: true }); assert.match(r.text, /override reason/); ok('override needs a reason');
    r = await a.post('/gr/new', { ...tbb2, override_reason: 'MD approved on call' });
    const grC = idFrom(r.location);
    assert.ok(db.prepare(`SELECT 1 FROM gr_events WHERE gr_id = ? AND event = 'CREDIT_OVERRIDE'`).get(grC)); ok('override with reason books the GR and logs it in credit control');
    let gC = db.prepare('SELECT * FROM grs WHERE id = ?').get(grC); assert.equal(gC.contract_id, ctId); assert.equal(gC.gst_amount, 477); ok('GR records the contract; 18% forward GST ₹477 on ₹2,650');
    await a.post('/credit/' + c2, { credit_limit: '800000', credit_days: '45', credit_hold: '1', hold_reason: 'Cheque bounced' });
    r = await a.get(`/credit/status?customer_id=${c2}`); assert.equal(JSON.parse(r.text).hold, 1);
    await a.post('/credit/' + c2, { credit_limit: '800000', credit_days: '45' }); ok('customer hold and release');

    console.log('Menu-wise user rights');
    await a.get('/users/roles'); await a.get('/users/roles/OPERATIONS');
    const rightsLib = require('../src/lib/rights');
    const opsPerms = rightsLib.getRole('OPERATIONS').perms;
    const without = new URLSearchParams({ label: 'Operations' }); opsPerms.filter((p) => p !== 'gr_edit').forEach((p) => without.set('p_' + p, '1'));
    await a.post('/users/roles/OPERATIONS', without);
    r = await o2.get(`/gr/${grC}/edit`, { allowError: true }); assert.equal(r.status, 403); ok('right removed from a role takes effect at once (GR edit refused)');
    const withp = new URLSearchParams({ label: 'Operations' }); opsPerms.forEach((p) => withp.set('p_' + p, '1'));
    await a.post('/users/roles/OPERATIONS', withp);
    r = await o2.get(`/gr/${grC}/edit`); assert.equal(r.status, 200); ok('right given back');
    r = await a.post('/users/roles/ADMIN', { label: 'x' }, { allowError: true }); assert.equal(r.status, 400); ok('Administrator role cannot be cut down');
    r = await o2.get('/notes', { allowError: true }); assert.equal(r.status, 403); ok('operations role has no access to credit notes');

    console.log('Credit / debit notes');
    await a.get(`/billing/new?customer_id=${c2}`);
    const billC = idFrom((await a.post('/billing/new', { customer_id: c2, gr_ids: grC, bill_date: h_today() })).location);
    let bC = db.prepare('SELECT * FROM bills WHERE id = ?').get(billC);
    assert.ok(bC.bill_no.length <= 16 && /^IN/.test(bC.bill_no)); ok(`bill ${bC.bill_no} — within the 16-character GST limit`);
    await a.get(`/notes/new?type=CN&bill_id=${billC}`);
    r = await a.post('/notes/new', { note_type: 'CN', customer_id: c2, bill_id: billC, note_date: h_today(), reason_code: 'RATE_DIFF', reason: 'Agreed rate 9/kg', taxable: '99999' }, { allowError: true });
    assert.match(r.text, /more than the bill/); ok('credit note cannot exceed the bill balance');
    const cnId = idFrom((await a.post('/notes/new', { note_type: 'CN', customer_id: c2, bill_id: billC, note_date: h_today(), reason_code: 'RATE_DIFF', reason: 'Agreed rate 9/kg', taxable: '250' })).location);
    let cn = db.prepare('SELECT * FROM credit_notes WHERE id = ?').get(cnId);
    assert.equal(cn.gst_amount, 45); assert.equal(cn.total, 295); assert.match(cn.note_no, /^CN/); ok(`credit note ${cn.note_no}: ₹250 + 18% GST ₹45 = ₹295, pending approval`);
    const custBefore = bal(ledgerOf('CUSTOMER', c2));
    await a.get(`/notes/${cnId}`); await a.post(`/notes/${cnId}/approve`, {});
    bC = db.prepare('SELECT * FROM bills WHERE id = ?').get(billC);
    assert.equal(bC.credited, 295); assert.equal(Math.round((custBefore - bal(ledgerOf('CUSTOMER', c2))) * 100) / 100, 295);
    ok('approved: bill balance and customer ledger reduced by ₹295');
    const dnId = idFrom((await a.post('/notes/new', { note_type: 'DN', customer_id: c2, bill_id: billC, note_date: h_today(), reason_code: 'DETENTION', reason: '2 days detention', taxable: '1000', gst_rate: '18', gst_paid_by: 'TRANSPORTER' })).location);
    await a.get(`/notes/${dnId}`); await a.post(`/notes/${dnId}/approve`, {});
    const dn = db.prepare('SELECT * FROM credit_notes WHERE id = ?').get(dnId);
    const dnBill = db.prepare('SELECT * FROM bills WHERE id = ?').get(dn.dn_bill_id);
    assert.equal(dnBill.bill_type, 'DEBIT_NOTE'); assert.equal(dnBill.total, 1180); ok(`debit note ${dn.note_no} creates a receivable of ₹1,180`);
    const taxl = require('../src/lib/tax');
    const reg = taxl.regOfBranch(bC.branch_id);
    const g1n = taxl.gstr1(reg.gstin, h_today().slice(0, 7));
    const cd = g1n.cdnr.filter((x) => x.gstin === '27AABCB2345B1Z2');
    assert.equal(cd.length, 2); assert.equal(cd.find((x) => x.note === 'C').taxable, -250); assert.equal(cd.find((x) => x.note === 'D').taxable, 1000);
    assert.ok(!g1n.b2b.some((x) => x.doc_no === dnBill.bill_no)); ok('GSTR-1 Table 9B shows both notes (credit note as minus), not in B2B');
    for (const u of ['/notes', `/notes/${cnId}/print`, `/billing/${billC}`, `/billing/${dn.dn_bill_id}/print`, `/gst/gstr1?gstin=${encodeURIComponent(reg.gstin)}&period=${h_today().slice(0, 7)}`]) await a.get(u);
    r = await a.get(`/gst/gstr1?gstin=${encodeURIComponent(reg.gstin)}&period=${h_today().slice(0, 7)}&table=cdnr&format=csv`); assert.match(r.text, /Note Number/);
    assert.equal(tb(), 0); ok('notes pages, GSTR-1 CDNR CSV, trial balance balanced');

    console.log('E-invoice');
    r = await a.get(`/einvoice?from=${h_today().slice(0, 8)}01&to=${h_today()}`); assert.match(r.text, /PIN code missing/); ok('e-invoice list flags missing PIN codes');
    db.prepare(`UPDATE customers SET pin = '400001', address = 'Fort, Mumbai' WHERE id = ?`).run(c2);
    db.prepare(`UPDATE branches SET pin = '110001', address = 'Transport Nagar' WHERE id = ?`).run(bC.branch_id);
    db.prepare(`UPDATE company SET pin = '110001' WHERE id = 1`).run();
    const ej = new URLSearchParams({ from: h_today().slice(0, 8) + '01', to: h_today() }); ej.append('doc', 'BILL:' + billC); ej.append('doc', 'NOTE:' + cnId);
    r = await a.post('/einvoice/json', ej);
    const js = JSON.parse(r.text); const jInv = js.find((x) => x.DocDtls.Typ === 'INV'); const jCrn = js.find((x) => x.DocDtls.Typ === 'CRN');
    assert.equal(js.length, 2); assert.equal(jInv.DocDtls.No, bC.bill_no); assert.equal(jInv.ValDtls.CgstVal + jInv.ValDtls.SgstVal + jInv.ValDtls.IgstVal, 477); assert.equal(jInv.ValDtls.TotInvVal, 3127);
    assert.equal(jInv.SellerDtls.Stcd, '27'); assert.equal(jCrn.RefDtls.PrecDocDtls[0].InvNo, bC.bill_no); assert.equal(jCrn.ValDtls.AssVal, 250);
    ok('IRP JSON (schema 1.1): invoice ₹3,127 (GST ₹477, Maharashtra GSTIN), credit note referring to the bill');
    const irn = 'a'.repeat(64);
    await a.get('/einvoice'); await a.post('/einvoice/irn', { doc_no: bC.bill_no, irn, ack_no: '112410000001', ack_date: '2026-12-07 10:00:00' });
    const fdi = new FormData(); fdi.append('file', new Blob([`Doc No,IRN,Ack No,Ack Date\n${dn.note_no.replace('DN', 'DN')},${'b'.repeat(64)},112410000002,2026-12-07\n`]), 'irn.csv');
    await a.post(`/einvoice/import?_csrf=${a.csrf}`, fdi);
    assert.equal(db.prepare('SELECT irn FROM bills WHERE id = ?').get(dn.dn_bill_id).irn, 'b'.repeat(64)); ok('IRN saved by hand and imported from the portal file');
    r = await a.get(`/billing/${billC}/print`); assert.match(r.text, /IRN: a{64}/); assert.match(r.text, /data:image\/png;base64/); ok('bill prints IRN and QR code');
    r = await a.post(`/billing/${billC}/cancel`, {}, { allowError: true }); assert.match(r.text, /has an IRN/); ok('bill with IRN cannot be cancelled');

    console.log('Import from old software');
    await a.get('/import');
    r = await a.get('/import/template/customers.csv'); assert.match(r.text, /Customer code,Name,GSTIN/);
    r = await a.get('/import/template/grs.xlsx'); ok('import templates download (CSV and Excel)');
    const up = async (kind, csv, name = kind + '.csv') => { const f = new FormData(); f.append('file', new Blob([csv]), name); const x = await a.post(`/import/${kind}?_csrf=${a.csrf}`, f, { allowError: true }); return x; };
    r = await up('customers', 'Customer code,Name,GSTIN,State,PIN,Credit days,Credit limit,Billing branch code\nZEN,Zenith Pharma,27AAACZ1111A1Z5,Maharashtra,400072,30,300000,MUM\nBAD,,12345,Mars,99,x,,ZZZ\n');
    const ibId = idFrom(r.location); r = await a.get(r.location);
    let bt = db.prepare('SELECT * FROM import_batches WHERE id = ?').get(ibId); assert.equal(bt.ok, 1); assert.equal(bt.bad, 1);
    assert.match(r.text, /Name is required/); assert.match(r.text, /not a valid GSTIN/); assert.match(r.text, /not found/); ok('preview shows row errors (missing name, bad GSTIN, unknown branch)');
    r = await a.post(`/import/batch/${ibId}/commit`, {}, { allowError: true }); assert.match(r.text, /only the good rows/);
    await a.post(`/import/batch/${ibId}/commit`, { skip_bad: '1' });
    const zen = db.prepare(`SELECT * FROM customers WHERE code = 'ZEN'`).get(); assert.equal(zen.credit_limit, 300000); assert.ok(ledgerOf('CUSTOMER', zen.id)); ok('good rows imported, customer ledger created');
    r = await up('customers', 'Customer code,Name,Credit limit\nZEN,Zenith Pharma Ltd,350000\n'); await a.get(r.location); await a.post(`/import/batch/${idFrom(r.location)}/commit`, {});
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM customers WHERE code = 'ZEN'`).get().n, 1); assert.equal(db.prepare(`SELECT credit_limit FROM customers WHERE code = 'ZEN'`).get().credit_limit, 350000); ok('same code again updates, no duplicate');
    const tbBefore = tb();
    r = await up('bills', 'Bill no. (old software),Bill date,Customer code,Bill amount,Received so far,Due date\nOLD/2526/1450,15-02-2026,ZEN,118000,50000,17-03-2026\nOLD/2526/1499,2026-03-20,ZEN,20000,,\n');
    await a.get(r.location); await a.post(`/import/batch/${idFrom(r.location)}/commit`, {});
    assert.equal(bal(ledgerOf('CUSTOMER', zen.id)), 88000); ok('opening bills: customer opening ₹88,000 (bill-wise, for receipts)');
    const v2Before = bal(ledgerOf('VENDOR', 2));
    r = await up('lhcs', 'LHC no.,LHC date,Vendor code,From branch code,To branch code,Total hire,Advance paid,Balance due\nLH/OLD/8812,01-12-2026,V0002,DEL,MUM,45000,30000,15000\n');
    await a.get(r.location); await a.post(`/import/batch/${idFrom(r.location)}/commit`, {});
    const oldL = db.prepare(`SELECT * FROM lhcs WHERE lhc_no = 'LH/OLD/8812'`).get();
    assert.equal(oldL.net_payable - oldL.advance_paid, 15000); assert.equal(Math.round((bal(ledgerOf('VENDOR', 2)) - v2Before) * 100) / 100, -15000);
    assert.ok(!db.prepare(`SELECT 1 FROM vouchers WHERE source = 'LHC' AND source_id = ?`).get(oldL.id)); assert.ok(!db.prepare(`SELECT 1 FROM tds_entries WHERE source = 'LHC' AND source_id = ?`).get(oldL.id));
    ok('pending LHC imported: ₹15,000 balance, no fresh voucher or TDS');
    r = await up('grs', 'GR no.,GR date,Booking branch code,Destination branch code,Lying at branch code,Payment (TBB/PAID/TOPAY),Billing party code (TBB),Consignor,Consignee,Packages,Freight,GST rate %,Billed in old software — bill no.\n45120,05-12-2026,DEL,MUM,DEL,TBB,ZEN,Zenith,Zenith Depot,20,6000,5,\n45121,05-12-2026,DEL,MUM,MUM,TOPAY,,Abc,Xyz,4,1200,5,\n45122,04-12-2026,DEL,MUM,DEL,TBB,ZEN,Zenith,Zenith Depot,2,800,5,OLD/2526/1499\n');
    await a.get(r.location); await a.post(`/import/batch/${idFrom(r.location)}/commit`, {});
    r = await a.get(`/billing/new?customer_id=${zen.id}`); assert.match(r.text, />45120</); assert.doesNotMatch(r.text, />45122</);
    assert.equal(db.prepare(`SELECT status FROM grs WHERE gr_no = '45121'`).get().status, 'ARRIVED'); ok('GR stock: unbilled TBB GR ready to bill, billed one linked to old bill, to-pay GR arrived at MUM');
    r = await up('tariffs', 'Contract no.,Customer code,Valid from,Valid to,From branch code,To branch code,Basis (KG/PKG/FTL),Rate,Minimum freight\nZEN-2627,ZEN,01-04-2026,31-03-2027,DEL,MUM,KG,12,800\nZEN-2627,ZEN,01-04-2026,31-03-2027,,,PKG,150,\n');
    await a.get(r.location); await a.post(`/import/batch/${idFrom(r.location)}/commit`, {});
    q = require('../src/lib/tariff').quote(zen.id, br('DEL'), br('MUM'), h_today()); assert.equal(q.rate, 12); assert.equal(db.prepare(`SELECT COUNT(*) n FROM tariff_rates t JOIN contracts k ON k.id = t.contract_id WHERE k.contract_no = 'ZEN-2627'`).get().n, 2);
    ok('tariff import builds one contract with two lines');
    r = await up('openings', 'Ledger name or code,Opening debit,Opening credit\nNo Such Ledger,100,\n'); r = await a.get(r.location); assert.match(r.text, /not found/); ok('opening balance for an unknown ledger rejected');
    assert.equal(Math.round((tb() - tbBefore) * 100) / 100, 73000); ok('trial balance moves only by imported openings (88,000 Dr − 15,000 Cr)');
    r = await o2.get('/import', { allowError: true }); assert.equal(r.status, 403); ok('import needs the Import right');
    console.log('Import full history');
    const c3 = db.prepare(`SELECT * FROM customers WHERE code = 'C0003'`).get();
    const cashDel = db.prepare(`SELECT name FROM accounts WHERE kind = 'CASH' AND branch_id = ?`).get(br('DEL')).name;
    const tb0 = tb(); const custL = ledgerOf('CUSTOMER', c3.id); const c3Before = bal(custL);
    const commitFile = async (kind, csv, extra = {}) => { const x = await up(kind, csv); assert.equal(x.status, 302, x.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300)); const id = idFrom(x.location); const pv = await a.get(x.location); await a.post(`/import/batch/${id}/commit`, extra, { allowError: true }); return { id, pv: pv.text, b: db.prepare('SELECT * FROM import_batches WHERE id = ?').get(id) }; };
    let res = await commitFile('gr_history', 'GR no.,GR date,Booking branch code,Destination branch code,Payment (TBB/PAID/TOPAY),Billing party code (TBB),Consignor,Consignee,Packages,Freight,GST rate %,GST paid by,Status,Delivered on,POD received (Y/N)\n' +
      `H1001,03-11-2026,AMD,DEL,TBB,C0003,Gujarat Textiles,Delhi Cloth,10,5000,5,CONSIGNOR,DELIVERED,06-11-2026,Y\nH1002,04-11-2026,DEL,MUM,PAID,,Walk-in,Mumbai Buyer,2,1000,5,CONSIGNOR,DELIVERED,08-11-2026,N\nH1003,05-11-2026,DEL,MUM,TOPAY,,Abc,Xyz,3,1500,5,CONSIGNOR,DELIVERED,09-11-2026,Y\nH1004,05-11-2026,AMD,DEL,TBB,C0003,Gujarat Textiles,Delhi Cloth,4,2000,5,CONSIGNOR,IN_TRANSIT,,\n`);
    assert.equal(res.b.status, 'DONE'); assert.equal(db.prepare(`SELECT status FROM grs WHERE gr_no = 'H1001'`).get().status, 'DELIVERED');
    assert.ok(db.prepare(`SELECT 1 FROM vouchers WHERE source = 'GR_PAID' AND ref_no = 'H1002'`).get()); assert.ok(db.prepare(`SELECT 1 FROM vouchers WHERE source = 'GR_TOPAY' AND ref_no = 'H1003' AND vdate = '2026-11-09'`).get());
    ok('GR history: delivered/POD status kept, paid and to-pay GRs posted to branch cash on the right dates');
    res = await commitFile('bill_history', 'Bill no.,Bill date,Customer code,GR numbers,Taxable value,GST rate %,GST paid by,Bill total,Due date\n' +
      'OB/2627/301,10-11-2026,C0003,H1001,,,,,\nOB/2627/302,12-11-2026,C0003,,3000,18,TRANSPORTER,3540,\nOB/2627/303,12-11-2026,C0003,H1001,,,,,\n');
    assert.equal(res.b.bad, 1); assert.match(res.pv, /already billed|on two bills/);
    await a.post(`/import/batch/${res.id}/commit`, { skip_bad: '1' });
    const hb1 = db.prepare(`SELECT * FROM bills WHERE bill_no = 'OB/2627/301'`).get(); const hb2 = db.prepare(`SELECT * FROM bills WHERE bill_no = 'OB/2627/302'`).get();
    assert.equal(hb1.total, 5000); assert.equal(db.prepare(`SELECT bill_id FROM grs WHERE gr_no = 'H1001'`).get().bill_id, hb1.id); assert.equal(hb2.gst_amount, 540);
    assert.equal(Math.round((bal(custL) - c3Before) * 100) / 100, 8540);
    const g1h = taxl.gstr1(taxl.regOfBranch(hb2.branch_id).gstin, '2026-11'); assert.ok(g1h.rows.some((x) => x.doc_no === 'OB/2627/302' && x.taxable === 3000));
    ok('bill history: GR-linked bill and bill without GRs posted (customer +₹8,540); GR-less bill in GSTR-1; GR billed twice caught');
    res = await commitFile('note_history', 'Note no.,Type (CN/DN),Note date,Customer code,Against bill no.,Reason,Taxable value,GST rate %,GST paid by\nHCN/1,CN,15-11-2026,C0003,OB/2627/302,Rate difference,500,,\nHDN/1,DN,16-11-2026,C0003,OB/2627/301,Detention 1 day,800,5,CONSIGNOR\n');
    assert.equal(res.b.status, 'DONE');
    const hcn = db.prepare(`SELECT * FROM credit_notes WHERE note_no = 'HCN/1'`).get(); assert.equal(hcn.gst_amount, 90); assert.equal(hcn.reason_code, 'RATE_DIFF');
    assert.equal(db.prepare('SELECT credited FROM bills WHERE id = ?').get(hb2.id).credited, 590); assert.equal(db.prepare(`SELECT reason_code FROM credit_notes WHERE note_no = 'HDN/1'`).get().reason_code, 'DETENTION');
    assert.equal(Math.round((bal(custL) - c3Before) * 100) / 100, 8540 - 590 + 800); ok('credit note (₹590 with GST from the bill) and debit note (₹800) imported and posted');
    res = await commitFile('receipt_history', 'MR no.,MR date,Customer code,Amount received,TDS deducted by customer,Mode,Cheque / UTR no.,Bills adjusted (BILL: amount; …)\nHMR/1,20-11-2026,C0003,4900,100,NEFT,UTRH0001,OB/2627/301: 5000\nHMR/2,21-11-2026,C0003,2950,,CHEQUE,CHQ22,\n');
    assert.equal(res.b.status, 'DONE');
    assert.equal(db.prepare('SELECT status FROM bills WHERE id = ?').get(hb1.id).status, 'PAID'); assert.equal(db.prepare('SELECT status FROM bills WHERE id = ?').get(hb2.id).status, 'PAID');
    assert.equal(Math.round((bal(custL) - c3Before) * 100) / 100, 8540 - 590 + 800 - 5000 - 2950); ok('receipts: named bill adjusted, second receipt auto-adjusted to the oldest open bill; both bills paid');
    const v2b = bal(ledgerOf('VENDOR', 2));
    res = await commitFile('lhc_history', 'LHC no.,LHC date,Vendor code,From branch code,To branch code,Lorry hire,TDS rate %,Advance paid,Advance date,Advance mode,Balance paid,Balance date,Balance mode\nHL/1,03-11-2026,V0002,AMD,DEL,20000,1,15000,03-11-2026,NEFT,4800,12-11-2026,CASH\nHL/2,05-11-2026,V0002,DEL,MUM,10000,1,15000,05-11-2026,NEFT,,,\n');
    assert.equal(res.b.bad, 1); assert.match(res.pv, /more than net payable/);
    await a.post(`/import/batch/${res.id}/commit`, { skip_bad: '1' });
    const hl = db.prepare(`SELECT * FROM lhcs WHERE lhc_no = 'HL/1'`).get();
    assert.equal(hl.tds_amount, 200); assert.equal(hl.status, 'PAID'); assert.equal(db.prepare('SELECT COUNT(*) n FROM lhc_payments WHERE lhc_id = ?').get(hl.id).n, 2);
    assert.equal(db.prepare(`SELECT tds_amount FROM tds_entries WHERE source = 'LHC' AND source_id = ?`).get(hl.id).tds_amount, 200);
    assert.equal(Math.round((bal(ledgerOf('VENDOR', 2)) - v2b) * 100) / 100, 0); ok('LHC history: TDS ₹200, advance and balance payments posted, owner settled, TDS register updated');
    res = await commitFile('vendor_bills', 'Vendor bill no.,Bill date,Branch code,Vendor code,Payee name,Expense head (ledger),Group for new ledger,Amount before GST,GST (ITC/NO_ITC/RCM/NONE),GST rate %,Supplier GSTIN,TDS head,TDS amount,Paid from (cash/bank ledger or CREDIT)\n' +
      `VB-1,10-11-2026,DEL,V0001,,Repairs & Maintenance,,10000,ITC,18,07ABCFS2468M1Z3,C_OTH,200,CREDIT\nVB-2,11-11-2026,DEL,,Tea stall,Staff Tea & Snacks,Indirect Expenses,450,NONE,,,,,"${cashDel}"\n`);
    assert.equal(res.b.status, 'DONE', res.pv.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 600));
    assert.ok(db.prepare(`SELECT 1 FROM accounts WHERE name = 'Staff Tea & Snacks'`).get()); assert.equal(db.prepare(`SELECT status FROM expenses WHERE bill_no = 'VB-1'`).get().status, 'APPROVED');
    ok('vendor bills: on credit with GST input and TDS, cash bill creating a new expense ledger');
    res = await commitFile('cashbook', 'Date,Branch code,Cash / bank ledger,Other ledger (particulars),Group for new ledger,Receipt (money in),Payment (money out),Narration,Voucher / cheque no.\n' +
      `21-11-2026,DEL,Main Bank Account,${c3.name},,2950,,Cheque from Gujarat Textiles,CHQ22\n25-11-2026,HO,Main Bank Account,Shree Ganesh Roadlines,,,11600,Paid vendor bill VB-1,NEFT77\n26-11-2026,HO,Main Bank Account,Directors Loan,Unsecured Loans,50000,,Loan from director,R1\n27-11-2026,DEL,${cashDel},Main Bank Account,,10000,,Cash withdrawn,W1\n`);
    assert.equal(res.b.bad, 1); assert.match(res.pv, /Already in the books as money receipt HMR\/2/);
    await a.post(`/import/batch/${res.id}/commit`, { skip_bad: '1' });
    assert.equal(bal(accl.vendorAccount(1)) <= 0, true); assert.ok(db.prepare(`SELECT 1 FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE a.name = 'Directors Loan' AND g.name = 'Unsecured Loans'`).get());
    assert.equal(db.prepare(`SELECT vtype FROM vouchers WHERE ref_no = 'W1'`).get().vtype, 'CONTRA');
    ok('cash/bank book: duplicate of an imported receipt caught, vendor payment, new loan ledger, contra entry');
    res = await commitFile('vouchers', 'Voucher no.,Date,Type,Branch code,Ledger,Group for new ledger,Debit,Credit,Narration\nJV-1,30-11-2026,JOURNAL,HO,Depreciation,Indirect Expenses,5000,,Depreciation Nov\nJV-1,30-11-2026,JOURNAL,HO,Furniture,Fixed Assets,,5000,\nJV-2,30-11-2026,JOURNAL,HO,Rent,,1000,,\nJV-2,30-11-2026,JOURNAL,HO,Suspense Account,,,900,\n');
    assert.equal(res.b.bad, 2); assert.match(res.pv, /does not balance/);
    await a.post(`/import/batch/${res.id}/commit`, { skip_bad: '1' });
    assert.ok(db.prepare(`SELECT 1 FROM vouchers WHERE ref_no = 'JV-1' AND vtype = 'JOURNAL'`).get()); assert.ok(!db.prepare(`SELECT 1 FROM vouchers WHERE ref_no = 'JV-2'`).get());
    ok('journal vouchers: balanced one imported (ledgers created), unbalanced one refused');
    assert.equal(Math.round((tb() - tb0) * 100) / 100, 0); ok('trial balance still balanced after the full-history import');
    r = await up('gr_history', 'GR no.,GR date,Booking branch code,Destination branch code,Payment (TBB/PAID/TOPAY),Consignor,Consignee,Freight\nH1001,03-11-2026,AMD,DEL,PAID,a,b,100\n'); r = await a.get(r.location); assert.match(r.text, /already in the ERP/); ok('importing the same GR again is refused');
    for (const k of ['gr_history', 'bill_history', 'note_history', 'receipt_history', 'lhc_history', 'vendor_bills', 'cashbook', 'vouchers']) await a.get(`/import/template/${k}.xlsx`);
    await a.get('/import'); ok('all history templates download');


    console.log('Expense documents and Excel links');
    db.prepare('UPDATE company SET expense_docs_required = 1 WHERE id = 1').run();
    await a.post('/switch-branch', { branch_id: br('DEL') });
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
    const expBody = { exp_date: h_today(), account_id: String(head('Printing & Stationery')), pay_account_id: String(accl.branchCash(br('DEL'))), amount: '750', gst_mode: 'NONE', payee: 'Om Stationers', bill_no: 'OS-778', description: 'Letterheads' };
    await a.get('/expenses/new');
    const mf = (files) => { const f = new FormData(); Object.entries(expBody).forEach(([k, v]) => f.append(k, v)); files.forEach(([n, b]) => f.append('docs', new Blob([b]), n)); return f; };
    r = await a.post(`/expenses/new?_csrf=${a.csrf}`, mf([]), { allowError: true }); assert.equal(r.status, 400); assert.match(r.text, /Attach the invoice/); ok('expense without its invoice is refused (documents compulsory)');
    r = await a.post(`/expenses/new?_csrf=${a.csrf}`, mf([['virus.exe', 'MZ']]), { allowError: true }); assert.match(r.text, /Attach the invoice/); ok('unsupported file types are not accepted');
    await a.post(`/expenses/new?_csrf=${a.csrf}`, mf([['OS-778 invoice.pdf', pdf], ['delivery challan.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0])]]));
    const expD = db.prepare(`SELECT * FROM expenses WHERE bill_no = 'OS-778'`).get();
    const atts = db.prepare(`SELECT * FROM attachments WHERE entity = 'expense' AND entity_id = ?`).all(expD.id);
    assert.equal(atts.length, 2); assert.equal(atts[0].sha256, require('crypto').createHash('sha256').update(pdf).digest('hex'));
    assert.ok(fs.existsSync(path.join(process.env.DATA_DIR, 'uploads', 'docs', atts[0].stored_path))); ok('expense saved with 2 documents (stored with SHA-256)');
    r = await a.get(`/docs/expense/${expD.id}`); assert.match(r.text, /OS-778 invoice\.pdf/); r = await a.get('/expenses'); assert.match(r.text, /bi-paperclip"><\/i>2/);
    r = await fetch(base + `/docs/file/${atts[0].id}`, { redirect: 'manual' }); assert.equal(r.status, 302); assert.match(r.headers.get('location'), /\/login\?next=%2Fdocs%2Ffile/); ok('a link opened without login goes to the login page and back to the document');
    r = await o.get(`/docs/file/${atts[0].id}`, { allowError: true }); assert.equal(r.status, 403); ok('a user of another branch cannot open the document');
    await a.get('/expenses'); await a.post(`/expenses/${expD.id}/approve`, {});
    const ExcelJSx = require('exceljs');
    const readLinks = async (buf) => { const wb = new ExcelJSx.Workbook(); await wb.xlsx.load(buf); const out = []; wb.worksheets[0].eachRow((row) => row.eachCell((c) => { if (c.value && c.value.hyperlink) out.push({ row: row.values.map(String).join('|'), link: c.value.hyperlink }); })); return out; };
    const getBin = async (u) => { const x = await a.raw(u); return x; };
    let links = await readLinks(await getBin(`/expenses/register.xlsx?from=${h_today()}&to=${h_today()}`));
    assert.ok(links.some((l) => /OS-778/.test(l.row) && l.link.endsWith(`/docs/expense/${expD.id}`))); ok('expense register Excel: Documents column links to the invoice');
    const cashL = accl.branchCash(br('DEL'));
    links = await readLinks(await getBin(`/accounts/ledger/${cashL}?from=${h_today()}&to=${h_today()}&format=xlsx`));
    assert.ok(links.some((l) => /Printing & Stationery|Om Stationers|Letterheads/.test(l.row) && l.link.endsWith(`/docs/expense/${expD.id}`))); ok('cash book (ledger) Excel: the expense line links to its documents');
    await a.get('/accounts/vouchers/new?type=PAYMENT');
    const vf = new FormData(); Object.entries({ vtype: 'PAYMENT', vdate: h_today(), narration: 'Electricity bill Nov', ref_no: 'BESCOM-11', acc_0: String(head('Electricity')), dr_0: '3200', acc_1: String(accl.sys('BANK')), cr_1: '3200' }).forEach(([k, v]) => vf.append(k, v));
    vf.append('docs', new Blob([pdf]), 'electricity-bill.pdf');
    const vid = idFrom((await a.post(`/accounts/vouchers/new?_csrf=${a.csrf}`, vf)).location);
    r = await a.get(`/accounts/vouchers/${vid}`); assert.match(r.text, /electricity-bill\.pdf/);
    links = await readLinks(await getBin(`/accounts/vouchers?from=${h_today()}&to=${h_today()}&format=xlsx`));
    assert.ok(links.some((l) => l.link.endsWith(`/docs/voucher/${vid}`))); assert.ok(links.some((l) => l.link.endsWith(`/docs/expense/${expD.id}`))); ok('bank payment voucher with its bill; day book Excel links both');
    const JSZip = require('jszip');
    const zip = await JSZip.loadAsync(await getBin(`/expenses/register.zip?from=${h_today()}&to=${h_today()}`));
    const names = Object.keys(zip.files); const xf = names.find((n) => n.endsWith('.xlsx'));
    const zl = (await readLinks(await zip.file(xf).async('nodebuffer'))).find((l) => /OS-778/.test(l.row));
    assert.ok(zl && !/^http/.test(zl.link)); assert.ok(names.some((n) => n.endsWith(zl.link.replace(/\/$/, '') + '/01-OS-778 invoice.pdf') || n.endsWith(zl.link)));
    ok('offline ZIP: Excel links point to the documents inside the ZIP');
    r = await a.post(`/docs/file/${atts[1].id}/remove`, {}, { allowError: true }); assert.match(r.text, /reason/);
    await a.get(`/docs/expense/${expD.id}?list=1`); await a.post(`/docs/file/${atts[1].id}/remove`, { reason: 'Duplicate scan' });
    assert.equal(db.prepare('SELECT removed FROM attachments WHERE id = ?').get(atts[1].id).removed, 1); assert.ok(fs.existsSync(path.join(process.env.DATA_DIR, 'uploads', 'docs', atts[1].stored_path)));
    assert.ok(db.prepare(`SELECT 1 FROM edit_log WHERE tbl = 'attachments' AND row_id = ? AND action = 'UPDATE'`).get(atts[1].id)); ok('removing a document needs a reason, keeps the file and is in the audit trail');

    console.log('Duplicate controls');
    db.prepare('UPDATE company SET expense_docs_required = 0 WHERE id = 1').run();
    const mtx = db.prepare(`SELECT e.*, v.gstin AS vg, v.name AS vn FROM expenses e JOIN vendors v ON v.id = e.vendor_id WHERE e.bill_no = 'MT-0091'`).get();
    const dupBody = { exp_date: mtx.exp_date, account_id: String(mtx.account_id), pay_account_id: '-1', vendor_id: String(mtx.vendor_id), amount: '2000', gst_mode: 'NONE' };
    await a.get('/expenses/new');
    r = await a.post('/expenses/new', { ...dupBody, bill_no: 'mt/0091' }, { allowError: true });
    assert.equal(r.status, 400); assert.match(r.text, new RegExp(`already entered as ${mtx.exp_no.replace(/\//g, '\\/')}`)); ok(`same vendor invoice (typed "mt/0091") refused — already ${mtx.exp_no}`);
    r = await a.post('/expenses/new', { exp_date: mtx.exp_date, account_id: String(mtx.account_id), pay_account_id: String(accl.sys('BANK')), payee: 'Someone', supplier_gstin: '27AAGCM4444L1ZX', amount: '500', gst_mode: 'NONE', bill_no: 'MT 0091' }, { allowError: true });
    assert.match(r.text, /cannot be entered twice/); ok('also caught when entered without the vendor code but with the same supplier GSTIN');
    r = await a.post('/expenses/new', { ...dupBody, vendor_id: '', pay_account_id: String(accl.sys('BANK')), payee: 'Another Supplier', bill_no: 'MT-0091' });
    assert.equal(r.status, 302); ok('the same number from a different supplier is allowed');
    r = await a.post('/expenses/new', { ...dupBody, bill_no: '' }, { allowError: true }); assert.match(r.text, /Enter the vendor(&#39;|')s invoice/); ok('vendor bill needs the invoice number');
    assert.throws(() => db.prepare(`INSERT INTO expenses(exp_no, exp_date, branch_id, account_id, pay_account_id, amount, vendor_id, bill_no, status) VALUES ('X/1', ?, 1, ?, ?, 1, ?, 'MT.0091', 'APPROVED')`).run(mtx.exp_date, mtx.account_id, mtx.pay_account_id, mtx.vendor_id), /UNIQUE/);
    ok('the database itself refuses a duplicate vendor invoice');
    r = await up('vendor_bills', `Vendor bill no.,Bill date,Branch code,Vendor code,Expense head (ledger),Amount before GST,Paid from (cash/bank ledger or CREDIT)\nVB 1,10-11-2026,DEL,V0001,Repairs & Maintenance,100,CREDIT\n`); r = await a.get(r.location);
    assert.match(r.text, /Already entered as EXP/); ok('import of vendor bills catches invoices already entered');
    const hl1 = db.prepare(`SELECT id FROM lhcs WHERE lhc_no = 'HL/1'`).get().id;
    await a.get(`/lhc/${hl1}`);
    r = await a.post(`/lhc/${hl1}/pay`, { pay_type: 'ADVANCE', amount: '10', mode: 'CASH' }, { allowError: true }); assert.match(r.text, /Only one advance is allowed/);
    r = await a.post(`/lhc/${hl1}/pay`, { pay_type: 'BALANCE', amount: '10', mode: 'CASH' }, { allowError: true }); assert.match(r.text, /Only one balance payment is allowed/);
    const oldLhc = db.prepare(`SELECT id FROM lhcs WHERE lhc_no = 'LH/OLD/8812'`).get().id;
    await a.get(`/lhc/${oldLhc}`);
    r = await a.post(`/lhc/${oldLhc}/pay`, { pay_type: 'ADVANCE', amount: '10', mode: 'CASH' }, { allowError: true }); assert.match(r.text, /already paid \(opening balance/);
    ok('imported challans: advance/balance already paid cannot be paid again (incl. opening advance from GreenTrans)');
    r = await a.get('/fpa/new?vendor_id=2'); assert.doesNotMatch(r.text, /HL\/1</); ok('FPA does not offer challans whose balance is paid');

    console.log('UTR updation and bank reconciliation');
    const bankL = require('../src/lib/bank');
    const bk = accl.sys('BANK');
    bankL.syncUtr();
    const fpaV = db.prepare(`SELECT * FROM vouchers WHERE source = 'FPA' AND cancelled = 0 AND utr = 'UTR77001'`).get(); assert.ok(fpaV); ok('UTRs already on documents are carried to their bank entries (FPA UTR77001)');
    r = await a.get('/brs/utr'); assert.match(r.text, /Pending — no UTR/);
    const vbExp = db.prepare(`SELECT e.*, v.id AS vid FROM expenses e JOIN vouchers v ON v.source = 'EXPENSE' AND v.source_id = e.id JOIN accounts p ON p.id = e.pay_account_id WHERE p.kind = 'BANK' AND e.status = 'APPROVED' AND (v.utr IS NULL) LIMIT 1`).get();
    assert.ok(vbExp); await a.post('/brs/utr', { ['utr_' + vbExp.vid]: 'hdfc r5 2026 1205 0000 4411' });
    assert.equal(db.prepare('SELECT utr FROM expenses WHERE id = ?').get(vbExp.id).utr, 'HDFC R5 2026 1205 0000 4411'); ok('UTR entered for a vendor bill paid by bank — saved on the expense too');
    const mrB = db.prepare(`SELECT v.id, m.mr_no, m.id AS mid FROM vouchers v JOIN money_receipts m ON m.id = v.source_id WHERE v.source = 'MR' AND v.cancelled = 0 AND m.mode != 'CASH' LIMIT 1`).get();
    r = await a.post('/brs/utr', { ['utr_' + mrB.id]: 'HDFCR52026120500004411' }); r = await a.get('/brs/utr'); assert.match(r.text, /already used on/); ok('the same UTR cannot be put on two entries of one bank');
    const up2 = async (u, csv, name) => { const f = new FormData(); f.append('file', new Blob([csv]), name); return a.post(`${u}?_csrf=${a.csrf}`, f, { allowError: true }); };
    const exp2 = db.prepare(`SELECT e.*, v.id AS vid FROM expenses e JOIN vouchers v ON v.source = 'EXPENSE' AND v.source_id = e.id AND v.cancelled = 0 JOIN accounts p ON p.id = e.pay_account_id WHERE p.kind = 'BANK' AND v.utr IS NULL LIMIT 1`).get();
    await up2('/brs/utr/upload', `Document no.,UTR\n${exp2.exp_no},SBIN426341999001\n${mrB.mr_no},SBIN426341999002\nNOPE/1,X1234567\n`, 'utr.csv');
    assert.equal(db.prepare('SELECT utr FROM expenses WHERE id = ?').get(exp2.id).utr, 'SBIN426341999001'); assert.notEqual(db.prepare('SELECT ref_no FROM money_receipts WHERE id = ?').get(mrB.mid).ref_no, 'SBIN426341999002');
    ok('bulk UTR file fills entries without UTR; a saved UTR is not overwritten by a file');
    // locked once saved: accounts user cannot change; administrator can, with a reason
    const ac = client(); await ac.get('/login'); await ac.post('/login', { username: 'accounts', password: 'demo123' }); await ac.get('/');
    r = await ac.get('/brs/utr?all=1'); assert.match(r.text, /bi-lock-fill/); assert.doesNotMatch(r.text, new RegExp(`name="utr_${exp2.vid}" value=`));
    await ac.post('/brs/utr?all=1', { ['utr_' + exp2.vid]: 'WRONG123456' }); r = await ac.get('/brs/utr?all=1'); assert.match(r.text, /Only an administrator can change or remove it/);
    assert.equal(db.prepare('SELECT utr FROM vouchers WHERE id = ?').get(exp2.vid).utr, 'SBIN426341999001'); ok('a saved UTR is locked for the accounts team');
    await a.post('/brs/utr?all=1', { ['utr_' + exp2.vid]: 'SBIN426341999009' }); r = await a.get('/brs/utr?all=1'); assert.match(r.text, /Give the reason for changing/);
    await a.post('/brs/utr?all=1', { ['utr_' + exp2.vid]: 'SBIN426341999009', ['reason_' + exp2.vid]: 'Typing mistake — checked with bank advice' });
    assert.equal(db.prepare('SELECT utr FROM expenses WHERE id = ?').get(exp2.id).utr, 'SBIN426341999009');
    assert.ok(db.prepare(`SELECT 1 FROM audit_log WHERE action = 'UTR_CHANGE' AND details LIKE '%Typing mistake%'`).get()); ok('administrator changes a UTR with a reason (recorded)');
    await a.post('/brs/utr?all=1', { ['remove_' + exp2.vid]: '1', ['reason_' + exp2.vid]: 'Entered on the wrong bill' });
    assert.equal(db.prepare('SELECT utr FROM vouchers WHERE id = ?').get(exp2.vid).utr, null); require('../src/lib/bank').syncUtr(); assert.equal(db.prepare('SELECT utr FROM vouchers WHERE id = ?').get(exp2.vid).utr, null);
    ok('administrator removes a UTR; it is not copied back from the document');
    // one UTR, one entry — across all banks and at the point of entry
    const mrUtr = 'UTR77001'; // the FPA's UTR
    await ac.post('/brs/utr', { ['utr_' + exp2.vid]: mrUtr.toLowerCase().replace(/(.{4})/, '$1 ') }); r = await ac.get('/brs/utr'); assert.match(r.text, /UTR7 7001 is already used on FPA/);
    await a.get(`/receipts/new?customer_id=${c1}`);
    r = await a.post('/receipts/new', { customer_id: c1, mr_date: h_today(), amount: '10', mode: 'NEFT/RTGS', ref_no: mrUtr, account_id: String(bk) }, { allowError: true }); assert.match(r.text, /already used on/);
    assert.throws(() => db.prepare('UPDATE vouchers SET utr = ? WHERE id = ?').run(mrUtr, exp2.vid), /UNIQUE/); ok('same UTR refused on a second entry — in UTR updation, at money receipt entry, and by the database');
    // no statement: mark cleared from the UTR screen
    await ac.post('/brs/utr', { ['utr_' + exp2.vid]: 'SBIN426341999010', [`cleared_${exp2.vid}_${bk}`]: h_today() });
    assert.equal(db.prepare('SELECT bank_date FROM bank_recon WHERE voucher_id = ?').get(exp2.vid).bank_date, h_today()); ok('UTR and "cleared in bank on" date saved together — BRS works without statements');
    const vno2 = db.prepare('SELECT voucher_no FROM vouchers WHERE id = ?').get(exp2.vid).voucher_no;
    r = await ac.get('/brs/utr?status=updated'); assert.match(r.text, new RegExp(`table-success utr-done[\\s\\S]{0,600}${vno2.replace(/\//g, '\\/')}`)); assert.match(r.text, /Updated \d+/);
    r = await ac.get('/brs/utr?status=pending'); assert.doesNotMatch(r.text, new RegExp(vno2.replace(/\//g, '\\/'))); assert.doesNotMatch(r.text, /<tr class="table-success/);
    r = await ac.get('/brs/utr'); assert.match(r.text, /value="pending" selected/); ok('updated entry shows green under "Updated" and leaves "Pending" (the default view)');
    // statement: FPA (by UTR), electricity bill (by amount, UTR filled in), a receipt dated far away (manual), bank charges, interest
    const elV = db.prepare(`SELECT * FROM vouchers WHERE ref_no = 'BESCOM-11'`).get();
    const before = bankL.bookEntries({ accountId: bk, uncleared: true });
    const hh = require('../src/lib/helpers');
    const rcpt = before.find((e) => e.amount > 0 && e.id !== mrB.id && !e.utr) || before.find((e) => e.amount > 0);
    const inStmt = new Set([fpaV.id, elV.id, rcpt.id]);
    const others = before.filter((e) => !inStmt.has(e.id));
    const X = Math.round((accl.accountBalance(bk, h_today()) + others.filter((e) => e.amount < 0).reduce((s, e) => s - e.amount, 0) - others.filter((e) => e.amount > 0).reduce((s, e) => s + e.amount, 0) + 1234.56 - 59) * 100) / 100;
    const dd = (iso) => iso.split('-').reverse().join('/');
    const stmtCsv = 'HDFC BANK LTD,,,,,,\nStatement of account,,,,,,\nDate,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance\n' +
      `${dd(fpaV.vdate)},RTGS DR-SHREE GANESH ROADLINES,UTR77001,${dd(fpaV.vdate)},"38,510.00",,\n` +
      `${dd(elV.vdate)},NEFT DR-HDFCN52026120700000123-BESCOM,0000000000,${dd(elV.vdate)},3200.00,,\n` +
      `${dd(hh.addDays(rcpt.vdate, -12))},CLG CHQ DEP 445566,445566,${dd(rcpt.vdate)},,${rcpt.amount},\n` +
      `${dd(h_today())},CHGS INCL GST NEFT,,${dd(h_today())},59.00,,\n${dd(h_today())},INT.PD:50200012345678,,${dd(h_today())},,1234.56,${X}\n`;
    await a.get(`/brs/${bk}`);
    r = await up2(`/brs/${bk}/upload`, stmtCsv, 'statement.csv'); assert.equal(r.status, 302);
    assert.ok(db.prepare('SELECT 1 FROM bank_recon WHERE voucher_id = ? AND method = ?').get(fpaV.id, 'AUTO_UTR')); ok('statement uploaded: FPA payment matched by its UTR');
    assert.ok(db.prepare('SELECT 1 FROM bank_recon WHERE voucher_id = ? AND method = ?').get(elV.id, 'AUTO_AMOUNT'));
    assert.equal(db.prepare('SELECT utr FROM vouchers WHERE id = ?').get(elV.id).utr, 'HDFCN52026120700000123'); ok('electricity payment matched by amount and date; its missing UTR filled from the statement');
    r = await up2(`/brs/${bk}/upload`, stmtCsv, 'statement.csv'); assert.equal(db.prepare('SELECT skipped FROM bank_statements ORDER BY id DESC').get().skipped, 5); ok('uploading the same statement again adds nothing');
    const L = (re) => db.prepare(`SELECT * FROM bank_stmt_lines WHERE account_id = ? AND description LIKE ?`).get(bk, re);
    const chq = L('CLG CHQ%'); const chg = L('CHGS%');
    r = await a.post(`/brs/${bk}/match`, { line: String(chq.id), item: `V${rcpt.id}:${bk}` }); assert.ok(db.prepare('SELECT 1 FROM bank_recon WHERE stmt_line_id = ?').get(chq.id)); ok('manual match of a cheque deposit');
    const chLedger = db.prepare(`SELECT id FROM accounts WHERE name = 'Bank Charges'`).get().id;
    await a.post(`/brs/${bk}/create/${chg.id}`, { ['ledger_' + chg.id]: String(chLedger) });
    assert.ok(db.prepare(`SELECT 1 FROM bank_recon r JOIN vouchers v ON v.id = r.voucher_id WHERE r.stmt_line_id = ? AND v.vtype = 'PAYMENT'`).get(chg.id)); ok('bank charges created from the statement line and matched');
    let rep = bankL.brs(bk, h_today());
    assert.equal(rep.bankCr.length, 1); assert.equal(rep.t.bankCr, 1234.56); assert.equal(rep.difference, 0); ok(`BRS agrees: books ₹${rep.book} → bank ₹${rep.computed} = statement, interest ₹1,234.56 shown as not in books`);
    await a.post(`/brs/${bk}/unmatch/${L('NEFT DR%').id}`, {}); rep = bankL.brs(bk, h_today()); assert.equal(rep.difference, 0); assert.ok(rep.bankDr.some((s) => s.withdrawal === 3200)); ok('unmatch puts both sides back; BRS still agrees');
    r = await a.get(`/brs/${bk}/report`); assert.match(r.text, /Reconciled — no difference/); r = await a.raw(`/brs/${bk}/report?format=xlsx`); assert.ok(r.length > 1000);
    await a.get('/brs'); await a.post(`/brs/${bk}/opening`, { item_date: '2026-03-30', kind: 'PAYMENT', amount: '5000', utr: '000777', description: 'Chq to ABC Traders' });
    assert.ok(bankL.openingItems(bk, { uncleared: true }).some((o) => o.amount === -5000)); ok('BRS screens, Excel, and uncleared items at go-live');
    const last = bankL.bookEntries({ accountId: bk, uncleared: true }).find((e) => e.amount < 0);
    await a.post(`/brs/${bk}/clear`, { clear_item: `V${last.id}:${bk}`, clear_date: h_today() }); assert.equal(db.prepare('SELECT method FROM bank_recon WHERE voucher_id = ?').get(last.id).method, 'MANUAL_NO_STATEMENT'); ok('entry can be marked cleared without a statement');
    r = await o2.get('/brs', { allowError: true }); assert.equal(r.status, 403); ok('operations role has no access to bank reconciliation');
    console.log('BRS filters');
    await a.get(`/accounts/ledgers/${bk}/edit`);
    r = await a.post(`/accounts/ledgers/${bk}/edit`, { name: 'Main Bank Account', group_id: String(db.prepare('SELECT group_id FROM accounts WHERE id = ?').get(bk).group_id), kind: 'BANK', opening: '0', opening_side: 'Dr', active: '1', bank_ac_no: '50200012345678', bank_ifsc: 'HDFC0BAD' }, { allowError: true });
    assert.match(r.text, /IFSC looks wrong/);
    await a.post(`/accounts/ledgers/${bk}/edit`, { name: 'Main Bank Account', group_id: String(db.prepare('SELECT group_id FROM accounts WHERE id = ?').get(bk).group_id), kind: 'BANK', opening: String(Math.abs(db.prepare('SELECT opening FROM accounts WHERE id = ?').get(bk).opening)), opening_side: db.prepare('SELECT opening FROM accounts WHERE id = ?').get(bk).opening < 0 ? 'Cr' : 'Dr', active: '1', bank_ac_no: '50200012345678', bank_ifsc: 'HDFC0001234', bank_branch: 'Connaught Place' });
    assert.equal(db.prepare('SELECT bank_ac_no FROM accounts WHERE id = ?').get(bk).bank_ac_no, '50200012345678'); ok('bank ledger carries account number, IFSC and bank branch');
    r = await a.get('/brs?q=5020001234'); assert.match(r.text, /Main Bank Account/); r = await a.get('/brs?q=999999'); assert.doesNotMatch(r.text, /Main Bank Account<\/b>/); ok('bank list searchable by account number');
    r = await up2(`/brs/${bk}/upload`, 'Account No :,XXXXXXXX9999\nDate,Narration,Chq./Ref.No.,Value Dt,Withdrawal Amt.,Deposit Amt.,Closing Balance\n01/12/2026,TEST,,01/12/2026,1.00,,\n', 'wrong.csv');
    assert.match(r.text, /This statement is for account XXXXXXXX9999/); ok('statement of another account number refused');
    const v1 = accl.vendorAccount(1);
    const byV = bankL.bookEntries({ accountId: bk, partyId: v1 });
    assert.ok(byV.length && byV.every((e) => db.prepare('SELECT 1 FROM voucher_lines WHERE voucher_id = ? AND account_id = ?').get(e.id, v1) || (e.source === 'EXPENSE' && db.prepare('SELECT vendor_id FROM expenses WHERE id = ?').get(e.source_id).vendor_id === 1)));
    assert.ok(byV.some((e) => e.source === 'FPA')); assert.ok(!byV.some((e) => e.id === elV.id)); ok(`vendor filter: ${byV.length} bank entries of SHREE GANESH ROADLINES (FPA, lorry payments, vendor bills)`);
    const byB = bankL.bookEntries({ accountId: bk, branchId: br('MUM') }); assert.ok(byB.every((e) => db.prepare('SELECT branch_id FROM vouchers WHERE id = ?').get(e.id).branch_id === br('MUM'))); ok('branch filter keeps only that branch\'s bank entries');
    const byAmt = bankL.bookEntries({ accountId: bk, search: '38,510' }); assert.equal(byAmt.length, 1); assert.equal(byAmt[0].id, fpaV.id); ok('search by amount finds the FPA payment');
    r = await a.get(`/brs/go?bank=${bk}&page=report&party=${v1}&branch=${br('DEL')}&as_on=${h_today()}`); assert.equal(r.location, `/brs/${bk}/report?branch=${br('DEL')}&party=${v1}&as_on=${h_today()}`);
    r = await a.get(r.location); assert.match(r.text, /Item lists filtered/); assert.match(r.text, /SHREE GANESH ROADLINES/);
    r = await a.get(`/brs/${bk}?party=${v1}&q=UTR`); assert.match(r.text, /Filtered: showing/); r = await a.raw(`/brs/${bk}/report?party=${v1}&format=xlsx`); assert.ok(r.length > 1000);
    r = await a.get(`/brs/utr?all=1&party=${v1}&branch=${br('DEL')}`); assert.equal(r.status, 200); ok('filters on the reconcile page, BRS statement (screen and Excel) and UTR updation');

    console.log('Warehouse cost allocation');
    db.prepare('UPDATE company SET expense_docs_required = 0 WHERE id = 1').run();
    const CU = (code) => db.prepare('SELECT id FROM customers WHERE code = ?').get(code).id;
    await a.get('/warehouse');
    const whIdX = idFrom((await a.post('/warehouse/new', { code: 'BHW', name: 'Bhiwandi Warehouse', branch_id: String(br('MUM')), total_area: '20000', area_unit: 'sq ft' })).location);
    for (const [c, area, from] of [['C0002', '8000', '2026-04-01'], ['C0003', '5000', '2026-04-01'], ['C0001', '4000', '2026-11-01']]) { await a.get(`/warehouse/${whIdX}`); await a.post(`/warehouse/${whIdX}/space`, { customer_id: String(CU(c)), area, from_date: from }); }
    r = await a.post(`/warehouse/${whIdX}/space`, { customer_id: String(CU('C0001')), area: '20000', from_date: '2026-12-01' }, { allowError: true }); assert.match(r.text, /more than the warehouse/);
    await a.post(`/warehouse/${whIdX}/space`, { customer_id: String(CU('C0003')), area: '6000', from_date: '2026-12-01', remarks: 'took bay 7' });
    assert.equal(db.prepare('SELECT to_date FROM warehouse_space WHERE customer_id = ? AND area = 5000').get(CU('C0003')).to_date, '2026-11-30');
    const whLibX = require('../src/lib/warehouse'); const occW = whLibX.occupancy(whIdX, h_today());
    assert.equal(occW.used, 18000); assert.equal(occW.vacant, 2000); ok('warehouse 20,000 sq ft: 3 clients occupy 18,000; area change closes the old entry; over-capacity refused');
    await a.post('/switch-branch', { branch_id: br('MUM') });
    const rentHeadX = String(head('Rent')); const mumBankOrCashX = String(accl.sys('BANK'));
    const newExpX = async (amount, basis, extra = {}) => { await a.get('/expenses/new'); return a.post('/expenses/new', { exp_date: h_today(), account_id: rentHeadX, pay_account_id: mumBankOrCashX, amount: String(amount), gst_mode: 'NONE', payee: 'Warehouse ' + amount, wh_id: String(whIdX), wh_basis: basis, ...extra }); };
    await newExpX(120000, 'SPACE'); const eRentX = db.prepare(`SELECT id FROM expenses WHERE payee = 'Warehouse 120000'`).get().id;
    let alW = whLibX.getAllocation('EXPENSE', eRentX);
    assert.deepEqual(alW.lines.map((l) => [l.customer_id, l.pct]).sort((x, y) => x[0] - y[0]), [[CU('C0001'), 22.2222], [CU('C0002'), 44.4445], [CU('C0003'), 33.3333]].sort((x, y) => x[0] - y[0]));
    ok('rent ₹1,20,000 divided by space: 8,000 / 6,000 / 4,000 sq ft → 44.44% / 33.33% / 22.22%');
    await newExpX(20000, 'SPACE_V'); const eElecX = db.prepare(`SELECT id FROM expenses WHERE payee = 'Warehouse 20000'`).get().id;
    alW = whLibX.getAllocation('EXPENSE', eElecX); assert.equal(alW.lines.find((l) => l.customer_id === null).pct, 10); assert.equal(alW.lines.find((l) => l.customer_id === CU('C0002')).pct, 40);
    ok('electricity divided by space with the vacant 10% kept as company cost');
    r = await newExpX(30000, 'PERCENT'); const eSecX = db.prepare(`SELECT id FROM expenses WHERE payee = 'Warehouse 30000'`).get().id;
    assert.match(r.location, new RegExp(`/costcentre/tag/EXPENSE/${eSecX}\\?cc=\\d+&basis=PERCENT`)); await a.get(r.location);
    r = await a.post(`/warehouse/allocate/EXPENSE/${eSecX}`, { warehouse_id: String(whIdX), basis: 'PERCENT', ['pct_' + CU('C0002')]: '50', ['pct_' + CU('C0003')]: '30', ['pct_' + CU('C0001')]: '10' }, { allowError: true }); assert.match(r.text, /must total exactly 100/);
    await a.post(`/warehouse/allocate/EXPENSE/${eSecX}`, { warehouse_id: String(whIdX), basis: 'PERCENT', ['pct_' + CU('C0002')]: '50', ['pct_' + CU('C0003')]: '30', ['pct_' + CU('C0001')]: '20' });
    assert.equal(whLibX.getAllocation('EXPENSE', eSecX).basis, 'PERCENT'); ok('security ₹30,000 divided by % entered for this voucher (50/30/20); % must total 100');
    await a.get('/expenses/new'); await a.post('/expenses/new', { exp_date: '2026-10-15', account_id: rentHeadX, pay_account_id: mumBankOrCashX, amount: '13000', gst_mode: 'NONE', payee: 'Warehouse Oct', wh_id: String(whIdX), wh_basis: 'SPACE' });
    alW = whLibX.getAllocation('EXPENSE', db.prepare(`SELECT id FROM expenses WHERE payee = 'Warehouse Oct'`).get().id);
    assert.equal(alW.lines.length, 2); assert.ok(!alW.lines.some((l) => l.customer_id === CU('C0001'))); ok('an October expense uses October space (the client who joined in November is not charged)');
    await a.get('/expenses'); for (const p of ['Warehouse 120000', 'Warehouse 20000', 'Warehouse 30000', 'Warehouse Oct']) await a.post(`/expenses/${db.prepare('SELECT id FROM expenses WHERE payee = ?').get(p).id}/approve`, {});
    await a.get(`/warehouse/allocate/VOUCHER/${elV.id}`);
    await a.post(`/warehouse/allocate/VOUCHER/${elV.id}`, { warehouse_id: String(whIdX), basis: 'PERCENT', ['pct_' + CU('C0002')]: '100' });
    r = await a.get(`/accounts/vouchers/${elV.id}`); assert.match(r.text, /Cost centre<\/span>/); assert.match(r.text, /Bhiwandi Warehouse/); ok('a manual bank payment voucher divided too (100% to one client)');
    const rowsW = whLibX.allocatedRows({ from: '2026-04-01', to: h_today(), warehouseId: whIdX });
    const totW = Math.round(rowsW.reduce((s, x) => s + x.amount, 0) * 100) / 100; assert.equal(totW, 120000 + 20000 + 30000 + 13000 + 3200);
    const shareW = (cid) => Math.round(rowsW.filter((x) => x.customer_id === cid).reduce((s, x) => s + x.amount, 0) * 100) / 100;
    assert.equal(shareW(CU('C0001')), 36666.64); assert.equal(shareW(null), 2000);
    r = await a.get(`/warehouse/report?warehouse=${whIdX}&from=2026-04-01`); assert.match(r.text, /Client-wise warehouse cost/); assert.match(r.text, /each client's share/);
    r = await a.raw(`/warehouse/report?warehouse=${whIdX}&from=2026-04-01&format=xlsx`); assert.ok(r.length > 1000);
    ok(`report: ₹${totW.toLocaleString('en-IN')} divided, every rupee accounted for; ACME ₹36,666.64, company (vacant) ₹2,000; Excel download`);

    console.log('Cost centres');
    const whLibCC = require('../src/lib/warehouse');
    const ccBHW = db.prepare('SELECT * FROM cost_centres WHERE warehouse_id = ?').get(whIdX); assert.ok(ccBHW); assert.equal(ccBHW.category, 'WAREHOUSE');
    assert.ok(db.prepare(`SELECT 1 FROM cost_allocations WHERE cost_centre_id = ? AND source = 'EXPENSE'`).get(ccBHW.id)); ok('the warehouse is a cost centre of its own; its divided expenses sit in it');
    await a.get('/costcentre');
    await a.post('/costcentre/new', { code: 'FLEET', name: 'Own fleet', category: 'FLEET' });
    r = await a.post('/costcentre/new', { code: 'WH9', name: 'x', category: 'WAREHOUSE' }, { allowError: true }); assert.match(r.text, /created from Warehouses/);
    const ccFleet = db.prepare(`SELECT id FROM cost_centres WHERE code = 'FLEET'`).get().id; ok('other cost centres (fleet) added; warehouse cost centres only come from warehouses');
    const h4 = db.prepare(`SELECT id, customer_id FROM grs WHERE gr_no = 'H1004'`).get();
    r = await a.get(`/billing/new?customer_id=${h4.customer_id}`); assert.match(r.text, new RegExp(`<option value="${ccBHW.id}">Bhiwandi`)); assert.match(r.text, /name="cc_month"/);
    const billH4 = idFrom((await a.post('/billing/new', { customer_id: String(h4.customer_id), gr_ids: String(h4.id), bill_date: h_today(), cc_id: String(ccBHW.id), cc_month: '2026-11' })).location);
    const bv = db.prepare(`SELECT id FROM vouchers WHERE source = 'BILL' AND source_id = ?`).get(billH4).id;
    const ta = whLibCC.getAllocation('VOUCHER', bv); assert.equal(ta.cost_centre_id, ccBHW.id); assert.equal(ta.lines[0].customer_id, h4.customer_id); assert.equal(ta.month, '2026-11');
    ok('freight bill income put in a cost centre (warehouse allowed), against the billed client, for month Nov-2026');
    r = await a.get(`/costcentre/tag/VOUCHER/${bv}`); assert.match(r.text, /name="month" value="2026-11"/);
    r = await a.post(`/costcentre/tag/VOUCHER/${bv}`, { cost_centre_id: String(ccBHW.id), basis: 'NONE', month: '' }, { allowError: true }); assert.match(r.text, /Choose the month/); ok('mapping asks the month it belongs to');
    const lv = db.prepare(`SELECT id FROM vouchers WHERE source = 'LHC' AND cancelled = 0 LIMIT 1`).get().id;
    await a.get(`/costcentre/tag/VOUCHER/${lv}`); await a.post(`/costcentre/tag/VOUCHER/${lv}`, { cost_centre_id: String(ccFleet), basis: 'NONE', month: h_today().slice(0, 7) });
    assert.equal(whLibCC.getAllocation('VOUCHER', lv).cost_centre_id, ccFleet);
    r = await a.post(`/costcentre/tag/VOUCHER/${lv}`, { cost_centre_id: String(ccFleet), basis: 'SPACE', month: h_today().slice(0, 7) }, { allowError: true }); assert.match(r.text, /warehouse cost centres only/);
    const expV = db.prepare(`SELECT id, source_id FROM vouchers WHERE source = 'EXPENSE' AND cancelled = 0 LIMIT 1`).get();
    r = await a.get(`/costcentre/tag/VOUCHER/${expV.id}`); assert.equal(r.location, `/costcentre/tag/EXPENSE/${expV.source_id}`); ok('any posted entry (lorry hire) can be tagged; an expense is tagged through the expense itself');
    await a.get('/expenses/new'); await a.post('/expenses/new', { exp_date: h_today(), account_id: String(head('Repairs & Maintenance')), pay_account_id: String(accl.sys('BANK')), amount: '7000', gst_mode: 'NONE', payee: 'Truck tyre repair', cc_id: String(ccFleet), cc_basis: 'NONE' });
    const ft = db.prepare(`SELECT id FROM expenses WHERE payee = 'Truck tyre repair'`).get().id; assert.equal(whLibCC.getAllocation('EXPENSE', ft).cost_centre_id, ccFleet);
    await a.get('/expenses'); await a.post(`/expenses/${ft}/approve`, {}); ok('expense form puts an expense straight into a cost centre');
    // ---- one bill for many dockets, a lorry hire challan per truckQ: map all challans from the bill
    await a.post('/switch-branch', { branch_id: br('DEL') });
    const cDel2Q = CU('C0002'); const cDel3Q = CU('C0003');
    const bookQ = async (cust, wt) => { await a.get('/gr/new'); return idFrom((await a.post('/gr/new', { ...grBody, customer_id: String(cust), invoice_value: '10000', ewaybill_no: '', packages: '5', actual_weight: String(wt), charged_weight: String(wt), freight: String(wt * 10), docket_charges: '0', gst_rate: '5', gst_paid_by: 'CONSIGNOR', override_reason: 'test' })).location); };
    const truckQ = async (grIds, hire) => {
      await a.get('/manifest/new'); const mp = new URLSearchParams({ manifest_date: h_today(), to_branch_id: br('MUM'), vehicle_id: veh, driver_id: 1 }); grIds.forEach((g) => mp.append('gr_ids', g));
      const mid = idFrom((await a.post('/manifest/new', mp)).location); await a.get(`/lhc/new?manifest_id=${mid}`);
      return idFrom((await a.post('/lhc/new', { manifest_id: mid, lhc_date: h_today(), vendor_id: 2, vehicle_id: veh, driver_id: 1, from_branch_id: br('DEL'), to_branch_id: br('MUM'), hire_amount: String(hire), tds_rate: '0', advance_amount: '0' })).location);
    };
    const g1Q = await bookQ(cDel2Q, 500); const g2Q = await bookQ(cDel2Q, 500); const g3Q = await bookQ(cDel2Q, 500); const g4Q = await bookQ(cDel3Q, 250);
    const L1Q = await truckQ([g1Q], 12000); const L2Q = await truckQ([g2Q], 11000); const L3Q = await truckQ([g3Q, g4Q], 15000);
    await a.get(`/billing/new?customer_id=${cDel2Q}`); const bpQ = new URLSearchParams({ customer_id: String(cDel2Q), bill_date: h_today(), cc_id: String(ccBHW.id), cc_month: '2026-11' }); [g1Q, g2Q, g3Q].forEach((g) => bpQ.append('gr_ids', g));
    const bill2Q = idFrom((await a.post('/billing/new', bpQ)).location);
    r = await a.get(`/billing/${bill2Q}`); assert.match(r.text, /Map lorry hire of these dockets \(3 LHCs\)/);
    r = await a.get(`/costcentre/lhc?bill=${bill2Q}&status=all&month=2026-11`); assert.match(r.text, /Bhiwandi Warehouse/); assert.match(r.text, /dockets are not billed/); // L3Q's other docket (C0003) is not billed yet
    const lpQ = new URLSearchParams({ month: '2026-11', mode: 'follow', f_bill: String(bill2Q), f_status: 'all' }); [L1Q, L2Q, L3Q].forEach((x) => lpQ.append('lhc', x));
    await a.post('/costcentre/lhc', lpQ);
    const tagOfQ = (lid) => whLibCC.getAllocation('VOUCHER', whLibCC.lhcVoucher(lid).id);
    assert.equal(tagOfQ(L1Q).cost_centre_id, ccBHW.id); assert.equal(tagOfQ(L1Q).month, '2026-11'); assert.equal(tagOfQ(L1Q).lines[0].customer_id, cDel2Q); assert.equal(tagOfQ(L2Q).basis, 'DOCKETS'); assert.equal(tagOfQ(L3Q), undefined);
    ok('one bill for 3 dockets → 2 of its 3 lorry hire challans mapped in one go to the bill\'s cost centre for Nov-2026; the mixed truck waits for the other client\'s bill');
    await a.get(`/billing/new?customer_id=${cDel3Q}`); await a.post('/billing/new', { customer_id: String(cDel3Q), gr_ids: String(g4Q), bill_date: h_today(), cc_id: String(ccFleet), cc_month: '2026-11' });
    await a.post('/costcentre/lhc', new URLSearchParams({ month: '2026-11', mode: 'follow', lhc: String(L3Q) }));
    const t3Q = tagOfQ(L3Q); assert.equal(t3Q.lines.length, 2);
    assert.deepEqual(t3Q.lines.map((x) => [x.cost_centre_id, x.customer_id, x.pct.toFixed(4)]).sort((p1, p2) => p2[2] - p1[2]), [[ccBHW.id, cDel2Q, '66.6667'], [ccFleet, cDel3Q, '33.3333']]);
    const r3Q = whLibCC.allocatedRows({ from: '2026-11-01', to: '2026-11-30', by: 'month' }).filter((x) => x.source === 'VOUCHER' && x.source_id === whLibCC.lhcVoucher(L3Q).id);
    assert.equal(r3Q.find((x) => x.cost_centre_id === ccBHW.id).amount, 10000); assert.equal(r3Q.find((x) => x.cost_centre_id === ccFleet).amount, 5000);
    ok('a truck carrying both clients\' dockets is split by charged weight: ₹10,000 to Bhiwandi (500 kg), ₹5,000 to Own fleet (250 kg)');
    const LxQ = await truckQ([await bookQ(cDel2Q, 300)], 9000);
    await a.post('/costcentre/lhc', new URLSearchParams({ month: '2026-12', mode: 'assign', cost_centre_id: String(ccFleet), by_client: '1', lhc: String(LxQ) }));
    assert.equal(tagOfQ(LxQ).cost_centre_id, ccFleet); assert.equal(tagOfQ(LxQ).month, '2026-12'); assert.equal(tagOfQ(LxQ).lines[0].customer_id, cDel2Q);
    r = await a.get(`/lhc/${L3Q}`); assert.match(r.text, /Mapped for <b>2026-11<\/b>/); r = await a.get('/costcentre/lhc?month=' + h_today().slice(0, 7)); assert.equal(r.status, 200);
    ok('unbilled challan put straight into a cost centre (divided among its dockets\' clients); challan page shows its mapping');
    const novByMonthQ = whLibCC.allocatedRows({ from: '2026-11-01', to: '2026-11-30', by: 'month' }).filter((x) => x.head === 'Lorry Hire Charges').reduce((a2, x) => a2 + x.amount, 0);
    const novByDateQ = whLibCC.allocatedRows({ from: '2026-11-01', to: '2026-11-30', by: 'date' }).filter((x) => x.head === 'Lorry Hire Charges').reduce((a2, x) => a2 + x.amount, 0);
    assert.equal(novByMonthQ, 12000 + 11000 + 15000); assert.equal(novByDateQ, 0);
    r = await a.get('/costcentre/report?from=2026-11-01&to=2026-11-30'); assert.match(r.text, /Lorry Hire Charges/); assert.match(r.text, /entries booked in one month for another/);
    ok('reports by "month it belongs to": December challans mapped for November show in November (₹38,000), with a note against the P&L');
    const F = '2026-04-01'; const T = h_today();
    const pl = db.prepare(`SELECT ROUND(SUM(CASE g.nature WHEN 'INCOME' THEN l.cr - l.dr ELSE -(l.dr - l.cr) END), 2) n FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id JOIN accounts ac ON ac.id = l.account_id JOIN account_groups g ON g.id = ac.group_id
      WHERE v.cancelled = 0 AND v.vdate BETWEEN ? AND ? AND g.nature IN ('INCOME','EXPENSE')`).get(F, T).n;
    const tagged = whLibCC.allocatedRows({ from: F, to: T, by: 'date' }).reduce((s2, x) => s2 + (x.nature === 'INCOME' ? x.amount : -x.amount), 0);
    const notTagged = whLibCC.untagged({ from: F, to: T }).reduce((s2, x) => s2 + (x.nature === 'INCOME' ? x.amount : -x.amount), 0);
    assert.equal(Math.round((tagged + notTagged) * 100) / 100, pl); ok(`P&L by cost centre adds up: tagged + not tagged = profit & loss of the period (₹${pl.toLocaleString('en-IN')})`);
    r = await a.get(`/costcentre/report?from=${F}`); assert.match(r.text, /Own fleet/); assert.match(r.text, /Not tagged/); assert.match(r.text, /Profit \/ \(loss\)/);
    r = await a.get(`/costcentre/${ccBHW.id}?from=${F}`); assert.match(r.text, /Client-wise/); assert.match(r.text, /GUJARAT TEXTILES/); assert.ok(whLibCC.allocatedRows({ from: F, to: T, costCentreId: ccBHW.id }).some((x) => x.head === 'Freight Income'));
    r = await a.raw(`/costcentre/report?from=${F}&format=xlsx`); assert.ok(r.length > 1000); r = await a.raw(`/costcentre/${ccBHW.id}?from=${F}&format=xlsx`); assert.ok(r.length > 1000);
    r = await o2.get('/costcentre/report', { allowError: true }); assert.equal(r.status, 403); ok('P&L by cost centre and warehouse statement (client-wise income, cost, net) on screen and in Excel');
    r = await o.get('/warehouse'); assert.equal(r.status, 200); r = await o.post('/warehouse/new', { code: 'X1', name: 'x', total_area: '10' }, { allowError: true }); assert.equal(r.status, 403); ok('branch users can see warehouses but not change them');

    console.log('Warehouse agreements and ledgers');
    const hh2 = require('../src/lib/helpers');
    await a.get(`/warehouse/${whIdX}/agreement/new`);
    const af = new FormData(); Object.entries({ kind: 'LEASE', vendor_id: '1', party_name: 'Shree Logistics Park LLP', agreement_no: 'LL/BHW/2025', start_date: '2025-12-01', end_date: hh2.addDays(h_today(), 30), alert_days: '60', notice_days: '90',
      monthly_rent: '120000', escalation_pct: '5', escalation_every_months: '12', security_deposit: '360000', lock_in_months: '12' }).forEach(([k, v]) => af.append(k, v));
    af.append('docs', new Blob([Buffer.from('%PDF-1.4\n%%EOF\n')]), 'Leave and licence Bhiwandi.pdf');
    const agId = idFrom((await a.post(`/warehouse/${whIdX}/agreement/new?_csrf=${a.csrf}`, af)).location);
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM attachments WHERE entity = 'agreement' AND entity_id = ?`).get(agId).n, 1);
    const whL2 = require('../src/lib/warehouse');
    assert.equal(whL2.agreements({ warehouseId: whIdX })[0].state, 'DUE'); ok('lease agreement added with its signed copy; expiring in 30 days → "renewal due"');
    await a.get(`/warehouse/${whIdX}/agreement/new`);
    r = await a.post(`/warehouse/${whIdX}/agreement/new?_csrf=${a.csrf}`, { kind: 'CLIENT', customer_id: String(CU('C0003')), start_date: '2026-01-01', end_date: '2025-12-31' }, { allowError: true }); assert.match(r.text, /Expiry must be after/);
    const ag2 = idFrom((await a.post(`/warehouse/${whIdX}/agreement/new?_csrf=${a.csrf}`, { kind: 'CLIENT', customer_id: String(CU('C0003')), start_date: '2025-12-01', end_date: '2026-11-30', monthly_rent: '45000', alert_days: '30' })).location);
    assert.equal(whL2.agreements({ state: 'ALERT' }).length, 2);
    r = await a.get('/warehouse'); assert.match(r.text, /2 warehouse agreements<\/b> \(1 already expired\)/); assert.match(r.text, /2 to renew/);
    r = await a.get('/'); assert.match(r.text, /Warehouse agreement of <a href="\/warehouse\/agreement\//); r = await a.get('/warehouse/agreements'); assert.match(r.text, /Renewal due/); assert.match(r.text, /Expired/);
    ok('renewal alerts: banner on every page, dashboard, warehouse list and the agreements register (1 due, 1 expired)');
    r = await a.get(`/warehouse/${whIdX}/agreement/new?renew=${agId}`); assert.match(r.text, /name="monthly_rent" value="126000"/); assert.match(r.text, /name="renewed_from" value="/);
    const startN = hh2.addDays(hh2.addDays(h_today(), 30), 1);
    const ag3 = idFrom((await a.post(`/warehouse/${whIdX}/agreement/new?_csrf=${a.csrf}`, { renewed_from: String(agId), kind: 'LEASE', vendor_id: '1', party_name: 'Shree Logistics Park LLP', start_date: startN, end_date: hh2.addDays(startN, 1094), monthly_rent: '126000', security_deposit: '360000', alert_days: '60' })).location);
    assert.equal(db.prepare('SELECT status FROM warehouse_agreements WHERE id = ?').get(agId).status, 'RENEWED'); assert.equal(whL2.agreements({ warehouseId: whIdX }).find((x) => x.id === ag3).state, 'ACTIVE');
    ok('renewal: new agreement carries rent + 5% escalation (₹1,26,000); old one marked renewed, its alert stops');
    await a.get(`/warehouse/agreement/${ag2}`); r = await a.post(`/warehouse/agreement/${ag2}/close`, {}, { allowError: true }); assert.match(r.text, /reason/);
    await a.post(`/warehouse/agreement/${ag2}/close`, { reason: 'Client moved out' }); assert.equal(whL2.agreementAlerts().length, 0);
    r = await a.get('/warehouse'); assert.doesNotMatch(r.text, /due for renewal:/); ok('expired agreement closed with a reason; no alerts left');
    await a.get(`/warehouse/${whIdX}`);
    await a.post(`/warehouse/${whIdX}/ledger`, { create: '1', role: 'RENT' }); await a.post(`/warehouse/${whIdX}/ledger`, { create: '1', role: 'DEPOSIT' });
    const rentL = db.prepare(`SELECT id FROM accounts WHERE name = 'Rent — Bhiwandi Warehouse'`).get().id; const depL = db.prepare(`SELECT a.id, g.name g FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE a.name = 'Security deposit — Bhiwandi Warehouse'`).get();
    assert.equal(depL.g, 'Deposits (Asset)'); r = await a.get(`/warehouse/${whIdX}`); assert.match(r.text, /difference ₹ 3,60,000.00/);
    const w2 = idFrom((await a.post('/warehouse/new', { code: 'TLJ', name: 'Taloja Warehouse', branch_id: String(br('MUM')), total_area: '5000' })).location);
    r = await a.post(`/warehouse/${w2}/ledger`, { account_id: String(rentL), role: 'RENT' }, { allowError: true }); assert.match(r.text, /already attached to Bhiwandi/);
    ok('rent and security deposit ledgers created for the warehouse; a ledger belongs to one warehouse only');
    await a.get('/accounts/vouchers/new?type=PAYMENT');
    await a.post('/accounts/vouchers/new', { vtype: 'PAYMENT', vdate: h_today(), narration: 'Security deposit paid to landlord', ref_no: 'HDFCR520261207555555', acc_0: String(depL.id), dr_0: '360000', acc_1: String(accl.sys('BANK')), cr_1: '360000' });
    r = await a.get(`/warehouse/${whIdX}`); assert.match(r.text, /agrees/); ok('security deposit as per agreement agrees with the deposit ledger once paid');
    await a.get('/expenses/new'); await a.post('/expenses/new', { exp_date: h_today(), account_id: String(rentL), pay_account_id: String(accl.sys('BANK')), amount: '126000', gst_mode: 'NONE', payee: 'Shree Logistics Park LLP', bill_no: 'SLP-RENT-DEC' });
    const rentExp = db.prepare(`SELECT id FROM expenses WHERE bill_no = 'SLP-RENT-DEC'`).get().id; const ra = whL2.getAllocation('EXPENSE', rentExp);
    assert.equal(ra.cost_centre_id, db.prepare('SELECT id FROM cost_centres WHERE warehouse_id = ?').get(whIdX).id); assert.equal(ra.basis, 'SPACE');
    ok('rent booked to the warehouse\'s rent ledger goes into its cost centre by itself, divided among clients by space');
    r = await o2.get(`/docs/agreement/${agId}`, { allowError: true }); assert.equal(r.status, 403); r = await a.get(`/docs/agreement/${agId}`); assert.equal(r.status, 302); ok('agreement documents refused to a role without the Agreements right');
    const opsP0 = rightsLib.getRole('OPERATIONS').perms; const setOps = async (extra) => { const f = new URLSearchParams({ label: 'Operations' }); [...opsP0, ...extra].forEach((p) => f.set('p_' + p, '1')); await a.get('/users/roles/OPERATIONS'); await a.post('/users/roles/OPERATIONS', f); };
    await setOps(['warehouse', 'accounts', 'masters', 'audit']);
    for (const u of ['/warehouse/agreements', `/warehouse/agreement/${ag3}`, `/warehouse/${whIdX}/agreement/new`, `/docs/agreement/${ag3}`]) { r = await o2.get(u, { allowError: true }); assert.equal(r.status, 403, u); }
    const agFile = db.prepare(`SELECT id FROM attachments WHERE entity = 'agreement' LIMIT 1`).get().id; r = await o2.get(`/docs/file/${agFile}`, { allowError: true }); assert.equal(r.status, 403);
    r = await o2.post(`/warehouse/agreement/${ag3}/close`, { reason: 'x' }, { allowError: true }); assert.equal(r.status, 403);
    r = await o2.get(`/warehouse/${whIdX}`); assert.equal(r.status, 200); assert.doesNotMatch(r.text, /Shree Logistics|id="agreements"|as per agreement/); assert.match(r.text, /Security deposit — Bhiwandi/);
    r = await o2.get('/warehouse'); assert.doesNotMatch(r.text, /Lease expires|Agreements due for renewal/); assert.doesNotMatch(r.text, /Agreements &amp; renewals|Agreements & renewals/);
    r = await o2.get('/'); assert.doesNotMatch(r.text, /Warehouse agreement/);
    r = await o2.get('/audit?all=1'); assert.doesNotMatch(r.text, /LL\/BHW|Warehouse agreement \(confidential\)|Client moved out/); r = await o2.get('/audit?format=csv&all=1'); assert.doesNotMatch(r.text, /LL\/BHW|Client moved out|Warehouse agreement/);
    r = await o2.get('/audit/activity'); assert.doesNotMatch(r.text, /warehouse_agreements/);
    ok('CONFIDENTIAL: without the Agreements right even warehouse / accounts / audit users see no agreement, document, alert or audit-trail entry of it');
    await setOps(['agreements']);
    r = await o2.get(`/warehouse/agreement/${ag3}`); assert.equal(r.status, 200); r = await o2.get(`/docs/file/${agFile}`); assert.equal(r.status, 200); r = await o2.get('/warehouse/agreements?state=all'); assert.match(r.text, /Shree Logistics/);
    assert.ok(db.prepare(`SELECT COUNT(*) n FROM audit_log a JOIN users u ON u.id = a.user_id WHERE a.entity = 'warehouse_agreements' AND a.action IN ('VIEW','VIEW_DOC') AND u.username = ?`).get(o2.username || db.prepare(`SELECT username FROM users WHERE role = 'OPERATIONS' LIMIT 1`).get().username).n >= 2);
    await setOps([]); r = await o2.get(`/warehouse/agreement/${ag3}`, { allowError: true }); assert.equal(r.status, 403);
    ok('given the Agreements right the person can open them; every opening of an agreement or its document is logged with the user');

    console.log('Manual GR booking');
    await a.post('/switch-branch', { branch_id: br('DEL') });
    r = await a.get('/gr/manual');
    assert.match(r.text, /BOOKING MANUAL/); assert.match(r.text, /name="collection_account"[^>]*required/);
    assert.match(r.text, /value="\/gr\/manual" selected>Booking Manual/); assert.match(r.text, /value="\/gr\/new"[^>]*>Booking Computerize/);
    ok('manual booking screen renders with required collection details');
    const manualBody = {
      gr_date: h_today(), dest_branch_id: String(br('MUM')), payment_type: 'TBB', customer_id: String(c1),
      collection_account: 'DEL COUNTER', consignor_name: 'manual sender', consignee_name: 'manual receiver',
      invoice_details_json: JSON.stringify([{ invoice_no: 'MAN-001', invoice_date: h_today(), value: 100, ewaybill_no: '', ewaybill_date: h_today(), valid_upto: h_today() }]),
      package_details_json: JSON.stringify([{ packages: 1, content: 'Manual goods', packing: 'BOX', actual_weight: 1, volumetric_weight: 0, charged_weight: 1 }]),
    };
    r = await a.post('/gr/manual', { ...manualBody, collection_account: '' }, { allowError: true });
    assert.match(r.text, /Collection At is required/); ok('manual booking requires Collection At');
    r = await a.post('/gr/manual', manualBody);
    const manualId = idFrom(r.location);
    const manualGr = db.prepare('SELECT * FROM grs WHERE id = ?').get(manualId);
    assert.equal(manualGr.collection_account, 'DEL COUNTER');
    assert.equal(JSON.parse(manualGr.invoice_details_json)[0].invoice_no, 'MAN-001');
    assert.equal(JSON.parse(manualGr.package_details_json)[0].content, 'Manual goods');
    ok('manual booking saves invoice, package, customer and collection details as a GR');

    console.log('Branch-wise LHC balance');
    const tbBeforeSplitLhc = tb();
    const splitLhcBody = {
      lhc_date: h_today(), vendor_id: 2, vehicle_id: veh, driver_id: 1, from_branch_id: br('DEL'), to_branch_id: br('MUM'),
      hire_amount: '12000', tds_rate: '0',
      balance_payable_json: JSON.stringify([{ branch_id: String(br('DEL')), amount: '6000' }, { branch_id: String(br('MUM')), amount: '6000' }]),
    };
    r = await a.post('/lhc/new', { ...splitLhcBody, balance_payable_json: JSON.stringify([{ branch_id: String(br('DEL')), amount: '5000' }]) }, { allowError: true });
    assert.match(r.text, /allocations must total the net balance/);
    const splitLhcId = idFrom((await a.post('/lhc/new', splitLhcBody)).location);
    const splitLhcNo = db.prepare('SELECT lhc_no FROM lhcs WHERE id = ?').get(splitLhcId).lhc_no;
    r = await a.get('/lhc/payments'); assert.equal((r.text.match(new RegExp(splitLhcNo, 'g')) || []).length, 2);
    r = await a.get(`/fpa/new?vendor_id=2`); assert.doesNotMatch(r.text, new RegExp(splitLhcNo));
    r = await a.get('/fpa'); assert.doesNotMatch(r.text, new RegExp(splitLhcNo));
    await a.post('/switch-branch', { branch_id: br('DEL') });
    r = await a.post(`/lhc/${splitLhcId}/pay`, { pay_type: 'BALANCE', balance_branch_id: br('DEL'), amount: '6000', mode: 'CASH', account_id: accl.branchCash(br('DEL')) });
    let splitLhc = db.prepare('SELECT * FROM lhcs WHERE id = ?').get(splitLhcId);
    assert.equal(splitLhc.balance_paid, 6000); assert.notEqual(splitLhc.status, 'PAID');
    assert.throws(() => db.prepare(`INSERT INTO lhc_payments(voucher_no, lhc_id, pay_type, pay_date, amount, branch_id) VALUES ('SPLIT-DUP', ?, 'BALANCE', ?, 6000, ?)`)
      .run(splitLhcId, h_today(), br('DEL')), /UNIQUE/);
    r = await a.get('/lhc/payments'); assert.equal((r.text.match(new RegExp(splitLhcNo, 'g')) || []).length, 1);
    await a.post('/switch-branch', { branch_id: br('MUM') });
    r = await a.post(`/lhc/${splitLhcId}/pay`, { pay_type: 'BALANCE', balance_branch_id: br('MUM'), amount: '5000', mode: 'CASH', account_id: accl.branchCash(br('MUM')) }, { allowError: true });
    assert.match(r.text, /allocated balance in full: ₹6,000/);
    await a.post(`/lhc/${splitLhcId}/pay`, { pay_type: 'BALANCE', balance_branch_id: br('MUM'), amount: '6000', mode: 'CASH', account_id: accl.branchCash(br('MUM')) });
    splitLhc = db.prepare('SELECT * FROM lhcs WHERE id = ?').get(splitLhcId);
    assert.equal(splitLhc.balance_paid, 12000); assert.equal(splitLhc.status, 'PAID');
    assert.deepEqual(db.prepare(`SELECT branch_id FROM vouchers WHERE source = 'LHC_PAY' AND source_id IN (SELECT id FROM lhc_payments WHERE lhc_id = ?) ORDER BY branch_id`).all(splitLhcId).map(x => x.branch_id), [br('DEL'), br('MUM')]);
    assert.equal(tb(), tbBeforeSplitLhc); ok('branch allocations equal net payable; each branch pays once to its own voucher; FPA excludes allocated challans without changing the trial balance');

    console.log('Audit trail (edit log)');
    const trailLib = require('../src/lib/audit-trail');
    const gr2no = db.prepare('SELECT gr_no FROM grs WHERE id = ?').get(gr2).gr_no;
    const ed = db.prepare(`SELECT * FROM edit_log WHERE tbl = 'grs' AND row_id = ? AND action = 'UPDATE' AND path LIKE 'POST /gr/%/edit' ORDER BY id LIMIT 1`).get(gr2);
    assert.ok(ed); assert.equal(ed.username, 'admin'); assert.equal(ed.doc_ref, gr2no); assert.match(ed.at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3} IST$/);
    const pk = trailLib.diff(ed).find((c) => c.field === 'packages'); assert.equal(pk.old, 3); assert.equal(pk.new, 4);
    ok(`GR edit logged: admin, ${ed.at}, ${ed.path}, packages 3 → 4`);
    assert.ok(db.prepare(`SELECT 1 FROM edit_log WHERE tbl = 'vouchers' AND action = 'INSERT' AND username = 'admin'`).get());
    assert.ok(db.prepare(`SELECT 1 FROM edit_log WHERE tbl = 'voucher_lines' AND doc_ref IS NOT NULL`).get()); ok('vouchers and their lines logged with the voucher number');
    const pw = db.prepare(`SELECT * FROM edit_log WHERE tbl = 'users' AND action = 'UPDATE' AND new_data LIKE '%changed%' LIMIT 1`).get();
    assert.ok(pw); assert.doesNotMatch(pw.old_data + pw.new_data, /\$2[aby]\$/); assert.ok(trailLib.diff(pw).some((c) => c.field === 'password_hash' && c.new === '*** (changed)')); ok('password change logged without the password hash');
    assert.throws(() => db.prepare('UPDATE edit_log SET username = ? WHERE id = 1').run('x'), /cannot be changed/);
    assert.throws(() => db.prepare('DELETE FROM edit_log WHERE id = 1').run(), /cannot be deleted/);
    assert.throws(() => db.prepare('DELETE FROM audit_log WHERE id = 1').run(), /cannot be deleted/); ok('the logs cannot be edited or deleted');
    r = await o2.get('/audit', { allowError: true }); assert.equal(r.status, 403); ok('operations role cannot open the audit trail');
    r = await a.get(`/audit?ref=${encodeURIComponent(gr2no)}&all=1`); assert.match(r.text, /packages:/); assert.match(r.text, /<del class="text-danger">3<\/del>/);
    r = await a.get(`/gr/${gr2}`); assert.match(r.text, /clock-history/);
    r = await a.get('/audit?tbl=grs&action=UPDATE&format=csv'); assert.match(r.text, /Date & time \(IST\),User,IP address/); assert.match(r.text, /,packages,3,4,/);
    await a.get('/audit/activity'); ok('audit pages, document history link and field-by-field CSV');
    r = await a.get('/audit/verify'); assert.match(r.text, /Audit trail intact/); assert.equal(trailLib.verify().uncovered.length, 0); ok(`hash chain verified over ${trailLib.verify().entries} entries; every table logged`);
    const Database = require('better-sqlite3');
    const raw = new Database(path.join(process.env.DATA_DIR, 'erp.db'));
    assert.throws(() => raw.prepare('UPDATE grs SET freight = 1 WHERE id = ?').run(gr2), /no such function/); ok('changing the books with an outside SQLite tool is refused');
    raw.exec('DROP TRIGGER edit_log_no_update'); raw.prepare(`UPDATE edit_log SET new_data = REPLACE(new_data, '"packages":4', '"packages":40') WHERE id = ?`).run(ed.id); raw.close();
    const vv = trailLib.verify(); assert.equal(vv.ok, false); assert.equal(vv.broken.id, ed.id); assert.ok(vv.guards.length);
    r = await a.get('/audit/verify'); assert.match(r.text, /Broken at entry #/); ok('tampering detected: altered entry found and missing protection reported');

    console.log(`\nAll ${pass} checks passed.`);
    server.close(); process.exit(0);
  } catch (e) {
    console.error('\nFAILED:', e.message); server.close(); process.exit(1);
  }
})();
function h_today() { return require('../src/lib/helpers').today(); }
