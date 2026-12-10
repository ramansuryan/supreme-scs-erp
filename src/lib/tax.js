// GST returns (GSTR-1, GSTR-3B, state-wise) and TDS helpers, computed from the ERP's documents and ledgers
const db = require('../db');
const h = require('./helpers');
const acc = require('./accounts');

const SAC = '996511'; // Road transport services of goods (GTA)
const B2CL_LIMIT = 100000; // inter-state invoices to unregistered persons above this go to GSTR-1 table 5 (B2C large)
const r2 = h.r2;

// ---------- Periods ----------
const monthRange = (period) => { const [y, m] = period.split('-').map(Number); const last = new Date(Date.UTC(y, m, 0)).getUTCDate(); return [`${period}-01`, `${period}-${String(last).padStart(2, '0')}`]; };
const nextMonth = (period) => { const [y, m] = period.split('-').map(Number); return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; };
const monthLabel = (period) => new Date(period + '-01T00:00:00Z').toLocaleString('en-IN', { month: 'short', year: 'numeric', timeZone: 'UTC' });
const fyMonths = (fy) => { const y = 2000 + Number(fy.slice(0, 2)); const out = []; for (let i = 0; i < 12; i++) { const m = ((3 + i) % 12) + 1; out.push(`${m <= 3 ? y + 1 : y}-${String(m).padStart(2, '0')}`); } return out; };
const quarterOf = (period) => { const m = Number(period.slice(5)); return m >= 4 && m <= 6 ? 1 : m <= 9 && m >= 7 ? 2 : m >= 10 ? 3 : 4; };

// ---------- GST registrations (one GSTIN per state) ----------
function stateOfGstin(g) { return acc.STATE_CODES[String(g || '').slice(0, 2)] || null; }
function registrations() {
  const company = db.prepare('SELECT gstin FROM company WHERE id = 1').get() || {};
  const map = new Map();
  for (const b of db.prepare('SELECT id, name, state, gstin FROM branches ORDER BY name').all()) {
    const g = b.gstin || company.gstin || 'GSTIN-NOT-SET';
    if (!map.has(g)) map.set(g, { gstin: g, state: stateOfGstin(g) || b.state || '', branches: [], branchNames: [] });
    map.get(g).branches.push(b.id); map.get(g).branchNames.push(b.name);
  }
  return [...map.values()];
}
const regOfBranch = (branchId, regs = registrations()) => regs.find((r) => r.branches.includes(branchId)) || regs[0];

