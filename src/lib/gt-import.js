// GreenTrans "GR Register" export (GrRegister*.xlsx), uploaded exactly as GreenTrans gives it.
// Brings in GRs, line-haul manifests with their lorry hire challans, door-delivery runs (DRS) with their hire,
// delivery / POD status and the GreenTrans bill and money-receipt numbers — operations only:
// everything is marked acc_hold = 1, so nothing reaches the ledgers, TDS, GST, billing or payments until released.
const db = require('../db');
const h = require('./helpers');
const acc = require('./accounts');
const imp = require('./imports');

const addCol = (t, c, d) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
addCol('grs', 'acc_hold', 'INTEGER NOT NULL DEFAULT 0'); // 1 = imported, kept out of accounts until released
addCol('grs', 'gt_import', 'INTEGER NOT NULL DEFAULT 0');
addCol('grs', 'dest_station', 'TEXT');
addCol('grs', 'pickup_point', 'TEXT');
addCol('grs', 'delivery_point', 'TEXT');
addCol('grs', 'gt_bill_no', 'TEXT');
['load_type', 'delivery_type', 'invoice_date', 'packing'].forEach((c) => addCol('grs', c, 'TEXT'));
addCol('grs', 'gt_ref', 'TEXT'); // JSON: GreenTrans bill / receipt / entry details
addCol('lhcs', 'acc_hold', 'INTEGER NOT NULL DEFAULT 0');
addCol('lhcs', 'hire_kind', 'TEXT'); // NULL = line haul, DOOR_DELIVERY = local delivery vehicle hire
addCol('lhcs', 'gt_ref', 'TEXT');
addCol('drs', 'lhc_id', 'INTEGER REFERENCES lhcs(id)');
db.exec(`CREATE TABLE IF NOT EXISTS gt_documents (
  id INTEGER PRIMARY KEY, gr_id INTEGER NOT NULL REFERENCES grs(id), kind TEXT NOT NULL, url TEXT NOT NULL UNIQUE, file_name TEXT, attachment_id INTEGER,
  created_at TEXT DEFAULT (datetime('now','localtime')));
CREATE INDEX IF NOT EXISTS ix_gt_documents_gr ON gt_documents(gr_id);
CREATE INDEX IF NOT EXISTS ix_grs_gt_bill ON grs(gt_bill_no);`);

const S = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const N = (v) => { const x = imp.num(v); return Number.isFinite(x) ? x : 0; };
const D = (v) => { const x = imp.toDate(v); return x && x !== 'BAD' ? x : null; };
const T = (v) => (/^\d{1,2}:\d{2}$/.test(S(v)) ? S(v).padStart(5, '0') : null);
const at = (d, t) => (d ? `${d} ${t || '12:00'}:00` : null);
const stripCode = (s) => S(s).replace(/-0{3,}\d+$/, '').trim(); // "TUAREG MARKETING - CHENNAI-0000000135" → without the GreenTrans code
const GSTIN = (v) => { const s = S(v).toUpperCase(); return imp.GSTIN_RE.test(s) ? s : (s || null); };
const MON = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
function enteredOn(v) { // "Jul  1 2026 11:35AM"
  const m = S(v).match(/^([A-Z][a-z]{2}) (\d{1,2}) (\d{4}) (\d{1,2}):(\d{2})(AM|PM)$/); if (!m) return null;
  let hr = Number(m[4]) % 12; if (m[6] === 'PM') hr += 12;
  return `${m[3]}-${MON[m[1]]}-${m[2].padStart(2, '0')} ${String(hr).padStart(2, '0')}:${m[5]}:00`;
}

// GreenTrans column names, as in the export (label = column header)
const C = (k, req) => [k, k, 'text', req ? 1 : 0];
const COLS = ['grno', 'grdt', 'origin', 'pickuppoint', 'destination', 'deliverypoint', 'collectionbranch', 'grtype', 'billto', 'customergstno', 'cngr', 'consignorgstno', 'cnge', 'consigneegstno',
  'goods', 'packing', 'bookedpckgs', 'actualweight', 'chargedweight', 'loadtype', 'deliverydate', 'deliverytime', 'invoiceno', 'inovicedt', 'goodsvalue', 'ewaybillno', 'ewaybillvalidupto',
  'grrate', 'freight', 'oamount', 'subtotal', 'gst', 'totalamount', 'advance', 'dlvtype', 'enteredon',
  'manifestno', 'manifestdt', 'manifesttime', 'manifestfrom', 'manifestto', 'vehicleno', 'pckgsdispatched', 'lhcno', 'vendorname', 'lhcamt', 'lorryhireadvance', 'lorryhiretdsamount', 'lorryhirebalance',
  'manifestarrivedon', 'manifestarrivaltime',
  'doordeliverymanifestno', 'doordeliverymanifestdt', 'doordeliverymanifesttime', 'doordeliverymanifestfrom', 'doordeliveryvehicleno', 'doordeliverypckgsdispatched', 'doordeliverylhcno', 'DRSVendorName',
  'doordeliverylorryhire', 'doordeliverylorryhireadvance', 'doordeliverylorryhirebalance', 'doordeliverylorryhireadvancepaid', 'doordeliverylorryhirebalancepaid',
  'deliverystatus', 'podimagestatus', 'PodImagePath', 'OtherDocImagePath', 'instockpckgs',
  'billstatus', 'bookingbillingbranch', 'bookingbillno', 'bookingbilldt', 'bookingbillsubmissiondt', 'bookingbillamount', 'recdamount', 'rebateamount', 'mrno', 'mrdt']
  .map((k) => C(k, ['grno', 'grdt', 'origin', 'destination', 'grtype'].includes(k)));
