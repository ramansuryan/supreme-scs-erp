// Financial accounting: ledgers, vouchers, books, final accounts, GST & TDS
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const acc = require('../lib/accounts');
const bankLib = require('../lib/bank');
const att = require('../lib/attachments');
const xl = require('../lib/xlsx-export');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('accounts'));

const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');
const fyStart = (d = h.today()) => { const f = h.fyOf(d); return `20${f.slice(0, 2)}-04-01`; };
const csv = (res, name, columns, rows) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}-${h.today()}.csv"`);
  res.send(h.toCSV(columns, rows));
};
const groups = () => db.prepare('SELECT * FROM account_groups ORDER BY sort').all();

// ---------- Overview ----------
router.get('/', (req, res) => {
  const t = h.today();
  const bal = acc.balances({ to: t });
  const sum = (f) => h.r2(bal.filter(f).reduce((a, b) => a + b.bal, 0));
  const pl = acc.balances({ to: t, from: fyStart() }).filter((a) => ['INCOME', 'EXPENSE'].includes(a.nature));
  const income = h.r2(pl.filter((a) => a.nature === 'INCOME').reduce((s, a) => s + a.mcr - a.mdr, 0));
  const expense = h.r2(pl.filter((a) => a.nature === 'EXPENSE').reduce((s, a) => s + a.mdr - a.mcr, 0));
  const s = {
    cash: sum((a) => a.kind === 'CASH'), bank: sum((a) => a.kind === 'BANK'),
    debtors: sum((a) => a.group_name === 'Sundry Debtors'), creditors: -sum((a) => a.group_name === 'Sundry Creditors'),
    gst: -sum((a) => ['CGST_OUT', 'SGST_OUT', 'IGST_OUT', 'GST_IN', 'INPUT_CGST', 'INPUT_SGST', 'INPUT_IGST', 'RCM_CGST', 'RCM_SGST', 'RCM_IGST'].includes(a.system_key)), tds: -sum((a) => /^TDS_(194C|J|I|H|A|Q)$/.test(a.system_key || '')),
    income, expense, profit: h.r2(income - expense),
    pendingExp: db.prepare(`SELECT COUNT(*) n, COALESCE(SUM(amount + gst_amount),0) amt FROM expenses WHERE status = 'PENDING'`).get(),
  };
  const recent = db.prepare(`SELECT v.*, b.code AS branch_code FROM vouchers v LEFT JOIN branches b ON b.id = v.branch_id ORDER BY v.id DESC LIMIT 12`).all();
  res.render('accounts/index', { title: 'Accounts', s, recent, cash: acc.cashBankAccounts().map((a) => ({ ...a, bal: acc.accountBalance(a.id, t) })), fy: h.fyLabel() });
});