// ---------- Outward supplies, one row per document + rate ----------
function supplyRows(from, to) {
  const regs = registrations();
  const branchState = new Map(db.prepare('SELECT id, state FROM branches').all().map((b) => [b.id, b.state]));
  const rows = [];
  const push = (r) => {
    const reg = regOfBranch(r.branch_id, regs);
    const supplierState = reg.state;
    const pos = (r.gstin && stateOfGstin(r.gstin)) || r.pos || supplierState;
    const inter = pos !== supplierState;
    const rcm = r.gst_paid_by !== 'TRANSPORTER';
    const tax = rcm ? r2(r.taxable * r.rate / 100) : r2(r.gst); // RCM: tax shown for the recipient to pay
    const half = r2(tax / 2);
    rows.push({ ...r, reg: reg.gstin, supplier_state: supplierState, pos, inter, rcm: rcm && r.rate > 0, exempt: r.rate === 0,
      igst: inter ? tax : 0, cgst: inter ? 0 : half, sgst: inter ? 0 : r2(tax - half), tax });
  };
  // Bills (TBB customers)
  db.prepare(`SELECT b.id, b.bill_no AS doc_no, b.bill_date AS doc_date, b.total AS doc_value, b.branch_id, c.name, c.gstin, c.state AS cstate,
      g.gst_rate AS rate, g.gst_paid_by, SUM(g.sub_total) taxable, SUM(g.gst_amount) gst, MIN(g.origin_branch_id) origin
    FROM bills b JOIN customers c ON c.id = b.customer_id JOIN grs g ON g.bill_id = b.id
    WHERE b.cancelled = 0 AND b.is_opening = 0 AND b.bill_date BETWEEN ? AND ? GROUP BY b.id, g.gst_rate, g.gst_paid_by ORDER BY b.bill_date, b.bill_no`).all(from, to)
    .forEach((r) => push({ doc_type: 'BILL', link: '/billing/' + r.id, ...r, pos: r.cstate || branchState.get(r.origin) }));
  // Cash GRs (Paid at booking, To-pay at delivery) — the GR is the tax invoice
  db.prepare(`SELECT g.id, g.gr_no AS doc_no, v.vdate AS doc_date, g.total AS doc_value, v.branch_id, g.payment_type,
      CASE WHEN g.payment_type = 'PAID' THEN g.consignor_name ELSE g.consignee_name END AS name,
      CASE WHEN g.payment_type = 'PAID' THEN g.consignor_gstin ELSE g.consignee_gstin END AS gstin,
      g.gst_rate AS rate, g.gst_paid_by, g.sub_total AS taxable, g.gst_amount AS gst, g.origin_branch_id AS origin
    FROM grs g JOIN vouchers v ON v.source IN ('GR_PAID','GR_TOPAY') AND v.source_id = g.id AND v.cancelled = 0
    WHERE v.vdate BETWEEN ? AND ? ORDER BY v.vdate, g.gr_no`).all(from, to)
    .forEach((r) => push({ doc_type: 'CASH_GR', link: '/gr/' + r.id, ...r, gstin: r.gstin || null, pos: branchState.get(r.origin) }));
  // Bills with no GRs attached (imported from the old software with taxable value and GST only)
  db.prepare(`SELECT b.id, b.bill_no AS doc_no, b.bill_date AS doc_date, b.total AS doc_value, b.branch_id, c.name, c.gstin, c.state AS cstate,
      COALESCE(b.gst_rate, 5) AS rate, COALESCE(b.gst_paid_by, 'CONSIGNOR') AS gst_paid_by, b.sub_total AS taxable, b.gst_amount AS gst
    FROM bills b JOIN customers c ON c.id = b.customer_id WHERE b.cancelled = 0 AND b.is_opening = 0 AND b.bill_type = 'INVOICE'
      AND NOT EXISTS (SELECT 1 FROM grs g WHERE g.bill_id = b.id) AND b.bill_date BETWEEN ? AND ?`).all(from, to)
    .forEach((r) => push({ doc_type: 'BILL', link: '/billing/' + r.id, ...r, pos: r.cstate }));
  // Debit notes (bills of type DEBIT_NOTE, no GRs) add to the period; approved credit notes reduce it (negative values)
  db.prepare(`SELECT b.id, b.bill_no AS doc_no, b.bill_date AS doc_date, b.total AS doc_value, b.branch_id, c.name, c.gstin, c.state AS cstate,
      COALESCE(b.gst_rate, 0) AS rate, COALESCE(b.gst_paid_by, 'CONSIGNOR') AS gst_paid_by, b.sub_total AS taxable, b.gst_amount AS gst,
      (SELECT note_no FROM credit_notes WHERE dn_bill_id = b.id) AS note_ref, (SELECT id FROM credit_notes WHERE dn_bill_id = b.id) AS note_id
    FROM bills b JOIN customers c ON c.id = b.customer_id WHERE b.cancelled = 0 AND b.bill_type = 'DEBIT_NOTE' AND b.bill_date BETWEEN ? AND ?`).all(from, to)
    .forEach((r) => push({ doc_type: 'DN', note: 'D', link: r.note_id ? '/notes/' + r.note_id : '/billing/' + r.id, ...r, pos: r.cstate }));
  db.prepare(`SELECT n.id, n.note_no AS doc_no, n.note_date AS doc_date, -n.total AS doc_value, n.branch_id, c.name, c.gstin, c.state AS cstate,
      n.gst_rate AS rate, n.gst_paid_by, -n.taxable AS taxable, -n.gst_amount AS gst, b.bill_no AS orig_no, b.bill_date AS orig_date
    FROM credit_notes n JOIN customers c ON c.id = n.customer_id LEFT JOIN bills b ON b.id = n.bill_id
    WHERE n.note_type = 'CN' AND n.status = 'APPROVED' AND n.note_date BETWEEN ? AND ?`).all(from, to)
    .forEach((r) => push({ doc_type: 'CN', note: 'C', link: '/notes/' + r.id, ...r, pos: r.cstate }));
  return rows;
}
const sum = (arr, k) => r2(arr.reduce((s, x) => s + (Number(x[k]) || 0), 0));
const totals = (arr) => ({ taxable: sum(arr, 'taxable'), igst: sum(arr, 'igst'), cgst: sum(arr, 'cgst'), sgst: sum(arr, 'sgst'), n: arr.length });
function groupBy(arr, keyFn, init) {
  const m = new Map();
  arr.forEach((x) => { const k = keyFn(x); if (!m.has(k)) m.set(k, { ...init(x), taxable: 0, igst: 0, cgst: 0, sgst: 0, value: 0, n: 0 }); const g = m.get(k);
    g.taxable = r2(g.taxable + x.taxable); g.igst = r2(g.igst + x.igst); g.cgst = r2(g.cgst + x.cgst); g.sgst = r2(g.sgst + x.sgst); g.value = r2(g.value + (x.doc_value || 0)); g.n++; });
  return [...m.values()];
}

