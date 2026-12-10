// Online backup of the SQLite database: node scripts/backup.js [target-dir]
const path = require('path');
const fs = require('fs');
const db = require('../src/db');
const dir = process.argv[2] || path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'backups');
fs.mkdirSync(dir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
const file = path.join(dir, `erp-${stamp}.db`);
db.backup(file).then(() => {
  console.log('Backup written to', file);
  // keep the latest 30 backups
  const old = fs.readdirSync(dir).filter((f) => /^erp-.*\.db$/.test(f)).sort().slice(0, -30);
  old.forEach((f) => fs.rmSync(path.join(dir, f)));
  process.exit(0);
}).catch((e) => { console.error(e); process.exit(1); });