// ---------- Chart of accounts ----------
router.get('/ledgers', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const g = Number(req.query.group) || null;
  const rows = acc.balances({ to: h.today() }).filter((a) => (!q || a.name.toLowerCase().includes(q) || String(a.code).toLowerCase().includes(q)) && (!g || a.group_id === g));
  res.render('accounts/ledgers', { title: 'Chart of accounts', rows, groups: groups(), q: req.query.q || '', g });
});
function ledgerForm(res, row, error) {
  res.status(error ? 400 : 200).render('accounts/ledger-form', { title: row.id ? 'Edit ledger' : 'New ledger', row, groups: groups(), error, allBranchList: db.prepare('SELECT id, name FROM branches ORDER BY name').all() });
}
router.get('/ledgers/new', (req, res) => ledgerForm(res, { kind: 'GENERAL', opening: 0 }, null));
router.get('/ledgers/:id/edit', (req, res) => {
  const row = db.prepare('SELECT * FROM accounts WHERE id = ?').get(req.params.id);
  if (!row) throw userError('Ledger not found', 404);
  ledgerForm(res, row, null);
});
function saveLedger(req, res, id) {
  const b = req.body;
  const existing = id ? db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) : null;
  const opening = h.r2(Math.abs(h.num(b.opening))) * (b.opening_side === 'Cr' ? -1 : 1);
  const row = { id, name: String(b.name || '').trim(), code: String(b.code || '').trim().toUpperCase() || null, group_id: Number(b.group_id), kind: ['GENERAL', 'CASH', 'BANK'].includes(b.kind) ? b.kind : 'GENERAL', opening, branch_id: Number(b.branch_id) || null, gstin: String(b.gstin || '').trim().toUpperCase() || null, active: b.active ? 1 : 0,
    bank_ac_no: String(b.bank_ac_no || '').replace(/\s/g, '') || null, bank_ifsc: String(b.bank_ifsc || '').trim().toUpperCase() || null, bank_branch: String(b.bank_branch || '').trim() || null };
  try {
    if (!row.name) throw userError('Ledger name is required.');
    if (!db.prepare('SELECT 1 FROM account_groups WHERE id = ?').get(row.group_id)) throw userError('Choose the group.');
    if (row.bank_ac_no && !/^\d{6,20}$/.test(row.bank_ac_no)) throw userError('Bank account number: 6 to 20 digits.');
    if (row.bank_ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(row.bank_ifsc)) throw userError('IFSC looks wrong (e.g. HDFC0001234).');
    if (row.bank_ac_no && db.prepare('SELECT 1 FROM accounts WHERE bank_ac_no = ? AND id != ?').get(row.bank_ac_no, id || 0)) throw userError('Another ledger already has this bank account number.');
    if (existing) {
      // System, party and branch-cash ledgers keep their group and type; only name, opening and status can change
      const locked = existing.system_key || ['CUSTOMER', 'VENDOR'].includes(existing.kind) || (existing.kind === 'CASH' && existing.branch_id);
      if (locked) { row.group_id = existing.group_id; row.kind = existing.kind; row.branch_id = existing.branch_id; }
      if (existing.system_key) row.active = 1;
      db.prepare('UPDATE accounts SET name=?, code=?, group_id=?, kind=?, opening=?, branch_id=?, gstin=?, active=? WHERE id=?')
        .run(row.name, row.code || existing.code, row.group_id, row.kind, row.opening, row.branch_id, row.gstin, row.active, id);
      db.prepare('UPDATE accounts SET bank_ac_no = ?, bank_ifsc = ?, bank_branch = ? WHERE id = ?').run(row.bank_ac_no, row.bank_ifsc, row.bank_branch, id);
      h.audit(req, 'UPDATE', 'accounts', id, row);
    } else {
      const r = db.prepare('INSERT INTO accounts(name, code, group_id, kind, opening, branch_id, gstin, active) VALUES (?,?,?,?,?,?,?,1)')
        .run(row.name, row.code, row.group_id, row.kind, row.opening, row.branch_id, row.gstin);
      db.prepare('UPDATE accounts SET bank_ac_no = ?, bank_ifsc = ?, bank_branch = ? WHERE id = ?').run(row.bank_ac_no, row.bank_ifsc, row.bank_branch, r.lastInsertRowid);
      h.audit(req, 'CREATE', 'accounts', r.lastInsertRowid, row);
    }
  } catch (e) {
    const msg = e.userMessage || (/UNIQUE/.test(e.message) ? 'A ledger with this name or code already exists.' : null);
    if (!msg) throw e;
    return ledgerForm(res, { ...existing, ...row }, msg);
  }
  req.flash('success', 'Ledger saved.');
  res.redirect('/accounts/ledgers');
}
router.post('/ledgers/new', (req, res) => saveLedger(req, res, null));
router.post('/ledgers/:id/edit', (req, res) => saveLedger(req, res, Number(req.params.id)));