// Columns that describe the GR itself (repeated rows of one GR may differ only in the document link)
const SAME = COLS.map((c) => c[0]).filter((k) => !['PodImagePath', 'OtherDocImagePath'].includes(k));

const exists = (sql, ...p) => !!db.prepare(sql).get(...p);
const numCols = ['bookedpckgs', 'actualweight', 'chargedweight', 'goodsvalue', 'grrate', 'freight', 'oamount', 'subtotal', 'gst', 'totalamount', 'lhcamt', 'lorryhireadvance', 'lorryhiretdsamount',
  'lorryhirebalance', 'doordeliverylorryhire', 'doordeliverylorryhireadvance', 'doordeliverylorryhirebalance', 'instockpckgs'];

// ---------- masters, found or created ----------
function branchCode(name) {
  const clean = name.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const parts = name.toUpperCase().split(/[_\s-]+/).map((p) => p.replace(/[^A-Z0-9]/g, '')).filter(Boolean);
  const tries = [parts.length > 1 ? (parts[0].slice(0, 3) + parts[1].slice(0, 2)) : clean.slice(0, 5), clean.slice(0, 5)];
  for (const t of tries) if (t.length >= 2 && !exists('SELECT 1 FROM branches WHERE UPPER(code) = ?', t)) return t;
  for (let i = 1; i < 100; i++) { const t = clean.slice(0, 3) + String(i).padStart(2, '0'); if (!exists('SELECT 1 FROM branches WHERE UPPER(code) = ?', t)) return t; }
  return 'B' + Date.now().toString(36).slice(-4).toUpperCase();
}
const findBranch = (name) => db.prepare('SELECT id FROM branches WHERE UPPER(name) = UPPER(?) OR UPPER(code) = UPPER(?)').get(name, name);
function seqCode(table, prefix) {
  const r = db.prepare(`SELECT code FROM ${table} WHERE code LIKE ? ORDER BY LENGTH(code) DESC, code DESC LIMIT 1`).get(prefix + '%');
  return prefix + String((r ? Number(r.code.slice(prefix.length)) || 0 : 0) + 1).padStart(4, '0');
}
const findCustomer = (name, gstin) => (gstin && (db.prepare('SELECT id FROM customers WHERE gstin = ? AND UPPER(name) = UPPER(?)').get(gstin, name) || db.prepare('SELECT id FROM customers WHERE gstin = ?').get(gstin)))
  || db.prepare('SELECT id FROM customers WHERE UPPER(name) = UPPER(?)').get(name);
const NO_VENDOR = 'VENDOR NOT NAMED IN GREENTRANS';
const findVendor = (name) => db.prepare('SELECT id FROM vendors WHERE UPPER(TRIM(name)) = UPPER(?)').get(name);
const findVehicle = (no) => db.prepare(`SELECT id FROM vehicles WHERE REPLACE(UPPER(number),' ','') = ?`).get(no);

function makers(stats) {
  const cache = new Map();
  const memo = (k, f) => { if (!cache.has(k)) cache.set(k, f()); return cache.get(k); };
  return {
    branch: (name) => memo('b' + name.toUpperCase(), () => {
      const f = findBranch(name); if (f) return f.id;
      stats.branches.push(name);
      return db.prepare(`INSERT INTO branches(code, name, type) VALUES (?,?, 'BRANCH')`).run(branchCode(name), name).lastInsertRowid;
    }),
    customer: (name, gstin) => memo('c' + (gstin || '') + name.toUpperCase(), () => {
      const f = findCustomer(name, gstin); if (f) return f.id;
      stats.customers.push(name);
      const state = gstin && imp.GSTIN_RE.test(gstin) ? acc.STATE_CODES[gstin.slice(0, 2)] || null : null;
      return db.prepare('INSERT INTO customers(code, name, gstin, pan, state) VALUES (?,?,?,?,?)').run(seqCode('customers', 'GTC'), name, gstin, gstin && imp.GSTIN_RE.test(gstin) ? gstin.slice(2, 12) : null, state).lastInsertRowid;
    }),
    vendor: (name) => memo('v' + name.toUpperCase(), () => {
      const f = findVendor(name); if (f) return f.id;
      stats.vendors.push(name);
      return db.prepare(`INSERT INTO vendors(code, name, type) VALUES (?,?, 'TRANSPORTER')`).run(seqCode('vendors', 'GTV'), name).lastInsertRowid;
    }),
    vehicle: (no, vendorId) => (no ? memo('h' + no, () => {
      const f = findVehicle(no); if (f) return f.id;
      stats.vehicles++;
      return db.prepare(`INSERT INTO vehicles(number, ownership, vendor_id) VALUES (?, 'MARKET', ?)`).run(no, vendorId || null).lastInsertRowid;
    }) : null),
  };
}
const vehNo = (v) => S(v).toUpperCase().replace(/[\s-]/g, '') || null;

