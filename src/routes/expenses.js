// Branch expenses with approval, and petty cash
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const acc = require('../lib/accounts');
const bankLib = require('../lib/bank');
const { requirePerm, userError, branchClause } = require('../lib/auth');
const att = require('../lib/attachments');
const controls = require('../lib/controls');
const xl = require('../lib/xlsx-export');
const wh = require('../lib/warehouse');

router.use(requirePerm('expenses', 'expense_approve', 'accounts'));

const heads = () => db.prepare(`SELECT a.id, a.name, g.name AS group_name FROM accounts a JOIN account_groups g ON g.id = a.group_id
  WHERE g.nature = 'EXPENSE' AND a.kind = 'GENERAL' AND a.active = 1 AND (a.system_key IS NULL OR a.system_key NOT IN ('LORRY_HIRE','ROUND_OFF','CLAIMS')) ORDER BY g.sort, a.name`).all();
const payAccounts = (req) => acc.cashBankAccounts().filter((a) => h.can(req.session.user, 'accounts') || a.branch_id === req.session.branchId);
const eSelect = `SELECT e.*, a.name AS head, p.name AS paid_from, p.kind AS paid_kind, b.name AS branch_name, u.name AS created_by_name, ap.name AS approved_by_name
  FROM expenses e JOIN accounts a ON a.id = e.account_id JOIN accounts p ON p.id = e.pay_account_id JOIN branches b ON b.id = e.branch_id
  LEFT JOIN users u ON u.id = e.created_by LEFT JOIN users ap ON ap.id = e.approved_by`;

router.get('/', (req, res) => {
  const status = ['PENDING', 'APPROVED', 'REJECTED'].includes(req.query.status) ? req.query.status : '';
  const bc = branchClause(req, ['e.branch_id']);
  const w = [bc.sql]; const p = [...bc.params];
  if (status) { w.push('e.status = ?'); p.push(status); }
  const rows = db.prepare(`${eSelect} WHERE ${w.join(' AND ')} ORDER BY e.status = 'PENDING' DESC, e.id DESC LIMIT 500`).all(...p);
  const t = h.today();
  const petty = acc.cashBankAccounts().filter((a) => a.kind === 'CASH' && (h.allBranches(req.session.user) || a.branch_id === req.session.branchId))
    .map((a) => ({ ...a, bal: acc.accountBalance(a.id, t) }));
  const docs = att.counts('expense');
  const splits = new Map(db.prepare(`SELECT ca.source_id, c.code, ca.basis FROM cost_allocations ca JOIN cost_centres c ON c.id = ca.cost_centre_id WHERE ca.source = 'EXPENSE'`).all().map((x) => [x.source_id, x]));
  const hasWh = !!db.prepare('SELECT 1 FROM cost_centres WHERE active = 1').get();
  rows.forEach((r) => { r.docs = docs.get(r.id) || 0; r.split = splits.get(r.id) || null; r.hasWh = hasWh; });
  res.render('expenses/list', { title: 'Expenses & petty cash', controlProblems: controls.problems, fyFrom: h.today().slice(0, 4) - (h.today().slice(5, 7) < '04' ? 1 : 0) + '-04-01', rows, status, petty, banks: acc.cashBankAccounts().filter((a) => a.kind === 'BANK'), today: t });
});