// ---------- Ledger statement (also cash book / bank book) ----------
router.get('/ledger/:id', (req, res) => {
  const a = db.prepare('SELECT a.*, g.name AS group_name FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE a.id = ?').get(req.params.id);
  if (!a) throw userError('Ledger not found', 404);
  const from = isDate(req.query.from) ? req.query.from : fyStart();
  const to = isDate(req.query.to) ? req.query.to : h.today();
  const opening = acc.accountBalance(a.id, h.addDays(from, -1));
  const lines = db.prepare(`SELECT v.id AS vid, v.voucher_no, v.vtype, v.vdate, v.narration, v.ref_no, v.source, v.source_id, l.dr, l.cr,
    (SELECT group_concat(a2.name, ', ') FROM voucher_lines l2 JOIN accounts a2 ON a2.id = l2.account_id WHERE l2.voucher_id = v.id AND l2.account_id != l.account_id) AS against
    FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id WHERE l.account_id = ? AND v.cancelled = 0 AND v.vdate BETWEEN ? AND ? ORDER BY v.vdate, v.id`).all(a.id, from, to);
  let run = opening;
  lines.forEach((l) => { run = h.r2(run + l.dr - l.cr); l.balance = run; });
  if (['xlsx', 'zip'].includes(req.query.format)) {
    const m = att.maps();
    const opts = { title: a.name, subtitle: `Ledger statement ${h.fmtDate(from)} to ${h.fmtDate(to)} · ${a.group_name}`, base: att.baseUrl(req),
      rows: [{ vdate: from, narration: 'Opening balance', balance: opening }, ...lines.map((l) => ({ ...l, dr: l.dr || null, cr: l.cr || null, __folder: l.voucher_no }))],
      docs: (r) => (r.vid ? att.voucherDocs({ id: r.vid, source: r.source, source_id: r.source_id }, m) : null),
      columns: [{ header: 'Date', key: 'vdate', type: 'date', width: 11 }, { header: 'Voucher', key: 'voucher_no', width: 20 }, { header: 'Type', key: 'vtype', width: 10 }, { header: 'Ref', key: 'ref_no', width: 16 },
        { header: 'Particulars', key: 'against', width: 30 }, { header: 'Narration', key: 'narration', width: 40 }, { header: 'Debit', key: 'dr', type: 'money', width: 13 }, { header: 'Credit', key: 'cr', type: 'money', width: 13 },
        { header: 'Balance (Dr +)', key: 'balance', type: 'money', width: 14 }] };
    const name = `Ledger-${String(a.name).replace(/[^A-Za-z0-9]+/g, '-')}-${from}-to-${to}`;
    return req.query.format === 'zip' ? xl.sendZip(res, name, opts) : xl.sendXlsx(res, name, opts);
  }
  if (req.query.format === 'csv') {
    return csv(res, 'ledger-' + (a.code || a.id), [{ key: 'vdate', label: 'Date' }, { key: 'voucher_no', label: 'Voucher' }, { key: 'vtype', label: 'Type' }, { key: 'ref_no', label: 'Ref' },
      { key: 'against', label: 'Particulars' }, { key: 'narration', label: 'Narration' }, { key: 'dr', label: 'Debit' }, { key: 'cr', label: 'Credit' }, { key: 'balance', label: 'Balance (Dr +)' }],
    [{ vdate: h.fmtDate(from), narration: 'Opening balance', balance: opening }, ...lines.map((l) => ({ ...l, vdate: h.fmtDate(l.vdate) }))]);
  }
  res.render('accounts/statement', { title: a.name, a, from, to, opening, lines, closing: run, totalDr: h.r2(lines.reduce((s, l) => s + l.dr, 0)), totalCr: h.r2(lines.reduce((s, l) => s + l.cr, 0)) });
});
router.get('/books', (req, res) => {
  const t = h.today();
  res.render('accounts/books', { title: 'Cash & bank books', rows: acc.cashBankAccounts().map((a) => ({ ...a, bal: acc.accountBalance(a.id, t) })) });
});