// ---------- reading the file ----------
// One GR may sit on several rows (one per scanned document). Group them.
function groupRows(rows) {
  const by = new Map();
  rows.forEach((r) => { const k = S(r.d.grno); if (!k) return; if (!by.has(k)) by.set(k, []); by.get(k).push(r); });
  return by;
}
function check(d, e) {
  ['grdt', 'deliverydate', 'manifestdt', 'manifestarrivedon', 'doordeliverymanifestdt'].forEach((k) => { if (S(d[k]) && imp.toDate(d[k]) === 'BAD') e.push(`${k}: "${d[k]}" is not a date`); });
  numCols.forEach((k) => { if (S(d[k]) && !Number.isFinite(imp.num(d[k]))) e.push(`${k}: "${d[k]}" is not a number`); });
  const type = S(d.grtype).toUpperCase();
  if (d.grtype && !['TBB', 'FOC'].includes(type)) e.push(`grtype "${d.grtype}" — only TBB and FOC are known`);
  if (type === 'TBB' && !S(d.billto)) e.push('TBB GR without a billto party');
  if (S(d.manifestno) && !S(d.manifestto)) e.push('Manifest without manifestto');
  if (S(d.lhcno) && !S(d.vendorname)) e.push('LHC without vendorname');
  if (S(d.doordeliverymanifestno) && !S(d.doordeliverymanifestfrom)) e.push('Door-delivery manifest without its branch');
  if (S(d.manifestno) && !D(d.manifestdt)) e.push('Manifest without manifestdt');
  if (S(d.doordeliverymanifestno) && !D(d.doordeliverymanifestdt)) e.push('Door-delivery manifest without its date');
  const gr = S(d.grno);
  if (gr) { const ex = db.prepare('SELECT gt_import FROM grs WHERE gr_no = ?').get(gr); if (ex && !ex.gt_import) e.push('GR no. already entered in the ERP itself (not from GreenTrans)'); }
}

