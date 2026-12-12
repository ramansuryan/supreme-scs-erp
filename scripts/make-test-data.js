// Builds a TEST database full of realistic sample transactions.
// Usage: DATA_DIR=./test-data node scripts/make-test-data.js
// Never point DATA_DIR at your live data folder.
const path = require('path');
process.env.DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'test-data');
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-only-secret';
process.env.ADMIN_PASSWORD = 'admin123';

const db = require('../src/db');
if (db.prepare('SELECT COUNT(*) n FROM grs').get().n > 0) {
  console.log('Test data already exists in', process.env.DATA_DIR);
  process.exit(0);
}
const app = require('../src/server');
const { seedDemo } = require('../src/seed');
const h = require('../src/lib/helpers');
seedDemo();
db.prepare(`UPDATE users SET must_change_pw = 0`).run();
db.prepare(`UPDATE company SET gstin = '07AAKCS1234M1Z2', pan = 'AAKCS1234M', phone = '+91 98110 00000', email = 'accounts@example.com',
  bank_name = 'HDFC Bank', bank_ac = '50200012345678', bank_ifsc = 'HDFC0000001' WHERE id = 1`).run();
db.prepare(`UPDATE customers SET address = 'Plot 12, Industrial Area', contact_person = 'Mr. Sharma'`).run();
db.prepare(`UPDATE vehicles SET insurance_expiry = ? WHERE number = 'MH04CD5678'`).run(h.addDays(h.today(), 12));

db.prepare('UPDATE company SET expense_docs_required = 0 WHERE id = 1').run(); // switched back on after sample bills are attached
// A small one-page PDF standing in for a scanned bill
function samplePdf(lines) {
  const text = lines.map((l, i) => `BT /F1 ${i ? 11 : 16} Tf 60 ${770 - i * 22} Td (${String(l).replace(/[()\\]/g, '')}) Tj ET`).join('\n');
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  let out = '%PDF-1.4\n'; const offs = [];
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
let cookie = ''; let csrf = '';
async function call(method, url, body) {
  const headers = { cookie };
  let payload;
  if (body) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    const p = body instanceof URLSearchParams ? body : new URLSearchParams(body);
    p.set('_csrf', csrf); payload = p.toString();
  }
  const r = await fetch(base + url, { method, headers, body: payload, redirect: 'manual' });
  const sc = r.headers.getSetCookie(); if (sc.length) cookie = sc.map((c) => c.split(';')[0]).join('; ');
  const t = await r.text(); const m = t.match(/name="_csrf" value="([0-9a-f]+)"/); if (m) csrf = m[1];
  if (r.status >= 400) throw new Error(`${method} ${url} → ${r.status}: ${t.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 300)}`);
  return r.headers.get('location');
}
const get = (u) => call('GET', u);
const post = (u, b) => call('POST', u, b);
const idOf = (loc) => Number(String(loc).match(/\/(\d+)(?:$|\?|\/)/)[1]);
const br = (c) => db.prepare('SELECT id FROM branches WHERE code = ?').get(c).id;
const cu = (c) => db.prepare('SELECT * FROM customers WHERE code = ?').get(c);
const day = (n) => h.addDays(h.today(), -n);
const pick = (a, i) => a[i % a.length];
const consignees = ['SHAH TRADERS', 'NOVA DISTRIBUTORS', 'METRO RETAIL', 'PRIME INDUSTRIES', 'GALAXY ENTERPRISES', 'SUNRISE AGENCIES', 'OMKAR STORES'];
const goods = ['Auto parts', 'Electrical goods', 'Textile bales', 'Machinery spares', 'FMCG cartons'];