// ---------- Vouchers ----------
const SOURCE_LINK = { BILL: (id) => '/billing/' + id, MR: (id) => '/receipts/' + id, LHC: (id) => '/lhc/' + id, GR_PAID: (id) => '/gr/' + id, GR_TOPAY: (id) => '/gr/' + id, EXPENSE: () => '/expenses' };
router.get('/vouchers', (req, res) => {
  const from = isDate(req.query.from) ? req.query.from : h.today().slice(0, 8) + '01';
  const to = isDate(req.query.to) ? req.query.to : h.today();
  const w = ['v.vdate BETWEEN ? AND ?']; const p = [from, to];
  if (req.query.vtype) { w.push('v.vtype = ?'); p.push(req.query.vtype); }
  if (req.query.manual === '1') w.push(`v.source = 'MANUAL'`);
  if (req.query.branch) { w.push('v.branch_id = ?'); p.push(Number(req.query.branch)); }
  const rows = db.prepare(`SELECT v.*, b.code AS branch_code, u.name AS user_name,
    (SELECT group_concat(a.name || CASE WHEN l.dr > 0 THEN ' Dr' ELSE ' Cr' END, '; ') FROM voucher_lines l JOIN accounts a ON a.id = l.account_id WHERE l.voucher_id = v.id) AS particulars
    FROM vouchers v LEFT JOIN branches b ON b.id = v.branch_id LEFT JOIN users u ON u.id = v.created_by WHERE ${w.join(' AND ')} ORDER BY v.vdate, v.id LIMIT 2000`).all(...p);
  if (['xlsx', 'zip'].includes(req.query.format)) {
    const m = att.maps();
    const opts = { title: 'Day book', subtitle: `${h.fmtDate(from)} to ${h.fmtDate(to)}`, base: att.baseUrl(req),
      rows: rows.map((r) => ({ ...r, status: r.cancelled ? 'CANCELLED' : '', __folder: r.voucher_no })), docs: (r) => att.voucherDocs(r, m),
      columns: [{ header: 'Date', key: 'vdate', type: 'date', width: 11 }, { header: 'Voucher', key: 'voucher_no', width: 20 }, { header: 'Type', key: 'vtype', width: 10 }, { header: 'Branch', key: 'branch_code', width: 8 },
        { header: 'Ref', key: 'ref_no', width: 16 }, { header: 'Particulars', key: 'particulars', width: 45 }, { header: 'Narration', key: 'narration', width: 40 }, { header: 'Amount', key: 'amount', type: 'money', width: 13 },
        { header: 'Status', key: 'status', width: 11 }, { header: 'Entered by', key: 'user_name', width: 14 }] };
    return req.query.format === 'zip' ? xl.sendZip(res, `Day-book-${from}-to-${to}`, opts) : xl.sendXlsx(res, `Day-book-${from}-to-${to}`, opts);
  }
  if (req.query.format === 'csv') {
    return csv(res, 'day-book', [{ key: 'vdate', label: 'Date' }, { key: 'voucher_no', label: 'Voucher' }, { key: 'vtype', label: 'Type' }, { key: 'ref_no', label: 'Ref' },
      { key: 'particulars', label: 'Particulars' }, { key: 'narration', label: 'Narration' }, { key: 'amount', label: 'Amount' }, { key: 'status', label: 'Status' }],
    rows.map((r) => ({ ...r, vdate: h.fmtDate(r.vdate), status: r.cancelled ? 'CANCELLED' : '' })));
  }
  res.render('accounts/vouchers', { title: 'Day book (vouchers)', rows, from, to, q: req.query, SOURCE_LINK, allBranchList: db.prepare('SELECT id, name FROM branches ORDER BY name').all() });
});