// ---------- GSTR-1 ----------
function gstr1(gstin, period) {
  const [from, to] = monthRange(period);
  const rows = supplyRows(from, to).filter((r) => r.reg === gstin);
  const b2b = rows.filter((r) => r.gstin && !r.exempt && !r.note);
  const cdnr = rows.filter((r) => r.gstin && !r.exempt && r.note); // Table 9B — notes to registered persons
  const b2c = rows.filter((r) => !r.gstin && !r.exempt && !r.rcm); // notes to unregistered persons net off in B2CS
  const b2cl = b2c.filter((r) => !r.note && r.inter && r.doc_value > B2CL_LIMIT);
  const b2cs = groupBy(b2c.filter((r) => !b2cl.includes(r)), (r) => r.pos + '|' + r.rate, (r) => ({ pos: r.pos, rate: r.rate, type: 'OE' }))
    .sort((a, b) => a.pos.localeCompare(b.pos) || a.rate - b.rate);
  const nil = groupBy(rows.filter((r) => r.exempt), (r) => (r.inter ? 'Inter' : 'Intra') + '-state supplies to ' + (r.gstin ? 'registered' : 'unregistered') + ' persons', (r) => ({ desc: (r.inter ? 'Inter' : 'Intra') + '-state supplies to ' + (r.gstin ? 'registered' : 'unregistered') + ' persons' }));
  const hsn = groupBy(rows.filter((r) => !r.exempt), (r) => (r.gstin ? 'B2B' : 'B2C') + '|' + r.rate, (r) => ({ tab: r.gstin ? 'B2B' : 'B2C', sac: SAC, desc: 'Goods transport agency services', uqc: 'NA', rate: r.rate }));
  const bills = db.prepare(`SELECT bill_no, cancelled FROM bills b WHERE bill_date BETWEEN ? AND ? AND branch_id IN (${registrations().find((x) => x.gstin === gstin)?.branches.join(',') || 0})`).all(from, to);
  const series = new Map();
  bills.filter((b) => !/^DN/.test(b.bill_no)).forEach((b) => { const pre = b.bill_no.split('/').slice(0, -1).join('/'); if (!series.has(pre)) series.set(pre, { series: pre, nos: [], cancelled: 0 }); const s = series.get(pre); s.nos.push(b.bill_no); if (b.cancelled) s.cancelled++; });
  const docs = [...series.values()].map((s) => { s.nos.sort(); return { nature: 'Invoices for outward supply', from: s.nos[0], to: s.nos[s.nos.length - 1], total: s.nos.length, cancelled: s.cancelled, net: s.nos.length - s.cancelled }; });
  const nb = registrations().find((x) => x.gstin === gstin)?.branches || [];
  const notes = db.prepare(`SELECT note_no, note_type, status FROM credit_notes WHERE note_date BETWEEN ? AND ? AND status IN ('APPROVED','CANCELLED') AND branch_id IN (${nb.join(',') || 0})`).all(from, to);
  ['CN', 'DN'].forEach((t) => { const l = notes.filter((n) => n.note_type === t).map((n) => n.note_no).sort(); if (l.length) docs.push({ nature: t === 'CN' ? 'Credit notes' : 'Debit notes', from: l[0], to: l[l.length - 1], total: l.length, cancelled: notes.filter((n) => n.note_type === t && n.status === 'CANCELLED').length, net: notes.filter((n) => n.note_type === t && n.status === 'APPROVED').length }); });
  const cashGr = rows.filter((r) => r.doc_type === 'CASH_GR');
  if (cashGr.length) docs.push({ nature: 'Consignment notes used as invoices (cash GRs)', from: cashGr.map((r) => r.doc_no).sort()[0], to: cashGr.map((r) => r.doc_no).sort().pop(), total: cashGr.length, cancelled: 0, net: cashGr.length });
  const anomalies = rows.filter((r) => r.rcm && !r.gstin);
  return { anomalies, from, to, rows, b2b, cdnr, b2bReg: b2b.filter((r) => !r.rcm), b2bRcm: b2b.filter((r) => r.rcm), b2cl, b2cs, nil, hsn, docs,
    t: { b2b: totals(b2b), cdnr: totals(cdnr), b2cl: totals(b2cl), b2cs: totals(b2cs), all: totals(rows.filter((r) => !r.exempt)) } };
}

