// GSTR-2B: import the statement downloaded from the GST portal and reconcile it with purchase bills booked in the ERP
const ExcelJS = require('exceljs');
const db = require('../db');
const h = require('./helpers');

db.exec(`
CREATE TABLE IF NOT EXISTS gstr2b_lines (
  id INTEGER PRIMARY KEY, gstin TEXT NOT NULL, period TEXT NOT NULL,
  supplier_gstin TEXT NOT NULL, supplier_name TEXT, inv_no TEXT NOT NULL, inv_key TEXT NOT NULL, inv_type TEXT, inv_date TEXT, inv_value REAL DEFAULT 0,
  pos TEXT, rcm TEXT DEFAULT 'N', taxable REAL DEFAULT 0, igst REAL DEFAULT 0, cgst REAL DEFAULT 0, sgst REAL DEFAULT 0, cess REAL DEFAULT 0,
  itc_avail TEXT DEFAULT 'Y', itc_reason TEXT, supplier_period TEXT,
  action TEXT, note TEXT, action_by INTEGER REFERENCES users(id), action_at TEXT,
  imported_at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_2b ON gstr2b_lines(gstin, period);
CREATE INDEX IF NOT EXISTS ix_2b_key ON gstr2b_lines(supplier_gstin, inv_key);
`);
const addCol = (t, c, d) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
addCol('gst_returns', 'knockoff', 'TEXT'); // JSON of the figures entered from the portal

// Invoice numbers are compared without spaces, punctuation, case or leading zeros
const invKey = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^0+/, '');
const num = (v) => { if (v == null || v === '') return 0; if (typeof v === 'object' && v.result != null) v = v.result; const n = parseFloat(String(v).replace(/,/g, '')); return Number.isFinite(n) ? h.r2(n) : 0; };
const GSTIN_RE = /^[0-9]{2}[A-Z0-9]{10}[0-9A-Z]Z[0-9A-Z]$/;
function toISO(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v).trim();
  let m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/); if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (m) { const mon = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[2].toLowerCase()) + 1; const y = m[3].length === 2 ? '20' + m[3] : m[3]; if (mon) return `${y}-${String(mon).padStart(2, '0')}-${m[1].padStart(2, '0')}`; }
  return null;
}
const cellText = (c) => { const v = c && c.value; if (v == null) return ''; if (typeof v === 'object') { if (v.richText) return v.richText.map((r) => r.text).join(''); if (v.text) return String(v.text); if (v.result != null) return String(v.result); if (v instanceof Date) return v.toISOString().slice(0, 10); } return String(v); };

// Column finder: header labels used in the portal's GSTR-2B Excel (B2B sheet) and in our own CSV template
const COLS = {
  supplier_gstin: [/gstin of supplier/, /^supplier gstin/, /^gstin$/, /ctin/],
  supplier_name: [/trade\/?legal name/, /legal name/, /trade name/, /supplier name/, /name of supplier/],
  inv_no: [/invoice number/, /invoice no/, /^inum$/, /document number/],
  inv_type: [/invoice type/],
  inv_date: [/invoice date/, /^dt$/, /document date/],
  inv_value: [/invoice value/, /^val$/],
  pos: [/place of supply/, /^pos$/],
  rcm: [/reverse charge/, /^rev$/],
  taxable: [/taxable value/, /^txval$/],
  igst: [/integrated tax/, /^igst/],
  cgst: [/central tax/, /^cgst/],
  sgst: [/state\/ut tax/, /state tax/, /^sgst/],
  cess: [/^cess/],
  itc_avail: [/itc availability/, /itc available/, /^itcavl$/],
  itc_reason: [/^reason/, /^rsn$/],
  supplier_period: [/gstr-1\/iff\/gstr-5 period/, /gstr-1.*period/, /supplier.*period/],
};
function mapHeaders(labels) {
  const map = {};
  labels.forEach((raw, i) => {
    const l = String(raw || '').toLowerCase().replace(/\s+/g, ' ').replace(/\(₹\)|\(rs\.?\)|₹/g, '').trim();
    for (const [k, pats] of Object.entries(COLS)) if (map[k] == null && pats.some((p) => p.test(l))) { map[k] = i; break; }
  });
  return map;
}
function rowToLine(get) {
  const g = String(get('supplier_gstin') || '').trim().toUpperCase();
  const inv = String(get('inv_no') || '').trim();
  if (!GSTIN_RE.test(g) || !inv) return null;
  return { supplier_gstin: g, supplier_name: String(get('supplier_name') || '').trim(), inv_no: inv, inv_key: invKey(inv), inv_type: String(get('inv_type') || '').trim(),
    inv_date: toISO(get('inv_date')), inv_value: num(get('inv_value')), pos: String(get('pos') || '').trim(), rcm: /^y/i.test(String(get('rcm') || '')) ? 'Y' : 'N',
    taxable: num(get('taxable')), igst: num(get('igst')), cgst: num(get('cgst')), sgst: num(get('sgst')), cess: num(get('cess')),
    itc_avail: /^n/i.test(String(get('itc_avail') || 'Y')) ? 'N' : 'Y', itc_reason: String(get('itc_reason') || '').trim() || null, supplier_period: String(get('supplier_period') || '').trim() || null };
}