const VTYPES = { PAYMENT: 'Payment', RECEIPT: 'Receipt', JOURNAL: 'Journal', CONTRA: 'Contra (cash ↔ bank)' };
function voucherForm(req, res, v, error) {
  const whL = require('../lib/warehouse');
  res.status(error ? 400 : 200).render('accounts/voucher-form', { centres: whL.centres().filter((c) => c.active), CATEGORY: whL.CATEGORY,
    title: 'New ' + VTYPES[v.vtype].toLowerCase() + ' voucher', v, error, VTYPES,
    accounts: db.prepare(`SELECT a.id, a.name, a.kind, g.name AS group_name FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE a.active = 1 ORDER BY g.sort, a.name`).all(),
  });
}
router.get('/vouchers/new', (req, res) => {
  const vtype = VTYPES[req.query.type] ? req.query.type : 'PAYMENT';
  voucherForm(req, res, { vtype, vdate: h.today(), lines: [] }, null);
});
router.post('/vouchers/new', att.accept('docs'), (req, res) => {
  const b = req.body;
  const vtype = VTYPES[b.vtype] ? b.vtype : 'JOURNAL';
  const lines = [];
  for (let i = 0; i < 20; i++) {
    const id = Number(b['acc_' + i]); const dr = h.r2(h.num(b['dr_' + i])); const cr = h.r2(h.num(b['cr_' + i]));
    if (id && (dr || cr)) lines.push({ account_id: id, dr, cr, narration: (b['nar_' + i] || '').trim() || null });
  }
  const v = { vtype, vdate: isDate(b.vdate) ? b.vdate : h.today(), narration: (b.narration || '').trim(), ref_no: (b.ref_no || '').trim(), lines };
  try {
    if (lines.length < 2) throw userError('Enter at least one debit line and one credit line.');
    if (lines.some((l) => l.dr && l.cr)) throw userError('A line can have a debit or a credit, not both.');
    if (lines.some((l) => l.dr < 0 || l.cr < 0)) throw userError('Amounts cannot be negative.');
    const kinds = new Map(db.prepare(`SELECT id, kind, active FROM accounts`).all().map((a) => [a.id, a]));
    if (lines.some((l) => !kinds.get(l.account_id) || !kinds.get(l.account_id).active)) throw userError('One of the ledgers is not valid or inactive.');
    const isCB = (l) => ['CASH', 'BANK'].includes(kinds.get(l.account_id).kind);
    if (vtype === 'PAYMENT' && !lines.some((l) => l.cr && isCB(l))) throw userError('A payment voucher must credit a cash or bank ledger.');
    if (vtype === 'RECEIPT' && !lines.some((l) => l.dr && isCB(l))) throw userError('A receipt voucher must debit a cash or bank ledger.');
    if (vtype === 'CONTRA' && !lines.every(isCB)) throw userError('A contra voucher can only use cash and bank ledgers.');
    if (vtype === 'JOURNAL' && lines.some(isCB)) throw userError('Use a payment, receipt or contra voucher for cash and bank entries.');
    if (!v.narration) throw userError('Enter a narration.');
    if (lines.some(isCB) && bankLib.looksLikeRef(v.ref_no) && lines.some((l) => kinds.get(l.account_id).kind === 'BANK')) bankLib.assertUtrFree(v.ref_no);
    const id = db.transaction(() => { const vid = acc.createVoucher({ ...v, branch_id: req.session.branchId, user_id: req.session.user.id }); att.save('voucher', vid, req.files, req.session.user.id); return vid; })();
    if (Number(b.cc_id)) { try { require('../lib/warehouse').saveAllocation({ source: 'VOUCHER', id, costCentreId: Number(b.cc_id), basis: 'NONE', month: b.cc_month, userId: req.session.user.id }); } catch (err) { if (!err.userMessage) throw err; req.flash('error', 'Cost centre not set: ' + err.userMessage); } }
    h.audit(req, 'CREATE', 'vouchers', id, { vtype, amount: lines.reduce((s, l) => s + l.dr, 0) });
    req.flash('success', 'Voucher saved.');
    return res.redirect('/accounts/vouchers/' + id);
  } catch (e) {
    if (!e.userMessage) throw e;
    return voucherForm(req, res, v, e.userMessage);
  }
});
router.get('/vouchers/:id', (req, res) => {
  const v = db.prepare(`SELECT v.*, b.name AS branch_name, u.name AS user_name FROM vouchers v LEFT JOIN branches b ON b.id = v.branch_id LEFT JOIN users u ON u.id = v.created_by WHERE v.id = ?`).get(req.params.id);
  if (!v) throw userError('Voucher not found', 404);
  v.lines = db.prepare(`SELECT l.*, a.name AS account_name, a.id AS account_id FROM voucher_lines l JOIN accounts a ON a.id = l.account_id WHERE l.voucher_id = ? ORDER BY l.dr DESC, l.id`).all(v.id);
  const whLib = require('../lib/warehouse');
  const info = whLib.sourceInfo('VOUCHER', v.id);
  v.cc = (info.cost > 0 || info.income > 0) ? { link: v.source === 'EXPENSE' ? `/costcentre/tag/EXPENSE/${v.source_id}` : `/costcentre/tag/VOUCHER/${v.id}`, a: whLib.tagOfVoucher(v) } : null;
  v.docs = att.list('voucher', v.id); v.srcDocs = v.source === 'EXPENSE' ? att.list('expense', v.source_id) : [];
  res.render('accounts/voucher-view', { title: 'Voucher ' + v.voucher_no, v, VTYPES, SOURCE_LINK });
});
router.post('/vouchers/:id/cancel', requirePerm('voucher_cancel'), (req, res) => {
  const v = db.prepare('SELECT * FROM vouchers WHERE id = ?').get(req.params.id);
  if (!v) throw userError('Voucher not found', 404);
  if (v.source !== 'MANUAL') throw userError('This voucher was posted automatically. Cancel or change the bill / receipt / challan it came from instead.');
  if (v.cancelled) throw userError('Already cancelled.');
  db.prepare('UPDATE vouchers SET cancelled = 1 WHERE id = ?').run(v.id);
  h.audit(req, 'CANCEL', 'vouchers', v.id);
  req.flash('success', 'Voucher cancelled.');
  res.redirect('/accounts/vouchers/' + v.id);
});