const vendorsList = () => db.prepare('SELECT id, code, name, pan, deductee_type FROM vendors WHERE active = 1 ORDER BY name').all();
const sections = () => db.prepare('SELECT * FROM tds_sections WHERE active = 1 ORDER BY sort').all();
// Suggested TDS: nil below thresholds (single payment and yearly total for this party), higher rate without PAN
function suggestTds(sectionCode, vendor, amount, date) {
  const s = acc.tdsSection(sectionCode);
  if (!s) return { tds: 0, reason: null };
  const fyStart = `20${h.fyOf(date).slice(0, 2)}-04-01`;
  const prior = vendor ? db.prepare(`SELECT COALESCE(SUM(base_amount),0) t FROM tds_entries WHERE vendor_id = ? AND section_code = ? AND cancelled = 0 AND tx_date >= ?`).get(vendor.id, s.code, fyStart).t : 0;
  const overSingle = s.threshold_single == null ? false : amount > s.threshold_single;
  const overAnnual = s.threshold_annual == null ? false : prior + amount > s.threshold_annual;
  const noLimits = s.threshold_single == null && s.threshold_annual == null;
  if (!noLimits && !overSingle && !overAnnual && !(s.threshold_annual === 0)) return { tds: 0, reason: 'BELOW_THRESHOLD' };
  const rate = vendor && vendor.pan ? s.rate : acc.NO_PAN_RATE;
  return { tds: h.r2(amount * rate / 100), reason: vendor && vendor.pan ? null : 'NO_PAN' };
}
function formLocals(req, e, error) {
  const centres = wh.centres().filter((c) => c.active);
  return { centres, CATEGORY: wh.CATEGORY, title: 'New expense / bill', e, heads: heads(), pays: payAccounts(req), vendors: vendorsList(), sections: sections(), error };
}
// Expense register for Excel: online links to the ERP, or a ZIP with the documents for offline use
router.get('/register.:ext', async (req, res, next) => {
  try {
    const isD = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
    const from = isD(req.query.from) ? req.query.from : h.today().slice(0, 8) + '01'; const to = isD(req.query.to) ? req.query.to : h.today();
    const bc = branchClause(req, ['e.branch_id']);
    const w = [bc.sql, 'e.exp_date BETWEEN ? AND ?']; const p = [...bc.params, from, to];
    if (['PENDING', 'APPROVED', 'REJECTED'].includes(req.query.status)) { w.push('e.status = ?'); p.push(req.query.status); }
    const rows = db.prepare(`${eSelect} WHERE ${w.join(' AND ')} ORDER BY e.exp_date, e.id`).all(...p).map((e) => ({ ...e, date: e.exp_date, total: h.r2(e.amount + e.gst_amount),
      net: h.r2(e.amount + (['ITC', 'NO_ITC'].includes(e.gst_mode) ? e.gst_amount : 0) - (e.tds_amount || 0)), gst_t: { ITC: 'Input credit', NO_ITC: 'Not claimable', RCM: 'Reverse charge', NONE: '' }[e.gst_mode || 'NONE'],
      paid: e.paid_kind === 'VENDOR' ? 'On credit — ' + e.paid_from : e.paid_from, __folder: e.exp_no }));
    const docs = att.counts('expense');
    const opts = { title: 'Expense register', subtitle: `${h.fmtDate(from)} to ${h.fmtDate(to)}${req.query.status ? ' · ' + req.query.status : ''} · ${rows.length} entries`, rows, base: att.baseUrl(req),
      docs: (r) => (docs.get(r.id) ? { entity: 'expense', id: r.id, n: docs.get(r.id) } : null),
      columns: [{ header: 'Expense no.', key: 'exp_no', width: 20 }, { header: 'Date', key: 'date', type: 'date', width: 11 }, { header: 'Branch', key: 'branch_name', width: 16 }, { header: 'Expense head', key: 'head', width: 22 },
        { header: 'Payee / vendor', key: 'payee', width: 24 }, { header: 'Bill no.', key: 'bill_no', width: 14 }, { header: 'Description', key: 'description', width: 28 },
        { header: 'Amount', key: 'amount', type: 'money', width: 12 }, { header: 'GST', key: 'gst_amount', type: 'money', width: 10 }, { header: 'GST treatment', key: 'gst_t', width: 14 },
        { header: 'Supplier GSTIN', key: 'supplier_gstin', width: 17 }, { header: 'TDS', key: 'tds_amount', type: 'money', width: 10 }, { header: 'Total', key: 'total', type: 'money', width: 12 },
        { header: 'Net paid / payable', key: 'net', type: 'money', width: 13 }, { header: 'Paid from', key: 'paid', width: 22 }, { header: 'Status', key: 'status', width: 11 },
        { header: 'Entered by', key: 'created_by_name', width: 14 }, { header: 'Approved by', key: 'approved_by_name', width: 14 }] };
    const name = `Expense-register-${from}-to-${to}`;
    if (req.params.ext === 'zip') return await xl.sendZip(res, name, opts);
    if (req.params.ext === 'xlsx') return await xl.sendXlsx(res, name, opts);
    throw userError('Not found', 404);
  } catch (e) { next(e); }
});