// Portal JSON: data.docdata.b2b[].inv[] (field names as in the 2B JSON download)
function parseJSON(text) {
  const j = JSON.parse(text);
  const d = j.data || j;
  const b2b = (d.docdata && d.docdata.b2b) || d.b2b || [];
  const lines = [];
  b2b.forEach((s) => (s.inv || []).forEach((inv) => {
    const items = inv.items || [inv];
    const t = (k) => h.r2(items.reduce((a, x) => a + num(x[k]), 0));
    const l = rowToLine((k) => ({ supplier_gstin: s.ctin, supplier_name: s.trdnm, inv_no: inv.inum, inv_type: inv.typ, inv_date: inv.dt, inv_value: inv.val, pos: inv.pos, rcm: inv.rev,
      itc_avail: inv.itcavl, itc_reason: inv.rsn, supplier_period: s.supprd }[k]));
    if (l) { Object.assign(l, { taxable: t('txval'), igst: t('igst'), cgst: t('cgst'), sgst: t('sgst'), cess: t('cess') }); lines.push(l); }
  }));
  return { gstin: d.gstin || null, period: d.rtnprd ? `${d.rtnprd.slice(2)}-${d.rtnprd.slice(0, 2)}` : null, lines };
}
function parseCSV(text) {
  const rows = []; let cur = []; let f = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"' && text[i + 1] === '"') { f += '"'; i++; } else if (c === '"') q = false; else f += c; }
    else if (c === '"') q = true; else if (c === ',') { cur.push(f); f = ''; } else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; cur.push(f); rows.push(cur); cur = []; f = ''; } else f += c;
  }
  if (f || cur.length) { cur.push(f); rows.push(cur); }
  const hi = rows.findIndex((r) => r.some((x) => /gstin/i.test(x)) && r.some((x) => /invoice/i.test(x)));
  if (hi < 0) throw Object.assign(new Error('bad csv'), { userMessage: 'Could not find the header row (GSTIN of supplier, Invoice number…) in the CSV.' });
  const map = mapHeaders(rows[hi]);
  return { lines: rows.slice(hi + 1).map((r) => rowToLine((k) => (map[k] == null ? '' : r[map[k]]))).filter(Boolean) };
}
async function parseExcel(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const sheet = wb.worksheets.find((s) => /^b2b$/i.test(s.name.trim())) || wb.worksheets.find((s) => /b2b/i.test(s.name) && !/cdnr|amend|isd|impg/i.test(s.name)) || wb.worksheets[0];
  if (!sheet) throw Object.assign(new Error('no sheet'), { userMessage: 'The Excel file has no B2B sheet.' });
  // The portal's header spans two rows ("Invoice details" over "Invoice number", "Tax Amount" over "Integrated Tax(₹)" …): merge them
  let hdrRow = 0;
  for (let r = 1; r <= Math.min(sheet.rowCount, 15); r++) {
    const vals = []; sheet.getRow(r).eachCell({ includeEmpty: true }, (c, i) => { vals[i] = cellText(c); });
    if (vals.some((v) => /gstin of supplier|supplier gstin/i.test(v))) { hdrRow = r; break; }
  }
  if (!hdrRow) throw Object.assign(new Error('no header'), { userMessage: 'Could not find "GSTIN of supplier" in the B2B sheet. Upload the GSTR-2B Excel downloaded from the GST portal.' });
  const width = sheet.columnCount;
  const labels = [];
  for (let i = 1; i <= width; i++) {
    const a = cellText(sheet.getRow(hdrRow).getCell(i)); const b = cellText(sheet.getRow(hdrRow + 1).getCell(i));
    labels[i] = (b && !/^\d/.test(b) ? b : a) || a;
  }
  const map = mapHeaders(labels);
  const lines = [];
  const meta = { gstin: null, period: null };
  for (let r = 1; r < hdrRow; r++) sheet.getRow(r).eachCell((c) => { const t = cellText(c).toUpperCase(); const g = t.match(/[0-9]{2}[A-Z0-9]{10}[0-9A-Z]Z[0-9A-Z]/); if (g && !meta.gstin) meta.gstin = g[0]; });
  for (let r = hdrRow + 1; r <= sheet.rowCount; r++) {
    const row = sheet.getRow(r);
    const l = rowToLine((k) => (map[k] == null ? '' : (k === 'inv_date' && row.getCell(map[k]).value instanceof Date ? row.getCell(map[k]).value : cellText(row.getCell(map[k])))));
    if (l) lines.push(l);
  }
  return { ...meta, lines };
}
async function parse(buffer, filename) {
  const name = String(filename || '').toLowerCase();
  if (name.endsWith('.json')) return parseJSON(buffer.toString('utf8'));
  if (name.endsWith('.csv')) return parseCSV(buffer.toString('utf8').replace(/^﻿/, ''));
  if (name.endsWith('.xlsx')) return parseExcel(buffer);
  throw Object.assign(new Error('type'), { userMessage: 'Upload the GSTR-2B as .xlsx or .json (downloaded from the GST portal), or our .csv template.' });
}

