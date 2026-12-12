// E-invoice (IRN): build the JSON (schema 1.1) for B2B bills, debit notes and credit notes, and keep the IRN returned by the IRP
const db = require('../db');
const h = require('./helpers');
const acc = require('./accounts');
const tax = require('./tax');

const DOC_RE = /^[A-Z1-9][A-Z0-9/-]{0,15}$/;
const ddmmyyyy = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
const codeOf = (gstin) => String(gstin || '').slice(0, 2);
const stateCode = (state) => Object.keys(acc.STATE_CODES).find((k) => acc.STATE_CODES[k] === state);

// Documents that need an IRN: bills, debit notes and credit notes to registered customers
function documents(from, to, one) {
  const only = (t) => (one ? ` AND ${t}.id = ${Number(one.id)}` : '');
  const bills = (one && one.kind !== 'BILL') ? [] : db.prepare(`SELECT b.id, 'BILL' AS kind, CASE b.bill_type WHEN 'DEBIT_NOTE' THEN 'DBN' ELSE 'INV' END AS typ, b.bill_no AS doc_no, b.bill_date AS doc_date, b.branch_id, b.customer_id,
      b.sub_total, b.gst_amount, b.total, b.irn, b.ack_no, b.ack_date, b.bill_type, b.gst_rate AS b_rate, b.gst_paid_by AS b_paid_by, b.irn_env, b.irn_error, b.irn_cancelled, b.signed_qr, c.name, c.gstin
    FROM bills b JOIN customers c ON c.id = b.customer_id WHERE b.cancelled = 0 AND b.is_opening = 0 AND c.gstin IS NOT NULL AND b.bill_date BETWEEN ? AND ?${only('b')}`).all(from, to);
  const cns = (one && one.kind !== 'NOTE') ? [] : db.prepare(`SELECT n.id, 'NOTE' AS kind, 'CRN' AS typ, n.note_no AS doc_no, n.note_date AS doc_date, n.branch_id, n.customer_id, n.taxable AS sub_total, n.gst_amount, n.total,
      n.irn, n.ack_no, n.ack_date, n.irn_env, n.irn_error, n.irn_cancelled, n.signed_qr, n.gst_rate AS b_rate, n.gst_paid_by AS b_paid_by, n.bill_id, c.name, c.gstin
    FROM credit_notes n JOIN customers c ON c.id = n.customer_id WHERE n.note_type = 'CN' AND n.status = 'APPROVED' AND c.gstin IS NOT NULL AND n.note_date BETWEEN ? AND ?${only('n')}`).all(from, to);
  return [...bills, ...cns].sort((a, b) => a.doc_date.localeCompare(b.doc_date) || a.doc_no.localeCompare(b.doc_no));
}
function build(doc) {
  const company = db.prepare('SELECT * FROM company WHERE id = 1').get();
  const branch = db.prepare('SELECT * FROM branches WHERE id = ?').get(doc.branch_id) || {};
  const cust = db.prepare('SELECT * FROM customers WHERE id = ?').get(doc.customer_id);
  const reg = tax.regOfBranch(doc.branch_id);
  const issues = [];
  if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(reg.gstin || '')) issues.push('our GSTIN is not set for this branch');
  if (!DOC_RE.test(doc.doc_no)) issues.push(`document number ${doc.doc_no} is longer than 16 characters or has symbols the IRP does not accept`);
  const sPin = branch.pin || company.pin; const bPin = cust.pin;
  if (!/^[1-9][0-9]{5}$/.test(sPin || '')) issues.push('PIN code missing for our branch (Masters → Branches) or company');
  if (!(branch.address || company.address)) issues.push('our address is missing');
  if (!/^[1-9][0-9]{5}$/.test(bPin || '')) issues.push(`PIN code missing for customer ${cust.name}`);
  if (!cust.address) issues.push(`address missing for customer ${cust.name}`);
  // Items: one line per GST rate (bills), or the note itself
  let items;
  if (doc.kind === 'BILL' && doc.bill_type !== 'DEBIT_NOTE') {
    items = db.prepare(`SELECT gst_rate AS rate, gst_paid_by, COUNT(*) n, SUM(sub_total) taxable, SUM(gst_amount) gst FROM grs WHERE bill_id = ? GROUP BY gst_rate, gst_paid_by`).all(doc.id)
      .map((r) => ({ desc: `Freight — goods transport (${r.n} consignment note${r.n > 1 ? 's' : ''})`, ...r }));
  } else items = [{ desc: doc.typ === 'CRN' ? 'Credit note — freight' : 'Debit note — transport charges', rate: doc.b_rate || 0, gst_paid_by: doc.b_paid_by || 'CONSIGNOR', taxable: doc.sub_total, gst: doc.gst_amount }];
  const rcm = items.some((i) => i.gst_paid_by !== 'TRANSPORTER' && i.rate > 0);
  const inter = codeOf(reg.gstin) !== codeOf(cust.gstin);
  const ItemList = items.map((i, k) => {
    const t = i.gst_paid_by !== 'TRANSPORTER' ? h.r2(i.taxable * i.rate / 100) : h.r2(i.gst);
    const half = h.r2(t / 2);
    const x = { igst: inter ? t : 0, cgst: inter ? 0 : half, sgst: inter ? 0 : h.r2(t - half) };
    return { SlNo: String(k + 1), PrdDesc: i.desc, IsServc: 'Y', HsnCd: tax.SAC, Qty: 1, Unit: 'OTH', UnitPrice: h.r2(i.taxable), TotAmt: h.r2(i.taxable), Discount: 0, AssAmt: h.r2(i.taxable),
      GstRt: i.rate, IgstAmt: x.igst, CgstAmt: x.cgst, SgstAmt: x.sgst, CesRt: 0, CesAmt: 0, CesNonAdvlAmt: 0, StateCesRt: 0, StateCesAmt: 0, StateCesNonAdvlAmt: 0, OthChrg: 0,
      TotItemVal: h.r2(i.taxable + x.igst + x.cgst + x.sgst) };
  });
  const sum = (k) => h.r2(ItemList.reduce((s, i) => s + i[k], 0));
  const json = {
    Version: '1.1',
    TranDtls: { TaxSch: 'GST', SupTyp: 'B2B', RegRev: rcm ? 'Y' : 'N', IgstOnIntra: 'N' },
    DocDtls: { Typ: doc.typ, No: doc.doc_no, Dt: ddmmyyyy(doc.doc_date) },
    SellerDtls: { Gstin: reg.gstin, LglNm: company.name, Addr1: String(branch.address || company.address || '').slice(0, 100), Loc: branch.city || reg.state, Pin: Number(sPin) || 0, Stcd: codeOf(reg.gstin),
      ...(company.phone ? { Ph: String(company.phone).replace(/\D/g, '').slice(-12) } : {}), ...(company.email ? { Em: company.email } : {}) },
    BuyerDtls: { Gstin: cust.gstin, LglNm: cust.name, Pos: codeOf(cust.gstin), Addr1: String(cust.address || '').slice(0, 100), Loc: cust.city || cust.state || '', Pin: Number(bPin) || 0, Stcd: codeOf(cust.gstin) },
    ItemList,
    ValDtls: { AssVal: sum('AssAmt'), CgstVal: sum('CgstAmt'), SgstVal: sum('SgstAmt'), IgstVal: sum('IgstAmt'), CesVal: 0, StCesVal: 0, Discount: 0, OthChrg: 0, RndOffAmt: 0, TotInvVal: sum('TotItemVal') },
  };
  if (doc.typ === 'CRN' && doc.bill_id) {
    const b = db.prepare('SELECT bill_no, bill_date FROM bills WHERE id = ?').get(doc.bill_id);
    json.RefDtls = { PrecDocDtls: [{ InvNo: b.bill_no, InvDt: ddmmyyyy(b.bill_date) }] };
  }
  return { json, issues };
}
// Save IRN details on a document by its number
function saveIrn(docNo, irn, ackNo, ackDate, signedQr) {
  const b = db.prepare('SELECT id FROM bills WHERE bill_no = ? AND cancelled = 0').get(docNo);
  if (b) { db.prepare('UPDATE bills SET irn = ?, ack_no = ?, ack_date = ?, signed_qr = ? WHERE id = ?').run(irn || null, ackNo || null, ackDate || null, signedQr || null, b.id); return 'bill'; }
  const n = db.prepare('SELECT id FROM credit_notes WHERE note_no = ?').get(docNo);
  if (n) { db.prepare('UPDATE credit_notes SET irn = ?, ack_no = ?, ack_date = ?, signed_qr = ? WHERE id = ?').run(irn || null, ackNo || null, ackDate || null, signedQr || null, n.id); return 'note'; }
  return null;
}
const one = (kind, id) => documents('0000-01-01', '9999-12-31', { kind, id })[0] || null;
module.exports = { one, documents, build, saveIrn, DOC_RE };