async function book(from, to, custCode, daysAgo, i, extra = {}) {
  await post('/switch-branch', { branch_id: br(from) }); await get('/gr/new');
  const c = cu(custCode);
  const wt = 1200 + ((i * 1370) % 4200);
  const inv = 60000 + ((i * 79190) % 900000);
  const loc = await post('/gr/new', {
    gr_date: day(daysAgo), dest_branch_id: br(to), payment_type: extra.payment || 'TBB', customer_id: c.id,
    consignor_name: c.name, consignor_gstin: c.gstin || '', consignee_name: pick(consignees, i), consignee_phone: '98' + String(10000000 + i * 4321).slice(0, 8),
    consignee_address: `Shop ${i + 1}, Market Road`, invoice_no: `INV-${1000 + i}`, invoice_value: inv,
    ewaybill_no: inv >= 50000 ? String(300000000000 + i * 97) : '', ewaybill_expiry: inv >= 50000 ? day(daysAgo - 5) : '',
    goods_desc: pick(goods, i), packages: 2 + (i % 15), actual_weight: wt, charged_weight: wt + 20, rate: c.rate_per_kg,
    freight: Math.max((wt + 20) * c.rate_per_kg, c.min_freight).toFixed(0), docket_charges: 100, loading_charges: i % 3 ? 0 : 150,
    gst_rate: i % 4 === 0 ? 18 : 5, gst_paid_by: i % 4 === 0 ? 'TRANSPORTER' : 'CONSIGNOR',
  });
  return idOf(loc);
}
async function manifest(from, to, ids, vehicle, driverId, daysAgo) {
  await post('/switch-branch', { branch_id: br(from) }); await get('/manifest/new');
  const p = new URLSearchParams({ manifest_date: day(daysAgo), to_branch_id: br(to), vehicle_id: db.prepare('SELECT id FROM vehicles WHERE number = ?').get(vehicle).id, driver_id: driverId });
  ids.forEach((id) => p.append('gr_ids', id));
  return idOf(await post('/manifest/new', p));
}
async function lhc(mId, vendorCode, hire, adv, daysAgo) {
  const m = db.prepare('SELECT * FROM manifests WHERE id = ?').get(mId);
  const v = db.prepare('SELECT * FROM vendors WHERE code = ?').get(vendorCode);
  await get(`/lhc/new?manifest_id=${mId}`);
  return idOf(await post('/lhc/new', { manifest_id: mId, lhc_date: day(daysAgo), vendor_id: v.id, vehicle_id: m.vehicle_id, driver_id: m.driver_id || '',
    from_branch_id: m.from_branch_id, to_branch_id: m.to_branch_id, hire_amount: hire, loading_charges: 500, tds_rate: v.tds_rate, advance_amount: adv }));
}
async function arrive(mId, to, shortGr) {
  await post('/switch-branch', { branch_id: br(to) });
  const items = db.prepare('SELECT gr_id FROM manifest_items WHERE manifest_id = ?').all(mId);
  const p = new URLSearchParams();
  items.forEach(({ gr_id }) => { p.append('received', gr_id); if (gr_id === shortGr) p.append('pkgs_' + gr_id, db.prepare('SELECT packages FROM grs WHERE id = ?').get(gr_id).packages - 1); });
  await get(`/manifest/${mId}/arrive`);
  await post(`/manifest/${mId}/arrive`, p);
}
async function deliver(branch, ids, undelivered = []) {
  await post('/switch-branch', { branch_id: br(branch) }); await get('/drs/new');
  const p = new URLSearchParams({ vehicle_no: 'DL1LX9999', delivery_person: 'Rakesh' }); ids.forEach((id) => p.append('gr_ids', id));
  const dId = idOf(await post('/drs/new', p));
  const c = {}; ids.forEach((id) => { const u = undelivered.includes(id); c['result_' + id] = u ? 'UNDELIVERED' : 'DELIVERED'; c['recv_' + id] = u ? '' : 'Store in-charge'; c['rem_' + id] = u ? 'Consignee shop closed' : ''; });
  await get(`/drs/${dId}`); await post(`/drs/${dId}/close`, c);
}
function pod(ids, daysAgo) {
  ids.forEach((id) => db.prepare(`UPDATE grs SET pod_status = 'RECEIVED', pod_date = ?, pod_remarks = 'Signed & stamped' WHERE id = ?`).run(day(daysAgo), id));
}

