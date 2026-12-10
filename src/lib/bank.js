// Bank: UTR / cheque numbers on every bank entry, bank statement upload, matching and the bank reconciliation statement (BRS)
const db = require('../db');
const h = require('./helpers');
const acc = require('./accounts');
const imp = require('./imports');

const addCol = (t, c, d) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
addCol('vouchers', 'utr', 'TEXT');
addCol('vouchers', 'utr_synced', 'INTEGER NOT NULL DEFAULT 0');
if (!db.prepare('PRAGMA table_xinfo(vouchers)').all().some((c) => c.name === 'utr_key')) {
  db.exec(`ALTER TABLE vouchers ADD COLUMN utr_key TEXT GENERATED ALWAYS AS (NULLIF(UPPER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(utr), ' ', ''), '-', ''), '/', ''), '.', ''), '_', '')), '')) VIRTUAL`);
}
addCol('accounts', 'bank_ac_no', 'TEXT'); addCol('accounts', 'bank_ifsc', 'TEXT'); addCol('accounts', 'bank_branch', 'TEXT');
addCol('expenses', 'utr', 'TEXT');
db.exec(`
CREATE TABLE IF NOT EXISTS bank_statements (
  id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id), filename TEXT, from_date TEXT, to_date TEXT, lines INTEGER DEFAULT 0, skipped INTEGER DEFAULT 0,
  uploaded_by INTEGER REFERENCES users(id), uploaded_at TEXT DEFAULT (datetime('now','localtime')));
CREATE TABLE IF NOT EXISTS bank_stmt_lines (
  id INTEGER PRIMARY KEY, stmt_id INTEGER NOT NULL REFERENCES bank_statements(id), account_id INTEGER NOT NULL REFERENCES accounts(id),
  txn_date TEXT NOT NULL, value_date TEXT, description TEXT, ref TEXT, withdrawal REAL NOT NULL DEFAULT 0, deposit REAL NOT NULL DEFAULT 0, balance REAL,
  fingerprint TEXT NOT NULL, UNIQUE (account_id, fingerprint));
CREATE INDEX IF NOT EXISTS ix_bsl_acc ON bank_stmt_lines(account_id, txn_date);
CREATE TABLE IF NOT EXISTS bank_recon (
  voucher_id INTEGER NOT NULL REFERENCES vouchers(id), account_id INTEGER NOT NULL REFERENCES accounts(id), bank_date TEXT NOT NULL,
  stmt_line_id INTEGER REFERENCES bank_stmt_lines(id), method TEXT NOT NULL, cleared_by INTEGER, cleared_at TEXT DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (voucher_id, account_id));
CREATE TABLE IF NOT EXISTS bank_opening_items (
  id INTEGER PRIMARY KEY, account_id INTEGER NOT NULL REFERENCES accounts(id), item_date TEXT NOT NULL, kind TEXT NOT NULL, amount REAL NOT NULL,
  description TEXT, utr TEXT, bank_date TEXT, stmt_line_id INTEGER REFERENCES bank_stmt_lines(id), method TEXT, created_by INTEGER, created_at TEXT DEFAULT (datetime('now','localtime')));
`);

const normUtr = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '') || null;
const looksLikeRef = (s) => { const n = normUtr(s); if (/^0+$/.test(n || '')) return false; return !!n && n.length >= 6 && n.length <= 30 && (n.match(/\d/g) || []).length >= 6; };
// UTR / reference numbers found in a bank statement narration (NEFT/RTGS UTR, IMPS/UPI RRN, cheque no.)
function refsIn(text) {
  const t = String(text || '').toUpperCase();
  return [...new Set((t.match(/[A-Z0-9]{6,30}/g) || []).filter((x) => (x.match(/\d/g) || []).length >= 6))];
}