// ---------- Trial balance ----------
router.get('/trial-balance', (req, res) => {
  const asof = isDate(req.query.asof) ? req.query.asof : h.today();
  const rows = acc.balances({ to: asof }).filter((a) => Math.abs(a.bal) >= 0.005);
  const dr = h.r2(rows.filter((a) => a.bal > 0).reduce((s, a) => s + a.bal, 0));
  const cr = h.r2(-rows.filter((a) => a.bal < 0).reduce((s, a) => s + a.bal, 0));
  if (req.query.format === 'csv') {
    return csv(res, 'trial-balance', [{ key: 'group_name', label: 'Group' }, { key: 'name', label: 'Ledger' }, { key: 'dr', label: 'Debit' }, { key: 'cr', label: 'Credit' }],
      rows.map((a) => ({ ...a, dr: a.bal > 0 ? a.bal : '', cr: a.bal < 0 ? -a.bal : '' })));
  }
  const byGroup = [];
  rows.forEach((a) => { let g = byGroup.find((x) => x.name === a.group_name); if (!g) byGroup.push(g = { name: a.group_name, rows: [], bal: 0 }); g.rows.push(a); g.bal = h.r2(g.bal + a.bal); });
  res.render('accounts/trial-balance', { title: 'Trial balance', asof, byGroup, dr, cr, diff: h.r2(dr - cr) });
});

// ---------- Profit & loss ----------
function profitAndLoss(from, to, branchId) {
  const rows = acc.balances({ to, from, branchId }).filter((a) => ['INCOME', 'EXPENSE'].includes(a.nature));
  const amt = (a) => (a.nature === 'INCOME' ? h.r2(a.mcr - a.mdr) : h.r2(a.mdr - a.mcr));
  const pick = (g) => rows.filter((a) => a.group_name === g && Math.abs(amt(a)) >= 0.005).map((a) => ({ ...a, amt: amt(a) }));
  const di = pick('Direct Incomes'); const de = pick('Direct Expenses'); const ii = pick('Indirect Incomes'); const ie = pick('Indirect Expenses');
  const t = (arr) => h.r2(arr.reduce((s, a) => s + a.amt, 0));
  const gross = h.r2(t(di) - t(de));
  return { di, de, ii, ie, tdi: t(di), tde: t(de), tii: t(ii), tie: t(ie), gross, net: h.r2(gross + t(ii) - t(ie)) };
}
router.get('/pl', (req, res) => {
  const from = isDate(req.query.from) ? req.query.from : fyStart();
  const to = isDate(req.query.to) ? req.query.to : h.today();
  const branch = Number(req.query.branch) || null;
  const p = profitAndLoss(from, to, branch);
  const branchWise = req.query.view === 'branches'
    ? db.prepare('SELECT id, name FROM branches ORDER BY name').all().map((b) => ({ ...b, ...profitAndLoss(from, to, b.id) })).filter((b) => b.tdi || b.tde || b.tii || b.tie)
    : null;
  res.render('accounts/pl', { title: 'Profit & loss', from, to, branch, p, branchWise, allBranchList: db.prepare('SELECT id, name FROM branches ORDER BY name').all() });
});

