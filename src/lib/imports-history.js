// Full-history import: every GR, bill, credit/debit note, money receipt, lorry hire challan (with payments),
// vendor bill, cash/bank book entry and journal voucher from the old software. Each document is saved and
// posted to the books exactly as if it had been entered in the ERP.
const db = require('../db');
const h = require('./helpers');
const acc = require('./accounts');
const notes = require('./notes');
const imp = require('./imports');
const controls = require('./controls');
const bankLib = require('./bank');

const billStatus = (total, received) => (received <= 0.005 ? 'OPEN' : received >= total - 0.005 ? 'PAID' : 'PART');
const exists = (sql, ...p) => !!db.prepare(sql).get(...p);
const r2 = h.r2;
const TDS_CODES = ['C_IND', 'C_OTH', 'J_TECH', 'J_PROF', 'J_DIR', 'I_PM', 'I_LB', 'H', 'A', 'Q'];
const MODE = (v) => { const s = String(v || '').toUpperCase(); if (!s) return null; if (/CASH/.test(s)) return 'CASH'; if (/UPI|GPAY|PHONEPE|PAYTM/.test(s)) return 'UPI'; if (/CH(E|Q)|DD|DRAFT/.test(s)) return 'CHEQUE'; if (/FUEL/.test(s)) return 'FUEL CARD'; return 'NEFT/RTGS'; };
const groupOf = (name) => db.prepare('SELECT * FROM account_groups WHERE UPPER(name) = UPPER(?)').get(String(name || '').trim());
const kindOfGroup = (g) => (g.name === 'Bank Accounts' ? 'BANK' : g.name === 'Cash-in-Hand' ? 'CASH' : 'GENERAL');
function ensureLedger(id, name, groupName, branchId) {
  if (id) return id;
  const ex = imp.lookup.account(name); if (ex) return ex.id;
  const g = groupOf(groupName);
  return db.prepare('INSERT INTO accounts(name, group_id, kind, branch_id, opening, active) VALUES (?,?,?,?,0,1)').run(name, g.id, kindOfGroup(g), kindOfGroup(g) === 'CASH' ? branchId || null : null).lastInsertRowid;
}
const isCashBank = (id) => !!id && exists(`SELECT 1 FROM accounts WHERE id = ? AND kind IN ('CASH','BANK')`, id);
// A cash/bank line that is already in the books through an imported/entered document (receipt, lorry payment, expense, cash GR…)
function autoDup(accountId, date, amount, side) {
  return db.prepare(`SELECT v.voucher_no, v.source, v.ref_no FROM vouchers v JOIN voucher_lines l ON l.voucher_id = v.id
    WHERE v.cancelled = 0 AND v.source != 'MANUAL' AND v.vdate = ? AND l.account_id = ? AND ROUND(l.${side}, 2) = ROUND(?, 2) LIMIT 1`).get(date, accountId, amount);
}
const SRC = { MR: 'money receipt', LHC_PAY: 'lorry hire payment', EXPENSE: 'vendor bill', GR_PAID: 'paid GR', GR_TOPAY: 'to-pay GR', FPA: 'FPA', BILL: 'bill', GST_PAY: 'GST payment', TDS_CHALLAN: 'TDS challan' };
const dupMsg = (x) => `Already in the books as ${SRC[x.source] || x.source} ${x.ref_no || x.voucher_no} (same date, amount and cash/bank) — leave this row out`;
const ledgerCheck = (d, e, key, label) => {
  if (d[key] || !d['new_' + key]) return;
  if (!d.new_group) e.push(`${label} "${d['new_' + key]}" not found — give "Group for new ledger" to create it`);
  else if (!groupOf(d.new_group)) e.push(`Group "${d.new_group}" not found (e.g. Indirect Expenses, Direct Expenses, Bank Accounts, Unsecured Loans, Fixed Assets)`);
};
const utrCheck = (ref, e, seen, label = 'UTR') => {
  if (!ref) return; const k = bankLib.UTR_KEY(ref); if (!k) return;
  if (seen.has('utr' + k)) e.push(`${label} ${ref} is used twice in the file`); seen.add('utr' + k);
  const used = bankLib.utrUsedBy(ref); if (used) e.push(`${label} ${ref} is already used on ${used}`);
};
const branchOr = (id, fallback) => id || fallback || 1;