// ---------- Ledger balances for one GSTIN (all its branches) ----------
function ledgerBalances(gstin, upto) {
  const reg = registrations().find((r) => r.gstin === gstin);
  const ids = reg ? reg.branches : [];
  if (!ids.length) return {};
  const keys = ['CGST_OUT', 'SGST_OUT', 'IGST_OUT', 'INPUT_CGST', 'INPUT_SGST', 'INPUT_IGST', 'RCM_CGST', 'RCM_SGST', 'RCM_IGST'];
  const out = {};
  for (const k of keys) {
    // Set-off / payment entries count for the return period they belong to, whatever date they were paid on
    out[k] = r2(db.prepare(`SELECT COALESCE(SUM(l.dr - l.cr),0) b FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id
      WHERE v.cancelled = 0 AND l.account_id = ? AND l.branch_id IN (${ids.join(',')})
      AND ((v.source NOT IN ('GST_SETOFF','GST_PAY') AND v.vdate <= ?)
        OR (v.source IN ('GST_SETOFF','GST_PAY') AND v.source_id IN (SELECT id FROM gst_returns WHERE gstin = ? AND period <= ?)))`).get(acc.sys(k), upto, gstin, upto.slice(0, 7)).b);
  }
  return out;
}
// ITC set-off in the order the law requires (IGST credit first; CGST never against SGST and vice versa)
function setoff(liab, credit) {
  const L = { ...liab }; const C = { ...credit }; const used = [];
  const use = (from, to) => { const a = r2(Math.min(C[from], L[to])); if (a > 0) { C[from] = r2(C[from] - a); L[to] = r2(L[to] - a); used.push({ from, to, amount: a }); } };
  use('IGST', 'IGST'); use('IGST', 'CGST'); use('IGST', 'SGST');
  use('CGST', 'CGST'); use('CGST', 'IGST');
  use('SGST', 'SGST'); use('SGST', 'IGST');
  return { used, cash: L, carry: C };
}

// ---------- GSTR-3B ----------
function gstr3b(gstin, period) {
  const g1 = gstr1(gstin, period);
  const { from, to } = g1;
  const reg = registrations().find((r) => r.gstin === gstin) || { branches: [] };
  const fwd = g1.rows.filter((r) => !r.rcm && !r.exempt);
  const a = totals(fwd);
  const c = { taxable: sum(g1.rows.filter((r) => r.exempt), 'taxable') };
  const outwardRcm = { taxable: sum(g1.rows.filter((r) => r.rcm), 'taxable'), tax: sum(g1.rows.filter((r) => r.rcm), 'tax') };
  const exp = reg.branches.length ? db.prepare(`SELECT * FROM expenses WHERE status = 'APPROVED' AND exp_date BETWEEN ? AND ? AND branch_id IN (${reg.branches.join(',')})`).all(from, to) : [];
  const split = (e) => (e.gst_type === 'INTER' ? { igst: e.gst_amount, cgst: 0, sgst: 0 } : { igst: 0, cgst: r2(e.gst_amount / 2), sgst: r2(e.gst_amount - r2(e.gst_amount / 2)) });
  const tot = (list) => list.reduce((t, e) => { const s = split(e); return { taxable: r2(t.taxable + e.amount), igst: r2(t.igst + s.igst), cgst: r2(t.cgst + s.cgst), sgst: r2(t.sgst + s.sgst) }; }, { taxable: 0, igst: 0, cgst: 0, sgst: 0 });
  const d = tot(exp.filter((e) => e.gst_mode === 'RCM'));
  const itcOther = tot(exp.filter((e) => e.gst_mode === 'ITC'));
  const inelig = tot(exp.filter((e) => e.gst_mode === 'NO_ITC'));
  const t32 = groupBy(fwd.filter((r) => r.inter && !r.gstin), (r) => r.pos, (r) => ({ pos: r.pos })).sort((x, y) => x.pos.localeCompare(y.pos));
  const itc = { igst: r2(d.igst + itcOther.igst), cgst: r2(d.cgst + itcOther.cgst), sgst: r2(d.sgst + itcOther.sgst) };
  // Payment: from ledger balances up to the end of the period (includes carried-forward credit and earlier dues)
  const lb = ledgerBalances(gstin, to);
  const liab = { IGST: Math.max(0, -lb.IGST_OUT), CGST: Math.max(0, -lb.CGST_OUT), SGST: Math.max(0, -lb.SGST_OUT) };
  const credit = { IGST: Math.max(0, lb.INPUT_IGST), CGST: Math.max(0, lb.INPUT_CGST), SGST: Math.max(0, lb.INPUT_SGST) };
  const rcmCash = { IGST: Math.max(0, -lb.RCM_IGST), CGST: Math.max(0, -lb.RCM_CGST), SGST: Math.max(0, -lb.RCM_SGST) };
  const so = setoff(liab, credit);
  const cashTotal = r2(so.cash.IGST + so.cash.CGST + so.cash.SGST + rcmCash.IGST + rcmCash.CGST + rcmCash.SGST);
  return { g1, from, to, a, c, d, outwardRcm, t32, itc, itcOther, inelig, liab, credit, rcmCash, so, cashTotal };
}

