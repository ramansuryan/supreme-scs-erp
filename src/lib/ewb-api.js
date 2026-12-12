// E-way bill Part B (vehicle) update straight from the ERP, through the e-way bill API.
// Each time a consignment moves on a vehicle — despatch on a manifest, or local delivery on a run sheet — the
// e-way bill's Part B must carry that vehicle. The ERP sends it and records the reply and the new validity.
const db = require('../db');
const h = require('./helpers');
const acc = require('./accounts');
const tax = require('./tax');
const gov = require('./gov-api');

db.exec(`CREATE TABLE IF NOT EXISTS ewb_updates (
  id INTEGER PRIMARY KEY, gr_id INTEGER NOT NULL REFERENCES grs(id), ewb_no TEXT NOT NULL, movement TEXT, movement_id INTEGER,
  vehicle_no TEXT, trans_mode TEXT, from_place TEXT, from_state TEXT, reason_code TEXT, reason_rem TEXT, trans_doc_no TEXT, trans_doc_date TEXT,
  gstin TEXT, env TEXT, ok INTEGER NOT NULL DEFAULT 0, valid_upto TEXT, upd_date TEXT, error TEXT,
  user_id INTEGER, at TEXT DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS ix_ewb_updates_gr ON ewb_updates(gr_id, movement, movement_id);`);

const REASON = { 1: 'Due to break down', 2: 'Due to transhipment', 3: 'Others', 4: 'First time' };
const TRANS_MODE = { 1: 'Road', 2: 'Rail', 3: 'Air', 4: 'Ship' };
const VEHICLE_RE = /^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{4}$|^TM[A-Z0-9]{6}$|^(DF|TR|BP|NP)[A-Z0-9]{3,13}$/;
const cleanVehicle = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const cleanDoc = (v) => String(v || '').toUpperCase().replace(/[^A-Z0-9/-]/g, '').slice(0, 15);
const ddmmyyyy = (d) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
// "dd/mm/yyyy hh:mm:ss AM" → yyyy-mm-dd
const isoOf = (s) => { const m = String(s || '').match(/^(\d{2})\/(\d{2})\/(\d{4})/); return m ? `${m[3]}-${m[2]}-${m[1]}` : null; };
function stateCodeOf(branch) {
  const byName = Object.keys(acc.STATE_CODES).find((k) => acc.STATE_CODES[k].toLowerCase() === String(branch.state || '').toLowerCase());
  return byName || String(tax.regOfBranch(branch.id).gstin || '').slice(0, 2) || null;
}

// Consignments moved on a vehicle (manifest despatch or delivery run sheet) with an e-way bill
const MOVES = `SELECT 'MANIFEST' AS movement, m.id AS movement_id, m.manifest_no AS movement_no, m.manifest_date AS movement_date, v.number AS vehicle_no, m.from_branch_id AS branch_id, mi.gr_id
    FROM manifest_items mi JOIN manifests m ON m.id = mi.manifest_id LEFT JOIN vehicles v ON v.id = m.vehicle_id WHERE m.cancelled = 0
  UNION ALL SELECT 'DRS', d.id, d.drs_no, d.drs_date, d.vehicle_no, d.branch_id, di.gr_id FROM drs_items di JOIN drs d ON d.id = di.drs_id`;