router.get('/new', (req, res) => {
  const e = { exp_date: h.today(), pay_account_id: acc.branchCash(req.session.branchId), gst_mode: 'NONE', gst_type: 'INTRA' };
  let note = null;
  const l = req.query.from2b ? db.prepare('SELECT * FROM gstr2b_lines WHERE id = ?').get(Number(req.query.from2b)) : null;
  if (l) { // invoice found on the GST portal (GSTR-2B) but not booked yet
    const v = db.prepare('SELECT * FROM vendors WHERE upper(gstin) = ?').get(l.supplier_gstin);
    Object.assign(e, { vendor_id: v && v.id, supplier_gstin: l.supplier_gstin, bill_no: l.inv_no, amount: l.taxable, gst_amount: h.r2(l.igst + l.cgst + l.sgst),
      gst_type: l.igst > 0 ? 'INTER' : 'INTRA', gst_mode: 'ITC', exp_date: l.inv_date && l.inv_date <= h.today() ? l.inv_date : h.today(), pay_account_id: -1,
      description: `Booked from GSTR-2B ${l.period}` });
    const reg = require('../lib/tax').registrations().find((r) => r.gstin === l.gstin);
    note = `Invoice ${l.inv_no} of ${l.supplier_name || l.supplier_gstin} from GSTR-2B. Choose the expense head and submit.` +
      (reg && !reg.branches.includes(req.session.branchId) ? ` Your working branch is not under GSTIN ${l.gstin}; switch to one of: ${reg.branchNames.join(', ')} so the credit goes to the right GSTIN.` : '');
  }
  res.render('expenses/form', { ...formLocals(req, e, null), note });
});
router.post('/new', att.accept('docs'), (req, res) => {
  const b = req.body;
  const e = { exp_date: /^\d{4}-\d{2}-\d{2}$/.test(b.exp_date || '') ? b.exp_date : h.today(), account_id: Number(b.account_id), pay_account_id: Number(b.pay_account_id),
    amount: h.r2(h.num(b.amount)), gst_amount: h.r2(h.num(b.gst_amount)), payee: (b.payee || '').trim() || null, bill_no: (b.bill_no || '').trim() || null, description: (b.description || '').trim() || null,
    vendor_id: Number(b.vendor_id) || null, tds_section: b.tds_section || null, tds_amount: b.tds_amount === '' || b.tds_amount == null ? null : h.r2(h.num(b.tds_amount)),
    gst_mode: ['NONE', 'ITC', 'NO_ITC', 'RCM'].includes(b.gst_mode) ? b.gst_mode : 'NONE', gst_type: b.gst_type === 'INTER' ? 'INTER' : 'INTRA', gst_rate: h.num(b.gst_rate),
    supplier_gstin: (b.supplier_gstin || '').trim().toUpperCase() || null, utr: (b.utr || '').trim().toUpperCase() || null };
  try {
    if (!heads().some((x) => x.id === e.account_id)) throw userError('Choose the expense head.');
    const vendor = e.vendor_id ? db.prepare('SELECT * FROM vendors WHERE id = ?').get(e.vendor_id) : null;
    const vendorAcc = vendor ? acc.vendorAccount(vendor.id) : null;
    if (e.pay_account_id === -1) { if (!vendorAcc) throw userError('Choose the party to book the bill on credit.'); e.pay_account_id = vendorAcc; }
    else if (!payAccounts(req).some((x) => x.id === e.pay_account_id)) throw userError('Choose where it was paid from.');
    if (e.amount <= 0) throw userError('Enter the amount.');
    if (e.exp_date > h.today()) throw userError('Expense date cannot be in the future.');
    if (e.gst_mode === 'NONE') e.gst_amount = 0;
    if (e.gst_mode === 'RCM') {
      if (![5, 12, 18, 28].includes(e.gst_rate)) throw userError('Choose the GST rate payable under reverse charge.');
      e.gst_amount = h.r2(e.amount * e.gst_rate / 100);
    } else if (e.gst_amount < 0 || e.gst_amount > e.amount) throw userError('GST amount looks wrong.');
    if (e.gst_mode === 'ITC' && e.gst_amount > 0 && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(e.supplier_gstin || '')) throw userError("Enter the supplier's GSTIN to claim input tax credit.");
    if (e.tds_section) {
      if (!acc.tdsSection(e.tds_section)) throw userError('Unknown TDS section.');
      if (!vendor) throw userError('Choose the party (deductee) for TDS. Add them under Masters → Vendors with PAN.');
      if (e.tds_amount == null) e.tds_amount = suggestTds(e.tds_section, vendor, e.amount, e.exp_date).tds;
      if (e.tds_amount < 0 || e.tds_amount > e.amount) throw userError('TDS amount looks wrong.');
    } else e.tds_amount = 0;
    if (!e.payee && vendor) e.payee = vendor.name;
    if (vendor && !e.bill_no) throw userError("Enter the vendor's invoice / bill number.");
    if (e.utr) bankLib.assertUtrFree(e.utr);
    const dup = controls.findDupBill(e);
    if (dup) throw userError(controls.dupMessage(dup, e.bill_no));
    const files = req.files || [];
    if (!files.length && db.prepare('SELECT expense_docs_required r FROM company WHERE id = 1').get().r) throw userError('Attach the invoice / bill / voucher copy (PDF or photo). Documents are compulsory for expenses — Company Settings.');
    const id = db.transaction(() => {
      const no = h.nextDocNo('EXP', req.session.branchId, e.exp_date);
      const cols = Object.keys(e);
      const r = db.prepare(`INSERT INTO expenses(exp_no, branch_id, created_by, ${cols.join(',')}) VALUES (?,?,?,${cols.map(() => '?').join(',')})`)
        .run(no, req.session.branchId, req.session.user.id, ...cols.map((c) => e[c]));
      h.audit(req, 'CREATE', 'expenses', r.lastInsertRowid, e);
      att.save('expense', r.lastInsertRowid, files, req.session.user.id);
      return r.lastInsertRowid;
    })();
    req.flash('success', `Expense saved${files.length ? ` with ${files.length} document${files.length > 1 ? 's' : ''}` : ''} and sent for approval.` + (e.tds_amount ? ` TDS ₹${h.money(e.tds_amount)} will be deducted.` : ''));
    // cost centre (older forms sent a warehouse)
    if (Number(b.wh_id)) wh.syncWarehouseCentres();
    let ccId = Number(b.cc_id) || (Number(b.wh_id) ? (wh.centreOfWarehouse(Number(b.wh_id)) || {}).id : null);
    let ccBasis = b.cc_basis || b.wh_basis || 'NONE';
    if (!ccId) { // expense head attached to a warehouse → that warehouse's cost centre (rent etc. divided among clients by space)
      const link = wh.warehouseOfLedger(e.account_id);
      if (link) { wh.syncWarehouseCentres(); const c = wh.centreOfWarehouse(link.warehouse_id); if (c) { ccId = c.id; ccBasis = wh.occupancy(link.warehouse_id, e.exp_date).rows.length ? 'SPACE' : 'NONE'; } }
    }
    if (ccId && ccBasis === 'PERCENT') return res.redirect(`/costcentre/tag/EXPENSE/${id}?cc=${ccId}&basis=PERCENT&back=/expenses${wh.isMonth(b.cc_month) ? '&month=' + b.cc_month : ''}`);
    if (ccId) {
      try { wh.saveAllocation({ source: 'EXPENSE', id, costCentreId: ccId, basis: ccBasis.startsWith('SPACE') ? 'SPACE' : 'NONE', includeVacant: ccBasis === 'SPACE_V', month: b.cc_month, userId: req.session.user.id }); }
      catch (err) { if (!err.userMessage) throw err; req.flash('error', 'Expense saved, but not put in the cost centre: ' + err.userMessage); return res.redirect(`/costcentre/tag/EXPENSE/${id}?back=/expenses`); }
    }
    return res.redirect('/expenses#e' + id);
  } catch (err) {
    if (err.code === 'SQLITE_CONSTRAINT_UNIQUE' && /bill/.test(err.message)) err = userError('This vendor invoice number is already entered. The same vendor invoice cannot be entered twice.');
    if (!err.userMessage) throw err;
    return res.status(400).render('expenses/form', formLocals(req, { ...e, pay_account_id: Number(b.pay_account_id) }, err.userMessage + ((req.files || []).length ? ' (Please attach the documents again.)' : '')));
  }
});
router.get('/suggest-tds', (req, res) => {
  const vendor = db.prepare('SELECT * FROM vendors WHERE id = ?').get(Number(req.query.vendor_id) || 0);
  res.json(suggestTds(String(req.query.section || ''), vendor, h.num(req.query.amount), /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || '') ? req.query.date : h.today()));
});