// ---------- State-wise ----------
function stateWise(from, to) {
  const rows = supplyRows(from, to);
  const byPos = groupBy(rows, (r) => r.pos, (r) => ({ pos: r.pos }))
    .map((g) => ({ ...g, b2b: sum(rows.filter((r) => r.pos === g.pos && r.gstin), 'taxable'), b2c: sum(rows.filter((r) => r.pos === g.pos && !r.gstin), 'taxable'),
      rcm: sum(rows.filter((r) => r.pos === g.pos && r.rcm), 'taxable'), fwdTax: r2(sum(rows.filter((r) => r.pos === g.pos && !r.rcm), 'igst') + sum(rows.filter((r) => r.pos === g.pos && !r.rcm), 'cgst') + sum(rows.filter((r) => r.pos === g.pos && !r.rcm), 'sgst')) }))
    .sort((a, b) => b.taxable - a.taxable);
  const byReg = registrations().map((reg) => {
    const rr = rows.filter((r) => r.reg === reg.gstin);
    const fwd = rr.filter((r) => !r.rcm);
    const exp = db.prepare(`SELECT COALESCE(SUM(CASE WHEN gst_mode IN ('ITC','RCM') THEN gst_amount ELSE 0 END),0) itc, COALESCE(SUM(CASE WHEN gst_mode = 'RCM' THEN gst_amount ELSE 0 END),0) rcm
      FROM expenses WHERE status = 'APPROVED' AND exp_date BETWEEN ? AND ? AND branch_id IN (${reg.branches.join(',')})`).get(from, to);
    const out = r2(sum(fwd, 'igst') + sum(fwd, 'cgst') + sum(fwd, 'sgst'));
    return { ...reg, taxable: sum(rr, 'taxable'), rcmTaxable: sum(rr.filter((r) => r.rcm), 'taxable'), out, itc: r2(exp.itc), rcmPay: r2(exp.rcm), net: r2(out + exp.rcm - exp.itc), docs: rr.length };
  });
  return { rows, byPos, byReg };
}

// ---------- TDS ----------
const REASON = { TRANSPORTER: ['T', 'Transporter with declaration — no deduction'], NO_PAN: ['C', 'Higher rate — PAN not available'], BELOW_THRESHOLD: ['Y', 'Below threshold — no deduction'], LOWER_RATE: ['A', 'Lower rate'] };
function tdsDueDate(period) { const [y, m] = period.split('-').map(Number); return m === 3 ? `${y}-04-30` : `${nextMonth(period)}-07`; }
const QUARTER_DUE = { 1: '07-31', 2: '10-31', 3: '01-31', 4: '05-31' };
function form140Due(fy, q) { const y = 2000 + Number(fy.slice(0, 2)); return `${q === 1 || q === 2 ? y : y + 1}-${QUARTER_DUE[q]}`; }
function tdsInterestEstimate(txDate, paidDate, tds) {
  if (!tds) return 0;
  const days = h.daysBetween(txDate, paidDate);
  const months = Math.max(1, Math.ceil(days / 30));
  return r2(tds * 0.015 * months);
}

module.exports = { SAC, B2CL_LIMIT, monthRange, nextMonth, monthLabel, fyMonths, quarterOf, registrations, regOfBranch, supplyRows, gstr1, gstr3b, stateWise, setoff, ledgerBalances, REASON, tdsDueDate, form140Due, tdsInterestEstimate, totals };