// Save (replace) the lines of one GSTIN + month, keeping earlier decisions on the same invoices
function save(gstin, period, lines) {
  const old = new Map(db.prepare('SELECT supplier_gstin, inv_key, action, note, action_by, action_at FROM gstr2b_lines WHERE gstin = ? AND period = ?').all(gstin, period).map((o) => [o.supplier_gstin + '|' + o.inv_key, o]));
  db.transaction(() => {
    db.prepare('DELETE FROM gstr2b_lines WHERE gstin = ? AND period = ?').run(gstin, period);
    const ins = db.prepare(`INSERT INTO gstr2b_lines(gstin, period, supplier_gstin, supplier_name, inv_no, inv_key, inv_type, inv_date, inv_value, pos, rcm, taxable, igst, cgst, sgst, cess, itc_avail, itc_reason, supplier_period, action, note, action_by, action_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
    lines.forEach((l) => { const o = old.get(l.supplier_gstin + '|' + l.inv_key) || {};
      ins.run(gstin, period, l.supplier_gstin, l.supplier_name, l.inv_no, l.inv_key, l.inv_type, l.inv_date, l.inv_value, l.pos, l.rcm, l.taxable, l.igst, l.cgst, l.sgst, l.cess, l.itc_avail, l.itc_reason, l.supplier_period, o.action || null, o.note || null, o.action_by || null, o.action_at || null); });
  })();
}

// Purchase bills in the ERP that carry input credit for this registration
function bookedBills(branchIds) {
  if (!branchIds.length) return [];
  const rows = db.prepare(`SELECT e.*, a.name AS head, v.name AS vendor_name FROM expenses e JOIN accounts a ON a.id = e.account_id LEFT JOIN vendors v ON v.id = e.vendor_id
    WHERE e.supplier_gstin IS NOT NULL AND e.gst_mode IN ('ITC','NO_ITC') AND e.status IN ('APPROVED','PENDING') AND e.branch_id IN (${branchIds.join(',')})`).all();
  return rows.map((e) => ({ ...e, key: invKey(e.bill_no), igst: e.gst_type === 'INTER' ? e.gst_amount : 0, cgst: e.gst_type === 'INTER' ? 0 : h.r2(e.gst_amount / 2), sgst: e.gst_type === 'INTER' ? 0 : h.r2(e.gst_amount - h.r2(e.gst_amount / 2)) }));
}
function reconcile(gstin, period, branchIds) {
  const lines = db.prepare('SELECT * FROM gstr2b_lines WHERE gstin = ? AND period = ? ORDER BY supplier_name, inv_date').all(gstin, period);
  const bills = bookedBills(branchIds);
  const used = new Set();
  const out = { matched: [], mismatch: [], notBooked: [], deferred: [], blocked: [], notIn2B: [] };
  for (const l of lines) {
    const b = bills.find((x) => !used.has(x.id) && x.supplier_gstin === l.supplier_gstin && x.key && x.key === l.inv_key);
    const tax2b = h.r2(l.igst + l.cgst + l.sgst);
    if (b) {
      used.add(b.id);
      const taxBooks = h.r2(b.igst + b.cgst + b.sgst);
      const row = { ...l, bill: b, taxBooks, tax2b, diff: h.r2(tax2b - taxBooks) };
      (Math.abs(row.diff) <= 1 && Math.abs(l.taxable - b.amount) <= 1 ? out.matched : out.mismatch).push(row);
    } else if (l.itc_avail === 'N' || l.rcm === 'Y') out.blocked.push({ ...l, tax2b });
    else if (l.action === 'DEFER') out.deferred.push({ ...l, tax2b });
    else out.notBooked.push({ ...l, tax2b });
  }
  // Bills booked in this month (by bill date) for which no 2B line exists in any imported month
  const [from, to] = [`${period}-01`, `${period}-31`];
  const anyLine = db.prepare('SELECT period FROM gstr2b_lines WHERE gstin = ? AND supplier_gstin = ? AND inv_key = ? LIMIT 1');
  bills.filter((b) => !used.has(b.id) && b.exp_date >= from && b.exp_date <= to && b.gst_mode === 'ITC').forEach((b) => {
    const other = anyLine.get(gstin, b.supplier_gstin, b.key);
    out.notIn2B.push({ ...b, otherPeriod: other ? other.period : null });
  });
  const T = (arr, f) => h.r2(arr.reduce((s, x) => s + f(x), 0));
  out.totals = {
    lines: lines.length, itc2b: T(lines.filter((l) => l.itc_avail === 'Y' && l.rcm === 'N'), (l) => l.igst + l.cgst + l.sgst),
    head2b: ['igst', 'cgst', 'sgst'].reduce((o, k) => ({ ...o, [k]: T(lines.filter((l) => l.itc_avail === 'Y' && l.rcm === 'N'), (l) => l[k]) }), {}),
    notBooked: T(out.notBooked, (l) => l.tax2b), deferred: T(out.deferred, (l) => l.tax2b), notIn2B: T(out.notIn2B, (b) => b.igst + b.cgst + b.sgst), mismatch: T(out.mismatch, (r) => r.diff),
    notBookedHead: ['igst', 'cgst', 'sgst'].reduce((o, k) => ({ ...o, [k]: T(out.notBooked.concat(out.deferred), (l) => l[k]) }), {}),
  };
  return out;
}
const TEMPLATE = 'GSTIN of supplier,Trade/Legal name,Invoice number,Invoice type,Invoice Date,Invoice Value,Place of supply,Supply Attract Reverse Charge,Taxable Value,Integrated Tax,Central Tax,State/UT Tax,Cess,ITC Availability,Reason\r\n07AABCP1234Q1Z5,PAPER HOUSE,PH-101,R,03-12-2026,4956,Delhi,N,4200,0,378,378,0,Yes,\r\n';

module.exports = { parse, save, reconcile, invKey, TEMPLATE };