// ---------- Balance sheet ----------
router.get('/balance-sheet', (req, res) => {
  const asof = isDate(req.query.asof) ? req.query.asof : h.today();
  const rows = acc.balances({ to: asof });
  const profit = h.r2(-rows.filter((a) => ['INCOME', 'EXPENSE'].includes(a.nature)).reduce((s, a) => s + a.bal, 0));
  const section = (natures, sign) => {
    const out = [];
    rows.filter((a) => natures.includes(a.nature) && Math.abs(a.bal) >= 0.005).forEach((a) => {
      let g = out.find((x) => x.name === a.group_name); if (!g) out.push(g = { name: a.group_name, rows: [], total: 0 });
      const v = h.r2(a.bal * sign); g.rows.push({ ...a, v }); g.total = h.r2(g.total + v);
    });
    return out;
  };
  const liab = section(['EQUITY', 'LIABILITY'], -1);
  const assets = section(['ASSET'], 1);
  const tl = h.r2(liab.reduce((s, g) => s + g.total, 0) + profit);
  const ta = h.r2(assets.reduce((s, g) => s + g.total, 0));
  res.render('accounts/balance-sheet', { title: 'Balance sheet', asof, liab, assets, profit, tl, ta, diff: h.r2(ta - tl) });
});

// ---------- GST (old page, kept for the CSV link; the GST module is at /gst) ----------
router.get('/gst', (req, res, next) => { if (req.query.format !== 'csv' && !req.query.legacy) return res.redirect('/gst'); next(); });
router.get('/gst', (req, res) => {
  const t = h.today();
  const from = isDate(req.query.from) ? req.query.from : t.slice(0, 8) + '01';
  const to = isDate(req.query.to) ? req.query.to : t;
  const company = db.prepare('SELECT gstin FROM company WHERE id = 1').get();
  // Invoice-wise, rate-wise rows from bills (B2B when the customer has a GSTIN)
  const billRows = db.prepare(`SELECT b.id, b.bill_no, b.bill_date, b.branch_id, c.name, c.gstin, c.state, g.gst_rate, g.gst_paid_by,
      SUM(g.sub_total) taxable, SUM(g.gst_amount) gst, b.total
    FROM bills b JOIN customers c ON c.id = b.customer_id JOIN grs g ON g.bill_id = b.id
    WHERE b.cancelled = 0 AND b.bill_date BETWEEN ? AND ? GROUP BY b.id, g.gst_rate, g.gst_paid_by ORDER BY b.bill_date, b.bill_no`).all(from, to)
    .map((r) => {
      const same = acc.isSameState(r.branch_id, r.state, r.gstin);
      const rcm = r.gst_paid_by !== 'TRANSPORTER';
      const pos = acc.STATE_CODES[(r.gstin || '').slice(0, 2)] || r.state || '';
      return { ...r, pos, rcm: rcm ? 'Y' : 'N', igst: !rcm && !same ? r.gst : 0, cgst: !rcm && same ? h.r2(r.gst / 2) : 0, sgst: !rcm && same ? h.r2(r.gst - h.r2(r.gst / 2)) : 0 };
    });
  const b2b = billRows.filter((r) => r.gstin);
  const b2cBills = billRows.filter((r) => !r.gstin);
  const cashGR = db.prepare(`SELECT g.gst_rate, g.gst_paid_by, SUM(g.sub_total) taxable, SUM(g.gst_amount) gst, COUNT(*) n FROM grs g
    JOIN vouchers v ON v.source IN ('GR_PAID','GR_TOPAY') AND v.source_id = g.id AND v.cancelled = 0
    WHERE v.vdate BETWEEN ? AND ? GROUP BY g.gst_rate, g.gst_paid_by`).all(from, to);
  const ledger = (key) => {
    const id = acc.sys(key);
    return db.prepare(`SELECT COALESCE(SUM(l.cr - l.dr),0) v FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id WHERE v.cancelled = 0 AND l.account_id = ? AND v.vdate BETWEEN ? AND ?`).get(id, from, to).v;
  };
  const out = { cgst: h.r2(ledger('CGST_OUT')), sgst: h.r2(ledger('SGST_OUT')), igst: h.r2(ledger('IGST_OUT')) };
  const input = h.r2(-ledger('GST_IN'));
  const totals = (arr) => ['taxable', 'igst', 'cgst', 'sgst'].reduce((o, k) => ({ ...o, [k]: h.r2(arr.reduce((s, r) => s + (r[k] || 0), 0)) }), {});
  if (req.query.format === 'csv') {
    return csv(res, 'gstr1-b2b', [{ key: 'gstin', label: 'GSTIN/UIN of Recipient' }, { key: 'name', label: 'Receiver Name' }, { key: 'bill_no', label: 'Invoice Number' },
      { key: 'date', label: 'Invoice date' }, { key: 'total', label: 'Invoice Value' }, { key: 'pos', label: 'Place Of Supply' }, { key: 'rcm', label: 'Reverse Charge' },
      { key: 'gst_rate', label: 'Rate' }, { key: 'taxable', label: 'Taxable Value' }, { key: 'igst', label: 'Integrated Tax' }, { key: 'cgst', label: 'Central Tax' }, { key: 'sgst', label: 'State/UT Tax' }],
    b2b.map((r) => ({ ...r, date: h.fmtDate(r.bill_date) })));
  }
  res.render('accounts/gst', { title: 'GST', from, to, b2b, b2cBills, cashGR, out, input, net: h.r2(out.cgst + out.sgst + out.igst - input), tb2b: totals(b2b), company });
});