// Search box: words in narration / UTR / document no., or an amount
function matchesSearch(q, texts, amount) {
  const s = String(q || '').trim(); if (!s) return true;
  const n = Number(s.replace(/[,₹\s]/g, ''));
  if (Number.isFinite(n) && n > 0 && /^[\d,.₹\s]+$/.test(s)) return Math.abs(amount - n) < 0.005;
  const hay = texts.filter(Boolean).join(' ').toUpperCase(); const hayN = normUtr(hay) || '';
  return s.toUpperCase().split(/\s+/).every((w) => hay.includes(w) || (normUtr(w) && hayN.includes(normUtr(w))));
}
// Bank narrations carry a shortened party name: match on the distinctive words of the vendor / customer name
const STOP = new Set(['PVT', 'PRIVATE', 'LTD', 'LIMITED', 'LLP', 'AND', 'THE', 'INDIA', 'COMPANY', 'SONS', 'BROS', 'BROTHERS', 'ENTERPRISES', 'TRADERS', 'CO']);
function nameTokens(name) { return String(name || '').toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length >= 4 && !STOP.has(w)).map((w) => w.slice(0, 5)); }
// Copy UTRs recorded on documents to their vouchers (so every bank entry shows one)
function syncUtr() {
  const q = (src, expr) => db.prepare(`UPDATE OR IGNORE vouchers SET utr = (${expr}) WHERE source = '${src}' AND utr_synced = 0 AND (utr IS NULL OR utr = '') AND (${expr}) IS NOT NULL`).run();
  q('MR', `SELECT NULLIF(TRIM(m.ref_no), '') FROM money_receipts m WHERE m.id = vouchers.source_id AND m.mode != 'CASH'`);
  q('LHC_PAY', `SELECT NULLIF(TRIM(p.ref_no), '') FROM lhc_payments p WHERE p.id = vouchers.source_id AND p.mode != 'CASH'`);
  q('FPA', `SELECT NULLIF(TRIM(f.utr), '') FROM fpas f WHERE f.id = vouchers.source_id`);
  q('EXPENSE', `SELECT NULLIF(TRIM(e.utr), '') FROM expenses e WHERE e.id = vouchers.source_id`);
  q('TDS_CHALLAN', `SELECT NULLIF(TRIM(c.challan_serial), '') FROM tds_challans c WHERE c.id = vouchers.source_id`);
  q('GST_PAY', `SELECT NULLIF(TRIM(g.cin), '') FROM gst_returns g WHERE g.id = vouchers.source_id`);
  db.prepare(`SELECT v.id, v.ref_no FROM vouchers v WHERE v.source = 'MANUAL' AND v.utr_synced = 0 AND (v.utr IS NULL OR v.utr = '') AND v.ref_no IS NOT NULL
    AND EXISTS (SELECT 1 FROM voucher_lines l JOIN accounts a ON a.id = l.account_id WHERE l.voucher_id = v.id AND a.kind = 'BANK')`).all()
    .forEach((v) => { if (looksLikeRef(v.ref_no)) db.prepare('UPDATE OR IGNORE vouchers SET utr = ? WHERE id = ?').run(v.ref_no.trim(), v.id); });
  db.prepare('UPDATE vouchers SET utr_synced = 1 WHERE utr_synced = 0').run(); // a UTR removed by an administrator is not copied back
}

