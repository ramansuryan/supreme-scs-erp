// Bank reconciliation (BRS) and UTR updation
const router = require('express').Router();
const multer = require('multer');
const db = require('../db');
const h = require('../lib/helpers');
const acc = require('../lib/accounts');
const bank = require('../lib/bank');
const imp = require('../lib/imports');
const xl = require('../lib/xlsx-export');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('accounts'));
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 15 * 1024 * 1024 } });
const isD = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '');
// Filters kept across the BRS pages: branch, vendor / customer, search text (bank account is the page itself)
function filters(q) {
  const party = Number(q.party) ? db.prepare(`SELECT id, name, kind FROM accounts WHERE id = ? AND kind IN ('VENDOR','CUSTOMER')`).get(Number(q.party)) : null;
  return { branchId: Number(q.branch) || null, partyId: party ? party.id : null, partyName: party ? party.name : null, search: String(q.q || '').trim() || null,
    qs: new URLSearchParams(Object.fromEntries(['branch', 'party', 'q'].filter((k) => q[k]).map((k) => [k, q[k]]))).toString() };
}
const lists = () => ({ banks: bank.bankAccounts(), branchList: db.prepare('SELECT id, code, name FROM branches WHERE active = 1 ORDER BY name').all(), partyList: bank.parties() });
const back = (req, a) => { const r = req.get('referer') || ''; const m = r.match(/\/brs\/\d+(\?[^#]*)?$/); return '/brs/' + a.id + (m && m[1] ? m[1] : ''); };
const bankAcc = (id) => { const a = db.prepare(`SELECT * FROM accounts WHERE id = ? AND kind = 'BANK'`).get(id); if (!a) throw userError('Bank account not found', 404); return a; };

router.get('/', (req, res) => {
  bank.syncUtr(); const t = h.today();
  const qq = String(req.query.q || '').trim().toUpperCase(); const br = Number(req.query.branch) || null;
  const rows = bank.bankAccounts().filter((a) => (!qq || (a.name + ' ' + (a.bank_ac_no || '') + ' ' + (a.bank_ifsc || '')).toUpperCase().includes(qq)) && (!br || db.prepare('SELECT 1 FROM accounts WHERE id = ? AND (branch_id = ? OR branch_id IS NULL)').get(a.id, br))).map((a) => {
    const last = db.prepare('SELECT MAX(txn_date) d FROM bank_stmt_lines WHERE account_id = ?').get(a.id).d;
    const b = bank.brs(a.id, last || t);
    return { ...a, book: acc.accountBalance(a.id, t), last, stmtBal: b.statement, diff: b.difference, open: bank.stmtLines(a.id, { unmatched: true }).length,
      uncleared: bank.bookEntries({ accountId: a.id, uncleared: true }).length, noUtr: bank.bookEntries({ accountId: a.id, missingUtr: true }).length };
  });
  res.render('brs/index', { title: 'Bank reconciliation', rows, q: req.query, ...lists() });
});

// Bank chosen in the filter bar → that bank's page, keeping the other filters
router.get('/go', (req, res) => {
  const a = bankAcc(req.query.bank); const f = filters(req.query);
  const extra = new URLSearchParams(f.qs); if (req.query.as_on) extra.set('as_on', req.query.as_on);
  res.redirect(`/brs/${a.id}${req.query.page === 'report' ? '/report' : ''}${extra.toString() ? '?' + extra.toString() : ''}`);
});

// ---------- UTR updation ----------
router.get('/utr', (req, res) => {
  bank.syncUtr();
  const q = req.query; const from = isD(q.from) ? q.from : h.addDays(h.today(), -90); const to = isD(q.to) ? q.to : h.today();
  const f = filters(q);
  const status = ['pending', 'updated', 'all'].includes(q.status) ? q.status : (q.all === '1' ? 'all' : 'pending');
  let rows = bank.bookEntries({ accountId: Number(q.account) || null, from, to, branchId: f.branchId, partyId: f.partyId, search: f.search });
  if (q.src) rows = rows.filter((r) => r.source === q.src);
  if (q.dir === 'out') rows = rows.filter((r) => r.amount < 0); if (q.dir === 'in') rows = rows.filter((r) => r.amount > 0);
  const counts = { pending: rows.filter((r) => !r.utr).length, updated: rows.filter((r) => r.utr).length, all: rows.length };
  if (status === 'pending') rows = rows.filter((r) => !r.utr); if (status === 'updated') rows = rows.filter((r) => r.utr);
  res.render('brs/utr', { title: 'UTR / cheque no. updation', rows: rows.slice(0, 500), more: rows.length > 500, q, from, to, status, counts, SRC: bank.SRC_LABEL, ...lists(), problems: bank.utrProblems, today: h.today() });
});
router.post('/utr', (req, res) => {
  let n = 0; let cl = 0; const errs = []; const b = req.body;
  const ids = new Set(Object.keys(b).map((k) => (k.match(/^(?:utr|remove|cleared)_(\d+)/) || [])[1]).filter(Boolean));
  [...ids].map(Number).sort((x, y) => x - y).forEach((vid) => {
    try {
      const cur = db.prepare('SELECT utr FROM vouchers WHERE id = ?').get(vid) || {};
      if (b['remove_' + vid]) { bank.setUtr(vid, '', req, { reason: b['reason_' + vid] }); n++; }
      else {
        const val = String(b['utr_' + vid] || '').trim();
        if (val && bank.UTR_KEY(val) !== bank.UTR_KEY(cur.utr)) { bank.setUtr(vid, val, req, { reason: b['reason_' + vid] }); n++; }
      }
      Object.keys(b).filter((k) => k.startsWith(`cleared_${vid}_`) && /^\d{4}-\d{2}-\d{2}$/.test(b[k])).forEach((k) => {
        const accId = Number(k.split('_')[2]); const v = db.prepare('SELECT vdate, voucher_no FROM vouchers WHERE id = ?').get(vid);
        if (b[k] < v.vdate) throw userError(`${v.voucher_no}: bank date is before the entry date.`);
        if (b[k] > h.today()) throw userError(`${v.voucher_no}: bank date cannot be in the future.`);
        if (db.prepare('SELECT 1 FROM bank_recon WHERE voucher_id = ? AND account_id = ?').get(vid, accId)) return;
        bank.clear(`V${vid}:${accId}`, b[k], null, 'MANUAL_NO_STATEMENT', req.session.user.id); cl++;
        h.audit(req, 'BRS_CLEAR', 'vouchers', vid, { bank_date: b[k] });
      });
    } catch (e) { if (!e.userMessage) throw e; errs.push(e.userMessage); }
  });
  req.flash(errs.length ? 'error' : 'success', `${n} UTR${n === 1 ? '' : 's'} saved${cl ? `, ${cl} marked cleared in bank` : ''}.${errs.length ? ' Not saved: ' + errs.join(' | ') : ''}`);
  res.redirect('/brs/utr?' + new URLSearchParams(req.query).toString());
});
router.post('/utr/one/:vid', (req, res) => {
  bank.setUtr(Number(req.params.vid), req.body.utr, req, { reason: req.body.reason });
  req.flash('success', 'UTR saved.'); res.redirect(req.get('referer') || '/brs/utr');
});
// Bulk: file with document / voucher no. and UTR (e.g. the bank's bulk-payment status report)
router.post('/utr/upload', upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) throw userError('Choose the file.');
    const t = await imp.readTable(req.file.buffer, req.file.originalname);
    const hi = t.findIndex((r) => r.some((c) => /utr|cheque|chq|reference/i.test(c)));
    if (hi < 0) throw userError('The file needs a column named UTR (or Cheque no.) and one with the voucher / FPA / expense / MR number.');
    const hd = t[hi].map((c) => String(c).toLowerCase());
    const cu = hd.findIndex((c) => /utr|cheque|chq|reference/.test(c)); const cd = hd.findIndex((c, i) => i !== cu && /voucher|fpa|exp|mr|doc|no|number|remark|narration/.test(c));
    if (cd < 0) throw userError('Could not find the column with the voucher / FPA / expense / MR number.');
    let ok = 0; const bad = [];
    t.slice(hi + 1).forEach((r) => {
      const doc = String(r[cd] || '').trim(); const utr = String(r[cu] || '').trim(); if (!doc || !utr) return;
      const vid = bank.voucherForDoc(doc) || bank.voucherForDoc(doc.split(/\s+/).find((w) => bank.voucherForDoc(w)) || '');
      if (!vid) return bad.push(`${doc}: not found`);
      try { bank.setUtr(vid, utr, req); ok++; } catch (e) { bad.push(`${doc}: ${e.userMessage || e.message}`); }
    });
    req.flash(bad.length ? 'error' : 'success', `${ok} UTRs updated.${bad.length ? ' ' + bad.slice(0, 15).join(' | ') : ''}`);
    res.redirect('/brs/utr');
  } catch (e) { next(e.userMessage ? userError(e.userMessage) : e); }
});

// ---------- Reconciliation workspace ----------
router.get('/:acc', (req, res) => {
  const a = bankAcc(req.params.acc); bank.syncUtr(); const f = filters(req.query);
  const allLines = bank.stmtLines(a.id, { unmatched: true });
  const lines = req.query.allbank === '1' ? bank.stmtLines(a.id, { unmatched: true, search: f.search }) : bank.stmtLines(a.id, { unmatched: true, search: f.search, partyName: f.partyName });
  const allBook = [...bank.bookEntries({ accountId: a.id, uncleared: true }), ...bank.openingItems(a.id, { uncleared: true })];
  const book = [...bank.bookEntries({ accountId: a.id, uncleared: true, branchId: f.branchId, partyId: f.partyId, search: f.search }),
    ...bank.openingItems(a.id, { uncleared: true, filtered: !!(f.branchId || f.partyId), search: f.search })].sort((x, y) => x.vdate.localeCompare(y.vdate));
  const matched = db.prepare(`SELECT s.*, (SELECT GROUP_CONCAT(v.voucher_no || CASE WHEN r.method LIKE 'AUTO%' THEN ' (auto)' ELSE '' END, ', ') FROM bank_recon r JOIN vouchers v ON v.id = r.voucher_id WHERE r.stmt_line_id = s.id) AS vouchers,
      (SELECT GROUP_CONCAT('Opening item: ' || description, ', ') FROM bank_opening_items o WHERE o.stmt_line_id = s.id) AS openings
    FROM bank_stmt_lines s WHERE s.account_id = ? AND (EXISTS (SELECT 1 FROM bank_recon r WHERE r.stmt_line_id = s.id) OR EXISTS (SELECT 1 FROM bank_opening_items o WHERE o.stmt_line_id = s.id))
    ORDER BY s.txn_date DESC, s.id DESC LIMIT 100`).all(a.id);
  const stmts = db.prepare('SELECT s.*, u.name AS user_name FROM bank_statements s LEFT JOIN users u ON u.id = s.uploaded_by WHERE s.account_id = ? ORDER BY s.id DESC LIMIT 20').all(a.id);
  const ledgers = db.prepare(`SELECT a.id, a.name, g.name AS group_name FROM accounts a JOIN account_groups g ON g.id = a.group_id WHERE a.active = 1 AND a.id != ? ORDER BY g.sort, a.name`).all(a.id);
  res.render('brs/account', { title: 'Reconcile ' + a.name, a, lines, book, matched, stmts, ledgers, today: h.today(), itemKey: bank.itemKey, f, q: req.query, ...lists(), bankLabel: bank.bankLabel,
    hidden: { lines: allLines.length - lines.length, book: allBook.length - book.length },
    defCharges: (db.prepare(`SELECT id FROM accounts WHERE name = 'Bank Charges'`).get() || {}).id, defInterest: (db.prepare(`SELECT id FROM accounts WHERE name = 'Interest Received'`).get() || {}).id });
});
router.post('/:acc/upload', upload.single('file'), async (req, res, next) => {
  try {
    const a = bankAcc(req.params.acc);
    if (!req.file) throw userError('Choose the statement file.');
    const lines = await bank.parseStatement(req.file.buffer, req.file.originalname);
    let note = '';
    if (lines.accountNo && a.bank_ac_no && !bank.sameAccountNo(a.bank_ac_no, lines.accountNo)) throw userError(`This statement is for account ${lines.accountNo}, but ${a.name} is account ${a.bank_ac_no}. Choose the right bank account before uploading.`);
    if (lines.accountNo && !a.bank_ac_no && /^\d{6,20}$/.test(lines.accountNo) && !db.prepare('SELECT 1 FROM accounts WHERE bank_ac_no = ?').get(lines.accountNo)) {
      db.prepare('UPDATE accounts SET bank_ac_no = ? WHERE id = ?').run(lines.accountNo, a.id); note = ` Account number ${lines.accountNo} saved on the ledger.`;
    }
    const r = bank.saveStatement(a.id, req.file.originalname, lines, req.session.user.id);
    h.audit(req, 'BANK_STATEMENT', 'accounts', a.id, { file: req.file.originalname, added: r.added, skipped: r.skipped });
    const m = bank.autoMatch(a.id, req.session.user.id);
    req.flash('success', `${r.added} transactions read${r.skipped ? `, ${r.skipped} already uploaded earlier (skipped)` : ''}. Matched automatically: ${m.byUtr} by UTR / cheque no., ${m.byAmt} by amount and date${m.utrFilled ? `; ${m.utrFilled} missing UTRs filled from the statement` : ''}.${note}`);
    res.redirect(back(req, a));
  } catch (e) { next(e.userMessage ? userError(e.userMessage) : e); }
});
router.post('/:acc/auto', (req, res) => {
  const a = bankAcc(req.params.acc); const m = bank.autoMatch(a.id, req.session.user.id);
  req.flash('success', `Matched ${m.byUtr + m.byAmt} (${m.byUtr} by UTR, ${m.byAmt} by amount and date)${m.utrFilled ? `; ${m.utrFilled} UTRs filled in` : ''}.`);
  res.redirect(back(req, a));
});
router.post('/:acc/match', (req, res) => {
  const a = bankAcc(req.params.acc);
  const line = db.prepare('SELECT * FROM bank_stmt_lines WHERE id = ? AND account_id = ?').get(Number(req.body.line), a.id);
  const items = [].concat(req.body.item || []);
  if (!line) throw userError('Choose one bank statement line.');
  if (!items.length) throw userError('Tick the entry (or entries) in the books that make up this bank transaction.');
  const all = [...bank.bookEntries({ accountId: a.id, uncleared: true }), ...bank.openingItems(a.id, { uncleared: true })];
  const chosen = items.map((k) => all.find((e) => bank.itemKey(e) === k)).filter(Boolean);
  const total = h.r2(chosen.reduce((s, e) => s + e.amount, 0)); const amt = h.r2(line.deposit - line.withdrawal);
  if (chosen.length !== items.length) throw userError('One of the ticked entries is already reconciled. Refresh the page.');
  if (Math.abs(total - amt) > 0.005) throw userError(`The ticked entries total ₹${h.money(total)} but the bank line is ₹${h.money(amt)}. They must be equal.`);
  db.transaction(() => chosen.forEach((e) => bank.clear(bank.itemKey(e), line.txn_date, line.id, 'MANUAL', req.session.user.id)))();
  h.audit(req, 'BRS_MATCH', 'bank_stmt_lines', line.id, { items });
  req.flash('success', 'Matched.'); res.redirect(back(req, a));
});
router.post('/:acc/clear', (req, res) => {
  const a = bankAcc(req.params.acc);
  const item = String(req.body.clear_item || ''); const d = req.body.clear_date;
  if (!isD(d)) throw userError('Enter the date the entry appeared in the bank.');
  const all = [...bank.bookEntries({ accountId: a.id, uncleared: true }), ...bank.openingItems(a.id, { uncleared: true })];
  const e = all.find((x) => bank.itemKey(x) === item); if (!e) throw userError('Entry not found or already cleared.');
  if (d < e.vdate) throw userError('Bank date cannot be before the entry date.');
  bank.clear(item, d, null, 'MANUAL_NO_STATEMENT', req.session.user.id);
  h.audit(req, 'BRS_CLEAR', 'vouchers', e.id || null, { item, bank_date: d });
  req.flash('success', `Marked as cleared on ${h.fmtDate(d)}.`); res.redirect(back(req, a));
});
// A bank-only transaction (charges, interest, direct credit): create the entry in the books and match it
router.post('/:acc/create/:line', (req, res) => {
  const a = bankAcc(req.params.acc);
  const line = db.prepare('SELECT * FROM bank_stmt_lines WHERE id = ? AND account_id = ?').get(Number(req.params.line), a.id);
  if (!line) throw userError('Statement line not found.');
  const ledger = db.prepare('SELECT * FROM accounts WHERE id = ? AND active = 1').get(Number(req.body['ledger_' + line.id] || req.body.ledger));
  if (!ledger || ledger.id === a.id) throw userError('Choose the ledger for this bank transaction (e.g. Bank Charges, Interest Received, a customer or vendor).');
  const amt = line.withdrawal || line.deposit; const out = line.withdrawal > 0;
  const vtype = ['CASH', 'BANK'].includes(ledger.kind) ? 'CONTRA' : out ? 'PAYMENT' : 'RECEIPT';
  const ref = (line.ref || bank.refsIn(line.description)[0] || '').slice(0, 35) || null;
  db.transaction(() => {
    const vid = acc.createVoucher({ vtype, vdate: line.txn_date, branch_id: req.session.branchId, narration: (String(req.body['nar_' + line.id] || '').trim() || line.description || 'As per bank statement').slice(0, 300),
      ref_no: ref, user_id: req.session.user.id, lines: out ? [{ account_id: ledger.id, dr: amt }, { account_id: a.id, cr: amt }] : [{ account_id: a.id, dr: amt }, { account_id: ledger.id, cr: amt }] });
    if (ref && !bank.utrUsedBy(ref, vid)) db.prepare('UPDATE vouchers SET utr = ? WHERE id = ?').run(ref, vid);
    bank.clear(`V${vid}:${a.id}`, line.txn_date, line.id, 'CREATED_FROM_STATEMENT', req.session.user.id);
    h.audit(req, 'BRS_CREATE', 'vouchers', vid, { line: line.id });
  })();
  req.flash('success', `Entry created in ${ledger.name} and matched.${ledger.kind === 'CUSTOMER' ? ' Tip: for customer payments a money receipt adjusts their bills — this entry sits on account.' : ''}`);
  res.redirect(back(req, a));
});
router.post('/:acc/unmatch/:line', (req, res) => {
  const a = bankAcc(req.params.acc);
  const line = db.prepare('SELECT * FROM bank_stmt_lines WHERE id = ? AND account_id = ?').get(Number(req.params.line), a.id);
  if (!line) throw userError('Statement line not found.');
  bank.unclearLine(line.id); h.audit(req, 'BRS_UNMATCH', 'bank_stmt_lines', line.id);
  req.flash('success', 'Match removed.'); res.redirect(back(req, a));
});
router.post('/:acc/opening', (req, res) => {
  const a = bankAcc(req.params.acc); const b = req.body; const amt = h.r2(h.num(b.amount));
  if (!isD(b.item_date) || amt <= 0 || !['PAYMENT', 'RECEIPT'].includes(b.kind)) throw userError('Enter date, type and amount of the uncleared item.');
  db.prepare('INSERT INTO bank_opening_items(account_id, item_date, kind, amount, description, utr, created_by) VALUES (?,?,?,?,?,?,?)')
    .run(a.id, b.item_date, b.kind, amt, (b.description || '').trim() || null, (b.utr || '').trim().toUpperCase() || null, req.session.user.id);
  req.flash('success', 'Uncleared item added.'); res.redirect(back(req, a) + '#opening');
});
router.get('/:acc/report', async (req, res, next) => {
  try {
    const a = bankAcc(req.params.acc); const asOn = isD(req.query.as_on) ? req.query.as_on : h.today(); const f = filters(req.query);
    const r = bank.brs(a.id, asOn, f);
    const fdesc = [f.branchId && 'branch ' + (db.prepare('SELECT name FROM branches WHERE id = ?').get(f.branchId) || {}).name, f.partyName && f.partyName, f.search && `"${f.search}"`].filter(Boolean).join(', ');
    if (req.query.format === 'xlsx') {
      const rows = [{ p: 'Balance as per books', amt: r.book }, {},
        { p: `Add: payments entered in books, not yet debited by the bank (${r.notPresented.length})`, amt: r.t.notPresented }, ...r.notPresented.map((e) => ({ d: e.vdate, v: e.voucher_no, u: e.utr, p: '   ' + (e.narration || ''), x: -e.amount })),
        { p: `Less: receipts entered in books, not yet credited by the bank (${r.notCredited.length})`, amt: -r.t.notCredited }, ...r.notCredited.map((e) => ({ d: e.vdate, v: e.voucher_no, u: e.utr, p: '   ' + (e.narration || ''), x: e.amount })),
        { p: `Add: credits in bank, not in books (${r.bankCr.length})`, amt: r.t.bankCr }, ...r.bankCr.map((s) => ({ d: s.txn_date, u: s.ref, p: '   ' + s.description, x: s.deposit })),
        { p: `Less: debits in bank, not in books (${r.bankDr.length})`, amt: -r.t.bankDr }, ...r.bankDr.map((s) => ({ d: s.txn_date, u: s.ref, p: '   ' + s.description, x: s.withdrawal })), {},
        { p: 'Balance as per bank (worked out)', amt: r.computed }, { p: `Balance as per bank statement${r.statementDate ? ' on ' + h.fmtDate(r.statementDate) : ''}`, amt: r.statement }, { p: 'Difference', amt: r.difference }];
      if (r.filtered) rows.unshift({ p: `Item lists filtered: ${fdesc}. Section totals and balances are for the whole account.` }, {});
      return xl.sendXlsx(res, `BRS-${a.name.replace(/[^A-Za-z0-9]+/g, '-')}-${asOn}`, { title: `Bank reconciliation statement — ${bank.bankLabel(a)}`, subtitle: `As on ${h.fmtDate(asOn)}${a.bank_ifsc ? ' · IFSC ' + a.bank_ifsc : ''}`, base: '', docs: () => null, rows,
        columns: [{ header: 'Date', key: 'd', type: 'date', width: 11 }, { header: 'Voucher', key: 'v', width: 20 }, { header: 'UTR / cheque', key: 'u', width: 22 }, { header: 'Particulars', key: 'p', width: 60 },
          { header: 'Item amount', key: 'x', type: 'money', width: 14 }, { header: 'Amount', key: 'amt', type: 'money', width: 15 }] });
    }
    res.render('brs/report', { title: 'BRS — ' + a.name, a, r, asOn, f, fdesc, q: req.query, ...lists(), bankLabel: bank.bankLabel });
  } catch (e) { next(e); }
});
module.exports = router;