function movements({ from, to, branchIds, status = 'PENDING', movement, movementId, grId } = {}) {
  const w = ['g.cancelled = 0', "COALESCE(g.ewaybill_no, '') <> ''"]; const p = [];
  if (from) { w.push('x.movement_date >= ?'); p.push(from); }
  if (to) { w.push('x.movement_date <= ?'); p.push(to); }
  if (branchIds) { w.push(`x.branch_id IN (${branchIds.map(() => '?').join(',') || 'NULL'})`); p.push(...branchIds); }
  if (movement) { w.push('x.movement = ? AND x.movement_id = ?'); p.push(movement, movementId); }
  if (grId) { w.push('x.gr_id = ?'); p.push(grId); }
  const rows = db.prepare(`SELECT x.*, g.gr_no, g.gr_date, g.ewaybill_no, g.ewaybill_expiry, g.status AS gr_status, g.consignor_name, g.consignee_name, b.name AS branch_name, b.city AS branch_city, b.state AS branch_state,
      (SELECT u.id FROM ewb_updates u WHERE u.gr_id = x.gr_id AND u.movement = x.movement AND u.movement_id = x.movement_id AND u.ok = 1 ORDER BY u.id DESC LIMIT 1) AS done_id,
      (SELECT u.error FROM ewb_updates u WHERE u.gr_id = x.gr_id AND u.movement = x.movement AND u.movement_id = x.movement_id ORDER BY u.id DESC LIMIT 1) AS last_error,
      (SELECT COUNT(*) FROM ewb_updates u WHERE u.gr_id = x.gr_id AND u.ok = 1 AND COALESCE(u.action, 'PARTB') = 'PARTB') AS updates_before
    FROM (${MOVES}) x JOIN grs g ON g.id = x.gr_id JOIN branches b ON b.id = x.branch_id WHERE ${w.join(' AND ')} ORDER BY x.movement_date DESC, x.movement_no DESC, g.gr_no`).all(...p);
  return rows.filter((r) => (status === 'PENDING' ? !r.done_id : status === 'DONE' ? r.done_id : true));
}
// What will be sent for one consignment on one movement (the screen can change place / reason / remark)
function plan(r, over = {}) {
  const branch = db.prepare('SELECT * FROM branches WHERE id = ?').get(r.branch_id);
  const first = !r.updates_before;
  const reason = String(over.reason_code || (first ? 4 : 2));
  return {
    gr_id: r.gr_id, gr_no: r.gr_no, movement: r.movement, movement_id: r.movement_id, gstin: tax.regOfBranch(r.branch_id).gstin,
    ewbNo: String(r.ewaybill_no).replace(/\D/g, ''), vehicleNo: cleanVehicle(over.vehicle_no || r.vehicle_no), fromPlace: String(over.from_place || branch.city || branch.name).slice(0, 50),
    fromState: Number(over.from_state || stateCodeOf(branch)), reasonCode: reason,
    reasonRem: String(over.reason_rem || (reason === '4' ? 'First time' : reason === '2' ? `Transhipment at ${branch.name}` : reason === '1' ? 'Vehicle break down' : '')).slice(0, 50),
    transDocNo: cleanDoc(over.trans_doc_no || r.gr_no), transDocDate: ddmmyyyy(over.trans_doc_date || r.gr_date), transMode: String(over.trans_mode || 1), vehicleType: over.vehicle_type === 'O' ? 'O' : 'R',
  };
}
function check(x) {
  const bad = [];
  if (!/^\d{12}$/.test(x.ewbNo)) bad.push('e-way bill number must be 12 digits');
  if (x.transMode === '1' && !VEHICLE_RE.test(x.vehicleNo)) bad.push(x.vehicleNo ? `vehicle number ${x.vehicleNo} is not in the format the portal accepts (e.g. MH04AB1234)` : 'no vehicle number');
  if (x.transMode !== '1' && !x.transDocNo) bad.push('transport document number is required for rail / air / ship');
  if (!x.fromPlace) bad.push('from place missing');
  if (!(x.fromState >= 1 && x.fromState <= 99)) bad.push('state of the branch is not set (Masters → Branches)');
  if (!REASON[x.reasonCode]) bad.push('reason missing');
  if (!x.reasonRem) bad.push('give the remark for "Others"');
  if (!x.gstin) bad.push('our GSTIN for this branch is not set');
  return bad;
}
function record(x, out, ctx) {
  db.prepare(`INSERT INTO ewb_updates(gr_id, ewb_no, movement, movement_id, vehicle_no, trans_mode, from_place, from_state, reason_code, reason_rem, trans_doc_no, trans_doc_date, gstin, env, ok, valid_upto, upd_date, error, user_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(x.gr_id, x.ewbNo, x.movement || null, x.movement_id || null, x.vehicleNo, x.transMode, x.fromPlace, String(x.fromState), x.reasonCode, x.reasonRem,
    x.transDocNo, x.transDocDate, x.gstin, gov.config('EWB').mode, out.ok ? 1 : 0, out.validUpto || null, out.vehUpdDate || null, out.error || null, ctx.userId || null);
}
// Send one Part B update
async function updateOne(x, ctx = {}) {
  const bad = check(x);
  if (bad.length) { const error = bad.join('; '); record(x, { ok: false, error }, ctx); throw new gov.ApiError(`${x.gr_no}: ${error}`); }
  const payload = { ewbNo: Number(x.ewbNo), vehicleNo: x.transMode === '1' ? x.vehicleNo : (x.vehicleNo || ''), fromPlace: x.fromPlace, fromState: x.fromState, reasonCode: x.reasonCode,
    reasonRem: x.reasonRem, transDocNo: x.transDocNo, transDocDate: x.transDocDate, transMode: x.transMode, vehicleType: x.vehicleType };
  try {
    const d = await gov.ewb(x.gstin, 'VEHEWB', payload, { ref: x.ewbNo, userId: ctx.userId });
    record(x, { ok: true, validUpto: d.validUpto, vehUpdDate: d.vehUpdDate }, ctx);
    const till = isoOf(d.validUpto);
    if (till) db.prepare('UPDATE grs SET ewaybill_expiry = ? WHERE id = ?').run(till, x.gr_id);
    if (ctx.req) h.grEvent(ctx.req, x.gr_id, 'EWB_PART_B', null, `E-way bill ${x.ewbNo} Part B: ${x.vehicleNo}${d.validUpto ? ' · valid till ' + d.validUpto : ''}`);
    return { gr_no: x.gr_no, ewbNo: x.ewbNo, vehicleNo: x.vehicleNo, validUpto: d.validUpto };
  } catch (e) { record(x, { ok: false, error: e.userMessage || e.message }, ctx); throw e; }
}
// Send for many (one after another); stops early if the portal cannot be reached
async function updateMany(plans, ctx = {}) {
  const ok = []; const failed = [];
  for (let i = 0; i < plans.length; i++) {
    try { ok.push(await updateOne(plans[i], ctx)); } catch (e) {
      failed.push({ gr_no: plans[i].gr_no, ewbNo: plans[i].ewbNo, error: e.userMessage || e.message });
      if (e.network) { plans.slice(i + 1).forEach((p) => failed.push({ gr_no: p.gr_no, ewbNo: p.ewbNo, error: 'not tried — portal not reachable' })); break; }
    }
  }
  return { ok, failed };
}
const forMovement = (movement, id, over = {}) => movements({ movement, movementId: Number(id), status: 'PENDING' }).map((r) => plan(r, over));
// Read the e-way bill from the portal: status and validity
async function details(grId, ctx = {}) {
  const g = db.prepare('SELECT * FROM grs WHERE id = ?').get(grId);
  if (!g || !/^\d{12}$/.test(String(g.ewaybill_no || ''))) throw new gov.ApiError('This GR has no 12-digit e-way bill number.');
  const branchId = g.current_branch_id || g.origin_branch_id;
  const d = await gov.ewb(tax.regOfBranch(branchId).gstin, 'GETEWAYBILL', null, { ref: g.ewaybill_no, userId: ctx.userId }, false, `/GetEwayBill?ewbNo=${g.ewaybill_no}`);
  const till = isoOf(d.validUpto);
  if (till) db.prepare('UPDATE grs SET ewaybill_expiry = ? WHERE id = ?').run(till, g.id);
  return { status: d.status, validUpto: d.validUpto, vehicles: d.VehiclListDetails || [] };
}
const history = (grId) => db.prepare('SELECT u.*, us.name AS user_name FROM ewb_updates u LEFT JOIN users us ON us.id = u.user_id WHERE u.gr_id = ? ORDER BY u.id DESC').all(grId);

// ================= Validity extension (Rule 138(10)) =================
// An e-way bill expires at 23:59:59 IST on its validity date; the portal accepts an extension only from 8 hours
// before to 8 hours after that moment (about 4 PM on the day to 8 AM the next morning).
const addCol = (t, c, d) => { if (!db.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`); };
addCol('ewb_updates', 'action', "TEXT NOT NULL DEFAULT 'PARTB'"); addCol('ewb_updates', 'remaining_km', 'INTEGER'); addCol('ewb_updates', 'consignment_status', 'TEXT');
db.exec(`CREATE TABLE IF NOT EXISTS route_km (from_branch_id INTEGER NOT NULL, to_branch_id INTEGER NOT NULL, km INTEGER NOT NULL, PRIMARY KEY (from_branch_id, to_branch_id));
CREATE TABLE IF NOT EXISTS ewb_extend_queue (
  id INTEGER PRIMARY KEY, gr_id INTEGER NOT NULL REFERENCES grs(id), ewb_no TEXT NOT NULL, plan TEXT NOT NULL, run_after TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'WAITING', result TEXT, user_id INTEGER, created_at TEXT DEFAULT (datetime('now','localtime')), done_at TEXT
);`);
const EXT_REASON = { 1: 'Natural calamity', 2: 'Law and order situation', 4: 'Transshipment', 5: 'Accident', 99: 'Others' };
let clock = () => new Date();
const setClock = (fn) => { clock = fn || (() => new Date()); };
const istDate = (d) => new Date(d.getTime() + 330 * 60000).toISOString().slice(0, 10);
const expiryMoment = (date) => new Date(`${date}T23:59:59+05:30`);
function windowOf(date) {
  const end = expiryMoment(date); const open = new Date(end.getTime() - 8 * 3600000 + 1000); const close = new Date(end.getTime() + 8 * 3600000);
  const now = clock();
  return { open, close, state: now < open ? 'NOT_YET' : now <= close ? 'OPEN' : 'CLOSED' };
}
const fmtIst = (d) => { const x = new Date(d.getTime() + 330 * 60000); const hh = x.getUTCHours(); return `${String(x.getUTCDate()).padStart(2, '0')}-${String(x.getUTCMonth() + 1).padStart(2, '0')} ${hh % 12 || 12}:${String(x.getUTCMinutes()).padStart(2, '0')} ${hh < 12 ? 'AM' : 'PM'}`; };
const kmOf = (from, to) => (db.prepare('SELECT km FROM route_km WHERE from_branch_id = ? AND to_branch_id = ?').get(from, to) || {}).km || null;
const rememberKm = (from, to, km) => db.prepare('INSERT INTO route_km(from_branch_id, to_branch_id, km) VALUES (?,?,?) ON CONFLICT(from_branch_id, to_branch_id) DO UPDATE SET km = excluded.km').run(from, to, km);
// Where the goods are now, and on which vehicle
function whereIs(g) {
  if (['BOOKED', 'AT_BRANCH', 'ARRIVED'].includes(g.status)) return { branchId: g.current_branch_id, inGodown: true, vehicle: null };
  const last = db.prepare(`SELECT x.* FROM (${MOVES}) x WHERE x.gr_id = ? ORDER BY x.movement_date DESC, x.movement_id DESC LIMIT 1`).get(g.id);
  const lastOk = db.prepare('SELECT vehicle_no FROM ewb_updates WHERE gr_id = ? AND ok = 1 AND vehicle_no IS NOT NULL AND vehicle_no <> \'\' ORDER BY id DESC LIMIT 1').get(g.id);
  return { branchId: last ? last.branch_id : (g.current_branch_id || g.origin_branch_id), inGodown: false, vehicle: cleanVehicle((lastOk && lastOk.vehicle_no) || (last && last.vehicle_no) || '') };
}
// E-way bills whose validity ends on the given date(s), still with us (not delivered / cancelled)
function expiring({ dates, branchIds } = {}) {
  const w = ['g.cancelled = 0', "g.status NOT IN ('DELIVERED')", "LENGTH(COALESCE(g.ewaybill_no, '')) = 12", `g.ewaybill_expiry IN (${dates.map(() => '?').join(',')})`]; const p = [...dates];
  const rows = db.prepare(`SELECT g.*, d.name AS dest_name, d.city AS dest_city FROM grs g JOIN branches d ON d.id = g.dest_branch_id WHERE ${w.join(' AND ')} ORDER BY g.ewaybill_expiry, g.gr_no`).all(...p);
  return rows.map((g) => {
    const loc = whereIs(g); const b = db.prepare('SELECT * FROM branches WHERE id = ?').get(loc.branchId) || {};
    const queued = db.prepare(`SELECT * FROM ewb_extend_queue WHERE gr_id = ? AND ewb_no = ? AND status = 'WAITING' ORDER BY id DESC LIMIT 1`).get(g.id, g.ewaybill_no);
    const lastExt = db.prepare(`SELECT * FROM ewb_updates WHERE gr_id = ? AND action = 'EXTEND' ORDER BY id DESC LIMIT 1`).get(g.id);
    return { g, loc, branch: b, window: windowOf(g.ewaybill_expiry), queued, lastExt,
      km: loc.branchId === g.dest_branch_id ? kmOf(g.dest_branch_id, g.dest_branch_id) : kmOf(loc.branchId, g.dest_branch_id) };
  }).filter((r) => !branchIds || branchIds.includes(r.loc.branchId) || branchIds.includes(r.g.dest_branch_id));
}
function extensionPlan(r, over = {}) {
  const b = r.branch; const addr = String(over.address || b.address || b.name || '').replace(/\s+/g, ' ').trim();
  const inGodown = r.loc.inGodown;
  return {
    gr_id: r.g.id, gr_no: r.g.gr_no, ewbNo: String(r.g.ewaybill_no), gstin: tax.regOfBranch(r.loc.branchId).gstin, branchId: r.loc.branchId, destId: r.g.dest_branch_id, expiry: r.g.ewaybill_expiry,
    vehicleNo: inGodown ? '' : cleanVehicle(over.vehicle_no || r.loc.vehicle), fromPlace: String(over.from_place || b.city || b.name || '').slice(0, 50), fromState: Number(stateCodeOf(b)),
    fromPincode: Number(String(over.pincode || b.pin || '').replace(/\D/g, '')) || null, remainingDistance: Number(over.km || r.km) || null,
    transDocNo: cleanDoc(r.g.gr_no), transDocDate: ddmmyyyy(r.g.gr_date), transMode: inGodown ? '5' : '1', consignmentStatus: inGodown ? 'T' : 'M', transitType: inGodown ? 'W' : '',
    extnRsnCode: Number(over.reason || 99), extnRemarks: String(over.remark || '').trim().slice(0, 50),
    addressLine1: addr.slice(0, 50), addressLine2: addr.slice(50, 100), addressLine3: addr.slice(100, 150),
  };
}
function checkExt(x) {
  const bad = [];
  if (!/^\d{12}$/.test(x.ewbNo)) bad.push('e-way bill number must be 12 digits');
  if (x.consignmentStatus === 'M' && !VEHICLE_RE.test(x.vehicleNo)) bad.push(x.vehicleNo ? `vehicle ${x.vehicleNo} is not in the portal's format` : 'vehicle not known — goods are on the road');
  if (!/^[1-9]\d{5}$/.test(String(x.fromPincode || ''))) bad.push('PIN code of the current place missing (Masters → Branches)');
  if (!(x.remainingDistance >= 1 && x.remainingDistance <= 4000)) bad.push('remaining km to destination needed');
  if (!(x.fromState >= 1 && x.fromState <= 99)) bad.push('state of the branch not set');
  if (!EXT_REASON[x.extnRsnCode]) bad.push('reason missing');
  if (!x.extnRemarks) bad.push('remark is required');
  if (!x.gstin) bad.push('our GSTIN for this branch is not set');
  return bad;
}
function recordExt(x, out, ctx) {
  db.prepare(`INSERT INTO ewb_updates(action, gr_id, ewb_no, vehicle_no, trans_mode, from_place, from_state, reason_code, reason_rem, trans_doc_no, trans_doc_date, gstin, env, ok, valid_upto, upd_date, error, user_id, remaining_km, consignment_status)
    VALUES ('EXTEND',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(x.gr_id, x.ewbNo, x.vehicleNo || null, x.transMode, x.fromPlace, String(x.fromState), String(x.extnRsnCode), x.extnRemarks, x.transDocNo, x.transDocDate,
    x.gstin, gov.config('EWB').mode, out.ok ? 1 : 0, out.validUpto || null, out.updatedDate || null, out.error || null, ctx.userId || null, x.remainingDistance, x.consignmentStatus);
}
async function extendOne(x, ctx = {}) {
  const bad = checkExt(x);
  const w = windowOf(x.expiry);
  if (w.state === 'NOT_YET') bad.push(`extension opens at ${fmtIst(w.open)}`);
  if (w.state === 'CLOSED') bad.push(`the 8-hour window closed at ${fmtIst(w.close)} — the portal no longer allows extension`);
  if (bad.length) { const error = bad.join('; '); recordExt(x, { ok: false, error }, ctx); throw new gov.ApiError(`${x.gr_no}: ${error}`); }
  const payload = { ewbNo: Number(x.ewbNo), vehicleNo: x.vehicleNo, fromPlace: x.fromPlace, fromState: x.fromState, remainingDistance: x.remainingDistance, transDocNo: x.transDocNo, transDocDate: x.transDocDate,
    transMode: x.transMode, extnRsnCode: x.extnRsnCode, extnRemarks: x.extnRemarks, fromPincode: x.fromPincode, consignmentStatus: x.consignmentStatus, transitType: x.transitType,
    addressLine1: x.addressLine1, addressLine2: x.addressLine2, addressLine3: x.addressLine3 };
  try {
    const d = await gov.ewb(x.gstin, 'EXTENDVALIDITY', payload, { ref: x.ewbNo, userId: ctx.userId });
    recordExt(x, { ok: true, validUpto: d.validUpto, updatedDate: d.updatedDate }, ctx);
    const till = isoOf(d.validUpto); if (till) db.prepare('UPDATE grs SET ewaybill_expiry = ? WHERE id = ?').run(till, x.gr_id);
    rememberKm(x.branchId, x.destId, x.remainingDistance);
    if (ctx.req) h.grEvent(ctx.req, x.gr_id, 'EWB_EXTENDED', null, `E-way bill ${x.ewbNo} extended${d.validUpto ? ' till ' + d.validUpto : ''} (${EXT_REASON[x.extnRsnCode]}: ${x.extnRemarks})`);
    return { gr_no: x.gr_no, ewbNo: x.ewbNo, validUpto: d.validUpto };
  } catch (e) { recordExt(x, { ok: false, error: e.userMessage || e.message }, ctx); throw e; }
}
async function extendMany(plans, ctx = {}) {
  const ok = []; const failed = [];
  for (let i = 0; i < plans.length; i++) {
    try { ok.push(await extendOne(plans[i], ctx)); } catch (e) {
      failed.push({ gr_no: plans[i].gr_no, ewbNo: plans[i].ewbNo, error: e.userMessage || e.message });
      if (e.network) { plans.slice(i + 1).forEach((p) => failed.push({ gr_no: p.gr_no, ewbNo: p.ewbNo, error: 'not tried — portal not reachable' })); break; }
    }
  }
  return { ok, failed };
}
// Before 4 PM: queue them; the ERP extends them itself as soon as the window opens
function queueExtensions(plans, userId) {
  const ins = db.prepare('INSERT INTO ewb_extend_queue(gr_id, ewb_no, plan, run_after, user_id) VALUES (?,?,?,?,?)');
  const out = [];
  db.transaction(() => plans.forEach((x) => {
    db.prepare(`UPDATE ewb_extend_queue SET status = 'REPLACED' WHERE gr_id = ? AND ewb_no = ? AND status = 'WAITING'`).run(x.gr_id, x.ewbNo);
    const w = windowOf(x.expiry); const at = new Date(Math.max(w.open.getTime() + 5 * 60000, clock().getTime()));
    ins.run(x.gr_id, x.ewbNo, JSON.stringify(x), at.toISOString(), userId || null); out.push({ gr_no: x.gr_no, at: fmtIst(at) });
  }))();
  return out;
}
const cancelQueued = (id) => db.prepare(`UPDATE ewb_extend_queue SET status = 'CANCELLED', done_at = datetime('now','localtime') WHERE id = ? AND status = 'WAITING'`).run(id).changes;
let running = false;
async function runQueue() {
  if (running || gov.config('EWB').mode === 'OFF') return { ok: [], failed: [] };
  running = true;
  try {
    const due = db.prepare(`SELECT * FROM ewb_extend_queue WHERE status = 'WAITING' AND run_after <= ? ORDER BY id`).all(clock().toISOString());
    const ok = []; const failed = [];
    for (const q of due) {
      const x = JSON.parse(q.plan);
      const g = db.prepare('SELECT ewaybill_no, ewaybill_expiry, status, cancelled FROM grs WHERE id = ?').get(q.gr_id);
      if (!g || g.cancelled || g.status === 'DELIVERED' || g.ewaybill_no !== q.ewb_no || g.ewaybill_expiry !== x.expiry) {
        db.prepare(`UPDATE ewb_extend_queue SET status = 'SKIPPED', result = ?, done_at = datetime('now','localtime') WHERE id = ?`).run('Not needed any more (delivered, changed or already extended)', q.id); continue;
      }
      try { const r = await extendOne(x, { userId: q.user_id }); ok.push(r); db.prepare(`UPDATE ewb_extend_queue SET status = 'DONE', result = ?, done_at = datetime('now','localtime') WHERE id = ?`).run(`Extended till ${r.validUpto}`, q.id); } catch (e) {
        failed.push({ gr_no: x.gr_no, error: e.message });
        db.prepare(`UPDATE ewb_extend_queue SET status = 'FAILED', result = ?, done_at = datetime('now','localtime') WHERE id = ?`).run(String(e.userMessage || e.message).slice(0, 500), q.id);
      }
    }
    return { ok, failed };
  } finally { running = false; }
}
function schedule() { setInterval(() => { runQueue().catch((e) => console.error('E-way bill extension queue:', e.message)); }, 2 * 60000).unref(); }
const queueList = (limit = 100) => db.prepare(`SELECT q.*, g.gr_no, u.name AS user_name FROM ewb_extend_queue q JOIN grs g ON g.id = q.gr_id LEFT JOIN users u ON u.id = q.user_id ORDER BY q.id DESC LIMIT ${Number(limit)}`).all();

module.exports = { EXT_REASON, windowOf, istDate, fmtIst, expiring, extensionPlan, checkExt, extendOne, extendMany, queueExtensions, cancelQueued, runQueue, schedule, queueList, setClock, rememberKm, kmOf,
  REASON, TRANS_MODE, VEHICLE_RE, cleanVehicle, movements, plan, check, updateOne, updateMany, forMovement, details, history, isoOf };