const SRC_LABEL = { MANUAL: 'Voucher', MR: 'Money receipt', LHC_PAY: 'Lorry hire payment', FPA: 'FPA', EXPENSE: 'Expense / vendor bill', TDS_CHALLAN: 'TDS challan', GST_PAY: 'GST payment' };
const SRC_DOC = {
  MR: (id) => db.prepare('SELECT mr_no no, \'/receipts/\' || id link FROM money_receipts WHERE id = ?').get(id),
  LHC_PAY: (id) => db.prepare('SELECT p.voucher_no || \' (\' || l.lhc_no || \')\' no, \'/lhc/\' || l.id link FROM lhc_payments p JOIN lhcs l ON l.id = p.lhc_id WHERE p.id = ?').get(id),
  FPA: (id) => db.prepare('SELECT fpa_no no, \'/fpa/\' || id link FROM fpas WHERE id = ?').get(id),
  EXPENSE: (id) => db.prepare('SELECT exp_no || COALESCE(\' · bill \' || bill_no, \'\') no, \'/docs/expense/\' || id || \'?list=1\' link FROM expenses WHERE id = ?').get(id),
};
// Bank entries in the books: one row per voucher and bank ledger; amount + = money in, − = money out
function bookEntries({ accountId, from, to, missingUtr, uncleared, asOn, branchId, partyId, search } = {}) {
  const w = ['v.cancelled = 0', "a.kind = 'BANK'"]; const p = [];
  if (branchId) { w.push('v.branch_id = ?'); p.push(branchId); }
  if (partyId) { // vendor or customer: their ledger is in the voucher, or the expense was booked against them
    w.push(`(EXISTS (SELECT 1 FROM voucher_lines lp WHERE lp.voucher_id = v.id AND lp.account_id = ?) OR (v.source = 'EXPENSE' AND EXISTS (SELECT 1 FROM expenses e JOIN accounts pa ON pa.kind = 'VENDOR' AND pa.ref_id = e.vendor_id WHERE e.id = v.source_id AND pa.id = ?)))`);
    p.push(partyId, partyId);
  }
  if (accountId) { w.push('l.account_id = ?'); p.push(accountId); }
  if (from) { w.push('v.vdate >= ?'); p.push(from); }
  if (to) { w.push('v.vdate <= ?'); p.push(to); }
  if (missingUtr) w.push("(v.utr IS NULL OR v.utr = '')");
  let rows = db.prepare(`SELECT v.id, v.voucher_no, v.vtype, v.vdate, v.narration, v.ref_no, v.source, v.source_id, v.utr, l.account_id, a.name AS bank, ROUND(SUM(l.dr - l.cr), 2) AS amount,
      r.bank_date, r.stmt_line_id, r.method
    FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id JOIN accounts a ON a.id = l.account_id
    LEFT JOIN bank_recon r ON r.voucher_id = v.id AND r.account_id = l.account_id
    WHERE ${w.join(' AND ')} GROUP BY v.id, l.account_id HAVING ABS(SUM(l.dr - l.cr)) > 0.004 ORDER BY v.vdate, v.id`).all(...p);
  if (uncleared) rows = rows.filter((r) => !r.bank_date || (asOn && r.bank_date > asOn));
  rows = rows.map((r) => ({ ...r, key: 'V' + r.id, label: SRC_LABEL[r.source] || r.source, doc: SRC_DOC[r.source] ? SRC_DOC[r.source](r.source_id) : null }));
  return search ? rows.filter((r) => matchesSearch(search, [r.narration, r.utr, r.voucher_no, r.ref_no, r.doc && r.doc.no], Math.abs(r.amount))) : rows;
}
function openingItems(accountId, { uncleared, asOn, filtered, search } = {}) {
  if (filtered) return []; // opening items have no branch or party
  let rows = db.prepare('SELECT * FROM bank_opening_items WHERE account_id = ? ORDER BY item_date, id').all(accountId)
    .map((o) => ({ key: 'O' + o.id, id: o.id, voucher_no: 'Opening item', vtype: o.kind === 'PAYMENT' ? 'PAYMENT' : 'RECEIPT', vdate: o.item_date, narration: o.description, utr: o.utr,
      amount: o.kind === 'PAYMENT' ? -o.amount : o.amount, bank_date: o.bank_date, stmt_line_id: o.stmt_line_id, method: o.method, label: 'Uncleared at go-live', account_id: o.account_id }));
  if (uncleared) rows = rows.filter((r) => !r.bank_date || (asOn && r.bank_date > asOn));
  return search ? rows.filter((r) => matchesSearch(search, [r.narration, r.utr], Math.abs(r.amount))) : rows;
}

