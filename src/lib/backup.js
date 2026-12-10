// Automatic daily backup of the database (books of account and audit trail).
// Keeps the last 30 daily copies and the first copy of every month (for 8 years).
const path = require('path');
const fs = require('fs');
const db = require('../db');
const ctx = require('./context');

const dir = () => process.env.BACKUP_DIR || path.join(process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data'), 'backups');
async function run() {
  const d = dir(); fs.mkdirSync(d, { recursive: true });
  const day = ctx.nowIST().slice(0, 10);
  const file = path.join(d, `erp-${day}.db`);
  if (fs.existsSync(file)) return null;
  await db.backup(file);
  const files = fs.readdirSync(d).filter((f) => /^erp-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
  const monthly = new Set(); files.forEach((f) => { const m = f.slice(4, 11); if (![...monthly].some((x) => x.startsWith('erp-' + m))) monthly.add(f); });
  const keepMonthly = [...monthly].slice(-96);
  files.slice(0, -30).filter((f) => !keepMonthly.includes(f)).forEach((f) => fs.rmSync(path.join(d, f)));
  return file;
}
function schedule() {
  const go = () => run().then((f) => f && console.log('Daily backup written:', f)).catch((e) => console.error('Backup failed:', e.message));
  setTimeout(go, 5000).unref();
  setInterval(go, 60 * 60 * 1000).unref(); // checks every hour, writes once a day
}
module.exports = { run, schedule, dir };
