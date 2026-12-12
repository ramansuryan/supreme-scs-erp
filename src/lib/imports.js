// Data import from the old software: masters, opening balances, opening bills, tariffs, GR stock and pending LHCs
const ExcelJS = require('exceljs');
const db = require('../db');
const h = require('./helpers');
const acc = require('./accounts');
const tariff = require('./tariff');

const addCol = (t, c, d) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
addCol('grs', 'is_opening', 'INTEGER NOT NULL DEFAULT 0');
addCol('lhcs', 'is_opening', 'INTEGER NOT NULL DEFAULT 0');
db.exec(`CREATE TABLE IF NOT EXISTS import_batches (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, filename TEXT, rows TEXT NOT NULL, ok INTEGER NOT NULL DEFAULT 0, bad INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PREVIEW', result TEXT, created_by INTEGER REFERENCES users(id), created_at TEXT DEFAULT (datetime('now','localtime')), committed_at TEXT)`);

// ---------- parsing ----------
function parseCSV(text) {
  const rows = []; let cur = []; let f = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { f += '"'; i++; } else if (c === '"') q = false; else f += c; }
    else if (c === '"') q = true; else if (c === ',') { cur.push(f); f = ''; } else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; cur.push(f); rows.push(cur); cur = []; f = ''; } else f += c;
  }
  if (f || cur.length) { cur.push(f); rows.push(cur); }
  return rows;
}
const cellVal = (v) => {
  if (v == null) return '';
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === 'object') return v.text != null ? String(v.text) : v.result != null ? cellVal(v.result) : v.richText ? v.richText.map((r) => r.text).join('') : '';
  return String(v);
};
async function readTable(buffer, filename) {
  const name = String(filename || '').toLowerCase();
  if (name.endsWith('.xlsx')) {
    const wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(buffer); } catch (e) { return readXlsxPlain(buffer); }
    if (!wb.worksheets[0]) return readXlsxPlain(buffer);
    const ws = wb.worksheets[0]; const out = [];
    ws.eachRow({ includeEmpty: false }, (r) => { const a = []; for (let i = 1; i <= ws.columnCount; i++) a.push(cellVal(r.getCell(i).value)); out.push(a); });
    return out;
  }
  if (name.endsWith('.csv') || name.endsWith('.txt')) return parseCSV(buffer.toString('utf8').replace(/^﻿/, ''));
  throw Object.assign(new Error('type'), { userMessage: 'Upload a .csv or .xlsx file (save the Excel sheet as CSV if needed).' });
}
// Some report exports (GreenTrans' grid export) are valid Excel files that ExcelJS can't open: absolute "/xl/..." paths,
// prefixed tags (<x:row>) and a sheet file without a number. Read the first sheet's cells directly.
async function readXlsxPlain(buffer) {
  const JSZip = require('jszip'); const path = require('path').posix;
  let zip; try { zip = await JSZip.loadAsync(buffer); } catch (e) { throw Object.assign(new Error('xlsx'), { userMessage: 'This file could not be opened as Excel. Open it in Excel and save it again as .xlsx, or save it as CSV.' }); }
  const txt = async (n) => { const f = zip.file(n.replace(/^\//, '')); return f ? (await f.async('string')).replace(/^﻿/, '') : null; };
  const unpfx = (x) => x.replace(/<(\/?)\w+:/g, '<$1'); // drop namespace prefixes on tags
  const ent = (v) => v.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (m, d) => String.fromCharCode(d)).replace(/&#x([0-9a-f]+);/gi, (m, d) => String.fromCharCode(parseInt(d, 16))).replace(/&amp;/g, '&');
  const wbXml = unpfx(await txt('xl/workbook.xml') || '');
  const rid = (wbXml.match(/<sheet\b[^>]*\b(?:\w+:)?id="([^"]+)"/) || [])[1];
  const rels = unpfx(await txt('xl/_rels/workbook.xml.rels') || '');
  let target = null;
  rels.replace(/<Relationship\b[^>]*>/g, (r) => { if (r.includes(`Id="${rid}"`)) target = (r.match(/Target="([^"]+)"/) || [])[1]; return r; });
  const sheetPath = target ? (target.startsWith('/') ? target.slice(1) : path.join('xl', target)) : Object.keys(zip.files).find((n) => /^xl\/worksheets\/[^/]+\.xml$/.test(n));
  const sst = []; const ss = await txt('xl/sharedStrings.xml');
  if (ss) unpfx(ss).replace(/<si>([\s\S]*?)<\/si>/g, (m, si) => { let t = ''; si.replace(/<t\b[^>]*>([\s\S]*?)<\/t>/g, (mm, v) => { t += v; return mm; }); sst.push(ent(t)); return m; });
  const sheet = unpfx(await txt(sheetPath) || '');
  const colNo = (ref) => { let n = 0; for (const ch of ref.replace(/\d+/g, '')) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
  const out = [];
  sheet.replace(/<row\b[^>]*>([\s\S]*?)<\/row>/g, (m, row) => {
    const a = [];
    row.replace(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g, (mc, attrs, body = '') => {
      const ref = (attrs.match(/\br="([A-Z]+)\d+"/) || [])[1]; const t = (attrs.match(/\bt="(\w+)"/) || [])[1];
      const v = (body.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
      let val = '';
      if (t === 's') val = sst[Number(v)] ?? ''; else if (t === 'inlineStr') { val = ''; body.replace(/<t\b[^>]*>([\s\S]*?)<\/t>/g, (mm, x) => { val += ent(x); return mm; }); }
      else if (t === 'b') val = v === '1' ? 'TRUE' : 'FALSE'; else val = v != null ? ent(v) : '';
      const i = ref ? colNo(ref) : a.length; while (a.length < i) a.push(''); a[i] = val; return mc;
    });
    if (a.some((x) => String(x).trim())) out.push(a);
    return m;
  });
  if (!out.length) throw Object.assign(new Error('xlsx'), { userMessage: 'No rows found in the first sheet of this Excel file.' });
  return out;
}
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

// ---------- value checks ----------
function toDate(v) {
  const s = String(v || '').trim(); if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/); if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/); if (m) return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  const mon = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  m = s.match(/^(\d{1,2})[- ]([A-Za-z]{3})[a-z]*[- ](\d{2,4})$/); if (m && mon[m[2].toLowerCase()]) return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${String(mon[m[2].toLowerCase()]).padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  if (/^\d{5}$/.test(s)) { const d = new Date(Date.UTC(1899, 11, 30) + Number(s) * 86400000); return d.toISOString().slice(0, 10); } // Excel serial
  return 'BAD';
}
const num = (v) => { const s = String(v ?? '').replace(/[,₹\s]/g, ''); if (s === '') return null; const n = Number(s); return Number.isFinite(n) ? n : NaN; };
const lookup = {
  branch: (v) => db.prepare('SELECT id FROM branches WHERE UPPER(code) = UPPER(?) OR UPPER(name) = UPPER(?)').get(v, v),
  customer: (v) => db.prepare('SELECT id FROM customers WHERE UPPER(code) = UPPER(?) OR UPPER(name) = UPPER(?)').get(v, v),
  vendor: (v) => db.prepare('SELECT id FROM vendors WHERE UPPER(code) = UPPER(?) OR UPPER(name) = UPPER(?)').get(v, v),
  vehicle: (v) => db.prepare(`SELECT id FROM vehicles WHERE REPLACE(UPPER(number),' ','') = REPLACE(UPPER(?),' ','')`).get(v),
  account: (v) => db.prepare('SELECT id FROM accounts WHERE UPPER(code) = UPPER(?) OR UPPER(name) = UPPER(?)').get(v, v),
  cashbank: (v) => db.prepare(`SELECT id FROM accounts WHERE kind IN ('CASH','BANK') AND (UPPER(code) = UPPER(?) OR UPPER(name) = UPPER(?))`).get(v, v),
};
const EXTRA = {}; // history importers register here (see imports-history.js)
const STATES = Object.values(acc.STATE_CODES);
const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;

// Column spec: [key, label, type, required, extra]; types: text, upper, num, date, gstin, pan, state, pin, branch, customer, vendor, vehicle, account, enum, yesno
const T = {
  branches: { label: 'Branches', key: 'code', table: 'branches', cols: [
    ['code', 'Branch code', 'upper', 1], ['name', 'Branch name', 'text', 1], ['type', 'Type (HO/RO/HUB/BRANCH/AGENCY)', 'enum', 0, ['HO', 'RO', 'HUB', 'BRANCH', 'AGENCY']], ['city', 'City', 'text'], ['state', 'State', 'state'],
    ['address', 'Address', 'text'], ['pin', 'PIN', 'pin'], ['gstin', 'GSTIN', 'gstin'], ['phone', 'Phone', 'text']],
    sample: ['JAI', 'Jaipur', 'BRANCH', 'Jaipur', 'Rajasthan', 'Transport Nagar', '302003', '', '0141-2222222'] },
  customers: { label: 'Customers (billing parties)', key: 'code', table: 'customers', cols: [
    ['code', 'Customer code', 'upper', 1], ['name', 'Name', 'text', 1], ['gstin', 'GSTIN', 'gstin'], ['pan', 'PAN', 'pan'], ['address', 'Address', 'text'], ['city', 'City', 'text'], ['state', 'State', 'state'], ['pin', 'PIN', 'pin'],
    ['phone', 'Phone', 'text'], ['email', 'Email', 'text'], ['contact_person', 'Contact person', 'text'], ['credit_days', 'Credit days', 'num'], ['credit_limit', 'Credit limit', 'num'],
    ['rate_per_kg', 'Default rate per kg', 'num'], ['min_freight', 'Minimum freight', 'num'], ['billing_branch_id', 'Billing branch code', 'branch']],
    sample: ['ACME', 'Acme Industries Ltd', '27AAACA1234A1Z5', 'AAACA1234A', 'MIDC Andheri', 'Mumbai', 'Maharashtra', '400093', '9820000000', 'accounts@acme.in', 'Mr Shah', '30', '500000', '12', '500', 'MUM'] },
  vendors: { label: 'Vendors / lorry owners', key: 'code', table: 'vendors', cols: [
    ['code', 'Vendor code', 'upper', 1], ['name', 'Name', 'text', 1], ['type', 'Type (TRANSPORTER/BROKER/VEHICLE OWNER/OTHER)', 'enum', 0, ['TRANSPORTER', 'BROKER', 'VEHICLE OWNER', 'OTHER']], ['pan', 'PAN', 'pan'], ['gstin', 'GSTIN', 'gstin'],
    ['phone', 'Phone', 'text'], ['address', 'Address', 'text'], ['city', 'City', 'text'], ['bank_name', 'Bank name', 'text'], ['bank_ac', 'Bank account no.', 'text'], ['bank_ifsc', 'IFSC', 'upper'],
    ['deductee_type', 'Deductee (INDIVIDUAL/HUF/FIRM/COMPANY/OTHERS)', 'enum', 0, ['INDIVIDUAL', 'HUF', 'FIRM', 'COMPANY', 'OTHERS']], ['transporter_decl', 'Transporter declaration (Y/N)', 'yesno']],
    sample: ['RAMT', 'Ram Transport', 'VEHICLE OWNER', 'ABCPR1234K', '', '9811111111', 'Sanjay Gandhi Transport Nagar', 'Delhi', 'SBI', '12345678901', 'SBIN0001234', 'INDIVIDUAL', 'Y'] },
  vehicles: { label: 'Vehicles', key: 'number', table: 'vehicles', cols: [
    ['number', 'Vehicle number', 'upper', 1], ['type', 'Type (e.g. 32FT MXL)', 'text'], ['capacity_kg', 'Capacity kg', 'num'], ['ownership', 'Ownership (MARKET/OWN/ATTACHED)', 'enum', 0, ['MARKET', 'OWN', 'ATTACHED']],
    ['vendor_id', 'Owner vendor code', 'vendor'], ['rc_expiry', 'RC expiry', 'date'], ['insurance_expiry', 'Insurance expiry', 'date'], ['fitness_expiry', 'Fitness expiry', 'date'], ['permit_expiry', 'Permit expiry', 'date']],
    sample: ['MH04AB1234', '32FT MXL', '15000', 'ATTACHED', 'RAMT', '2028-03-31', '31-03-2027', '', ''] },
  drivers: { label: 'Drivers', key: 'license_no', table: 'drivers', cols: [
    ['name', 'Name', 'text', 1], ['phone', 'Phone', 'text'], ['license_no', 'Licence no.', 'upper'], ['license_expiry', 'Licence expiry', 'date'], ['address', 'Address', 'text']],
    sample: ['Suresh Kumar', '9822222222', 'DL0420110012345', '2030-06-30', 'Delhi'] },
  openings: { label: 'Ledger opening balances', cols: [
    ['account', 'Ledger name or code', 'account', 1], ['debit', 'Opening debit', 'num'], ['credit', 'Opening credit', 'num']],
    sample: ['Cash — Delhi', '25000', ''],
    note: 'Sets the opening balance of an existing ledger (create bank, capital, loan and expense ledgers first under Books → Ledgers). Do not enter customer balances here if you import their bill-wise outstanding — opening bills add to the customer ledger themselves. Same for pending LHCs and vendor ledgers.' },
  bills: { label: 'Customer opening bills (outstanding)', cols: [
    ['bill_no', 'Bill no. (old software)', 'text', 1], ['bill_date', 'Bill date', 'date', 1], ['customer_id', 'Customer code', 'customer', 1], ['total', 'Bill amount', 'num', 1],
    ['received', 'Received so far', 'num'], ['due_date', 'Due date', 'date'], ['branch_id', 'Branch code', 'branch']],
    sample: ['SCS/2526/1450', '15-02-2026', 'ACME', '118000', '50000', '17-03-2026', 'DEL'],
    note: 'Each bill is added to the customer\'s ledger opening balance (amount less received), so money receipts can be adjusted bill-wise. These bills are not shown in GSTR-1 (they were reported in the old software).' },
  tariffs: { label: 'Tariffs / contract rates', cols: [
    ['contract_no', 'Contract no.', 'upper', 1], ['customer_id', 'Customer code', 'customer', 1], ['valid_from', 'Valid from', 'date', 1], ['valid_to', 'Valid to', 'date'],
    ['from_branch_id', 'From branch code (blank = any)', 'branch'], ['to_branch_id', 'To branch code (blank = any)', 'branch'], ['basis', 'Basis (KG/PKG/FTL)', 'enum', 1, ['KG', 'PKG', 'FTL']],
    ['rate', 'Rate', 'num', 1], ['min_freight', 'Minimum freight', 'num'], ['docket_charges', 'Docket charges', 'num'], ['vehicle_type', 'Vehicle type (FTL)', 'text'], ['transit_days', 'Transit days', 'num']],
    sample: ['ACME-2627', 'ACME', '01-04-2026', '31-03-2027', 'DEL', 'MUM', 'KG', '11.5', '600', '100', '', '4'],
    note: 'Rows with the same contract number go into one contract. If that contract already exists, its rates are replaced by the rows in this file.' },
  grs: { label: 'GR stock (booked, not yet delivered)', cols: [
    ['gr_no', 'GR no. (old software)', 'upper', 1], ['gr_date', 'GR date', 'date', 1], ['origin_branch_id', 'Booking branch code', 'branch', 1], ['dest_branch_id', 'Destination branch code', 'branch', 1],
    ['current_branch_id', 'Lying at branch code', 'branch', 1], ['payment_type', 'Payment (TBB/PAID/TOPAY)', 'enum', 1, ['TBB', 'PAID', 'TOPAY']], ['customer_id', 'Billing party code (TBB)', 'customer'],
    ['consignor_name', 'Consignor', 'text', 1], ['consignor_gstin', 'Consignor GSTIN', 'gstin'], ['consignee_name', 'Consignee', 'text', 1], ['consignee_gstin', 'Consignee GSTIN', 'gstin'], ['consignee_phone', 'Consignee phone', 'text'],
    ['invoice_no', 'Invoice no.', 'text'], ['invoice_value', 'Invoice value', 'num'], ['ewaybill_no', 'E-way bill no.', 'text'], ['goods_desc', 'Goods', 'text'], ['packages', 'Packages', 'num', 1],
    ['actual_weight', 'Actual weight', 'num'], ['charged_weight', 'Charged weight', 'num'], ['freight', 'Freight', 'num', 1], ['other_charges', 'Other charges', 'num'],
    ['gst_rate', 'GST rate % (0/5/18)', 'num'], ['gst_paid_by', 'GST paid by (CONSIGNOR/CONSIGNEE/TRANSPORTER)', 'enum', 0, ['CONSIGNOR', 'CONSIGNEE', 'TRANSPORTER']], ['old_bill_no', 'Billed in old software — bill no.', 'text']],
    sample: ['45120', '05-12-2026', 'DEL', 'MUM', 'DEL', 'TBB', 'ACME', 'Acme Industries Ltd', '27AAACA1234A1Z5', 'Acme Depot Mumbai', '', '9820000001', 'INV-778', '250000', '331012345678', 'Auto parts', '20', '480', '500', '6000', '100', '5', 'CONSIGNOR', ''],
    note: 'Bring across consignments that are booked but not delivered, so they can be loaded on manifests and delivered here. Paid GRs are treated as already collected in the old software (no voucher). To-pay GRs post when delivered. For TBB GRs already billed in the old software, give that bill number: they are linked to it (or to a zero-value placeholder) and will not be billed again.' },
  lhcs: { label: 'Pending lorry hire challans (balance unpaid)', cols: [
    ['lhc_no', 'LHC no. (old software)', 'upper', 1], ['lhc_date', 'LHC date', 'date', 1], ['vendor_id', 'Vendor code', 'vendor', 1], ['vehicle_id', 'Vehicle number', 'vehicle'],
    ['from_branch_id', 'From branch code', 'branch', 1], ['to_branch_id', 'To branch code', 'branch'], ['hire_amount', 'Total hire (after TDS)', 'num', 1], ['advance_paid', 'Advance paid', 'num'], ['balance_due', 'Balance due', 'num', 1]],
    sample: ['LH/DEL/8812', '01-12-2026', 'RAMT', 'MH04AB1234', 'DEL', 'MUM', '45000', '30000', '15000'],
    note: 'Only the unpaid balance is carried across: it is added to the vendor\'s opening balance (credit) and can be paid here, alone or through an FPA. TDS on these was handled in the old software, so no TDS is deducted again.' },
};
const ORDER = ['branches', 'customers', 'vendors', 'vehicles', 'drivers', 'openings', 'bills', 'tariffs', 'grs', 'lhcs'];
const SECTIONS = [
  { title: 'Masters', note: 'Always first.', kinds: ['branches', 'customers', 'vendors', 'vehicles', 'drivers'] },
  { title: 'Option A — start fresh with balances only', note: 'Bring only what is still open on the go-live date: unpaid bills, undelivered GRs, unpaid lorry hire. Ledger openings are as on the go-live date.', kinds: ['openings', 'tariffs', 'bills', 'grs', 'lhcs'] },
  { title: 'Option B — full history (e.g. from 1 April)', note: 'Bring every transaction from the start date (e.g. 1 April) so all reports, GST returns, TDS and ledgers cover the whole year. Ledger openings are as on the start date. Whatever was still open on the start date comes in through the Option A files: bills unpaid then (Customer opening bills), lorry hire unpaid then (Pending lorry hire) and GRs booked before then but not delivered (GR stock). Everything dated from the start date comes in through the files below, in this order.', kinds: [] },
];
function register(kind, def, section = SECTIONS[2]) { T[kind] = def; EXTRA[kind] = def; if (!SECTIONS.includes(section)) SECTIONS.push(section); section.kinds.push(kind); }

function template(kind) { const t = T[kind]; return [t.cols.map((c) => c[1]), t.sample]; }

// Map file headers to our columns by label or key, then check each row
function validate(kind, table) {
  const t = T[kind];
  const hi = table.findIndex((r) => r.filter((x) => String(x).trim()).length >= 2);
  if (hi < 0) return { rows: [], missingCols: t.cols.filter((c) => c[3]).map((c) => c[1]) };
  const head = table[hi].map(norm);
  const idx = {}; t.cols.forEach(([k, l]) => { const i = head.findIndex((x) => x === norm(l) || x === norm(k) || x === norm(l.replace(/\s*\(.*\)$/, ''))); if (i >= 0) idx[k] = i; });
  const missingCols = t.cols.filter((c) => c[3] && idx[c[0]] == null).map((c) => c[1]);
  if (missingCols.length) return { rows: [], missingCols };
  const seen = new Set();
  const rows = table.slice(hi + 1).filter((r) => r.some((x) => String(x).trim())).map((r, n) => {
    const d = {}; const errors = []; const raw = {};
    t.cols.forEach(([k, label, type, req, opts]) => {
      let v = idx[k] == null ? '' : String(r[idx[k]] ?? '').trim(); raw[k] = v;
      if (!v) { if (req) errors.push(`${label} is required`); d[k] = null; return; }
      switch (type) {
        case 'upper': d[k] = v.toUpperCase(); break;
        case 'num': { const x = num(v); if (Number.isNaN(x)) errors.push(`${label}: "${v}" is not a number`); d[k] = x; break; }
        case 'date': { const x = toDate(v); if (x === 'BAD') errors.push(`${label}: "${v}" is not a date (use DD-MM-YYYY)`); d[k] = x === 'BAD' ? null : x; break; }
        case 'gstin': v = v.toUpperCase(); if (!GSTIN_RE.test(v)) errors.push(`${label}: "${v}" is not a valid GSTIN`); d[k] = v; break;
        case 'pan': v = v.toUpperCase(); if (!/^[A-Z]{5}[0-9]{4}[A-Z]$/.test(v)) errors.push(`${label}: "${v}" is not a valid PAN`); d[k] = v; break;
        case 'pin': if (!/^[1-9][0-9]{5}$/.test(v)) errors.push(`${label}: "${v}" is not a 6-digit PIN`); d[k] = v; break;
        case 'state': { const s = STATES.find((x) => norm(x) === norm(v)) || acc.STATE_CODES[v.padStart(2, '0')]; if (!s) errors.push(`${label}: "${v}" is not a state name`); d[k] = s || v; break; }
        case 'enum': { const x = opts.find((o) => norm(o) === norm(v)); if (!x) errors.push(`${label}: use ${opts.join(' / ')}`); d[k] = x || v; break; }
        case 'yesno': d[k] = /^(y|yes|1|true)$/i.test(v) ? 1 : 0; break;
        case 'branch': case 'customer': case 'vendor': case 'vehicle': case 'account': case 'cashbank': {
          const x = lookup[type](v); if (!x) errors.push(`${label}: "${v}" not found${type === 'cashbank' ? ' as a cash or bank ledger' : type === 'account' ? '' : ' — import ' + type + 's first'}`); d[k] = x ? x.id : null; break; }
        case 'ledger': { // ledger that may be created if the row names a group for it
          const x = lookup.account(v); d[k] = x ? x.id : null; if (!x) d['new_' + k] = v; break; }
        case 'rawnum': { const x = num(v); if (Number.isNaN(x)) errors.push(`${label}: "${v}" is not a number`); d[k] = x; break; }
        default: d[k] = v;
      }
    });
    rowChecks(kind, d, errors, seen);
    if (EXTRA[kind] && EXTRA[kind].rowCheck) EXTRA[kind].rowCheck(d, errors, seen);
    return { line: hi + n + 2, raw, d, errors };
  });
  if (EXTRA[kind] && EXTRA[kind].groupCheck) EXTRA[kind].groupCheck(rows);
  return { rows, missingCols: [] };
}
const exists = (sql, ...p) => !!db.prepare(sql).get(...p);
function rowChecks(kind, d, e, seen) {
  const dup = (key, what) => { if (key == null) return; if (seen.has(key)) e.push(`${what} repeats in the file`); seen.add(key); };
  if (kind === 'branches') { dup(d.code, 'Branch code'); if (d.code && !/^[A-Z0-9]{2,5}$/.test(d.code)) e.push('Branch code must be 2–5 letters/digits'); }
  if (kind === 'customers' || kind === 'vendors') dup(d.code, 'Code');
  if (kind === 'vehicles') dup(d.number, 'Vehicle number');
  if (kind === 'drivers') dup(d.license_no || d.name, 'Driver');
  if (kind === 'openings') { dup(d.account, 'Ledger'); if ((d.debit || 0) && (d.credit || 0)) e.push('Give debit or credit, not both'); }
  if (kind === 'bills') {
    dup(d.bill_no, 'Bill no.');
    if (d.bill_no && exists('SELECT 1 FROM bills WHERE bill_no = ?', d.bill_no)) e.push('Bill no. already exists in the ERP');
    if (d.total != null && (d.received || 0) >= d.total - 0.005) e.push('Fully received — nothing outstanding, leave it out');
  }
  if (kind === 'grs') {
    dup(d.gr_no, 'GR no.');
    if (d.gr_no && exists('SELECT 1 FROM grs WHERE gr_no = ?', d.gr_no)) e.push('GR no. already exists in the ERP');
    if (d.payment_type === 'TBB' && !d.customer_id) e.push('TBB GR needs the billing party code');
    if (d.old_bill_no && d.payment_type !== 'TBB') e.push('Only TBB GRs can carry an old bill number');
    if (d.gst_rate != null && ![0, 5, 12, 18].includes(d.gst_rate)) e.push('GST rate must be 0, 5, 12 or 18');
  }
  if (kind === 'lhcs') {
    dup(d.lhc_no, 'LHC no.');
    if (d.lhc_no && exists('SELECT 1 FROM lhcs WHERE lhc_no = ?', d.lhc_no)) e.push('LHC no. already exists in the ERP');
    if (d.balance_due != null && d.balance_due <= 0) e.push('Balance due must be more than zero');
  }
}

// ---------- commit ----------
function upsertMaster(t, d, keyCol) {
  const cols = t.cols.map((c) => c[0]).filter((k) => d[k] != null);
  const ex = d[keyCol] != null && db.prepare(`SELECT id FROM ${t.table} WHERE UPPER(${keyCol}) = UPPER(?)`).get(d[keyCol]);
  if (ex) { if (cols.length) db.prepare(`UPDATE ${t.table} SET ${cols.map((c) => c + ' = ?').join(', ')} WHERE id = ?`).run(...cols.map((c) => d[c]), ex.id); return ['updated', ex.id]; }
  return ['added', db.prepare(`INSERT INTO ${t.table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((c) => d[c])).lastInsertRowid];
}
const bump = (accountId, amt) => db.prepare('UPDATE accounts SET opening = ROUND(opening + ?, 2) WHERE id = ?').run(amt, accountId);
function commit(kind, rows, req) {
  if (EXTRA[kind]) { let count; db.transaction(() => { count = EXTRA[kind].commit(rows, req); })(); return count; }
  const t = T[kind]; const count = { added: 0, updated: 0 };
  const uid = req.session?.user?.id || null;
  db.transaction(() => {
    rows.forEach(({ d }) => {
      if (t.table) {
        if (kind === 'drivers' && !d.license_no) { const ex = db.prepare('SELECT id FROM drivers WHERE UPPER(name) = UPPER(?)').get(d.name); if (ex) { count.updated++; return; } }
        const [what, id] = upsertMaster(t, d, kind === 'drivers' && !d.license_no ? 'name' : t.key);
        count[what]++;
        if (kind === 'customers') acc.customerAccount(id);
        if (kind === 'vendors') acc.vendorAccount(id);
        return;
      }
      if (kind === 'openings') { db.prepare('UPDATE accounts SET opening = ? WHERE id = ?').run(h.r2((d.debit || 0) - (d.credit || 0)), d.account); count.updated++; return; }
      if (kind === 'bills') {
        const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(d.customer_id);
        const received = h.r2(d.received || 0);
        const id = db.prepare(`INSERT INTO bills (bill_no, bill_date, customer_id, branch_id, sub_total, gst_amount, total, received, due_date, status, is_opening, remarks, created_by)
          VALUES (?,?,?,?,?,0,?,?,?,?,1,'Opening bill from old software',?)`).run(d.bill_no, d.bill_date, d.customer_id, d.branch_id || c.billing_branch_id || 1, d.total, d.total, received,
          d.due_date || h.addDays(d.bill_date, c.credit_days || 30), received > 0.005 ? 'PART' : 'OPEN', uid).lastInsertRowid;
        bump(acc.customerAccount(d.customer_id), h.r2(d.total - received));
        count.added++; return id;
      }
      if (kind === 'tariffs') {
        let ct = db.prepare('SELECT * FROM contracts WHERE contract_no = ?').get(d.contract_no);
        if (!ct) { const id = db.prepare('INSERT INTO contracts (contract_no, customer_id, name, valid_from, valid_to, active, created_by) VALUES (?,?,?,?,?,1,?)').run(d.contract_no, d.customer_id, 'Imported', d.valid_from, d.valid_to, uid).lastInsertRowid; ct = { id, fresh: true }; count.added++; }
        else if (!(commit.touched && commit.touched.has(d.contract_no))) { db.prepare('DELETE FROM tariff_rates WHERE contract_id = ?').run(ct.id); db.prepare('UPDATE contracts SET customer_id = ?, valid_from = ?, valid_to = ? WHERE id = ?').run(d.customer_id, d.valid_from, d.valid_to, ct.id); count.updated++; }
        commit.touched = commit.touched || new Set(); commit.touched.add(d.contract_no);
        db.prepare(`INSERT INTO tariff_rates (contract_id, from_branch_id, to_branch_id, basis, rate, min_freight, docket_charges, vehicle_type, transit_days) VALUES (?,?,?,?,?,?,?,?,?)`)
          .run(ct.id, d.from_branch_id, d.to_branch_id, d.basis, d.rate, d.min_freight || 0, d.docket_charges || 0, d.vehicle_type, d.transit_days);
        return;
      }
      if (kind === 'grs') {
        const rate = d.gst_rate ?? 5; const by = d.gst_paid_by || 'CONSIGNOR';
        const sub = h.r2((d.freight || 0) + (d.other_charges || 0));
        const gst = by === 'TRANSPORTER' ? h.r2(sub * rate / 100) : 0;
        const status = d.current_branch_id === d.dest_branch_id ? 'ARRIVED' : d.current_branch_id === d.origin_branch_id ? 'BOOKED' : 'AT_BRANCH';
        const id = db.prepare(`INSERT INTO grs (gr_no, gr_date, origin_branch_id, dest_branch_id, current_branch_id, customer_id, payment_type, consignor_name, consignor_gstin, consignee_name, consignee_gstin, consignee_phone,
            invoice_no, invoice_value, ewaybill_no, goods_desc, packages, actual_weight, charged_weight, rate_basis, freight, other_charges, sub_total, gst_rate, gst_paid_by, gst_amount, total, status, is_opening, remarks, created_by)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'KG',?,?,?,?,?,?,?,?,1,?,?)`).run(d.gr_no, d.gr_date, d.origin_branch_id, d.dest_branch_id, d.current_branch_id, d.customer_id, d.payment_type,
          d.consignor_name, d.consignor_gstin, d.consignee_name, d.consignee_gstin, d.consignee_phone, d.invoice_no, d.invoice_value || 0, d.ewaybill_no, d.goods_desc, d.packages || 0,
          d.actual_weight || 0, d.charged_weight || d.actual_weight || 0, d.freight || 0, d.other_charges || 0, sub, rate, by, gst, h.r2(sub + gst), status,
          d.old_bill_no ? 'Opening stock — billed in old software' : 'Opening stock from old software', uid).lastInsertRowid;
        if (d.old_bill_no) {
          let b = db.prepare('SELECT id FROM bills WHERE bill_no = ?').get(d.old_bill_no);
          if (!b) b = { id: db.prepare(`INSERT INTO bills (bill_no, bill_date, customer_id, branch_id, sub_total, gst_amount, total, received, status, is_opening, remarks, created_by)
            VALUES (?,?,?,?,0,0,0,0,'PAID',1,'Placeholder: GRs billed in old software',?)`).run(d.old_bill_no, d.gr_date, d.customer_id, d.origin_branch_id, uid).lastInsertRowid };
          db.prepare('UPDATE grs SET bill_id = ? WHERE id = ?').run(b.id, id);
        }
        h.grEvent(req, id, 'BOOKED', d.origin_branch_id, 'Imported as opening stock');
        count.added++; return;
      }
      if (kind === 'lhcs') {
        const adv = h.r2(d.advance_paid || 0); const net = h.r2(adv + d.balance_due);
        const id = db.prepare(`INSERT INTO lhcs (lhc_no, lhc_date, vendor_id, vehicle_id, from_branch_id, to_branch_id, hire_amount, loading_charges, other_charges, detention, deductions, tds_rate, tds_amount,
            net_payable, advance_amount, advance_paid, balance_paid, status, is_opening, remarks, created_by) VALUES (?,?,?,?,?,?,?,0,0,0,0,0,0,?,?,?,0,?,1,?,?)`)
          .run(d.lhc_no, d.lhc_date, d.vendor_id, d.vehicle_id, d.from_branch_id, d.to_branch_id, Math.max(d.hire_amount, net), net, adv, adv, adv > 0 ? 'ADVANCE_PAID' : 'OPEN',
            `Opening from old software (hire ${d.hire_amount})`, uid).lastInsertRowid;
        bump(acc.vendorAccount(d.vendor_id), -d.balance_due);
        count.added++; return id;
      }
    });
    commit.touched = null;
  })();
  return count;
}
module.exports = { T, ORDER, SECTIONS, register, template, readTable, validate, commit, toDate, lookup, num, bump, STATES, GSTIN_RE };