// ---------- UTR ----------
const UTR_KEY = (x) => String(x || '').toUpperCase().replace(/[\s\-/._]/g, '') || null;
const utrProblems = [];
(function uniqueUtrIndex() {
  if (db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'ux_voucher_utr'`).get()) return;
  const d = db.prepare(`SELECT utr_key, GROUP_CONCAT(voucher_no, ', ') docs FROM vouchers WHERE utr_key IS NOT NULL AND cancelled = 0 GROUP BY utr_key HAVING COUNT(*) > 1`).all();
  if (d.length) { utrProblems.push(...d); console.warn('Duplicate UTRs found; the database rule waits until they are corrected under UTR updation.'); return; }
  db.exec('CREATE UNIQUE INDEX ux_voucher_utr ON vouchers(utr_key) WHERE utr_key IS NOT NULL AND cancelled = 0');
}());
// Where a UTR is already used (bank entries in the books, and documents not yet posted)
function utrUsedBy(utr, excludeVoucherId) {
  const k = UTR_KEY(utr); if (!k) return null;
  const v = db.prepare('SELECT voucher_no, source, source_id FROM vouchers WHERE utr_key = ? AND cancelled = 0 AND id != ?').get(k, excludeVoucherId || 0);
  if (v) { const d = SRC_DOC[v.source] ? SRC_DOC[v.source](v.source_id) : null; return `${SRC_LABEL[v.source] || 'voucher'} ${d ? d.no + ' (' + v.voucher_no + ')' : v.voucher_no}`; }
  const norm = (col) => `UPPER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(${col}), ' ', ''), '-', ''), '/', ''), '.', ''), '_', ''))`;
  const q = [[`SELECT 'money receipt ' || mr_no d FROM money_receipts WHERE cancelled = 0 AND mode != 'CASH' AND ${norm('ref_no')} = ?`],
    [`SELECT 'FPA ' || fpa_no d FROM fpas WHERE status != 'CANCELLED' AND ${norm('utr')} = ?`],
    [`SELECT 'expense ' || exp_no d FROM expenses WHERE status != 'REJECTED' AND ${norm('utr')} = ?`],
    [`SELECT 'lorry hire payment ' || voucher_no d FROM lhc_payments WHERE fpa_id IS NULL AND mode != 'CASH' AND ${norm('ref_no')} = ?`]];
  if (excludeVoucherId) return null; // editing an entry: the books are the reference
  for (const [sql] of q) { const r = db.prepare(sql).get(k); if (r) return r.d; }
  return null;
}
function assertUtrFree(utr, excludeVoucherId) {
  const used = utrUsedBy(utr, excludeVoucherId);
  if (used) throw Object.assign(new Error('dup'), { userMessage: `UTR / cheque no. ${String(utr).trim().toUpperCase()} is already used on ${used}. The same UTR cannot be entered on two entries.` });
}
function setUtr(voucherId, utr, req, opts = {}) {
  const v = db.prepare('SELECT * FROM vouchers WHERE id = ?').get(voucherId);
  const fail = (m) => { throw Object.assign(new Error(m), { userMessage: m }); };
  if (!v) fail('Entry not found.');
  if (v.cancelled) fail(`${v.voucher_no} is cancelled.`);
  const clean = String(utr || '').trim().toUpperCase();
  if (clean && !/^[A-Z0-9][A-Z0-9\-/ ]{3,34}$/.test(clean)) fail(`"${utr}" is not a valid UTR / cheque number (letters and digits, 4–35 characters).`);
  if (UTR_KEY(clean) === UTR_KEY(v.utr)) return v.utr; // nothing changes
  if (v.utr) { // changing or removing a saved UTR: administrators only, with a reason
    if (!req || !h.can(req.session.user, 'utr_edit')) fail(`UTR ${v.utr} on ${v.voucher_no} is already saved. Only an administrator can change or remove it.`);
    if (!String(opts.reason || '').trim()) fail(`Give the reason for ${clean ? 'changing' : 'removing'} UTR ${v.utr} on ${v.voucher_no}.`);
  }
  if (clean) assertUtrFree(clean, v.id);
  const val = clean || null;
  db.transaction(() => {
    db.prepare('UPDATE vouchers SET utr = ? WHERE id = ?').run(val, v.id);
    if (v.source === 'MR') { db.prepare('UPDATE money_receipts SET ref_no = ? WHERE id = ?').run(val, v.source_id); acc.postReceipt(v.source_id); }
    if (v.source === 'LHC_PAY') { db.prepare('UPDATE lhc_payments SET ref_no = ? WHERE id = ?').run(val, v.source_id); acc.postLHCPayment(v.source_id); }
    if (v.source === 'FPA') { db.prepare('UPDATE fpas SET utr = ? WHERE id = ?').run(val, v.source_id); db.prepare('UPDATE lhc_payments SET ref_no = ? WHERE fpa_id = ?').run(val, v.source_id); db.prepare('UPDATE vouchers SET ref_no = COALESCE(?, ref_no) WHERE id = ?').run(val, v.id); }
    if (v.source === 'EXPENSE') db.prepare('UPDATE expenses SET utr = ? WHERE id = ?').run(val, v.source_id);
    if (v.source === 'MANUAL' && (!v.ref_no || looksLikeRef(v.ref_no))) db.prepare('UPDATE vouchers SET ref_no = ? WHERE id = ?').run(val, v.id);
    if (req) h.audit(req, v.utr ? (val ? 'UTR_CHANGE' : 'UTR_REMOVE') : 'UTR', 'vouchers', v.id, { voucher_no: v.voucher_no, from: v.utr, to: val, reason: opts.reason || null });
  })();
  return val;
}
// Find the voucher for a number typed by the user: voucher no., FPA no., expense no., MR no., ATH/BTH no.
function voucherForDoc(no) {
  const n = String(no || '').trim(); if (!n) return null;
  const v = db.prepare('SELECT id FROM vouchers WHERE voucher_no = ? AND cancelled = 0').get(n); if (v) return v.id;
  const look = [['FPA', 'SELECT id FROM fpas WHERE fpa_no = ?'], ['EXPENSE', 'SELECT id FROM expenses WHERE exp_no = ?'], ['MR', 'SELECT id FROM money_receipts WHERE mr_no = ?'], ['LHC_PAY', 'SELECT id FROM lhc_payments WHERE voucher_no = ?']];
  for (const [src, sql] of look) { const d = db.prepare(sql).get(n); if (d) { const x = db.prepare('SELECT id FROM vouchers WHERE source = ? AND source_id = ? AND cancelled = 0').get(src, d.id); if (x) return x.id; } }
  return null;
}

// ---------- Bank statement ----------
async function parseStatement(buffer, filename) {
  const table = await imp.readTable(buffer, filename);
  const H = (c) => String(c || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const hi = table.findIndex((r) => { const x = r.map(H); return x.some((c) => /date/.test(c)) && (x.some((c) => /withdraw|debit|^dr\b/.test(c)) || x.some((c) => /^amount|amount \(|txn amount|transaction amount/.test(c))); });
  if (hi < 0) throw Object.assign(new Error('hdr'), { userMessage: 'Could not find the header row (Date, Narration, Withdrawal/Debit, Deposit/Credit, Balance). Download the statement from net banking as Excel or CSV.' });
  const head = table[hi].map(H);
  const find = (re, not) => head.findIndex((c) => re.test(c) && !(not && not.test(c)));
  const col = {
    date: [find(/^(txn|tran|transaction) ?date|^date$|posting date|^tran date/), find(/date/, /value/)].find((i) => i >= 0),
    value: find(/value ?d(ate|t)/), desc: find(/narration|description|particular|remark|details/),
    ref: find(/chq|cheque|ref|utr|instrument/, /date/), wd: find(/withdraw|debit|^dr\b|dr\.? ?amt|paid out/, /balance|\/|credit/), dep: find(/deposit|credit|^cr\b|cr\.? ?amt|paid in/, /balance|card|\/|debit/),
    bal: find(/balance|^bal\b/), amt: find(/^amount|amount \(|^txn amount|^transaction amount/), drcr: find(/dr ?\/ ?cr|cr ?\/ ?dr|^type$|debit ?\/ ?credit|^dr\/cr/),
  };
  if (col.date < 0) throw Object.assign(new Error('nodate'), { userMessage: 'The statement has no date column.' });
  const money = (v) => { const s = String(v ?? '').replace(/[, ₹]|INR/gi, ''); const m = s.match(/-?\d+(\.\d+)?/); return m ? Math.abs(Number(m[0])) : 0; };
  const out = [];
  table.slice(hi + 1).forEach((r) => {
    const d = imp.toDate(r[col.date]); if (!d || d === 'BAD') return;
    let wd = col.wd >= 0 ? money(r[col.wd]) : 0; let dep = col.dep >= 0 && col.dep !== col.wd ? money(r[col.dep]) : 0;
    if (col.wd < 0 && col.amt >= 0) { const a = money(r[col.amt]); const t = String(col.drcr >= 0 ? r[col.drcr] : r[col.amt]).toUpperCase(); if (/DR|DEBIT|-/.test(t)) wd = a; else dep = a; }
    if (!wd && !dep) return;
    const bal = col.bal >= 0 && String(r[col.bal] ?? '').trim() !== '' ? money(r[col.bal]) * (/DR/i.test(String(r[col.bal])) ? -1 : 1) : null;
    out.push({ txn_date: d, value_date: col.value >= 0 ? (imp.toDate(r[col.value]) === 'BAD' ? null : imp.toDate(r[col.value])) : null, description: col.desc >= 0 ? String(r[col.desc] || '').trim() : '',
      ref: col.ref >= 0 ? String(r[col.ref] || '').trim().replace(/^0+$/, '') : '', withdrawal: h.r2(wd), deposit: h.r2(dep), balance: bal });
  });
  if (!out.length) throw Object.assign(new Error('empty'), { userMessage: 'No transactions found in the statement.' });
  const pre = table.slice(0, hi).map((r) => r.join(' ')).join(' | ');
  const m = pre.match(/(?:a\/?c|account)\s*(?:no\.?|number|num)?\s*[:.\-]?\s*([0-9Xx*]{6,20})/i);
  out.accountNo = m ? m[1].toUpperCase() : null;
  return out;
}
function saveStatement(accountId, filename, lines, userId) {
  return db.transaction(() => {
    const sid = db.prepare('INSERT INTO bank_statements(account_id, filename, from_date, to_date, uploaded_by) VALUES (?,?,?,?,?)')
      .run(accountId, filename, lines.reduce((m, l) => (l.txn_date < m ? l.txn_date : m), '9999'), lines.reduce((m, l) => (l.txn_date > m ? l.txn_date : m), ''), userId).lastInsertRowid;
    let added = 0; let skipped = 0; const seen = new Map();
    lines.forEach((l) => {
      const base = [l.txn_date, l.withdrawal, l.deposit, l.description, l.ref, l.balance ?? ''].join('|');
      const k = (seen.get(base) || 0) + 1; seen.set(base, k);
      const r = db.prepare(`INSERT OR IGNORE INTO bank_stmt_lines(stmt_id, account_id, txn_date, value_date, description, ref, withdrawal, deposit, balance, fingerprint) VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(sid, accountId, l.txn_date, l.value_date, l.description, l.ref, l.withdrawal, l.deposit, l.balance, base + '#' + k);
      if (r.changes) added++; else skipped++;
    });
    db.prepare('UPDATE bank_statements SET lines = ?, skipped = ? WHERE id = ?').run(added, skipped, sid);
    return { sid, added, skipped };
  })();
}
const stmtMatched = `(EXISTS (SELECT 1 FROM bank_recon r JOIN vouchers v ON v.id = r.voucher_id AND v.cancelled = 0 WHERE r.stmt_line_id = s.id) OR EXISTS (SELECT 1 FROM bank_opening_items o WHERE o.stmt_line_id = s.id))`;
function stmtLines(accountId, { unmatched, asOn, limit, search, partyName } = {}) {
  let rows = db.prepare(`SELECT s.*, ${stmtMatched} AS matched FROM bank_stmt_lines s WHERE s.account_id = ?
  ${unmatched ? `AND NOT ${stmtMatched}` : ''} ${asOn ? 'AND s.txn_date <= ?' : ''} ORDER BY s.txn_date, s.id ${limit ? 'LIMIT ' + limit : ''}`).all(accountId, ...(asOn ? [asOn] : []));
  if (search) rows = rows.filter((s) => matchesSearch(search, [s.description, s.ref], s.withdrawal || s.deposit));
  if (partyName) { const t = nameTokens(partyName); if (t.length) rows = rows.filter((s) => t.some((w) => String(s.description || '').toUpperCase().includes(w))); }
  return rows;
}

