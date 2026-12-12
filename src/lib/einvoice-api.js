// E-invoice straight from the ERP: generate, fetch and cancel IRNs on the IRP through the government API
const db = require('../db');
const h = require('./helpers');
require('./notes');
const ei = require('./einvoice');
const gov = require('./gov-api');

const addCol = (t, c, d) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
['bills', 'credit_notes'].forEach((t) => { addCol(t, 'irn_env', 'TEXT'); addCol(t, 'irn_error', 'TEXT'); addCol(t, 'irn_cancelled', 'TEXT'); });

const CANCEL_REASON = { 1: 'Duplicate', 2: 'Data entry mistake', 3: 'Order cancelled', 4: 'Others' };
const TABLE = { BILL: 'bills', NOTE: 'credit_notes' };
const isTest = (env) => env === 'SIMULATOR' || env === 'SANDBOX';

function load(kind, id) {
  if (!TABLE[kind]) throw new gov.ApiError('Unknown document type.');
  const d = ei.one(kind, Number(id));
  if (!d) throw new gov.ApiError('Document not found, or it does not need an e-invoice (customer without GSTIN, opening, cancelled or unapproved).');
  return d;
}
function save(kind, id, data, env) {
  db.prepare(`UPDATE ${TABLE[kind]} SET irn = ?, ack_no = ?, ack_date = ?, signed_qr = COALESCE(?, signed_qr), irn_env = ?, irn_error = NULL WHERE id = ?`)
    .run(data.Irn, data.AckNo ? String(data.AckNo) : null, data.AckDt || null, data.SignedQRCode || null, env, id);
}
const setError = (kind, id, msg) => db.prepare(`UPDATE ${TABLE[kind]} SET irn_error = ? WHERE id = ?`).run(String(msg).slice(0, 500), id);

