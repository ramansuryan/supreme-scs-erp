// Supporting documents (invoices, bills, receipts) attached to expenses and vouchers.
// Files are stored under data/uploads/docs and never deleted: removing one only hides it (the audit trail records who and why).
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('../db');

db.exec(`CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY, entity TEXT NOT NULL, entity_id INTEGER NOT NULL, original_name TEXT NOT NULL, stored_path TEXT NOT NULL,
  mime TEXT, size INTEGER, sha256 TEXT, uploaded_by INTEGER REFERENCES users(id), uploaded_at TEXT DEFAULT (datetime('now','localtime')),
  removed INTEGER NOT NULL DEFAULT 0, removed_by INTEGER, removed_at TEXT, removed_reason TEXT)`);
db.exec('CREATE INDEX IF NOT EXISTS ix_att_entity ON attachments(entity, entity_id)');
if (!db.prepare('PRAGMA table_info(company)').all().some((c) => c.name === 'expense_docs_required')) db.exec('ALTER TABLE company ADD COLUMN expense_docs_required INTEGER NOT NULL DEFAULT 1');

const ROOT = () => path.join(process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data'), 'uploads', 'docs');
const TYPES = { '.pdf': 'application/pdf', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '.xls': 'application/vnd.ms-excel', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword', '.csv': 'text/csv', '.txt': 'text/plain', '.eml': 'message/rfc822' };
const MAX = 10 * 1024 * 1024;
const multer = require('multer');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX, files: 10 },
  fileFilter: (req, f, cb) => cb(null, !!TYPES[path.extname(f.originalname).toLowerCase()]) });
const uploadAny = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX, files: 10 },
  fileFilter: (req, f, cb) => cb(TYPES[path.extname(f.originalname).toLowerCase()] ? null : Object.assign(new Error('Choose a supported document file.'), { code: 'UNSUPPORTED_FILE_TYPE' }), !!TYPES[path.extname(f.originalname).toLowerCase()]) });
const uploadError = (err) => {
  const m = err.code === 'LIMIT_FILE_SIZE' ? 'A file is larger than 10 MB.' : err.code === 'LIMIT_FILE_COUNT' ? 'Attach up to 10 files at a time.' :
    err.code === 'UNSUPPORTED_FILE_TYPE' ? 'Choose a PDF, image, Excel or Word file.' : 'Could not read the attached file.';
  return Object.assign(new Error(m), { userMessage: m, status: 400 });
};
// multer middleware that turns its errors into readable messages
const accept = (field = 'docs') => (req, res, next) => upload.array(field, 10)(req, res, (err) => {
  if (!err) return next();
  next(uploadError(err));
});
const acceptAny = () => (req, res, next) => uploadAny.any()(req, res, (err) => next(err ? uploadError(err) : null));
const rejected = (files) => (files || []).length; // files dropped by the filter never reach req.files
const cleanName = (n) => String(n || 'document').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(-120);

function save(entity, entityId, files, userId) {
  const ids = [];
  (files || []).forEach((f) => {
    const ext = path.extname(f.originalname).toLowerCase();
    const month = new Date().toISOString().slice(0, 7);
    const rel = path.join(month, crypto.randomBytes(12).toString('hex') + ext);
    fs.mkdirSync(path.join(ROOT(), month), { recursive: true });
    fs.writeFileSync(path.join(ROOT(), rel), f.buffer, { flag: 'wx' });
    ids.push(db.prepare('INSERT INTO attachments(entity, entity_id, original_name, stored_path, mime, size, sha256, uploaded_by) VALUES (?,?,?,?,?,?,?,?)')
      .run(entity, entityId, cleanName(f.originalname), rel, TYPES[ext], f.size, crypto.createHash('sha256').update(f.buffer).digest('hex'), userId).lastInsertRowid);
  });
  return ids;
}
const list = (entity, id) => db.prepare(`SELECT a.*, u.name AS user_name FROM attachments a LEFT JOIN users u ON u.id = a.uploaded_by WHERE entity = ? AND entity_id = ? AND removed = 0 ORDER BY a.id`).all(entity, id);
const get = (id) => db.prepare('SELECT * FROM attachments WHERE id = ?').get(id);
const filePath = (a) => path.join(ROOT(), a.stored_path);
function counts(entity) {
  const m = new Map();
  db.prepare('SELECT entity_id, COUNT(*) n FROM attachments WHERE entity = ? AND removed = 0 GROUP BY entity_id').all(entity).forEach((r) => m.set(r.entity_id, r.n));
  return m;
}
// Documents that belong to a voucher: its own, or those of the expense it was posted from
function voucherDocs(v, maps) {
  const own = maps.voucher.get(v.id || v.vid) || 0;
  if (own) return { entity: 'voucher', id: v.id || v.vid, n: own };
  if (v.source === 'EXPENSE' && maps.expense.get(v.source_id)) return { entity: 'expense', id: v.source_id, n: maps.expense.get(v.source_id) };
  return null;
}
const maps = () => ({ voucher: counts('voucher'), expense: counts('expense') });
const baseUrl = (req) => (process.env.APP_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
module.exports = { accept, acceptAny, save, list, get, filePath, counts, voucherDocs, maps, baseUrl, rejected, TYPES, MAX };