// ---------------- GRs (all) ----------------
imp.register('gr_history', {
  label: 'GRs — all, with delivery and POD',
  note: 'Every consignment note of the period, delivered or not. Paid GRs post the freight to the booking branch cash on the GR date, to-pay GRs to the delivery branch cash on the delivery date (as the ERP does). TBB GRs are billed through the bills file.',
  cols: [
    ['gr_no', 'GR no.', 'upper', 1], ['gr_date', 'GR date', 'date', 1], ['origin_branch_id', 'Booking branch code', 'branch', 1], ['dest_branch_id', 'Destination branch code', 'branch', 1],
    ['payment_type', 'Payment (TBB/PAID/TOPAY)', 'enum', 1, ['TBB', 'PAID', 'TOPAY']], ['customer_id', 'Billing party code (TBB)', 'customer'],
    ['consignor_name', 'Consignor', 'text', 1], ['consignor_gstin', 'Consignor GSTIN', 'gstin'], ['consignee_name', 'Consignee', 'text', 1], ['consignee_gstin', 'Consignee GSTIN', 'gstin'],
    ['consignee_phone', 'Consignee phone', 'text'], ['invoice_no', 'Invoice no.', 'text'], ['invoice_value', 'Invoice value', 'num'], ['ewaybill_no', 'E-way bill no.', 'text'], ['goods_desc', 'Goods', 'text'],
    ['packages', 'Packages', 'num'], ['actual_weight', 'Actual weight', 'num'], ['charged_weight', 'Charged weight', 'num'], ['rate', 'Rate', 'num'], ['freight', 'Freight', 'num', 1],
    ['docket_charges', 'Docket charges', 'num'], ['loading_charges', 'Loading charges', 'num'], ['door_delivery', 'Door delivery', 'num'], ['other_charges', 'Other charges', 'num'],
    ['gst_rate', 'GST rate %', 'num'], ['gst_paid_by', 'GST paid by (CONSIGNOR/CONSIGNEE/TRANSPORTER)', 'enum', 0, ['CONSIGNOR', 'CONSIGNEE', 'TRANSPORTER']], ['gst_amount', 'GST amount', 'num'],
    ['status', 'Status (BOOKED/IN_TRANSIT/ARRIVED/DELIVERED/CANCELLED)', 'enum', 0, ['BOOKED', 'IN_TRANSIT', 'ARRIVED', 'DELIVERED', 'CANCELLED']], ['current_branch_id', 'Lying at branch code', 'branch'],
    ['delivered_on', 'Delivered on', 'date'], ['delivered_to', 'Delivered to', 'text'], ['pod', 'POD received (Y/N)', 'yesno'], ['pod_date', 'POD date', 'date'], ['remarks', 'Remarks', 'text']],
  sample: ['44101', '02-04-2026', 'DEL', 'MUM', 'TBB', 'C0001', 'Acme Auto Parts', '07AAACA1234A1Z5', 'Bharat Motors', '', '9800000000', 'INV-12', '85000', '331000000001', 'Auto parts', '12', '480', '500', '8', '4000', '100', '0', '0', '0', '5', 'CONSIGNOR', '', 'DELIVERED', '', '06-04-2026', 'Ramesh', 'Y', '10-04-2026', ''],
  rowCheck(d, e, seen) {
    if (d.gr_no) { if (seen.has('gr' + d.gr_no)) e.push('GR no. repeats in the file'); seen.add('gr' + d.gr_no); if (exists('SELECT 1 FROM grs WHERE gr_no = ?', d.gr_no)) e.push('GR no. already in the ERP'); }
    if (d.payment_type === 'TBB' && !d.customer_id) e.push('TBB GR needs the billing party code');
    if (d.gst_rate != null && ![0, 5, 12, 18].includes(d.gst_rate)) e.push('GST rate must be 0, 5, 12 or 18');
    if (d.status === 'DELIVERED' && !d.delivered_on) e.push('Delivered GR needs the delivery date');
    if (d.payment_type === 'TOPAY' && d.delivered_on && d.status && d.status !== 'DELIVERED') e.push('Delivery date given but status is not DELIVERED');
  },
  commit(rows, req) {
    let n = 0; const uid = req.session?.user?.id || null;
    rows.forEach(({ d }) => {
      const rate = d.gst_rate ?? 5; const by = d.gst_paid_by || 'CONSIGNOR';
      const sub = r2((d.freight || 0) + (d.docket_charges || 0) + (d.loading_charges || 0) + (d.door_delivery || 0) + (d.other_charges || 0));
      const gst = by === 'TRANSPORTER' ? (d.gst_amount != null ? r2(d.gst_amount) : r2(sub * rate / 100)) : 0;
      const status = d.status || (d.delivered_on ? 'DELIVERED' : 'BOOKED');
      const cancelled = status === 'CANCELLED' ? 1 : 0;
      const cur = d.current_branch_id || (status === 'DELIVERED' || status === 'ARRIVED' ? d.dest_branch_id : d.origin_branch_id);
      const id = db.prepare(`INSERT INTO grs (gr_no, gr_date, origin_branch_id, dest_branch_id, current_branch_id, customer_id, payment_type, consignor_name, consignor_gstin, consignee_name, consignee_gstin, consignee_phone,
          invoice_no, invoice_value, ewaybill_no, goods_desc, packages, actual_weight, charged_weight, rate, freight, docket_charges, loading_charges, door_delivery, other_charges, sub_total, gst_rate, gst_paid_by, gst_amount, total,
          status, delivered_at, delivered_to, pod_status, pod_date, remarks, cancelled, cancel_reason, created_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(d.gr_no, d.gr_date, d.origin_branch_id, d.dest_branch_id, cur, d.customer_id, d.payment_type,
        d.consignor_name, d.consignor_gstin, d.consignee_name, d.consignee_gstin, d.consignee_phone, d.invoice_no, d.invoice_value || 0, d.ewaybill_no, d.goods_desc, d.packages || 0, d.actual_weight || 0,
        d.charged_weight || d.actual_weight || 0, d.rate || 0, d.freight || 0, d.docket_charges || 0, d.loading_charges || 0, d.door_delivery || 0, d.other_charges || 0, sub, rate, by, gst, r2(sub + gst),
        cancelled ? 'BOOKED' : status, d.delivered_on ? d.delivered_on + ' 12:00:00' : null, d.delivered_to, d.pod ? 'RECEIVED' : 'PENDING', d.pod ? (d.pod_date || d.delivered_on) : null,
        d.remarks || 'Imported from old software', cancelled, cancelled ? 'Cancelled in old software' : null, uid).lastInsertRowid;
      h.grEvent(req, id, 'BOOKED', d.origin_branch_id, 'Imported from old software');
      if (status === 'DELIVERED') h.grEvent(req, id, 'DELIVERED', d.dest_branch_id, d.delivered_to || null);
      acc.postGR(id); n++;
    });
    return { added: n, updated: 0 };
  },
});

// ---------------- Bills (all) ----------------
imp.register('bill_history', {
  label: 'Bills — all',
  note: 'Every freight bill. Give the GR numbers on each bill (separated by ; or space) to link the GRs imported above; or leave them blank and give taxable value and GST. Bills post to the customer ledger and appear in GSTR-1. Payments come in through the receipts file.',
  cols: [
    ['bill_no', 'Bill no.', 'upper', 1], ['bill_date', 'Bill date', 'date', 1], ['customer_id', 'Customer code', 'customer', 1], ['branch_id', 'Billing branch code', 'branch'],
    ['gr_nos', 'GR numbers', 'text'], ['taxable', 'Taxable value', 'num'], ['gst_rate', 'GST rate %', 'num'], ['gst_paid_by', 'GST paid by (CONSIGNOR/CONSIGNEE/TRANSPORTER)', 'enum', 0, ['CONSIGNOR', 'CONSIGNEE', 'TRANSPORTER']],
    ['gst_amount', 'GST amount', 'num'], ['total', 'Bill total', 'num'], ['due_date', 'Due date', 'date'], ['submitted_on', 'Submitted on', 'date'],
    ['irn', 'IRN', 'text'], ['ack_no', 'Ack no.', 'text'], ['ack_date', 'Ack date', 'text'], ['cancelled', 'Cancelled (Y/N)', 'yesno']],
  sample: ['SCS/2627/101', '30-04-2026', 'C0001', 'DEL', '44101; 44102', '8200', '5', 'CONSIGNOR', '0', '8200', '30-05-2026', '02-05-2026', '', '', '', 'N'],
  rowCheck(d, e, seen) {
    if (d.bill_no) { if (seen.has('b' + d.bill_no)) e.push('Bill no. repeats in the file'); seen.add('b' + d.bill_no); if (exists('SELECT 1 FROM bills WHERE bill_no = ?', d.bill_no)) e.push('Bill no. already in the ERP'); }
    d.grIds = [];
    const nos = String(d.gr_nos || '').toUpperCase().split(/[;,\s]+/).filter(Boolean);
    let grSub = 0, grGst = 0;
    nos.forEach((no) => {
      const g = db.prepare('SELECT * FROM grs WHERE gr_no = ?').get(no);
      if (!g) return e.push(`GR ${no} not found — import GRs first`);
      if (d.cancelled) return;
      if (g.cancelled) return e.push(`GR ${no} is cancelled`);
      if (g.payment_type !== 'TBB') return e.push(`GR ${no} is ${g.payment_type}, not TBB`);
      if (d.customer_id && g.customer_id !== d.customer_id) return e.push(`GR ${no} belongs to another billing party`);
      if (g.bill_id) return e.push(`GR ${no} is already billed`);
      if (seen.has('g' + no)) return e.push(`GR ${no} is on two bills in the file`);
      seen.add('g' + no); d.grIds.push(g.id); grSub += g.sub_total; grGst += g.gst_amount;
      if (!d.gst_rate && d.gst_rate !== 0) { d.gst_rate = g.gst_rate; d.gst_paid_by = d.gst_paid_by || g.gst_paid_by; }
    });
    if (d.grIds.length) {
      if (d.taxable == null) d.taxable = r2(grSub); else if (Math.abs(d.taxable - grSub) > 1) e.push(`Taxable ₹${d.taxable} differs from its GRs (₹${r2(grSub)})`);
      if (d.gst_amount == null) d.gst_amount = r2(grGst);
    }
    if (d.taxable == null) e.push('Give the GR numbers or the taxable value');
    if (d.gst_rate != null && ![0, 5, 12, 18].includes(d.gst_rate)) e.push('GST rate must be 0, 5, 12 or 18');
    if (d.irn && !/^[a-f0-9]{64}$/i.test(d.irn)) e.push('IRN must be 64 characters');
    const rate = d.gst_rate ?? 5; const by = d.gst_paid_by || 'CONSIGNOR';
    if (d.gst_amount == null) d.gst_amount = by === 'TRANSPORTER' ? r2((d.taxable || 0) * rate / 100) : 0;
    const t = r2((d.taxable || 0) + d.gst_amount);
    if (d.total == null) d.total = t; else if (Math.abs(d.total - t) > 1) e.push(`Total ₹${d.total} is not taxable + GST (₹${t})`);
  },
  commit(rows, req) {
    let n = 0; const uid = req.session?.user?.id || null;
    rows.forEach(({ d }) => {
      const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(d.customer_id);
      const g0 = d.grIds.length ? db.prepare('SELECT origin_branch_id FROM grs WHERE id = ?').get(d.grIds[0]) : null;
      const br = branchOr(d.branch_id, c.billing_branch_id || (g0 && g0.origin_branch_id));
      const id = db.prepare(`INSERT INTO bills (bill_no, bill_date, customer_id, branch_id, sub_total, gst_amount, total, received, due_date, status, submitted_on, remarks, cancelled, created_by, gst_rate, gst_paid_by, irn, ack_no, ack_date)
        VALUES (?,?,?,?,?,?,?,0,?,?,?,?,?,?,?,?,?,?,?)`).run(d.bill_no, d.bill_date, d.customer_id, br, d.taxable, d.gst_amount, d.total, d.due_date || h.addDays(d.bill_date, c.credit_days || 30),
        d.cancelled ? 'CANCELLED' : 'OPEN', d.submitted_on, 'Imported from old software', d.cancelled ? 1 : 0, uid, d.gst_rate ?? 5, d.gst_paid_by || 'CONSIGNOR', d.irn || null, d.ack_no || null, d.ack_date || null).lastInsertRowid;
      if (!d.cancelled) d.grIds.forEach((g) => { db.prepare('UPDATE grs SET bill_id = ? WHERE id = ?').run(id, g); h.grEvent(req, g, 'BILLED', br, d.bill_no); });
      acc.postBill(id); n++;
    });
    return { added: n, updated: 0 };
  },
});

// ---------------- Credit & debit notes ----------------
const reasonCode = (type, text) => {
  const s = String(text || '').toLowerCase();
  if (type === 'CN') return /rate/.test(s) ? 'RATE_DIFF' : /disc/.test(s) ? 'DISCOUNT' : /damage|short|claim|loss/.test(s) ? 'DAMAGE_CLAIM' : /cancel/.test(s) ? 'GR_CANCEL' : 'OTHER';
  return /detention|halt|wait/.test(s) ? 'DETENTION' : /load|unload|extra|door|labour/.test(s) ? 'EXTRA_CHARGES' : /rate/.test(s) ? 'RATE_DIFF' : 'OTHER';
};
imp.register('note_history', {
  label: 'Credit notes and debit notes',
  note: 'Import after bills and before receipts. A credit note reduces the bill it names; a debit note becomes a new receivable. Both post to the ledgers and appear in GSTR-1 Table 9B. GST left blank is worked out from the bill (credit note) or from rate and payer (debit note).',
  cols: [
    ['note_no', 'Note no.', 'upper', 1], ['note_type', 'Type (CN/DN)', 'enum', 1, ['CN', 'DN']], ['note_date', 'Note date', 'date', 1], ['customer_id', 'Customer code', 'customer', 1],
    ['bill_no', 'Against bill no.', 'upper'], ['reason', 'Reason', 'text'], ['taxable', 'Taxable value', 'num', 1], ['gst_rate', 'GST rate %', 'num'],
    ['gst_paid_by', 'GST paid by (CONSIGNOR/CONSIGNEE/TRANSPORTER)', 'enum', 0, ['CONSIGNOR', 'CONSIGNEE', 'TRANSPORTER']], ['gst_amount', 'GST amount', 'num'], ['total', 'Note total', 'num'],
    ['irn', 'IRN', 'text'], ['ack_no', 'Ack no.', 'text'], ['ack_date', 'Ack date', 'text']],
  sample: ['CN/2627/7', 'CN', '15-05-2026', 'C0001', 'SCS/2627/101', 'Rate difference', '500', '', '', '', '', '', '', ''],
  rowCheck(d, e, seen) {
    if (d.note_no) { if (seen.has('n' + d.note_no)) e.push('Note no. repeats in the file'); seen.add('n' + d.note_no); if (exists('SELECT 1 FROM credit_notes WHERE note_no = ?', d.note_no) || exists('SELECT 1 FROM bills WHERE bill_no = ?', d.note_no)) e.push('Note no. already in the ERP'); }
    d.bill_id = null;
    if (d.bill_no) {
      const b = db.prepare('SELECT * FROM bills WHERE bill_no = ?').get(d.bill_no);
      if (!b) e.push(`Bill ${d.bill_no} not found — import bills first`);
      else if (d.customer_id && b.customer_id !== d.customer_id) e.push('That bill belongs to another customer');
      else if (b.cancelled) e.push('That bill is cancelled');
      else d.bill_id = b.id;
    } else if (d.note_type === 'CN') e.push('A credit note needs the bill it reduces');
    if (d.irn && !/^[a-f0-9]{64}$/i.test(d.irn)) e.push('IRN must be 64 characters');
    if (d.taxable == null || d.taxable <= 0) return;
    if (d.note_type === 'CN' && d.bill_id) {
      const info = notes.billTaxInfo(d.bill_id);
      d.gst_rate = d.gst_rate ?? info.rate; d.gst_paid_by = d.gst_paid_by || info.paidBy;
      if (d.gst_amount == null) d.gst_amount = r2(d.taxable * info.effective);
      const key = 'room' + d.bill_id; // running total of credit notes per bill in this file
      seen[key] = r2((seen[key] || 0) + d.taxable + d.gst_amount);
      if (seen[key] > r2(info.bill.total - info.bill.received) + 1) e.push(`Credit notes on ${d.bill_no} (₹${seen[key]}) exceed its unpaid balance (₹${r2(info.bill.total - info.bill.received)}) — import them before the receipts`);
    } else {
      d.gst_rate = d.gst_rate ?? 5; d.gst_paid_by = d.gst_paid_by || 'CONSIGNOR';
      if (d.gst_amount == null) d.gst_amount = d.gst_paid_by === 'TRANSPORTER' ? r2(d.taxable * d.gst_rate / 100) : 0;
    }
    const t = r2(d.taxable + d.gst_amount);
    if (d.total == null) d.total = t; else if (Math.abs(d.total - t) > 1) e.push(`Total ₹${d.total} is not taxable + GST (₹${t})`);
  },
  commit(rows, req) {
    let n = 0; const uid = req.session?.user?.id || null;
    rows.forEach(({ d }) => {
      const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(d.customer_id);
      const b = d.bill_id ? db.prepare('SELECT * FROM bills WHERE id = ?').get(d.bill_id) : null;
      const br = (b && b.branch_id) || c.billing_branch_id || 1;
      const id = db.prepare(`INSERT INTO credit_notes (note_no, note_type, note_date, customer_id, bill_id, branch_id, reason_code, reason, taxable, gst_rate, gst_paid_by, gst_amount, total, status, irn, ack_no, ack_date, created_by, approved_by, approved_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,'APPROVED',?,?,?,?,?,datetime('now','localtime'))`).run(d.note_no, d.note_type, d.note_date, d.customer_id, d.bill_id, br, reasonCode(d.note_type, d.reason),
        d.reason || 'Imported from old software', d.taxable, d.gst_rate, d.gst_paid_by, d.gst_amount, d.total, d.irn || null, d.ack_no || null, d.ack_date || null, uid, uid).lastInsertRowid;
      if (d.note_type === 'CN') {
        if (d.total > r2(b.total - b.received) + 1) throw Object.assign(new Error('cn'), { userMessage: `Credit note ${d.note_no} is more than the balance of ${b.bill_no}.` });
        db.prepare('UPDATE bills SET received = received + ?, credited = credited + ? WHERE id = ?').run(d.total, d.total, b.id);
        const nb = db.prepare('SELECT total, received FROM bills WHERE id = ?').get(b.id);
        db.prepare('UPDATE bills SET status = ? WHERE id = ?').run(billStatus(nb.total, nb.received), b.id);
      } else {
        const bid = db.prepare(`INSERT INTO bills(bill_no, bill_date, customer_id, branch_id, sub_total, gst_amount, total, due_date, remarks, created_by, bill_type, gst_rate, gst_paid_by, irn, ack_no, ack_date)
          VALUES (?,?,?,?,?,?,?,?,?,?,'DEBIT_NOTE',?,?,?,?,?)`).run(d.note_no, d.note_date, d.customer_id, br, d.taxable, d.gst_amount, d.total, h.addDays(d.note_date, c.credit_days || 0),
          (d.reason || 'Debit note') + (b ? ` (ref. ${b.bill_no})` : ''), uid, d.gst_rate, d.gst_paid_by, d.irn || null, d.ack_no || null, d.ack_date || null).lastInsertRowid;
        db.prepare('UPDATE credit_notes SET dn_bill_id = ? WHERE id = ?').run(bid, id);
        acc.postBill(bid);
      }
      notes.postNote(id); n++;
    });
    return { added: n, updated: 0 };
  },
});

// ---------------- Money receipts ----------------
imp.register('receipt_history', {
  label: 'Money receipts (payments received)',
  note: 'Each receipt is adjusted against the bills you list as "BILL NO: amount; BILL NO: amount", or against the oldest unpaid bills of that customer if left blank. Posts Dr cash/bank (+ TDS receivable, deductions) and Cr customer. Leave "Deposited in" blank to use the branch cash (cash) or the main bank account.',
  cols: [
    ['mr_no', 'MR no.', 'upper', 1], ['mr_date', 'MR date', 'date', 1], ['customer_id', 'Customer code', 'customer', 1], ['branch_id', 'Branch code', 'branch'],
    ['amount', 'Amount received', 'num', 1], ['tds_amount', 'TDS deducted by customer', 'num'], ['deduction', 'Other deduction / claim', 'num'], ['mode', 'Mode (CASH/CHEQUE/NEFT/UPI)', 'text', 1],
    ['account_id', 'Deposited in (cash/bank ledger)', 'cashbank'], ['ref_no', 'Cheque / UTR no.', 'text'], ['allocs', 'Bills adjusted (BILL: amount; …)', 'text'], ['remarks', 'Remarks', 'text'], ['cancelled', 'Cancelled (Y/N)', 'yesno']],
  sample: ['MR/2627/55', '20-05-2026', 'C0001', 'DEL', '7790', '164', '0', 'NEFT', 'HDFC Bank', 'UTR123456', 'SCS/2627/101: 7954', '', 'N'],
  rowCheck(d, e, seen) {
    if (d.mr_no) { if (seen.has('m' + d.mr_no)) e.push('MR no. repeats in the file'); seen.add('m' + d.mr_no); if (exists('SELECT 1 FROM money_receipts WHERE mr_no = ?', d.mr_no)) e.push('MR no. already in the ERP'); }
    d.mode = MODE(d.mode); d.list = [];
    if (d.mode !== 'CASH' && !d.cancelled) utrCheck(d.ref_no, e, seen);
    if (d.amount != null && d.amount <= 0) e.push('Amount must be more than zero');
    if (d.cancelled || !d.customer_id) return;
    const settle = r2((d.amount || 0) + (d.tds_amount || 0) + (d.deduction || 0));
    let used = 0;
    String(d.allocs || '').split(/;/).map((x) => x.trim()).filter(Boolean).forEach((part) => {
      const m = part.match(/^(.+?)\s*[:=]\s*([\d,.]+)$/);
      if (!m) return e.push(`Can't read "${part}" — write BILL NO: amount`);
      const b = db.prepare('SELECT * FROM bills WHERE UPPER(bill_no) = UPPER(?) AND cancelled = 0').get(m[1].trim());
      if (!b) return e.push(`Bill ${m[1].trim()} not found`);
      if (b.customer_id !== d.customer_id) return e.push(`Bill ${b.bill_no} belongs to another customer`);
      const amt = r2(Number(m[2].replace(/,/g, '')));
      seen['used' + b.id] = r2((seen['used' + b.id] || 0) + amt);
      if (seen['used' + b.id] > r2(b.total - b.received) + 1) e.push(`Adjustments to ${b.bill_no} exceed its balance (₹${r2(b.total - b.received)})`);
      d.list.push({ bill_id: b.id, amount: amt }); used = r2(used + amt);
    });
    if (used > settle + 1) e.push(`Bills adjusted ₹${used} is more than amount + TDS + deduction (₹${settle})`);
  },
  commit(rows, req) {
    let n = 0; const uid = req.session?.user?.id || null;
    rows.forEach(({ d }) => {
      const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(d.customer_id);
      const br = branchOr(d.branch_id, c.billing_branch_id);
      const settle = r2((d.amount || 0) + (d.tds_amount || 0) + (d.deduction || 0));
      let list = d.list;
      if (!d.cancelled && !list.length && !d.allocs) { // oldest bills first
        let left = settle; list = [];
        db.prepare('SELECT * FROM bills WHERE customer_id = ? AND cancelled = 0 AND total - received > 0.005 ORDER BY bill_date, id').all(d.customer_id).forEach((b) => {
          if (left <= 0.005) return; const a = r2(Math.min(left, b.total - b.received)); list.push({ bill_id: b.id, amount: a }); left = r2(left - a);
        });
      }
      const used = r2(list.reduce((s, a) => s + a.amount, 0));
      const accId = d.account_id || acc.defaultReceiptAccount(d.mode, br);
      const id = db.prepare(`INSERT INTO money_receipts(mr_no, mr_date, customer_id, branch_id, amount, tds_amount, deduction, mode, ref_no, remarks, unallocated, cancelled, created_by, account_id)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(d.mr_no, d.mr_date, d.customer_id, br, d.amount, d.tds_amount || 0, d.deduction || 0, d.mode, d.ref_no, d.remarks || 'Imported from old software',
        d.cancelled ? 0 : r2(Math.max(0, settle - used)), d.cancelled ? 1 : 0, uid, accId).lastInsertRowid;
      if (!d.cancelled) list.forEach((a) => {
        const b = db.prepare('SELECT * FROM bills WHERE id = ?').get(a.bill_id);
        if (a.amount > r2(b.total - b.received) + 1) throw Object.assign(new Error('alloc'), { userMessage: `Receipt ${d.mr_no}: adjustment to ${b.bill_no} is more than its balance.` });
        db.prepare('INSERT INTO mr_allocations(mr_id, bill_id, amount) VALUES (?,?,?)').run(id, b.id, a.amount);
        db.prepare('UPDATE bills SET received = received + ?, status = ? WHERE id = ?').run(a.amount, billStatus(b.total, b.received + a.amount), b.id);
      });
      acc.postReceipt(id); n++;
    });
    return { added: n, updated: 0 };
  },
});

// ---------------- Lorry hire challans with payments ----------------
imp.register('lhc_history', {
  label: 'Lorry hire challans — all, with advance and balance payments',
  note: 'Each challan posts lorry hire, TDS and the lorry owner\'s credit; the advance and balance paid post as payment vouchers from the cash/bank ledger named (or branch cash / main bank by mode). TDS left blank is worked out from the vendor\'s PAN and declaration, the same as in the ERP.',
  cols: [
    ['lhc_no', 'LHC no.', 'upper', 1], ['lhc_date', 'LHC date', 'date', 1], ['vendor_id', 'Vendor code', 'vendor', 1], ['vehicle_id', 'Vehicle number', 'vehicle'],
    ['from_branch_id', 'From branch code', 'branch', 1], ['to_branch_id', 'To branch code', 'branch'], ['hire_amount', 'Lorry hire', 'num', 1], ['loading_charges', 'Loading charges', 'num'],
    ['other_charges', 'Other charges', 'num'], ['detention', 'Detention', 'num'], ['deductions', 'Deductions', 'num'], ['tds_section', 'TDS head (C_IND/C_OTH)', 'enum', 0, ['C_IND', 'C_OTH']],
    ['tds_rate', 'TDS rate %', 'num'], ['tds_amount', 'TDS amount', 'num'],
    ['adv_amount', 'Advance paid', 'num'], ['adv_date', 'Advance date', 'date'], ['adv_mode', 'Advance mode', 'text'], ['adv_ref', 'Advance UTR / cheque', 'text'], ['adv_acc', 'Advance paid from (cash/bank ledger)', 'cashbank'],
    ['bal_amount', 'Balance paid', 'num'], ['bal_date', 'Balance date', 'date'], ['bal_mode', 'Balance mode', 'text'], ['bal_ref', 'Balance UTR / cheque', 'text'], ['bal_acc', 'Balance paid from (cash/bank ledger)', 'cashbank'],
    ['cancelled', 'Cancelled (Y/N)', 'yesno'], ['remarks', 'Remarks', 'text']],
  sample: ['LH/DEL/501', '03-04-2026', 'V0001', 'DL01AB1234', 'DEL', 'MUM', '40000', '0', '0', '0', '0', 'C_OTH', '', '', '30000', '03-04-2026', 'NEFT', 'UTR9001', '', '9200', '12-04-2026', 'NEFT', 'UTR9050', '', 'N', ''],
  rowCheck(d, e, seen) {
    if (d.lhc_no) { if (seen.has('l' + d.lhc_no)) e.push('LHC no. repeats in the file'); seen.add('l' + d.lhc_no); if (exists('SELECT 1 FROM lhcs WHERE lhc_no = ?', d.lhc_no)) e.push('LHC no. already in the ERP'); }
    if (!d.vendor_id || d.hire_amount == null) return;
    const v = db.prepare('SELECT * FROM vendors WHERE id = ?').get(d.vendor_id); const auto = acc.vendorLorryTds(v);
    d.tds_section = d.tds_section || auto.section;
    const base = r2(d.hire_amount + (d.loading_charges || 0) + (d.other_charges || 0) + (d.detention || 0) - (d.deductions || 0));
    if (d.tds_amount == null) { d.tds_rate = d.tds_rate ?? auto.rate; d.tds_amount = Math.round(base * d.tds_rate / 100); }
    else if (d.tds_rate == null) d.tds_rate = base ? r2(d.tds_amount * 100 / base) : 0;
    d.net = r2(base - d.tds_amount);
    if (d.net < 0) e.push('Net payable comes out negative');
    if ((d.adv_amount || 0) > 0 && !d.adv_date) e.push('Advance paid needs its date');
    if ((d.bal_amount || 0) > 0 && !d.bal_date) e.push('Balance paid needs its date');
    if (r2((d.adv_amount || 0) + (d.bal_amount || 0)) > d.net + 1) e.push(`Paid ₹${r2((d.adv_amount || 0) + (d.bal_amount || 0))} is more than net payable ₹${d.net} (hire less TDS)`);
    if (d.cancelled && ((d.adv_amount || 0) + (d.bal_amount || 0)) > 0) e.push('A cancelled challan cannot carry payments');
    if ((d.adv_amount || 0) > 0 && MODE(d.adv_mode) !== 'CASH') utrCheck(d.adv_ref, e, seen, 'Advance UTR');
    if ((d.bal_amount || 0) > 0 && MODE(d.bal_mode) !== 'CASH') utrCheck(d.bal_ref, e, seen, 'Balance UTR');
  },
  commit(rows, req) {
    let n = 0; const uid = req.session?.user?.id || null;
    rows.forEach(({ d }) => {
      const adv = r2(d.adv_amount || 0); const bal = r2(d.bal_amount || 0);
      const st = d.cancelled ? 'CANCELLED' : adv + bal >= d.net - 0.005 && d.net > 0 ? 'PAID' : adv > 0 ? 'ADVANCE_PAID' : 'OPEN';
      const id = db.prepare(`INSERT INTO lhcs (lhc_no, lhc_date, vendor_id, vehicle_id, from_branch_id, to_branch_id, hire_amount, loading_charges, other_charges, detention, deductions, tds_rate, tds_amount, tds_section,
          net_payable, advance_amount, advance_paid, balance_paid, status, remarks, cancelled, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(d.lhc_no, d.lhc_date, d.vendor_id, d.vehicle_id, d.from_branch_id, d.to_branch_id, d.hire_amount, d.loading_charges || 0, d.other_charges || 0, d.detention || 0, d.deductions || 0,
          d.tds_rate, d.tds_amount, d.tds_section, d.net, adv, 0, 0, 'OPEN', d.remarks || 'Imported from old software', d.cancelled ? 1 : 0, uid).lastInsertRowid;
      acc.postLHC(id);
      [['ADVANCE', adv, d.adv_date, d.adv_mode, d.adv_ref, d.adv_acc], ['BALANCE', bal, d.bal_date, d.bal_mode, d.bal_ref, d.bal_acc]].forEach(([type, amt, date, mode, ref, accId]) => {
        if (amt <= 0) return;
        const m = MODE(mode) || 'NEFT/RTGS';
        const pid = db.prepare(`INSERT INTO lhc_payments (voucher_no, lhc_id, pay_type, pay_date, amount, mode, ref_no, remarks, created_by, account_id) VALUES (?,?,?,?,?,?,?,?,?,?)`)
          .run(h.nextDocNo(type === 'ADVANCE' ? 'ATH' : 'BTH', d.from_branch_id, date), id, type, date, amt, m, ref || null, 'Imported from old software', uid, accId || acc.defaultReceiptAccount(m, d.from_branch_id)).lastInsertRowid;
        acc.postLHCPayment(pid);
        db.prepare(`UPDATE lhcs SET ${type === 'ADVANCE' ? 'advance_paid' : 'balance_paid'} = ? WHERE id = ?`).run(amt, id);
      });
      db.prepare('UPDATE lhcs SET status = ? WHERE id = ?').run(st, id);
      n++;
    });
    return { added: n, updated: 0 };
  },
});

// ---------------- Vendor bills / expenses ----------------
imp.register('vendor_bills', {
  label: 'Vendor bills and expenses',
  note: 'Bills from suppliers and other expenses, with GST (ITC / NO_ITC / RCM / NONE) and TDS. "Paid from" is a cash or bank ledger if paid at once, or CREDIT to book it to the vendor\'s ledger (pay it later through the cash/bank book file). Saved as approved and posted; GST input goes into GSTR-3B and 2B matching, TDS into the TDS register.',
  cols: [
    ['bill_no', 'Vendor bill no.', 'text'], ['exp_date', 'Bill date', 'date', 1], ['branch_id', 'Branch code', 'branch', 1], ['vendor_id', 'Vendor code', 'vendor'], ['payee', 'Payee name (if no vendor code)', 'text'],
    ['head', 'Expense head (ledger)', 'ledger', 1], ['new_group', 'Group for new ledger', 'text'], ['amount', 'Amount before GST', 'num', 1],
    ['gst_mode', 'GST (ITC/NO_ITC/RCM/NONE)', 'enum', 0, ['ITC', 'NO_ITC', 'RCM', 'NONE']], ['gst_rate', 'GST rate %', 'num'], ['gst_amount', 'GST amount', 'num'],
    ['gst_type', 'GST type (INTRA/INTER)', 'enum', 0, ['INTRA', 'INTER']], ['supplier_gstin', 'Supplier GSTIN', 'gstin'],
    ['tds_section', 'TDS head (C_IND/C_OTH/J_PROF/J_TECH/I_LB/I_PM/H/A/Q)', 'enum', 0, TDS_CODES], ['tds_amount', 'TDS amount', 'num'],
    ['paid_from', 'Paid from (cash/bank ledger or CREDIT)', 'text', 1], ['description', 'Description', 'text']],
  sample: ['MC/26/118', '12-05-2026', 'DEL', '', 'Mehta & Co', 'Professional Fees', '', '60000', 'ITC', '18', '10800', 'INTRA', '07AAFFM1234K1Z9', 'J_PROF', '6000', 'CREDIT', 'Audit fees'],
  rowCheck(d, e, seen) {
    ledgerCheck(d, e, 'head', 'Expense head');
    if (/^credit$/i.test(d.paid_from || '')) { d.pay_credit = 1; if (!d.vendor_id) e.push('A bill on CREDIT needs the vendor code'); }
    else if (d.paid_from) { const x = imp.lookup.cashbank(d.paid_from); if (!x) e.push(`Paid from: "${d.paid_from}" is not a cash or bank ledger (or write CREDIT)`); else d.pay_account_id = x.id; }
    d.gst_mode = d.gst_mode || ((d.gst_amount || 0) > 0 ? 'ITC' : 'NONE');
    if (d.gst_mode !== 'NONE' && d.gst_amount == null) d.gst_amount = r2((d.amount || 0) * (d.gst_rate || 0) / 100);
    if (d.gst_mode === 'NONE') d.gst_amount = 0;
    if (d.gst_mode === 'ITC' && !d.supplier_gstin) e.push('ITC needs the supplier GSTIN');
    if ((d.tds_amount || 0) > 0 && !d.tds_section) e.push('Give the TDS head for the TDS amount');
    if (d.vendor_id && !d.bill_no) e.push("Vendor bill needs the vendor's invoice number");
    if (d.bill_no && d.exp_date) {
      const party = d.vendor_id ? 'V' + d.vendor_id : d.supplier_gstin ? 'G' + d.supplier_gstin : 'P' + String(d.payee || '').replace(/[\s.]/g, '').toUpperCase();
      const k = 'vb' + party + '|' + controls.normBill(d.bill_no) + '|' + d.exp_date.slice(0, 7);
      if (seen.has(k)) e.push('Same vendor invoice twice in the file'); seen.add(k);
      const dup = controls.findDupBill(d); if (dup) e.push(`Already entered as ${dup.exp_no} — the same vendor invoice cannot be entered twice`);
    }
  },
  commit(rows, req) {
    let n = 0; const uid = req.session?.user?.id || null;
    rows.forEach(({ d }) => {
      const head = ensureLedger(d.head, d.new_head, d.new_group, d.branch_id);
      let gstType = d.gst_type;
      if (!gstType) { const b = db.prepare('SELECT state FROM branches WHERE id = ?').get(d.branch_id); gstType = d.supplier_gstin && acc.STATE_CODES[d.supplier_gstin.slice(0, 2)] !== (b && b.state) ? 'INTER' : 'INTRA'; }
      const pay = d.pay_credit ? acc.vendorAccount(d.vendor_id) : d.pay_account_id;
      const payee = d.payee || (d.vendor_id ? db.prepare('SELECT name FROM vendors WHERE id = ?').get(d.vendor_id).name : null);
      const id = db.prepare(`INSERT INTO expenses (exp_no, exp_date, branch_id, account_id, pay_account_id, amount, gst_amount, payee, bill_no, description, status, approved_by, approved_at, created_by, vendor_id, tds_section, tds_amount, gst_mode, gst_type, gst_rate, supplier_gstin)
        VALUES (?,?,?,?,?,?,?,?,?,?,'APPROVED',?,datetime('now','localtime'),?,?,?,?,?,?,?,?)`).run(h.nextDocNo('EXP', d.branch_id, d.exp_date), d.exp_date, d.branch_id, head, pay, d.amount, d.gst_amount || 0, payee,
        d.bill_no, d.description || 'Imported from old software', uid, uid, d.vendor_id, d.tds_section, d.tds_amount || 0, d.gst_mode, gstType, d.gst_rate || 0, d.supplier_gstin).lastInsertRowid;
      acc.postExpense(id); n++;
    });
    return { added: n, updated: 0 };
  },
});

// ---------------- Cash & bank book (one line per entry) ----------------
imp.register('cashbook', {
  label: 'Cash book and bank book entries',
  note: 'One row per entry: the cash or bank ledger, the other ledger (party, expense head, loan, another bank…) and the amount received or paid. Import this LAST. Entries already in the books through receipts, lorry hire payments, vendor bills or cash GRs are found (same date, amount and cash/bank ledger) and marked, so they are not counted twice. New ledgers are created if you give their group.',
  cols: [
    ['vdate', 'Date', 'date', 1], ['branch_id', 'Branch code', 'branch', 1], ['cash', 'Cash / bank ledger', 'cashbank', 1], ['other', 'Other ledger (particulars)', 'ledger', 1], ['new_group', 'Group for new ledger', 'text'],
    ['receipt', 'Receipt (money in)', 'num'], ['payment', 'Payment (money out)', 'num'], ['narration', 'Narration', 'text'], ['ref_no', 'Voucher / cheque no.', 'text']],
  sample: ['05-05-2026', 'DEL', 'Cash — Delhi', 'Diesel & Fuel', '', '', '2500', 'Diesel for pickup van', 'CP-118'],
  rowCheck(d, e, seen) {
    ledgerCheck(d, e, 'other', 'Other ledger');
    const rc = d.receipt || 0, py = d.payment || 0;
    if ((rc > 0) === (py > 0)) e.push('Give either a receipt or a payment amount');
    if (d.other && d.other === d.cash) e.push('Other ledger is the same as the cash/bank ledger');
    if (d.cash && d.vdate && (rc > 0 || py > 0)) { const x = autoDup(d.cash, d.vdate, rc > 0 ? rc : py, rc > 0 ? 'dr' : 'cr'); if (x) e.push(dupMsg(x)); }
    if (d.ref_no && bankLib.looksLikeRef(d.ref_no) && !e.some((x) => /Already in the books/.test(x))) utrCheck(d.ref_no, e, seen);
    if (d.ref_no && d.vdate && exists(`SELECT 1 FROM vouchers WHERE source = 'MANUAL' AND cancelled = 0 AND ref_no = ? AND vdate = ? AND narration LIKE 'Imported%' AND amount = ?`, d.ref_no, d.vdate, rc || py)) e.push('This entry was imported before');
  },
  commit(rows, req) {
    let n = 0; const uid = req.session?.user?.id || null;
    rows.forEach(({ d }) => {
      const other = ensureLedger(d.other, d.new_other, d.new_group, d.branch_id);
      const amt = r2(d.receipt || d.payment); const inflow = (d.receipt || 0) > 0;
      const vtype = isCashBank(other) ? 'CONTRA' : inflow ? 'RECEIPT' : 'PAYMENT';
      acc.createVoucher({ vtype, vdate: d.vdate, branch_id: d.branch_id, narration: `Imported: ${d.narration || ''}`.trim(), ref_no: d.ref_no || null, user_id: uid,
        lines: inflow ? [{ account_id: d.cash, dr: amt }, { account_id: other, cr: amt }] : [{ account_id: other, dr: amt }, { account_id: d.cash, cr: amt }] });
      n++;
    });
    return { added: n, updated: 0 };
  },
});

// ---------------- Journal / multi-line vouchers ----------------
imp.register('vouchers', {
  label: 'Journal and other vouchers (multi-line)',
  note: 'For journals and any voucher with more than two lines: one row per ledger line, rows with the same voucher number form one voucher and must balance (debit = credit). Vouchers touching cash or bank are checked against entries already in the books, like the cash book file.',
  cols: [
    ['voucher_no', 'Voucher no.', 'text', 1], ['vdate', 'Date', 'date', 1], ['vtype', 'Type (JOURNAL/PAYMENT/RECEIPT/CONTRA)', 'enum', 0, ['JOURNAL', 'PAYMENT', 'RECEIPT', 'CONTRA']], ['branch_id', 'Branch code', 'branch', 1],
    ['ledger', 'Ledger', 'ledger', 1], ['new_group', 'Group for new ledger', 'text'], ['dr', 'Debit', 'num'], ['cr', 'Credit', 'num'], ['narration', 'Narration', 'text']],
  sample: ['JV-12', '31-05-2026', 'JOURNAL', 'HO', 'Depreciation', 'Indirect Expenses', '15000', '', 'Depreciation for May'],
  rowCheck(d, e) {
    ledgerCheck(d, e, 'ledger', 'Ledger');
    if (((d.dr || 0) > 0) === ((d.cr || 0) > 0)) e.push('Give either a debit or a credit');
  },
  groupCheck(rows) {
    const g = new Map();
    rows.forEach((r) => { const k = String(r.d.voucher_no || '').toUpperCase(); if (!g.has(k)) g.set(k, []); g.get(k).push(r); });
    for (const [k, list] of g) {
      const dr = r2(list.reduce((s, r) => s + (r.d.dr || 0), 0)); const cr = r2(list.reduce((s, r) => s + (r.d.cr || 0), 0));
      const add = (msg) => list.forEach((r) => { if (!r.errors.includes(msg)) r.errors.push(msg); });
      if (list.length < 2) add(`Voucher ${k} has only one line`);
      if (Math.abs(dr - cr) > 0.005) add(`Voucher ${k} does not balance (Dr ₹${dr}, Cr ₹${cr})`);
      if (new Set(list.map((r) => r.d.vdate)).size > 1) add(`Voucher ${k} has more than one date`);
      list.forEach((r) => { if (r.d.ledger && isCashBank(r.d.ledger) && r.d.vdate) { const x = autoDup(r.d.ledger, r.d.vdate, r.d.dr || r.d.cr, r.d.dr ? 'dr' : 'cr'); if (x) add(dupMsg(x)); } });
      if (list[0].d.vdate && exists(`SELECT 1 FROM vouchers WHERE source = 'MANUAL' AND cancelled = 0 AND ref_no = ? AND vdate = ? AND narration LIKE 'Imported%'`, k, list[0].d.vdate)) add('This voucher was imported before');
      if (list.some((r) => r.errors.length)) add(`Another line of voucher ${k} has a problem`);
    }
  },
  commit(rows, req) {
    let n = 0; const uid = req.session?.user?.id || null; const g = new Map();
    rows.forEach((r) => { const k = String(r.d.voucher_no).toUpperCase(); if (!g.has(k)) g.set(k, []); g.get(k).push(r.d); });
    for (const [k, list] of g) {
      const lines = list.map((d) => ({ account_id: ensureLedger(d.ledger, d.new_ledger, d.new_group, d.branch_id), dr: d.dr || 0, cr: d.cr || 0 }));
      const cb = lines.filter((l) => isCashBank(l.account_id));
      const vtype = list[0].vtype || (!cb.length ? 'JOURNAL' : cb.length === lines.length ? 'CONTRA' : cb.some((l) => l.dr) ? 'RECEIPT' : 'PAYMENT');
      acc.createVoucher({ vtype, vdate: list[0].vdate, branch_id: list[0].branch_id, narration: `Imported: ${list.find((d) => d.narration)?.narration || ''}`.trim(), ref_no: k, lines, user_id: uid });
      n++;
    }
    return { added: n, updated: 0 };
  },
});

// Tariffs and ledger openings belong to both options
imp.SECTIONS[2].kinds.unshift('openings', 'tariffs');
module.exports = {};