// Generate the IRN for one bill / debit note / credit note
async function generate(kind, id, ctx = {}) {
  const d = load(kind, id);
  if (d.irn) throw new gov.ApiError(`${d.doc_no} already has an IRN.`);
  const { json, issues } = ei.build(d);
  if (issues.length) { setError(kind, id, issues.join('; ')); throw new gov.ApiError(`${d.doc_no}: ${issues.join('; ')}`); }
  const gstin = json.SellerDtls.Gstin; const env = gov.config('EINV').mode;
  try {
    const r = await gov.einv(gstin, 'POST', '/Invoice', json, { action: 'GENERATE_IRN', ref: d.doc_no, userId: ctx.userId });
    save(kind, id, r.data, env);
    return { doc: d.doc_no, irn: r.data.Irn, ackNo: r.data.AckNo };
  } catch (e) {
    // Already registered earlier (e.g. reply lost on the way back): take the existing IRN instead of failing
    if (e.codes && e.codes.includes('2150')) {
      const dup = [].concat(e.info || []).find((x) => x.InfCd === 'DUPIRN');
      const irn = dup && (dup.Desc.Irn || (Array.isArray(dup.Desc) && dup.Desc[0].Irn));
      if (irn) {
        let data = { Irn: irn, AckNo: dup.Desc.AckNo, AckDt: dup.Desc.AckDt };
        try { data = (await gov.einv(gstin, 'GET', `/Invoice/irn/${irn}`, null, { action: 'GET_IRN', ref: d.doc_no, userId: ctx.userId })).data; } catch (e2) { /* keep what the duplicate reply gave */ }
        if (data.Status === 'CNL' || (d.irn_cancelled && d.irn_cancelled.startsWith(irn))) {
          const msg = `${d.doc_no}: its IRN was cancelled on the portal; this document number cannot get a new IRN. ${kind === 'BILL' ? 'Cancel the bill and raise a new one.' : 'Raise a new note.'}`;
          setError(kind, id, msg); throw new gov.ApiError(msg);
        }
        save(kind, id, data, env);
        return { doc: d.doc_no, irn, ackNo: data.AckNo, duplicate: true };
      }
    }
    setError(kind, id, e.message); throw e;
  }
}
// Read the IRN back from the IRP (QR code, status); also finds an IRN by document number if the ERP has none
async function refresh(kind, id, ctx = {}) {
  const d = load(kind, id);
  const gstin = ei.build(d).json.SellerDtls.Gstin;
  const path = d.irn ? `/Invoice/irn/${d.irn}` : `/Invoice/irnbydocdetails?doctype=${d.typ}&docnum=${encodeURIComponent(d.doc_no)}&docdate=${d.doc_date.slice(8, 10)}/${d.doc_date.slice(5, 7)}/${d.doc_date.slice(0, 4)}`;
  const r = await gov.einv(gstin, 'GET', path, null, { action: 'GET_IRN', ref: d.doc_no, userId: ctx.userId });
  if (r.data.Status === 'CNL') {
    db.prepare(`UPDATE ${TABLE[kind]} SET irn_cancelled = ?, irn = NULL, ack_no = NULL, ack_date = NULL, signed_qr = NULL WHERE id = ?`).run(`${r.data.Irn} (cancelled on the portal)`, id);
    return { doc: d.doc_no, cancelled: true };
  }
  save(kind, id, r.data, gov.config('EINV').mode);
  return { doc: d.doc_no, irn: r.data.Irn };
}
// Cancel on the IRP (allowed within 24 hours of the IRN); the document can then be cancelled in the ERP
async function cancel(kind, id, reason, remark, ctx = {}) {
  const d = load(kind, id);
  if (!d.irn) throw new gov.ApiError(`${d.doc_no} has no IRN to cancel.`);
  if (!CANCEL_REASON[reason]) throw new gov.ApiError('Choose the reason for cancelling the IRN.');
  const rem = String(remark || '').trim().slice(0, 100);
  if (!rem) throw new gov.ApiError('Give a remark for the cancellation.');
  const gstin = ei.build(d).json.SellerDtls.Gstin;
  const r = await gov.einv(gstin, 'POST', '/Invoice/Cancel', { Irn: d.irn, CnlRsn: String(reason), CnlRem: rem }, { action: 'CANCEL_IRN', ref: d.doc_no, userId: ctx.userId });
  db.prepare(`UPDATE ${TABLE[kind]} SET irn_cancelled = ?, irn = NULL, ack_no = NULL, ack_date = NULL, signed_qr = NULL, irn_error = NULL WHERE id = ?`)
    .run(`${d.irn} cancelled ${r.data.CancelDate || h.today()} — ${CANCEL_REASON[reason]}: ${rem}`, id);
  return { doc: d.doc_no, cancelDate: r.data.CancelDate };
}
// Generate several, one after another (the IRP limits parallel calls); keeps going past failures
async function generateMany(list, ctx = {}) {
  const ok = []; const failed = [];
  for (const { kind, id } of list) {
    try { ok.push(await generate(kind, id, ctx)); } catch (e) {
      const d = ei.one(kind, id); failed.push({ doc: d ? d.doc_no : `${kind} ${id}`, error: e.userMessage || e.message });
      if (e.network) { list.slice(list.findIndex((x) => x.kind === kind && x.id === id) + 1).forEach((x) => { const dd = ei.one(x.kind, x.id); failed.push({ doc: dd ? dd.doc_no : x.id, error: 'not tried — portal not reachable' }); }); break; }
    }
  }
  return { ok, failed };
}
// IRNs obtained from the simulator or the sandbox are not valid: list / clear them before going live
const testIrns = () => db.prepare(`SELECT 'BILL' kind, id, bill_no doc_no, irn_env FROM bills WHERE irn IS NOT NULL AND irn_env IN ('SIMULATOR','SANDBOX')
  UNION ALL SELECT 'NOTE', id, note_no, irn_env FROM credit_notes WHERE irn IS NOT NULL AND irn_env IN ('SIMULATOR','SANDBOX')`).all();
function clearTestIrns() {
  let n = 0;
  ['bills', 'credit_notes'].forEach((t) => { n += db.prepare(`UPDATE ${t} SET irn = NULL, ack_no = NULL, ack_date = NULL, signed_qr = NULL, irn_env = NULL, irn_error = NULL WHERE irn IS NOT NULL AND irn_env IN ('SIMULATOR','SANDBOX')`).run().changes; });
  return n;
}
module.exports = { CANCEL_REASON, generate, generateMany, refresh, cancel, testIrns, clearTestIrns, isTest };