imp.register('gt_gr_register', {
  label: 'GreenTrans GR Register — as exported (operations only, accounts on hold)',
  note: 'Upload GreenTrans’s GR Register Excel exactly as downloaded. Creates the GRs, line-haul manifests with their lorry hire challans, door-delivery runs (DRS) with their vehicle hire, delivery and POD status, and missing branches, billing parties, lorry owners and vehicles. GreenTrans bill and money-receipt numbers are kept on each GR. Nothing is posted: GRs and challans stay out of the ledgers, TDS, GST, billing and lorry-hire payments until released. Uploading a later or fuller register updates the GRs already brought in.',
  cols: COLS,
  sample: [],
  previewCols: ['grno', 'grdt', 'origin', 'destination', 'grtype', 'billto', 'cnge', 'bookedpckgs', 'chargedweight', 'freight', 'totalamount', 'manifestno', 'lhcno', 'lhcamt', 'doordeliverymanifestno', 'doordeliverylhcno', 'deliverystatus', 'bookingbillno', 'mrno'],
  rowCheck(d, e) { check(d, e); },
  groupCheck(rows) {
    groupRows(rows).forEach((rs) => {
      if (rs.length < 2) return;
      const first = rs[0].d;
      rs.slice(1).forEach((r) => {
        const diff = SAME.filter((k) => S(r.d[k]) !== S(first[k]));
        if (diff.length) r.errors.push(`Same GR as line ${rs[0].line} but different ${diff.slice(0, 4).join(', ')}`);
        else r.note = `Extra document for GR on line ${rs[0].line}`;
      });
      const bad = rs.filter((r) => r.errors.some((e) => e.startsWith('Same GR as line'))).map((r) => r.line);
      if (bad.length) rs[0].errors.push(`GR repeats on line ${bad.join(', ')} with different details — fix in GreenTrans and export again`);
    });
  },
  summary(rows) {
    const good = rows.filter((r) => !r.errors.length); const g = [...groupRows(good).values()].map((rs) => rs[0].d);
    const set = (f) => new Set(g.map(f).filter(Boolean));
    const brNames = new Set([...set((d) => S(d.origin)), ...set((d) => S(d.manifestfrom)), ...set((d) => S(d.manifestto)), ...set((d) => S(d.doordeliverymanifestfrom))]);
    const newBr = [...brNames].filter((n) => !findBranch(n));
    const cust = new Map(); g.filter((d) => S(d.billto)).forEach((d) => cust.set(S(d.billto) + '|' + GSTIN(d.customergstno), [S(d.billto), GSTIN(d.customergstno)]));
    const newCust = [...cust.values()].filter(([n, gs]) => !findCustomer(n, gs)).map(([n]) => n);
    const vend = new Set([...set((d) => S(d.vendorname)), ...set((d) => S(d.DRSVendorName))]); const newVend = [...vend].filter((n) => !findVendor(n));
    const lh = new Map(); g.forEach((d) => { if (S(d.lhcno)) lh.set(S(d.lhcno), d); });
    const already = g.filter((d) => exists('SELECT 1 FROM grs WHERE gr_no = ?', S(d.grno))).length;
    const dates = [...set((d) => D(d.grdt))].sort();
    return [
      `${g.length} GRs${dates.length ? ` booked ${h.fmtDate(dates[0])} to ${h.fmtDate(dates[dates.length - 1])}` : ''} on ${good.length} rows${already ? ` — ${already} already brought in earlier will be updated` : ''}`,
      `${set((d) => S(d.manifestno)).size} line-haul manifests with ${lh.size} lorry hire challans; ${set((d) => S(d.doordeliverymanifestno)).size} door-delivery runs with ${set((d) => S(d.doordeliverylhcno)).size} delivery-vehicle challans`,
      `Status as in GreenTrans: ${['DELIVERED', 'IN STOCK'].map((s) => `${g.filter((d) => S(d.deliverystatus).toUpperCase() === s).length} ${s.toLowerCase()}`).join(', ')}, ${g.filter((d) => /^undelivered/i.test(S(d.deliverystatus))).length} undelivered`,
      `${g.filter((d) => S(d.bookingbillno)).length} GRs carry a GreenTrans bill number (not billed again here); ${g.filter((d) => S(d.grtype).toUpperCase() === 'TBB' && !S(d.bookingbillno)).length} TBB GRs are not billed in GreenTrans`,
      `${good.filter((r) => S(r.d.OtherDocImagePath) || S(r.d.PodImagePath)).length} scanned documents listed (files to be attached when you send them)`,
      newBr.length ? `New branches to be created (${newBr.length}): ${newBr.join(', ')}` : 'All branches already exist',
      newCust.length ? `New billing parties (${newCust.length}): ${newCust.join(', ')}` : 'All billing parties already exist',
      newVend.length ? `New lorry owners / vendors: ${newVend.length}` : 'All lorry owners already exist',
      ...(() => { const one = [...lh.values()].filter((d) => N(d.lhcamt) === 1).map((d) => S(d.lhcno)); return one.length ? [`⚠ ${one.length} challans have hire amount ₹1 in GreenTrans (placeholder) — correct them before releasing to accounts: ${one.slice(0, 12).join(', ')}${one.length > 12 ? '…' : ''}`] : []; })(),
      ...(() => { const nv = [...set((d) => (S(d.doordeliverylhcno) && !S(d.DRSVendorName) ? S(d.doordeliverylhcno) : null))]; return nv.length ? [`⚠ ${nv.length} door-delivery challans have no vendor name in GreenTrans (${nv.join(', ')}) — they go under "${NO_VENDOR}"; correct before releasing to accounts`] : []; })(),
      `${g.filter((d) => N(d.freight) === 0 && S(d.grtype).toUpperCase() === 'TBB').length} TBB GRs have freight 0 in GreenTrans (billed at bill level)`,
      'Accounts: nothing is posted. All these GRs and challans are marked "accounts on hold".',
    ];
  },
  commit(rows, req) { return commit(rows, req); },
}, { title: 'From GreenTrans reports (upload the export as it is)', note: 'No template needed — the report’s own columns are read.', kinds: [] });
const RANK = { BOOKED: 0, AT_BRANCH: 1, IN_TRANSIT: 2, ARRIVED: 3, OUT_FOR_DELIVERY: 4, DELIVERED: 5 };