router.post('/:id/approve', requirePerm('expense_approve'), (req, res) => {
  const e = db.prepare(`${eSelect} WHERE e.id = ?`).get(req.params.id);
  if (!e || e.status !== 'PENDING') throw userError('This expense is not pending.');
  if (e.created_by === req.session.user.id && req.session.user.role !== 'ADMIN') throw userError('Someone else must approve an expense you entered.');
  const total = h.r2(e.amount + (['ITC', 'NO_ITC'].includes(e.gst_mode) ? e.gst_amount : 0) - (e.tds_amount || 0));
  if (e.paid_kind === 'CASH') {
    const bal = acc.accountBalance(e.pay_account_id, '9999-12-31');
    if (bal < total - 0.005) throw userError(`${e.paid_from} has only ₹${h.money(bal)}. Fund petty cash first.`);
  }
  db.transaction(() => {
    db.prepare(`UPDATE expenses SET status = 'APPROVED', approved_by = ?, approved_at = datetime('now','localtime') WHERE id = ?`).run(req.session.user.id, e.id);
    acc.postExpense(e.id);
    h.audit(req, 'APPROVE', 'expenses', e.id);
  })();
  req.flash('success', `${e.exp_no} approved and posted to accounts.`);
  res.redirect('/expenses');
});
router.post('/:id/reject', requirePerm('expense_approve'), (req, res) => {
  const e = db.prepare('SELECT * FROM expenses WHERE id = ?').get(req.params.id);
  if (!e || e.status !== 'PENDING') throw userError('This expense is not pending.');
  db.prepare(`UPDATE expenses SET status = 'REJECTED', approved_by = ?, approved_at = datetime('now','localtime'), reject_reason = ? WHERE id = ?`)
    .run(req.session.user.id, (req.body.reason || '').trim() || 'Rejected', e.id);
  h.audit(req, 'REJECT', 'expenses', e.id);
  req.flash('success', `${e.exp_no} rejected.`);
  res.redirect('/expenses');
});
// Reverse an approved expense (e.g. entered wrongly)
router.post('/:id/reverse', requirePerm('expense_approve'), (req, res) => {
  const e = db.prepare('SELECT * FROM expenses WHERE id = ?').get(req.params.id);
  if (!e || e.status !== 'APPROVED') throw userError('Only approved expenses can be reversed.');
  db.transaction(() => {
    db.prepare(`UPDATE expenses SET status = 'REJECTED', reject_reason = ? WHERE id = ?`).run('Reversed after approval: ' + ((req.body.reason || '').trim() || 'no reason given'), e.id);
    acc.postExpense(e.id);
    h.audit(req, 'REVERSE', 'expenses', e.id);
  })();
  req.flash('success', `${e.exp_no} reversed.`);
  res.redirect('/expenses');
});