// ---------- TDS (moved to /tds) ----------
router.get('/tds', (req, res, next) => { if (!req.query.legacy) return res.redirect('/tds'); next(); });
router.get('/tds', (req, res) => {
  const from = isDate(req.query.from) ? req.query.from : fyStart();
  const to = isDate(req.query.to) ? req.query.to : h.today();
  const payable = db.prepare(`SELECT vd.name, vd.pan, COUNT(l.id) n, SUM(l.hire_amount) base, SUM(l.tds_amount) tds FROM lhcs l JOIN vendors vd ON vd.id = l.vendor_id
    WHERE l.cancelled = 0 AND l.acc_hold = 0 AND l.lhc_date BETWEEN ? AND ? GROUP BY vd.id ORDER BY tds DESC`).all(from, to);
  const receivable = db.prepare(`SELECT c.name, c.pan, COUNT(m.id) n, SUM(m.amount) received, SUM(m.tds_amount) tds FROM money_receipts m JOIN customers c ON c.id = m.customer_id
    WHERE m.cancelled = 0 AND m.tds_amount > 0 AND m.mr_date BETWEEN ? AND ? GROUP BY c.id ORDER BY tds DESC`).all(from, to);
  res.render('accounts/tds', { title: 'TDS', from, to, payable, receivable, payBal: -acc.accountBalance(acc.sys('TDS_194C'), to), recBal: acc.accountBalance(acc.sys('TDS_REC'), to), tdsAcc: acc.sys('TDS_194C'), recAcc: acc.sys('TDS_REC') });
});

module.exports = router;