function commit(rows, req) {
  const uid = req.session?.user?.id || null;
  const stats = { branches: [], customers: [], vendors: [], vehicles: 0 };
  const mk = makers(stats);
  const groups = groupRows(rows);
  const branchNames = new Set(); groups.forEach((rs) => { const d = rs[0].d; [d.origin, d.manifestfrom, d.manifestto, d.doordeliverymanifestfrom].map(S).filter(Boolean).forEach((n) => branchNames.add(n.toUpperCase())); });
  const isBranch = (name) => !!name && (branchNames.has(name.toUpperCase()) || !!findBranch(name));
  let added = 0; let updated = 0;
  const manifests = new Map(); const drss = new Map(); const lhcs = new Map(); const ddLhcs = new Map();
  const ev = db.prepare('INSERT INTO gr_events(gr_id, event, branch_id, details, user_id, at) VALUES (?,?,?,?,?,?)');
  const addEvent = (grId, event, br, details, when) => { if (!exists('SELECT 1 FROM gr_events WHERE gr_id = ? AND event = ? AND IFNULL(details,\'\') = ?', grId, event, details || '')) ev.run(grId, event, br || null, details || null, uid, when || h.nowLocal()); };

  groups.forEach((rs, grNo) => {
    const d = rs[0].d;
    const origin = mk.branch(S(d.origin));
    const lhFrom = S(d.manifestfrom) ? mk.branch(S(d.manifestfrom)) : null;
    const lhTo = S(d.manifestto) ? mk.branch(S(d.manifestto)) : null;
    const ddBr = S(d.doordeliverymanifestfrom) ? mk.branch(S(d.doordeliverymanifestfrom)) : null;
    const destName = S(d.destination);
    const dest = isBranch(destName) ? mk.branch(destName) : (ddBr || lhTo || origin);
    const type = S(d.grtype).toUpperCase();
    const customer = S(d.billto) ? mk.customer(stripCode(d.billto), GSTIN(d.customergstno)) : null;
    // status, kept as GreenTrans shows it
    const ds = S(d.deliverystatus); const delivered = /^delivered$/i.test(ds); const undelivered = /^undelivered/i.test(ds);
    const lhArrived = !!D(d.manifestarrivedon);
    let status; let current;
    if (delivered) { status = 'DELIVERED'; current = ddBr || dest; }
    else if (undelivered) { status = 'ARRIVED'; current = ddBr || dest; }
    else if (S(d.doordeliverymanifestno)) { status = 'OUT_FOR_DELIVERY'; current = ddBr; }
    else if (S(d.manifestno)) { if (lhArrived) { status = lhTo === dest ? 'ARRIVED' : 'AT_BRANCH'; current = lhTo; } else { status = 'IN_TRANSIT'; current = null; } }
    else { status = 'BOOKED'; current = origin; }
    const delAt = delivered ? at(D(d.deliverydate), T(d.deliverytime)) : null;
    const podIn = delivered && !/not uploaded/i.test(S(d.podimagestatus));
    const freight = N(d.freight); const other = N(d.oamount); const sub = N(d.subtotal) || h.r2(freight + other); const gst = N(d.gst);
    const ref = { entered_on: enteredOn(d.enteredon), grtype: type, bill_status: S(d.billstatus) || null, bill_branch: S(d.bookingbillingbranch) || null, bill_no: S(d.bookingbillno) || null,
      bill_date: S(d.bookingbilldt) || null, bill_submitted: S(d.bookingbillsubmissiondt) || null, bill_amount: S(d.bookingbillamount) || null, received: N(d.recdamount), rebate: N(d.rebateamount),
      mr_no: S(d.mrno) || null, mr_date: S(d.mrdt) || null, delivery_status: ds, in_stock_pkgs: N(d.instockpckgs), pod_status: S(d.podimagestatus) || null,
      packing: S(d.packing) || null, load_type: S(d.loadtype) || null, delivery_type: S(d.dlvtype) || null, invoice_date: S(d.inovicedt) || null };
    const vals = {
      gr_date: D(d.grdt), origin_branch_id: origin, dest_branch_id: dest, customer_id: customer, payment_type: 'TBB',
      consignor_name: stripCode(d.cngr) || '—', consignor_gstin: GSTIN(d.consignorgstno), consignee_name: stripCode(d.cnge) || '—', consignee_gstin: GSTIN(d.consigneegstno),
      invoice_no: S(d.invoiceno) || null, invoice_value: N(d.goodsvalue), ewaybill_no: S(d.ewaybillno) || null, ewaybill_expiry: D(d.ewaybillvalidupto), goods_desc: S(d.goods) || null,
      packages: N(d.bookedpckgs), actual_weight: N(d.actualweight), charged_weight: N(d.chargedweight) || N(d.actualweight), rate: N(d.grrate), freight, other_charges: other,
      sub_total: sub, gst_rate: 0, gst_paid_by: 'CONSIGNOR', gst_amount: gst, total: N(d.totalamount) || h.r2(sub + gst),
      dest_station: destName || null, pickup_point: S(d.pickuppoint) || null, delivery_point: S(d.deliverypoint) || null,
      load_type: S(d.loadtype).toUpperCase() || null, delivery_type: S(d.dlvtype) || null, packing: S(d.packing) || null, invoice_date: D(S(d.inovicedt).split(',')[0]),
      gt_bill_no: S(d.bookingbillno) || null, gt_ref: JSON.stringify(ref),
      remarks: [type === 'FOC' ? 'FOC (free of charge) in GreenTrans' : '', undelivered ? ds : ''].filter(Boolean).join(' · ') || 'Imported from GreenTrans GR register',
    };
    const old = db.prepare('SELECT * FROM grs WHERE gr_no = ?').get(grNo);
    let grId;
    if (old) {
      // a later register: update details; status only moves forward
      const forward = (RANK[status] ?? 0) >= (RANK[old.status] ?? 0) || undelivered;
      const cols = Object.keys(vals);
      db.prepare(`UPDATE grs SET ${cols.map((c) => c + ' = ?').join(', ')}${forward ? ', status = ?, current_branch_id = ?, delivered_at = ?, pod_status = CASE WHEN pod_file IS NULL THEN ? ELSE pod_status END, pod_date = COALESCE(pod_date, ?)' : ''}, acc_hold = 1, gt_import = 1 WHERE id = ?`)
        .run(...cols.map((c) => vals[c]), ...(forward ? [status, current, delAt, podIn ? 'RECEIVED' : 'PENDING', podIn ? D(d.deliverydate) : null] : []), old.id);
      grId = old.id; updated++;
    } else {
      const all = { gr_no: grNo, ...vals, current_branch_id: current, status, delivered_at: delAt, pod_status: podIn ? 'RECEIVED' : 'PENDING', pod_date: podIn ? D(d.deliverydate) : null,
        pod_remarks: podIn ? 'POD scanned in GreenTrans' : null, cancelled: 0, created_by: uid, acc_hold: 1, gt_import: 1 };
      const cols = Object.keys(all);
      grId = db.prepare(`INSERT INTO grs (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => all[c])).lastInsertRowid;
      added++;
    }
    addEvent(grId, 'BOOKED', origin, 'GreenTrans GR', ref.entered_on || at(vals.gr_date));
    // scanned documents
    rs.forEach((r) => [['POD', r.d.PodImagePath], ['DOC', r.d.OtherDocImagePath]].forEach(([kind, url]) => {
      url = S(url); if (!url) return;
      db.prepare('INSERT OR IGNORE INTO gt_documents(gr_id, kind, url, file_name) VALUES (?,?,?,?)').run(grId, kind, url, url.split('/').pop());
    }));
    // line-haul manifest
    if (S(d.manifestno)) {
      const no = S(d.manifestno);
      if (!manifests.has(no)) manifests.set(no, { no, date: D(d.manifestdt), time: T(d.manifesttime), from: lhFrom || origin, to: lhTo, veh: vehNo(d.vehicleno), arrived: lhArrived ? at(D(d.manifestarrivedon), T(d.manifestarrivaltime)) : null, grs: [], vendor: S(d.vendorname) });
      const m = manifests.get(no); m.grs.push({ grId, pkgs: N(d.pckgsdispatched) || vals.packages, status });
      if (!m.arrived && lhArrived) m.arrived = at(D(d.manifestarrivedon), T(d.manifestarrivaltime));
      if (S(d.lhcno)) {
        const l = S(d.lhcno);
        if (!lhcs.has(l)) lhcs.set(l, { no: l, vendor: S(d.vendorname), veh: vehNo(d.vehicleno), hire: N(d.lhcamt), adv: N(d.lorryhireadvance), tds: N(d.lorryhiretdsamount), bal: N(d.lorryhirebalance), manifests: [] });
        if (!lhcs.get(l).manifests.includes(no)) lhcs.get(l).manifests.push(no);
      }
    }
    // door-delivery run
    if (S(d.doordeliverymanifestno)) {
      const no = S(d.doordeliverymanifestno);
      if (!drss.has(no)) drss.set(no, { no, date: D(d.doordeliverymanifestdt), time: T(d.doordeliverymanifesttime), br: ddBr, veh: vehNo(d.doordeliveryvehicleno), person: S(d.DRSVendorName) || null, lhc: S(d.doordeliverylhcno) || null, items: [] });
      drss.get(no).items.push({ grId, result: delivered ? 'DELIVERED' : undelivered ? 'UNDELIVERED' : null, remarks: undelivered ? ds : null, when: delAt });
      if (S(d.doordeliverylhcno)) {
        const l = S(d.doordeliverylhcno);
        if (!ddLhcs.has(l)) ddLhcs.set(l, { no: l, vendor: S(d.DRSVendorName) || NO_VENDOR, veh: vehNo(d.doordeliveryvehicleno), br: ddBr, hire: N(d.doordeliverylorryhire), adv: N(d.doordeliverylorryhireadvance),
          bal: N(d.doordeliverylorryhirebalance), advPaid: N(d.doordeliverylorryhireadvancepaid), balPaid: N(d.doordeliverylorryhirebalancepaid), runs: [], date: D(d.doordeliverymanifestdt) });
        const x = ddLhcs.get(l); if (!x.runs.includes(no)) x.runs.push(no); if (D(d.doordeliverymanifestdt) < x.date) x.date = D(d.doordeliverymanifestdt);
      }
    }
    if (delivered) addEvent(grId, 'DELIVERED', current, S(d.doordeliverymanifestno) ? `DRS ${S(d.doordeliverymanifestno)}` : 'GreenTrans', delAt);
    if (undelivered) addEvent(grId, 'UNDELIVERED', current, ds, at(D(d.doordeliverymanifestdt), T(d.doordeliverymanifesttime)));
  });

  // manifests: arrived if GreenTrans recorded the arrival, or every GR on it has moved on (on a DRS or delivered)
  manifests.forEach((m) => {
    const vendorId = m.vendor ? mk.vendor(m.vendor) : null; const vehId = mk.vehicle(m.veh, vendorId);
    const movedOn = m.grs.every((x) => ['DELIVERED', 'OUT_FOR_DELIVERY', 'ARRIVED', 'AT_BRANCH'].includes(x.status));
    const arrived = m.arrived || (movedOn ? null : undefined);
    const st = arrived !== undefined ? 'ARRIVED' : 'DISPATCHED';
    const ex = db.prepare('SELECT * FROM manifests WHERE manifest_no = ?').get(m.no);
    const remark = st === 'ARRIVED' && !m.arrived ? 'GreenTrans: arrival not recorded; its GRs were delivered or sent out for delivery' : 'Imported from GreenTrans';
    let id;
    if (ex) { id = ex.id; if (ex.status !== 'ARRIVED' && st === 'ARRIVED') db.prepare(`UPDATE manifests SET status = 'ARRIVED', arrived_at = ?, arrival_remarks = ? WHERE id = ?`).run(m.arrived || null, remark, id); }
    else id = db.prepare(`INSERT INTO manifests(manifest_no, manifest_date, from_branch_id, to_branch_id, vehicle_id, status, dispatched_at, arrived_at, arrival_remarks, remarks, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(m.no, m.date, m.from, m.to, vehId, st, at(m.date, m.time), st === 'ARRIVED' ? m.arrived : null, st === 'ARRIVED' ? remark : null, 'Imported from GreenTrans', uid).lastInsertRowid;
    m.id = id;
    m.grs.forEach((x) => {
      db.prepare('INSERT OR IGNORE INTO manifest_items(manifest_id, gr_id, received, received_packages) VALUES (?,?,?,?)').run(id, x.grId, st === 'ARRIVED' ? 1 : 0, st === 'ARRIVED' ? x.pkgs : null);
      if (st === 'ARRIVED') db.prepare('UPDATE manifest_items SET received = 1, received_packages = COALESCE(received_packages, ?) WHERE manifest_id = ? AND gr_id = ?').run(x.pkgs, id, x.grId);
      addEvent(x.grId, 'DESPATCHED', m.from, `Manifest ${m.no}`, at(m.date, m.time));
      if (m.arrived) addEvent(x.grId, 'ARRIVED', m.to, `Manifest ${m.no}`, m.arrived);
    });
  });
  // lorry hire challans (line haul), held from accounts
  const upLhc = (no, v) => {
    const ex = db.prepare('SELECT id, acc_hold FROM lhcs WHERE lhc_no = ?').get(no);
    const cols = Object.keys(v);
    if (ex) { if (ex.acc_hold) db.prepare(`UPDATE lhcs SET ${cols.map((c) => c + ' = ?').join(', ')} WHERE id = ?`).run(...cols.map((c) => v[c]), ex.id); return ex.id; }
    return db.prepare(`INSERT INTO lhcs (lhc_no, ${cols.join(',')}, created_by) VALUES (?, ${cols.map(() => '?').join(',')}, ?)`).run(no, ...cols.map((c) => v[c]), uid).lastInsertRowid;
  };
  let nLhc = 0;
  lhcs.forEach((l) => {
    const m = manifests.get(l.manifests[0]); const vendorId = mk.vendor(l.vendor);
    upLhc(l.no, { lhc_date: m.date, manifest_id: m.id, vendor_id: vendorId, vehicle_id: mk.vehicle(l.veh, vendorId), from_branch_id: m.from, to_branch_id: m.to,
      hire_amount: l.hire, tds_amount: l.tds, tds_rate: l.hire ? h.r2(l.tds * 100 / l.hire) : 0, net_payable: h.r2(l.hire - l.tds), advance_amount: l.adv, advance_paid: 0, balance_paid: 0,
      status: 'OPEN', acc_hold: 1, gt_ref: JSON.stringify({ advance: l.adv, tds: l.tds, balance: l.bal, manifests: l.manifests, placeholder: l.hire === 1 }),
      remarks: `Imported from GreenTrans${l.manifests.length > 1 ? ' · covers manifests ' + l.manifests.join(', ') : ''}${l.hire === 1 ? ' · hire ₹1 in GreenTrans (placeholder) — correct before release' : ''}` });
    nLhc++;
  });
  ddLhcs.forEach((l) => {
    const vendorId = mk.vendor(l.vendor);
    l.id = upLhc(l.no, { lhc_date: l.date, manifest_id: null, vendor_id: vendorId, vehicle_id: mk.vehicle(l.veh, vendorId), from_branch_id: l.br, to_branch_id: l.br,
      hire_amount: l.hire, tds_amount: 0, tds_rate: 0, net_payable: l.hire, advance_amount: l.adv, advance_paid: 0, balance_paid: 0, status: 'OPEN', acc_hold: 1, hire_kind: 'DOOR_DELIVERY',
      gt_ref: JSON.stringify({ advance: l.adv, balance: l.bal, advance_paid: l.advPaid, balance_paid: l.balPaid, runs: l.runs }),
      remarks: `Door-delivery vehicle hire from GreenTrans · ${l.runs.length} run${l.runs.length > 1 ? 's' : ''}: ${l.runs.join(', ')}${l.advPaid ? ` · advance paid ₹${l.advPaid} in GreenTrans` : ''}` });
    nLhc++;
  });
  // door-delivery runs
  drss.forEach((r) => {
    const lhcId = r.lhc ? ddLhcs.get(r.lhc)?.id || null : null;
    const ex = db.prepare('SELECT id FROM drs WHERE drs_no = ?').get(r.no);
    const id = ex ? ex.id : db.prepare(`INSERT INTO drs(drs_no, drs_date, branch_id, vehicle_no, delivery_person, status, remarks, lhc_id, created_by) VALUES (?,?,?,?,?, 'OUT', ?, ?, ?)`)
      .run(r.no, r.date, r.br, r.veh, r.person, 'Imported from GreenTrans', lhcId, uid).lastInsertRowid;
    if (ex && lhcId) db.prepare('UPDATE drs SET lhc_id = ? WHERE id = ?').run(lhcId, id);
    r.items.forEach((x) => {
      db.prepare('INSERT OR IGNORE INTO drs_items(drs_id, gr_id) VALUES (?,?)').run(id, x.grId);
      if (x.result) db.prepare('UPDATE drs_items SET result = ?, remarks = ? WHERE drs_id = ? AND gr_id = ?').run(x.result, x.remarks, id, x.grId);
      addEvent(x.grId, 'OUT_FOR_DELIVERY', r.br, `DRS ${r.no}`, at(r.date, r.time));
    });
    const open = db.prepare('SELECT COUNT(*) n FROM drs_items WHERE drs_id = ? AND result IS NULL').get(id).n;
    if (!open) { const last = r.items.map((x) => x.when).filter(Boolean).sort().pop() || at(r.date, r.time); db.prepare(`UPDATE drs SET status = 'CLOSED', closed_at = COALESCE(closed_at, ?) WHERE id = ?`).run(last, id); }
  });
  h.audit(req, 'GT_IMPORT', 'grs', null, { grs: groups.size, added, updated, manifests: manifests.size, drs: drss.size, lhcs: nLhc, new_branches: stats.branches, new_customers: stats.customers.length, new_vendors: stats.vendors.length, new_vehicles: stats.vehicles });
  return { added, updated, extra: `${manifests.size} manifests, ${drss.size} DRS, ${nLhc} lorry hire challans (accounts on hold); new: ${stats.branches.length} branches, ${stats.customers.length} billing parties, ${stats.vendors.length} lorry owners, ${stats.vehicles} vehicles` };
}

// Held items, for the import page
function heldCounts() {
  return { grs: db.prepare('SELECT COUNT(*) n FROM grs WHERE acc_hold = 1').get().n, lhcs: db.prepare('SELECT COUNT(*) n FROM lhcs WHERE acc_hold = 1').get().n,
    hire: db.prepare('SELECT COALESCE(SUM(hire_amount),0) v FROM lhcs WHERE acc_hold = 1').get().v,
    docs: db.prepare('SELECT COUNT(*) n, SUM(attachment_id IS NULL) waiting FROM gt_documents').get() };
}
const grDocs = (grId) => db.prepare('SELECT * FROM gt_documents WHERE gr_id = ? ORDER BY id').all(grId);
module.exports = { heldCounts, grDocs };