// Fund a branch's petty cash from a bank account (contra voucher)
router.post('/fund', requirePerm('expense_approve'), (req, res) => {
  const cash = Number(req.body.cash_id); const bank = Number(req.body.bank_id); const amt = h.r2(h.num(req.body.amount));
  const list = acc.cashBankAccounts();
  const c = list.find((a) => a.id === cash && a.kind === 'CASH'); const b = list.find((a) => a.id === bank && a.kind === 'BANK');
  if (!c || !b) throw userError('Choose the branch cash and the bank account.');
  if (amt <= 0) throw userError('Enter the amount.');
  if (bankLib.looksLikeRef(req.body.ref_no)) bankLib.assertUtrFree(req.body.ref_no);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(req.body.date || '') ? req.body.date : h.today();
  const id = db.transaction(() => acc.createVoucher({ vtype: 'CONTRA', vdate: date, branch_id: c.branch_id || req.session.branchId, narration: `Petty cash funded for ${c.name}${req.body.ref_no ? ' · ' + req.body.ref_no : ''}`,
    ref_no: (req.body.ref_no || '').trim() || null, user_id: req.session.user.id, lines: [{ account_id: c.id, dr: amt }, { account_id: b.id, cr: amt }] }))();
  h.audit(req, 'FUND_PETTY', 'vouchers', id, { amount: amt });
  req.flash('success', `₹${h.money(amt)} moved to ${c.name}.`);
  res.redirect('/expenses');
});

module.exports = router;