// ---------- Clearing ----------
function clear(item, bankDate, stmtLineId, method, userId) {
  if (item.startsWith('O')) db.prepare('UPDATE bank_opening_items SET bank_date = ?, stmt_line_id = ?, method = ? WHERE id = ?').run(bankDate, stmtLineId || null, method, Number(item.slice(1)));
  else {
    const [vid, aid] = item.slice(1).split(':').map(Number);
    db.prepare('INSERT OR REPLACE INTO bank_recon(voucher_id, account_id, bank_date, stmt_line_id, method, cleared_by) VALUES (?,?,?,?,?,?)').run(vid, aid, bankDate, stmtLineId || null, method, userId);
  }
}
function unclearLine(stmtLineId) {
  db.prepare('DELETE FROM bank_recon WHERE stmt_line_id = ?').run(stmtLineId);
  db.prepare('UPDATE bank_opening_items SET bank_date = NULL, stmt_line_id = NULL, method = NULL WHERE stmt_line_id = ?').run(stmtLineId);
}
const itemKey = (e) => (e.key.startsWith('O') ? e.key : `V${e.id}:${e.account_id}`);
const signed = (s) => h.r2(s.deposit - s.withdrawal);

// Automatic matching: 1) UTR / cheque number, 2) same amount within 10 days when there is only one candidate. Fills missing UTRs from the statement.
function autoMatch(accountId, userId) {
  syncUtr();
  const lines = stmtLines(accountId, { unmatched: true });
  let book = [...bookEntries({ accountId, uncleared: true }), ...openingItems(accountId, { uncleared: true })];
  const used = new Set(); let byUtr = 0; let byAmt = 0; let utrFilled = 0;
  const take = (s, e, method) => { clear(itemKey(e), s.txn_date, s.id, method, userId); used.add(e.key); book = book.filter((x) => x.key !== e.key); };
  db.transaction(() => {
    const rest = [];
    lines.forEach((s) => {
      const amt = signed(s); const refs = new Set([...refsIn(s.ref), ...refsIn(s.description), normUtr(s.ref)].filter(Boolean));
      const hit = book.filter((e) => Math.abs(e.amount - amt) < 0.005 && e.utr && normUtr(e.utr).length >= 6 && [...refs].some((r) => r === normUtr(e.utr) || r.endsWith(normUtr(e.utr)) || normUtr(e.utr).endsWith(r)));
      if (hit.length === 1) { take(s, hit[0], 'AUTO_UTR'); byUtr++; } else rest.push(s);
    });
    rest.forEach((s) => {
      const amt = signed(s); const days = (a, b) => Math.abs((Date.parse(a) - Date.parse(b)) / 86400000);
      const c = book.filter((e) => Math.abs(e.amount - amt) < 0.005 && days(e.vdate, s.txn_date) <= 10 && e.vdate <= h.addDays(s.txn_date, 3));
      if (c.length !== 1) return;
      const rival = rest.filter((o) => o !== s && Math.abs(signed(o) - amt) < 0.005 && days(c[0].vdate, o.txn_date) <= 10 && !used.has('S' + o.id));
      if (rival.length) return; // two statement lines could be this entry: leave it for the user
      const e = c[0]; take(s, e, 'AUTO_AMOUNT'); used.add('S' + s.id); byAmt++;
      if (!e.utr && e.key.startsWith('V')) {
        const ref = [normUtr(s.ref), ...refsIn(s.description)].filter((x) => x && looksLikeRef(x))[0];
        if (ref) { try { setUtr(e.id, ref, null); utrFilled++; } catch (err) { /* same UTR already elsewhere: leave it */ } }
      }
    });
  })();
  return { byUtr, byAmt, utrFilled };
}

