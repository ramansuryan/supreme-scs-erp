// Base data (always) and optional demo data (npm run seed:demo)
const bcrypt = require('bcryptjs');
const db = require('./db');

function ensureBaseData() {
  if (!db.prepare('SELECT 1 FROM company WHERE id = 1').get()) {
    db.prepare(`INSERT INTO company(id, name, address, gstin, pan, phone, email, terms)
      VALUES (1, ?, ?, ?, ?, ?, ?, ?)`).run(
      'SUPREME SCS PVT LTD', 'Corporate Office, New Delhi', '', '', '', '',
      '1. Goods are carried at owner\'s risk.\n2. Payment due within the credit period.\n3. Subject to Delhi jurisdiction.');
  }
  if (!db.prepare('SELECT 1 FROM branches').get()) {
    db.prepare(`INSERT INTO branches(code, name, type, city, state) VALUES ('HO','CORPORATE OFFICE','HO','New Delhi','Delhi')`).run();
  }
  if (!db.prepare('SELECT 1 FROM users').get()) {
    const pw = process.env.ADMIN_PASSWORD || 'admin123';
    const ho = db.prepare(`SELECT id FROM branches WHERE code = 'HO'`).get() || db.prepare('SELECT id FROM branches').get();
    db.prepare(`INSERT INTO users(username, password_hash, name, role, branch_id, must_change_pw)
      VALUES ('admin', ?, 'Administrator', 'ADMIN', ?, 1)`).run(bcrypt.hashSync(pw, 10), ho.id);
    console.log(`Created admin user: admin / ${process.env.ADMIN_PASSWORD ? '(ADMIN_PASSWORD)' : 'admin123'} — you will be asked to change it at first login.`);
  }
}

function seedDemo() {
  ensureBaseData();
  const acc = require('./lib/accounts'); // makes sure tax columns exist
  const ins = (sql, rows) => { const s = db.prepare(sql); rows.forEach((r) => s.run(...r)); };
  db.transaction(() => {
    ins(`INSERT OR IGNORE INTO branches(code, name, type, city, state) VALUES (?,?,?,?,?)`, [
      ['DEL', 'DEL_ALIPUR', 'HUB', 'Delhi', 'Delhi'],
      ['MUM', 'MUM_BHIWANDI', 'HUB', 'Mumbai', 'Maharashtra'],
      ['AMD', 'AMD_SARKHEJ', 'BRANCH', 'Ahmedabad', 'Gujarat'],
      ['BLR', 'BLR_DABASPET', 'HUB', 'Bengaluru', 'Karnataka'],
      ['CHN', 'CHN_SHOLAVARAM', 'BRANCH', 'Chennai', 'Tamil Nadu'],
      ['KOL', 'KOL_SANKRAIL', 'BRANCH', 'Kolkata', 'West Bengal'],
    ]);
    const br = (c) => db.prepare('SELECT id FROM branches WHERE code = ?').get(c).id;
    ins(`INSERT OR IGNORE INTO customers(code, name, gstin, city, state, phone, credit_days, credit_limit, rate_per_kg, min_freight, billing_branch_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [
      ['C0001', 'ACME AUTO PARTS PVT LTD', '07AAACA1234A1Z5', 'Delhi', 'Delhi', '9810000001', 30, 500000, 8, 500, br('DEL')],
      ['C0002', 'BHARAT ELECTRICALS LTD', '27AABCB2345B1Z2', 'Mumbai', 'Maharashtra', '9820000002', 45, 800000, 7.5, 600, br('MUM')],
      ['C0003', 'GUJARAT TEXTILES', '24AAFCG3456C1Z9', 'Ahmedabad', 'Gujarat', '9825000003', 15, 200000, 6, 400, br('AMD')],
    ]);
    ins(`INSERT OR IGNORE INTO vendors(code, name, type, pan, phone, city, bank_name, bank_ac, bank_ifsc, tds_rate, deductee_type) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, [
      ['V0001', 'SHREE GANESH ROADLINES', 'TRANSPORTER', 'ABCPG1234K', '9811100001', 'Delhi', 'SBI', '30012345678', 'SBIN0001234', 1, 'INDIVIDUAL'],
      ['V0002', 'RAJ TRANSPORT CO', 'TRANSPORTER', 'ABCPR2345L', '9811100002', 'Mumbai', 'HDFC', '50100012345', 'HDFC0000123', 1, 'INDIVIDUAL'],
    ]);
    const v = (c) => db.prepare('SELECT id FROM vendors WHERE code = ?').get(c).id;
    ins(`INSERT OR IGNORE INTO vehicles(number, type, capacity_kg, ownership, vendor_id) VALUES (?,?,?,?,?)`, [
      ['DL01AB1234', '32 FT MXL', 15000, 'MARKET', v('V0001')],
      ['MH04CD5678', '20 FT', 7000, 'MARKET', v('V0002')],
      ['DL1LX9999', '14 FT', 4000, 'OWN', null],
    ]);
    if (!db.prepare('SELECT 1 FROM drivers').get()) {
      ins(`INSERT INTO drivers(name, phone, license_no) VALUES (?,?,?)`, [
        ['Ramesh Kumar', '9999000001', 'DL0420110012345'],
        ['Suresh Yadav', '9999000002', 'MH0420150067890'],
      ]);
    }
    const pw = bcrypt.hashSync('demo123', 10);
    ins(`INSERT OR IGNORE INTO users(username, password_hash, name, role, branch_id) VALUES (?,?,?,?,?)`, [
      ['ops.del', pw, 'Delhi Operations', 'OPERATIONS', br('DEL')],
      ['ops.mum', pw, 'Mumbai Operations', 'OPERATIONS', br('MUM')],
      ['accounts', pw, 'Accounts Team', 'ACCOUNTS', br('HO')],
    ]);
  })();
  acc.ensureChart();
  console.log('Demo masters loaded. Demo users: ops.del / ops.mum / accounts (password demo123).');
}

module.exports = { ensureBaseData, seedDemo };
if (require.main === module && process.argv.includes('--demo')) seedDemo();