(async () => {
  try {
    await get('/login'); await post('/login', { username: 'admin', password: 'admin123' }); await get('/');
    let i = 0;
    // --- Older Mumbai → Delhi trip (fully completed, billed, partly paid, now overdue) ---
    const old = [];
    for (let k = 0; k < 4; k++) old.push(await book('MUM', 'DEL', 'C0002', 75, i++));
    const mOld = await manifest('MUM', 'DEL', old, 'MH04CD5678', 2, 74);
    const lOld = await lhc(mOld, 'V0002', 38000, 25000, 74);
    await get(`/lhc/${lOld}`); await post(`/lhc/${lOld}/pay`, { pay_type: 'ADVANCE', amount: 25000, mode: 'NEFT/RTGS', ref_no: 'UTR8811', pay_date: day(74) });
    await arrive(mOld, 'DEL');
    await deliver('DEL', old); pod(old, 70);
    await get(`/lhc/${lOld}`); await post(`/lhc/${lOld}/pay`, { pay_type: 'BALANCE', amount: db.prepare('SELECT net_payable - advance_paid v FROM lhcs WHERE id = ?').get(lOld).v.toFixed(2), mode: 'NEFT/RTGS', ref_no: 'UTR8890', pay_date: day(70) });
    await get(`/billing/new?customer_id=${cu('C0002').id}`);
    let p = new URLSearchParams({ customer_id: cu('C0002').id, bill_date: day(68) }); old.forEach((id) => p.append('gr_ids', id));
    const bOld = idOf(await post('/billing/new', p));
    await post(`/billing/${bOld}/submit`, { submitted_on: day(66) });
    await get(`/receipts/new?customer_id=${cu('C0002').id}`);
    await post('/receipts/new', { customer_id: cu('C0002').id, mr_date: day(20), amount: 10000, tds_amount: 200, mode: 'NEFT/RTGS', ref_no: 'HDFC55120', ['alloc_' + bOld]: 10200 });

    // --- Delhi → Mumbai trip: arrived, mostly delivered, billed & paid ---
    const dm = [];
    for (let k = 0; k < 6; k++) dm.push(await book('DEL', 'MUM', k % 2 ? 'C0001' : 'C0003', 9 - (k % 3), i++));
    const m1 = await manifest('DEL', 'MUM', dm, 'DL01AB1234', 1, 6);
    const l1 = await lhc(m1, 'V0001', 42000, 30000, 6);
    await get(`/lhc/${l1}`); await post(`/lhc/${l1}/pay`, { pay_type: 'ADVANCE', amount: 30000, mode: 'NEFT/RTGS', ref_no: 'UTR9001', pay_date: day(6) });
    await arrive(m1, 'MUM', dm[2]);
    await deliver('MUM', dm.slice(0, 5), [dm[4]]);
    pod(dm.slice(0, 2), 2);
    const c1 = cu('C0001').id;
    await get(`/billing/new?customer_id=${c1}`);
    p = new URLSearchParams({ customer_id: c1, bill_date: day(1) });
    db.prepare(`SELECT id FROM grs WHERE customer_id = ? AND status = 'DELIVERED' AND bill_id IS NULL`).all(c1).forEach((r) => p.append('gr_ids', r.id));
    const b1 = idOf(await post('/billing/new', p));
    const tot = db.prepare('SELECT total FROM bills WHERE id = ?').get(b1).total;
    await get(`/receipts/new?customer_id=${c1}`);
    await post('/receipts/new', { customer_id: c1, amount: Math.ceil(tot), mode: 'UPI', ref_no: 'UPI7781', ['alloc_' + b1]: tot });

    const c3 = cu('C0003').id;
    await get(`/billing/new?customer_id=${c3}`);
    p = new URLSearchParams({ customer_id: c3, bill_date: day(1) });
    db.prepare(`SELECT id FROM grs WHERE customer_id = ? AND status = 'DELIVERED' AND bill_id IS NULL`).all(c3).forEach((r) => p.append('gr_ids', r.id));
    await post('/billing/new', p);

    // --- Freight Payment Advice for the lorry owner of the Delhi → Mumbai trip (prepared, waiting for approval) ---
    await get('/fpa/new?vendor_id=' + db.prepare(`SELECT id FROM vendors WHERE code = 'V0001'`).get().id);
    { const fp = new URLSearchParams({ vendor_id: db.prepare(`SELECT id FROM vendors WHERE code = 'V0001'`).get().id, fpa_date: day(0), ['ded_' + l1]: 750, ['why_' + l1]: 'One carton short at Mumbai', remarks: 'Balance for Delhi-Mumbai trip' });
      fp.append('lhc_ids', l1); await post('/fpa/new', fp); }

    // --- Delhi → Bengaluru: in transit now, advance pending ---
    const db1 = [];
    for (let k = 0; k < 4; k++) db1.push(await book('DEL', 'BLR', 'C0001', 2, i++));
    const m2 = await manifest('DEL', 'BLR', db1, 'DL1LX9999', 2, 1);
    await lhc(m2, 'V0001', 38000, 25000, 1);

    // --- Fresh bookings lying in stock at Delhi and Mumbai (today/yesterday) ---
    for (let k = 0; k < 5; k++) await book('DEL', pick(['AMD', 'KOL', 'CHN'], k), pick(['C0001', 'C0003', 'C0003'], k), k % 2, i++, { payment: k === 3 ? 'PAID' : 'TBB' });
    for (let k = 0; k < 3; k++) await book('MUM', pick(['DEL', 'CHN'], k), 'C0002', 0, i++, { payment: k === 2 ? 'TOPAY' : 'TBB' });

    // --- GST registrations: company GSTIN (Delhi) and a separate one for Mumbai ---
    db.prepare(`UPDATE branches SET gstin = '27AAKCS1234M1Z0' WHERE code = 'MUM'`).run();
    db.prepare(`UPDATE branches SET gstin = '24AAKCS1234M1Z4' WHERE code = 'AMD'`).run();
    // --- Accounts: opening capital & bank, petty cash, branch expenses, salary payment ---
    const accl = require('../src/lib/accounts');
    db.prepare('UPDATE accounts SET opening = ? WHERE system_key = ?').run(-1500000, 'CAPITAL');
    db.prepare('UPDATE accounts SET opening = ?, name = ? WHERE system_key = ?').run(1500000, 'HDFC Bank — Current A/c', 'BANK');
    db.prepare(`UPDATE accounts SET bank_ac_no = '50200012345678', bank_ifsc = 'HDFC0000001', bank_branch = 'Connaught Place, New Delhi' WHERE system_key = 'BANK'`).run();
    const acct = (n) => db.prepare('SELECT id FROM accounts WHERE name = ?').get(n).id;
    await get('/expenses');
    await post('/expenses/fund', { cash_id: accl.branchCash(br('DEL')), bank_id: accl.sys('BANK'), amount: 25000, date: day(20), ref_no: 'CHQ 000112' });
    await post('/expenses/fund', { cash_id: accl.branchCash(br('MUM')), bank_id: accl.sys('BANK'), amount: 20000, date: day(20), ref_no: 'CHQ 000113' });
    const exps = [['DEL', 'Loading & Unloading Labour', 3200, 0, 'Hamali gang', 9], ['DEL', 'Printing & Stationery', 1850, 333, 'Gupta Printers', 7], ['MUM', 'Diesel & Fuel', 4500, 0, 'HP Petrol Pump', 6],
      ['MUM', 'Telephone & Internet', 1199, 216, 'Airtel', 4], ['DEL', 'Office Expenses', 750, 0, 'Tea & water', 1]];
    for (const [b, head, amt, gst, payee, ago] of exps) {
      await post('/switch-branch', { branch_id: br(b) }); await get('/expenses/new');
      await post('/expenses/new', { exp_date: day(ago), account_id: acct(head), pay_account_id: accl.branchCash(br(b)), amount: amt, gst_amount: gst, payee, bill_no: 'B-' + (100 + ago) });
    }
    const pend = db.prepare(`SELECT id FROM expenses WHERE status = 'PENDING' ORDER BY id`).all();
    await get('/expenses');
    for (const e of pend.slice(0, -1)) await post(`/expenses/${e.id}/approve`, {});
    // GST/TDS bills at head office: CA fees under reverse charge with TDS, rent with TDS, stationery with input credit
    await get('/masters/vendors/new');
    await post('/masters/vendors/new', { name: 'Mehta & Co, Chartered Accountants', type: 'OTHER', pan: 'AAFFM1234K', deductee_type: 'FIRM', gstin: '07AAFFM1234K1Z9', transporter_decl: '0' });
    await post('/masters/vendors/new', { name: 'Kapoor Properties', type: 'OTHER', pan: 'ABCPK7777R', deductee_type: 'INDIVIDUAL', transporter_decl: '0' });
    await post('/masters/vendors/new', { name: 'Om Sai Transport', type: 'TRANSPORTER', pan: 'ABCPO1111S', deductee_type: 'INDIVIDUAL', transporter_decl: '1', phone: '9811100003', city: 'Delhi' });
    const vid = (n) => db.prepare('SELECT id FROM vendors WHERE name = ?').get(n).id;
    await post('/switch-branch', { branch_id: br('HO') });
    await get('/expenses/new');
    await post('/expenses/new', { exp_date: day(12), account_id: acct('Professional Fees'), pay_account_id: accl.sys('BANK'), amount: 60000, vendor_id: vid('MEHTA & CO, CHARTERED ACCOUNTANTS'), tds_section: 'J_PROF', gst_mode: 'ITC', gst_type: 'INTRA', gst_amount: 10800, supplier_gstin: '07AAFFM1234K1Z9', bill_no: 'MC/26/118', description: 'Audit & GST advisory' });
    await post('/expenses/new', { exp_date: day(5), account_id: acct('Rent'), pay_account_id: -1, amount: 75000, vendor_id: vid('KAPOOR PROPERTIES'), tds_section: 'I_LB', gst_mode: 'NONE', bill_no: 'RENT-DEC', description: 'Corporate office rent' });
    await post('/expenses/new', { exp_date: day(3), account_id: acct('Printing & Stationery'), pay_account_id: accl.sys('BANK'), amount: 4200, gst_mode: 'ITC', gst_type: 'INTRA', gst_amount: 756, supplier_gstin: '07AABCP1234Q1Z5', payee: 'Paper House', bill_no: 'PH-2231' });
    const pend2 = db.prepare(`SELECT id FROM expenses WHERE status = 'PENDING' AND branch_id = ? ORDER BY id`).all(br('HO'));
    await get('/expenses');
    for (const e of pend2) await post(`/expenses/${e.id}/approve`, {});
    // Previous month's TDS deposited; previous month's GST set off and paid
    const prevMonth = h.addDays(h.today().slice(0, 8) + '01', -1).slice(0, 7);
    await get('/tds/challans');
    for (const sc of db.prepare(`SELECT DISTINCT substr(tx_date,1,7) AS period, section_code FROM tds_entries WHERE cancelled = 0 AND challan_id IS NULL AND tds_amount > 0 AND substr(tx_date,1,7) <= ?`).all(prevMonth)) {
      await post('/tds/challans', { period: sc.period, section_code: sc.section_code, challan_date: sc.period === prevMonth ? h.today() : h.addDays(sc.period + '-01', 35), bsr_code: '0510308', challan_serial: String(10000 + Math.floor(Math.random() * 89999)), bank_account_id: accl.sys('BANK') });
    }
    const tax = require('../src/lib/tax');
    // Previous month's GSTR-2B for Delhi: the CA's invoice matches; a hardware bill is on the portal but not booked
    const pm = prevMonth.split('-');
    const csv2b = 'GSTIN of supplier,Trade/Legal name,Invoice number,Invoice Date,Invoice Value,Taxable Value,Integrated Tax,Central Tax,State/UT Tax,ITC Availability\r\n' +
      `07AAFFM1234K1Z9,MEHTA & CO,MC/26/118,${h.fmtDate(day(12))},70800,60000,0,5400,5400,Yes\r\n` +
      `07ABCFS2468M1Z3,SHREE HARDWARE STORES,SHS-4471,${'18-' + pm[1] + '-' + pm[0]},2950,2500,0,225,225,Yes\r\n` +
      `29AACCB7777N1ZQ,BANGALORE TYRE HOUSE,BTH/26/902,${'21-' + pm[1] + '-' + pm[0]},11800,10000,1800,0,0,Yes\r\n`;
    const fd = new FormData(); fd.append('gstin', '07AAKCS1234M1Z2'); fd.append('period', prevMonth); fd.append('file', new Blob([csv2b], { type: 'text/csv' }), 'gstr2b.csv');
    await get('/gst/2b');
    { const r = await fetch(base + `/gst/2b/upload?_csrf=${csrf}`, { method: 'POST', headers: { cookie }, body: fd, redirect: 'manual' }); if (r.status !== 302) throw new Error('2B upload failed ' + r.status); }
    let k = 0;
    for (const reg of tax.registrations()) {
      for (let back = 3; back >= 1; back--) {
        const per = h.addDays(h.today().slice(0, 8) + '01', -1 - 31 * (back - 1)).slice(0, 7);
        const r3 = tax.gstr3b(reg.gstin, per);
        await get(`/gst/gstr3b?gstin=${reg.gstin}&period=${per}`);
        if (r3.so.used.length || r3.cashTotal > 0) await post('/gst/gstr3b/pay', { gstin: reg.gstin, period: per, paid_on: h.today(), bank_account_id: accl.sys('BANK'), cin: 'HDFC' + per.replace('-', '') + String(++k).padStart(5, '0') });
        await post('/gst/filed', { gstin: reg.gstin, period: per, form: '1', filed_on: h.today(), arn: 'AA' + reg.gstin.slice(0, 2) + per.replace('-', '') + 'G1' + k });
        await post('/gst/filed', { gstin: reg.gstin, period: per, form: '3b', filed_on: h.today(), arn: 'AA' + reg.gstin.slice(0, 2) + per.replace('-', '') + 'G3' + k });
      }
    }

    await get('/accounts/vouchers/new?type=PAYMENT');
    await post('/accounts/vouchers/new', { vtype: 'PAYMENT', vdate: day(5), narration: 'Staff salaries for last month', ref_no: 'NEFT batch 1105', acc_0: acct('Salaries & Wages'), dr_0: 24000, acc_1: accl.sys('BANK'), cr_1: 24000 });
    await post('/accounts/vouchers/new', { vtype: 'PAYMENT', vdate: day(5), narration: 'Office rent — Corporate Office', acc_0: acct('Rent'), dr_0: 9000, acc_1: accl.sys('BANK'), cr_1: 9000 });

    // PIN codes (needed for e-invoice), a customer contract, a credit note and a debit note
    db.prepare(`UPDATE company SET pin = '110005' WHERE id = 1`).run();
    [['DEL', '110005'], ['MUM', '400078'], ['AMD', '380015'], ['BLR', '560058'], ['CHN', '600107'], ['KOL', '700088'], ['HO', '110005']].forEach(([c, p]) => db.prepare('UPDATE branches SET pin = ? WHERE code = ?').run(p, c));
    [['C0001', '110020'], ['C0002', '400093']].forEach(([c, p]) => db.prepare(`UPDATE customers SET pin = ?, address = COALESCE(address, city) WHERE code = ?`).run(p, c));
    await get('/tariff/new');
    await post('/tariff/new', { customer_id: cu('C0002').id, name: 'Annual rate contract 2026-27', valid_from: '2026-04-01', valid_to: '2027-03-31', active: '1',
      from_0: br('MUM'), to_0: br('DEL'), basis_0: 'KG', rate_0: '9.5', min_0: '1500', dk_0: '100', td_0: '4',
      from_1: br('MUM'), to_1: br('AMD'), basis_1: 'KG', rate_1: '6', min_1: '1000', dk_1: '100', td_1: '2',
      from_2: br('MUM'), to_2: br('DEL'), basis_2: 'FTL', vt_2: '32FT MXL', rate_2: '68000', td_2: '3' });
    await get(`/notes/new?type=CN&bill_id=${bOld}`);
    const cnLoc = await post('/notes/new', { note_type: 'CN', customer_id: cu('C0002').id, bill_id: bOld, note_date: h.today(), reason_code: 'RATE_DIFF', reason: 'Rate revised as per contract', taxable: '200' });
    await post(`/notes/${idOf(cnLoc)}/approve`, {});
    const dnLoc = await post('/notes/new', { note_type: 'DN', customer_id: cu('C0002').id, bill_id: bOld, note_date: h.today(), reason_code: 'DETENTION', reason: 'Vehicle detained 1 day at consignee', taxable: '1500', gst_rate: '5', gst_paid_by: 'CONSIGNOR' });
    await post(`/notes/${idOf(dnLoc)}/approve`, {});

    // Warehouse at Bhiwandi shared by three clients; its costs divided by space or by %
    const whL = require('../src/lib/warehouse');
    const whId = db.prepare(`INSERT INTO warehouses(code, name, branch_id, address, total_area, area_unit) VALUES ('BHW', 'Bhiwandi Warehouse', ?, 'Gala 14-18, Rahnal, Bhiwandi', 20000, 'sq ft')`).run(br('MUM')).lastInsertRowid;
    whL.syncWarehouseCentres();
    [['C0002', 8000, '2026-04-01'], ['C0003', 5000, '2026-04-01'], ['C0001', 4000, '2026-11-01']].forEach(([c, a2, f]) => db.prepare('INSERT INTO warehouse_space(warehouse_id, customer_id, area, from_date, created_by) VALUES (?,?,?,?,1)').run(whId, cu(c).id, a2, f));
    await post('/switch-branch', { branch_id: br('MUM') });
    for (const [hd, amt, payee, basis, ago] of [['Rent', 120000, 'Shree Logistics Park (warehouse rent Nov)', 'SPACE', 6], ['Electricity', 18000, 'MSEDCL Bhiwandi', 'SPACE_V', 5], ['Office Expenses', 30000, 'Eagle Security & Housekeeping', 'PERCENT', 4]]) {
      await get('/expenses/new');
      await post('/expenses/new', { exp_date: day(ago), account_id: acct(hd), pay_account_id: accl.sys('BANK'), amount: amt, gst_mode: 'NONE', payee, bill_no: 'WH-' + ago, wh_id: whId, wh_basis: basis });
      const eid = db.prepare('SELECT id FROM expenses WHERE payee = ?').get(payee).id;
      if (basis === 'PERCENT') whL.saveAllocation({ source: 'EXPENSE', id: eid, warehouseId: whId, basis: 'PERCENT', lines: [{ customer_id: cu('C0002').id, pct: 50 }, { customer_id: cu('C0003').id, pct: 30 }, { customer_id: cu('C0001').id, pct: 20 }], userId: 1 });
      await get('/expenses'); await post(`/expenses/${eid}/approve`, {});
    }

    // Cost centres besides the warehouse: head office and own fleet; head-office salaries and rent go to HO (freight income is not put in warehouses)
    whL.syncWarehouseCentres();
    const ccHo = db.prepare(`INSERT INTO cost_centres(code, name, category, branch_id) VALUES ('HO', 'Head office', 'OFFICE', ?)`).run(br('HO')).lastInsertRowid;
    db.prepare(`INSERT INTO cost_centres(code, name, category) VALUES ('FLEET', 'Own fleet', 'FLEET')`).run();
    // Freight bills into cost centres (Bharat Electricals → Bhiwandi warehouse, others → head office), then lorry hire follows the dockets
    const ccWhS = whL.centreOfWarehouse(whId).id;
    db.prepare(`SELECT v.id, b.customer_id, b.bill_date FROM vouchers v JOIN bills b ON b.id = v.source_id WHERE v.source = 'BILL' AND v.cancelled = 0 AND b.bill_type = 'INVOICE'`).all()
      .forEach((v) => whL.saveAllocation({ source: 'VOUCHER', id: v.id, costCentreId: v.customer_id === cu('C0002').id ? ccWhS : ccHo, basis: 'NONE', month: v.bill_date.slice(0, 7), userId: 1 }));
    db.prepare(`SELECT l.id, l.lhc_date FROM lhcs l WHERE l.cancelled = 0`).all().forEach((l) => {
      const sug = whL.lhcSuggestion(l.id); const v = whL.lhcVoucher(l.id);
      if (v && sug.lines.length) whL.saveAllocation({ source: 'VOUCHER', id: v.id, basis: 'DOCKETS', lines: sug.lines, month: l.lhc_date.slice(0, 7), userId: 1 });
    });
    db.prepare(`SELECT v.id FROM vouchers v WHERE v.source = 'MANUAL' AND v.vtype = 'PAYMENT' AND (v.narration LIKE 'Staff salaries%' OR v.narration LIKE 'Office rent%')`).all()
      .forEach((v) => whL.saveAllocation({ source: 'VOUCHER', id: v.id, costCentreId: ccHo, basis: 'NONE', userId: 1 }));

    // Warehouse agreements (lease due for renewal in 45 days, a client agreement) and the rent / security deposit ledgers
    const attL = require('../src/lib/attachments');
    const leaseId = db.prepare(`INSERT INTO warehouse_agreements(warehouse_id, kind, party_name, vendor_id, agreement_no, start_date, end_date, monthly_rent, escalation_pct, escalation_every_months, security_deposit, lock_in_months, notice_days, alert_days, area, created_by)
      VALUES (?, 'LEAVE_LICENCE', 'Shree Logistics Park LLP', NULL, 'L&L/BHW/2024/118', '2024-01-01', ?, 120000, 5, 12, 360000, 12, 90, 60, 20000, 1)`).run(whId, h.addDays(h.today(), 45)).lastInsertRowid;
    const lp = samplePdf(['LEAVE AND LICENCE AGREEMENT', 'Gala 14-18, Rahnal, Bhiwandi - 20,000 sq ft', 'Licensor: Shree Logistics Park LLP   Licensee: Supreme SCS Pvt Ltd', `Period: 01-01-2024 to ${h.fmtDate(h.addDays(h.today(), 45))}   Rent Rs 1,20,000 p.m.   Deposit Rs 3,60,000`, 'SAMPLE DOCUMENT - TEST DATA']);
    attL.save('agreement', leaseId, [{ originalname: 'Leave and licence - Bhiwandi.pdf', buffer: lp, size: lp.length }], 1);
    db.prepare(`INSERT INTO warehouse_agreements(warehouse_id, kind, party_name, customer_id, agreement_no, start_date, end_date, monthly_rent, area, alert_days, created_by) VALUES (?, 'CLIENT', ?, ?, 'BEL/WH/2026', '2026-04-01', '2027-03-31', 160000, 8000, 60, 1)`)
      .run(whId, cu('C0002').name, cu('C0002').id);
    const mkL = (name, grp) => db.prepare(`INSERT INTO accounts(name, group_id, kind, branch_id, opening, active) VALUES (?, (SELECT id FROM account_groups WHERE name = ?), 'GENERAL', ?, 0, 1)`).run(name, grp, br('MUM')).lastInsertRowid;
    const rentL = mkL('Rent — Bhiwandi Warehouse', 'Direct Expenses'); const depL = mkL('Security deposit — Bhiwandi Warehouse', 'Deposits (Asset)');
    db.prepare(`INSERT INTO warehouse_ledgers(warehouse_id, account_id, role, created_by) VALUES (?, ?, 'RENT', 1), (?, ?, 'DEPOSIT', 1)`).run(whId, rentL, whId, depL);
    db.prepare('UPDATE accounts SET opening = 360000 WHERE id = ?').run(depL); db.prepare(`UPDATE accounts SET opening = opening - 360000 WHERE system_key = 'CAPITAL'`).run();

    // Sample bill copies attached to every expense, then documents made compulsory again
    const att = require('../src/lib/attachments');
    db.prepare(`SELECT e.*, a.name AS head FROM expenses e JOIN accounts a ON a.id = e.account_id`).all().forEach((e) => {
      const buf = samplePdf([`${e.payee || 'Supplier'}`, `Bill no. ${e.bill_no || e.exp_no}   Date ${h.fmtDate(e.exp_date)}`, `${e.head}`, `Amount Rs ${h.money(e.amount)}   GST Rs ${h.money(e.gst_amount)}`, 'SAMPLE DOCUMENT - TEST DATA']);
      att.save('expense', e.id, [{ originalname: `${(e.bill_no || e.exp_no).replace(/[\\/]/g, '-')} bill.pdf`, buffer: buf, size: buf.length }], 1);
    });
    db.prepare('UPDATE company SET expense_docs_required = 1 WHERE id = 1').run();

    // A bank statement for the main bank: most entries cleared, two cheques not yet presented, one receipt not yet credited, charges and interest only in the bank
    const bank = require('../src/lib/bank');
    bank.syncUtr();
    const bk = accl.sys('BANK');
    const ent = bank.bookEntries({ accountId: bk }).filter((e) => !e.voucher_no.startsWith('Opening'));
    const holdOut = new Set([...ent.filter((e) => e.amount < 0).slice(-2), ...ent.filter((e) => e.amount > 0).slice(-1)].map((e) => e.id));
    let balB = accl.accountBalance(bk, '2026-03-31'); const sl = [];
    ent.filter((e) => !holdOut.has(e.id)).forEach((e, k) => {
      const d = h.addDays(e.vdate, k % 3 === 0 ? 1 : 0) > h.today() ? e.vdate : h.addDays(e.vdate, k % 3 === 0 ? 1 : 0);
      const utr = e.utr || ('HDFCN5' + d.replace(/-/g, '') + String(100000 + k));
      sl.push({ txn_date: d, value_date: d, description: `${e.amount < 0 ? 'NEFT DR' : 'NEFT CR'}-${utr}-${(e.narration || '').slice(0, 30)}`, ref: e.utr ? utr : '', withdrawal: e.amount < 0 ? -e.amount : 0, deposit: e.amount > 0 ? e.amount : 0 });
    });
    sl.push({ txn_date: day(3), value_date: day(3), description: 'CHGS INCL GST - NEFT/RTGS', ref: '', withdrawal: 118, deposit: 0 });
    sl.push({ txn_date: day(1), value_date: day(1), description: 'INT.PD:50200012345678:01-11-2026 TO 30-11-2026', ref: '', withdrawal: 0, deposit: 2465 });
    sl.sort((x, y) => x.txn_date.localeCompare(y.txn_date)).forEach((l) => { balB = h.r2(balB - l.withdrawal + l.deposit); l.balance = balB; });
    bank.saveStatement(bk, 'HDFC-statement-sample.xlsx', sl, 1);
    bank.autoMatch(bk, 1);
    // Two bank payments made today whose UTR the team has not entered yet (they show under "Pending")
    accl.createVoucher({ vtype: 'PAYMENT', vdate: h.today(), branch_id: br('HO'), narration: 'Internet bill — Airtel broadband Dec', user_id: 1, lines: [{ account_id: acct('Telephone & Internet'), dr: 2360 }, { account_id: bk, cr: 2360 }] });
    accl.createVoucher({ vtype: 'PAYMENT', vdate: h.today(), branch_id: br('HO'), narration: 'Office repairs — electrician', user_id: 1, lines: [{ account_id: acct('Repairs & Maintenance'), dr: 4500 }, { account_id: bk, cr: 4500 }] });

    // Government portals in Simulator mode: practise e-invoice and e-way bill Part B without credentials (nothing is sent)
    const gov = require('../src/lib/gov-api'); gov.saveConfig('EINV', { mode: 'SIMULATOR' }, 1); gov.saveConfig('EWB', { mode: 'SIMULATOR' }, 1);
    const ewbApi = require('../src/lib/ewb-api');
    const lastMf = db.prepare(`SELECT m.id FROM manifests m WHERE m.cancelled = 0 AND EXISTS (SELECT 1 FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = m.id AND COALESCE(g.ewaybill_no, '') <> '') ORDER BY m.id DESC LIMIT 1`).get();
    if (lastMf) await ewbApi.updateMany(ewbApi.forMovement('MANIFEST', lastMf.id), { userId: 1 });
    // A few e-way bills expiring tonight (one in a godown, others on the road), to try the one-click extension
    const tIst = ewbApi.istDate(new Date());
    const onRoad = db.prepare(`SELECT g.id FROM grs g WHERE g.status = 'IN_TRANSIT' AND COALESCE(g.ewaybill_no,'') <> '' AND g.ewaybill_no NOT LIKE '%000' ORDER BY g.id LIMIT 2`).all();
    const inGodown = db.prepare(`SELECT g.id FROM grs g WHERE g.status IN ('BOOKED','AT_BRANCH','ARRIVED') AND COALESCE(g.ewaybill_no,'') <> '' AND g.ewaybill_no NOT LIKE '%000' ORDER BY g.id DESC LIMIT 1`).all();
    [...onRoad, ...inGodown].forEach((x) => db.prepare('UPDATE grs SET ewaybill_expiry = ? WHERE id = ?').run(tIst, x.id));
    db.prepare("UPDATE branches SET pin = CASE code WHEN 'DEL' THEN '110036' WHEN 'MUM' THEN '421302' WHEN 'BLR' THEN '562111' WHEN 'HO' THEN '110001' ELSE pin END WHERE pin IS NULL").run();
    ewbApi.expiring({ dates: [tIst] }).forEach((r, i) => { if (r.loc.branchId !== r.g.dest_branch_id) ewbApi.rememberKm(r.loc.branchId, r.g.dest_branch_id, [1450, 980, 640][i % 3]); else ewbApi.rememberKm(r.g.dest_branch_id, r.g.dest_branch_id, 25); });
    // Vehicle tracking in Simulator mode: branch locations and one truck on the road since this morning
    const trk = require('../src/lib/tracking');
    [['HO', 28.6139, 77.2090], ['DEL', 28.7980, 77.1346], ['MUM', 19.2813, 73.0483], ['AMD', 22.9937, 72.5005], ['BLR', 13.2847, 77.3713], ['CHN', 13.2333, 80.1667], ['KOL', 22.5550, 88.2290]]
      .forEach(([c, la, ln]) => db.prepare('UPDATE branches SET lat = ?, lng = ? WHERE code = ?').run(la, ln, c));
    trk.saveConfig({ mode: 'SIMULATOR' }, 1);
    const mfTrk = db.prepare(`SELECT m.id, m.from_branch_id, m.to_branch_id, v.number vno FROM manifests m LEFT JOIN vehicles v ON v.id = m.vehicle_id WHERE m.status = 'DISPATCHED' AND m.cancelled = 0 ORDER BY m.id DESC LIMIT 1`).get();
    if (mfTrk) {
      const tp = await trk.start({ manifestId: mfTrk.id, vehicleNo: mfTrk.vno, driverName: 'Suresh Yadav', mobile: '9999000002', fromBranchId: mfTrk.from_branch_id, toBranchId: mfTrk.to_branch_id }, 1);
      const sim0 = trk.simulator(); const realNow = sim0.now;
      db.prepare(`UPDATE tracking_trips SET started_at = datetime('now','localtime','-9 hours') WHERE id = ?`).run(tp.id);
      await trk.locate(tp.id);
      for (let hr = 1; hr <= 9; hr++) { sim0.now = () => new Date(Date.now() - (9 - hr) * 3600000); await trk.locate(tp.id); }
      sim0.now = realNow;
    }

    await post('/switch-branch', { branch_id: br('HO') });
    console.log(`Test data ready: ${db.prepare('SELECT COUNT(*) n FROM grs').get().n} GRs, bills, receipts and lorry hire in ${process.env.DATA_DIR}`);
    server.close(); process.exit(0);
  } catch (e) { console.error('Could not create test data:', e.message); server.close(); process.exit(1); }
})();