// ---------- BRS ----------
function brs(accountId, asOn, f = {}) {
  syncUtr();
  const filtered = !!(f.branchId || f.partyId || f.search);
  const book = acc.accountBalance(accountId, asOn);
  const items = [...bookEntries({ accountId, to: asOn, uncleared: true, asOn }), ...openingItems(accountId, { uncleared: true, asOn }).filter((o) => o.vdate <= asOn)];
  const notPresented = items.filter((e) => e.amount < 0); const notCredited = items.filter((e) => e.amount > 0);
  const bankOnly = stmtLines(accountId, { unmatched: true, asOn });
  const bankCr = bankOnly.filter((s) => s.deposit > 0); const bankDr = bankOnly.filter((s) => s.withdrawal > 0);
  const sum = (a, f) => h.r2(a.reduce((x, y) => x + f(y), 0));
  const t = { notPresented: sum(notPresented, (e) => -e.amount), notCredited: sum(notCredited, (e) => e.amount), bankCr: sum(bankCr, (s) => s.deposit), bankDr: sum(bankDr, (s) => s.withdrawal) };
  const computed = h.r2(book + t.notPresented - t.notCredited + t.bankCr - t.bankDr);
  const last = db.prepare('SELECT txn_date, balance FROM bank_stmt_lines WHERE account_id = ? AND txn_date <= ? AND balance IS NOT NULL ORDER BY txn_date DESC, id DESC LIMIT 1').get(accountId, asOn);
  const stmtTo = (db.prepare('SELECT MAX(txn_date) d FROM bank_stmt_lines WHERE account_id = ?').get(accountId) || {}).d;
  const out = { book, notPresented, notCredited, bankCr, bankDr, t, computed, statement: last ? last.balance : null, statementDate: last ? last.txn_date : null, stmtTo,
    difference: last ? h.r2(last.balance - computed) : null, filtered };
  if (filtered) { // the reconciliation itself is for the whole account; the item lists show only what matches the filter
    const keep = new Set([...bookEntries({ accountId, to: asOn, uncleared: true, asOn, branchId: f.branchId, partyId: f.partyId, search: f.search })].map((e) => e.key));
    const keepS = new Set(stmtLines(accountId, { unmatched: true, asOn, search: f.search, partyName: f.partyName }).map((s) => s.id));
    out.notPresented = notPresented.filter((e) => keep.has(e.key)); out.notCredited = notCredited.filter((e) => keep.has(e.key));
    out.bankCr = f.branchId && !f.search && !f.partyName ? [] : bankCr.filter((s) => keepS.has(s.id)); out.bankDr = f.branchId && !f.search && !f.partyName ? [] : bankDr.filter((s) => keepS.has(s.id));
    out.ft = { notPresented: sum(out.notPresented, (e) => -e.amount), notCredited: sum(out.notCredited, (e) => e.amount), bankCr: sum(out.bankCr, (s) => s.deposit), bankDr: sum(out.bankDr, (s) => s.withdrawal) };
  }
  return out;
}
const bankAccounts = () => db.prepare(`SELECT a.id, a.name, a.bank_ac_no, a.bank_ifsc, a.bank_branch, b.name AS branch_name FROM accounts a LEFT JOIN branches b ON b.id = a.branch_id WHERE a.kind = 'BANK' AND a.active = 1 ORDER BY a.name`).all();
const bankLabel = (a) => a.name + (a.bank_ac_no ? ' · A/c ' + a.bank_ac_no : '');
const parties = () => db.prepare(`SELECT id, name, kind FROM accounts WHERE kind IN ('VENDOR','CUSTOMER') AND active = 1 ORDER BY kind DESC, name`).all();
// Does a statement's account number belong to this bank ledger? (statements often mask it: XXXXXX5678)
function sameAccountNo(ledgerNo, stmtNo) {
  const a = String(ledgerNo || '').replace(/\D/g, ''); const s = String(stmtNo || '').toUpperCase().replace(/[^0-9X*]/g, '');
  if (!a || !s) return true;
  const digits = s.replace(/[X*]/g, ''); if (digits.length < 4) return true;
  return s.length === digits.length ? a === digits || a.endsWith(digits) || digits.endsWith(a) : a.endsWith(s.replace(/^[X*]+/, '').replace(/[X*]/g, '')) || a.endsWith(digits.slice(-4));
}
module.exports = { looksLikeRef, assertUtrFree, utrUsedBy, utrProblems, UTR_KEY, bankLabel, parties, sameAccountNo, matchesSearch, nameTokens, syncUtr, setUtr, voucherForDoc, bookEntries, openingItems, parseStatement, saveStatement, stmtLines, autoMatch, clear, unclearLine, itemKey, brs, bankAccounts, normUtr, refsIn, SRC_LABEL };
