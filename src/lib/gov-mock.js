// Simulator of the NIC e-invoice and e-way bill APIs, used for practice (mode "Simulator") and by the tests.
// It follows the real message format and encryption (RSA login, AES-256 session key), so the ERP side is
// exercised end to end. Nothing is sent to the government and nothing it returns is legally valid.
const crypto = require('crypto');
const http = require('http');

const pad = (n) => String(n).padStart(2, '0');
function nicDate(d, withTime = true) {
  const ist = new Date(d.getTime() + 330 * 60000);
  const hh = ist.getUTCHours(); const h12 = hh % 12 || 12;
  const date = `${pad(ist.getUTCDate())}/${pad(ist.getUTCMonth() + 1)}/${ist.getUTCFullYear()}`;
  return withTime ? `${date} ${pad(h12)}:${pad(ist.getUTCMinutes())}:${pad(ist.getUTCSeconds())} ${hh < 12 ? 'AM' : 'PM'}` : date;
}
const isoIst = (d) => new Date(d.getTime() + 330 * 60000).toISOString().replace('T', ' ').slice(0, 19);
const fyOf = (ddmmyyyy) => { const [d, m, y] = ddmmyyyy.split('/').map(Number); return m >= 4 ? `${y}-${y + 1}` : `${y - 1}-${y}`; };

class Simulator {
  constructor(opts = {}) {
    this.lenient = !!opts.lenient; // practice mode: an e-way bill it has not seen is taken as valid till tonight
    const kp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    this.publicKey = kp.publicKey; this.privateKey = kp.privateKey;
    this.sessions = new Map(); // token -> { kind, gstin, sek }
    this.irns = new Map(); // irn -> record
    this.ewbs = new Map(); // ewbNo -> record
    this.calls = [];
  }
  decryptAuth(data) {
    const b64 = crypto.privateDecrypt({ key: this.privateKey, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(data, 'base64')).toString('utf8');
    return JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  }
  aes(key, buf, dec) { const c = dec ? crypto.createDecipheriv('aes-256-ecb', key, null) : crypto.createCipheriv('aes-256-ecb', key, null); return Buffer.concat([c.update(buf), c.final()]); }
  enc(sek, obj) { return this.aes(sek, Buffer.from(JSON.stringify(obj))).toString('base64'); }
  dec(sek, s) { return JSON.parse(this.aes(sek, Buffer.from(s, 'base64'), true).toString('utf8')); }
  login(kind, gstin, appKeyB64) {
    const token = crypto.randomBytes(12).toString('hex'); const sek = crypto.randomBytes(32);
    this.sessions.set(token, { kind, gstin, sek });
    return { token, sekEnc: this.aes(Buffer.from(appKeyB64, 'base64'), sek).toString('base64') };
  }
  // ---- e-invoice ----
  einvFail(code, msg, info) { return { status: 200, json: { Status: 0, ErrorDetails: [{ ErrorCode: String(code), ErrorMessage: msg }], InfoDtls: info || null } }; }
  einv(method, path, h, body) {
    if (path.endsWith('/auth')) {
      if (!h.client_id || !h.client_secret) return this.einvFail(1010, 'Invalid Client-ID/Client-Secret');
      const a = this.decryptAuth(body.Data);
      if (!a.UserName || !a.Password || a.Password === 'wrong') return this.einvFail(1004, 'Invalid UserName or Password');
      const { token, sekEnc } = this.login('EINV', h.Gstin, a.AppKey);
      return { status: 200, json: { Status: 1, Data: { ClientId: h.client_id, UserName: a.UserName, AuthToken: token, Sek: sekEnc, TokenExpiry: isoIst(new Date(Date.now() + 3600000)) } } };
    }
    const s = this.sessions.get(h.AuthToken);
    if (!s || s.kind !== 'EINV' || s.gstin !== h.Gstin) return this.einvFail(1005, 'Invalid Token');
    const ok = (data) => ({ status: 200, json: { Status: 1, Data: this.enc(s.sek, data), InfoDtls: null } });
    if (method === 'POST' && /\/Invoice$/.test(path)) {
      const inv = this.dec(s.sek, body.Data);
      if (inv.Version !== '1.1' || !inv.DocDtls || !inv.SellerDtls || !inv.BuyerDtls) return this.einvFail(5002, 'Request payload data cannot be Null');
      if (inv.SellerDtls.Gstin !== h.Gstin) return this.einvFail(2265, "Supplier GSTIN does not match the authenticated GSTIN");
      if (inv.BuyerDtls.Gstin === inv.SellerDtls.Gstin) return this.einvFail(2211, 'Supplier and recipient GSTIN cannot be the same');
      const irn = crypto.createHash('sha256').update(`${h.Gstin}${fyOf(inv.DocDtls.Dt)}${inv.DocDtls.Typ}${inv.DocDtls.No}`).digest('hex');
      const ex = this.irns.get(irn);
      if (ex) return this.einvFail(2150, 'Duplicate IRN', [{ InfCd: 'DUPIRN', Desc: { AckNo: ex.AckNo, AckDt: ex.AckDt, Irn: irn } }]);
      const at = new Date();
      const rec = { AckNo: Number(`1${String(Date.now()).slice(-11)}${String(this.irns.size).padStart(3, '0')}`), AckDt: isoIst(at), Irn: irn,
        SignedInvoice: 'SIMULATED.' + Buffer.from(JSON.stringify({ data: inv })).toString('base64url') + '.SIG',
        SignedQRCode: 'SIMULATED.' + Buffer.from(JSON.stringify({ data: { SellerGstin: inv.SellerDtls.Gstin, BuyerGstin: inv.BuyerDtls.Gstin, DocNo: inv.DocDtls.No, DocTyp: inv.DocDtls.Typ, DocDt: inv.DocDtls.Dt, TotInvVal: inv.ValDtls.TotInvVal, ItemCnt: inv.ItemList.length, MainHsnCode: inv.ItemList[0].HsnCd, Irn: irn, IrnDt: isoIst(at) } })).toString('base64url') + '.SIG',
        Status: 'ACT', EwbNo: null, EwbDt: null, EwbValidTill: null, Remarks: null, _at: at, _doc: inv.DocDtls };
      this.irns.set(irn, rec);
      const { _at, _doc, ...out } = rec; return ok(out);
    }
    if (method === 'POST' && /\/Invoice\/Cancel$/.test(path)) {
      const c = this.dec(s.sek, body.Data); const rec = this.irns.get(c.Irn);
      if (!rec) return this.einvFail(2154, 'Invalid IRN');
      if (rec.Status === 'CNL') return this.einvFail(9999, 'Invoice is cancelled');
      if (Date.now() - rec._at.getTime() > 24 * 3600000) return this.einvFail(2270, 'The allowed cancellation time limit is crossed, you cannot cancel the IRN');
      if (!['1', '2', '3', '4'].includes(String(c.CnlRsn))) return this.einvFail(2280, 'Invalid cancellation reason');
      rec.Status = 'CNL'; return ok({ Irn: c.Irn, CancelDate: isoIst(new Date()) });
    }
    let m = path.match(/\/Invoice\/irn\/([a-f0-9]{64})$/i);
    if (method === 'GET' && m) { const rec = this.irns.get(m[1]); if (!rec) return this.einvFail(2148, 'Requested IRN data is not available'); const { _at, _doc, ...out } = rec; return ok(out); }
    m = path.match(/\/Invoice\/irnbydocdetails\?doctype=(\w+)&docnum=([^&]+)&docdate=([0-9/]+)/);
    if (method === 'GET' && m) {
      const rec = [...this.irns.values()].find((r) => r._doc.Typ === m[1] && r._doc.No === decodeURIComponent(m[2]) && r._doc.Dt === m[3]);
      if (!rec) return this.einvFail(2148, 'Requested IRN data is not available'); const { _at, _doc, ...out } = rec; return ok(out);
    }
    return { status: 404, json: { Status: 0, ErrorDetails: [{ ErrorCode: '404', ErrorMessage: 'No such API' }] } };
  }
  // ---- e-way bill ----
  ewbFail(codes, message) { return { status: 200, json: { status: '0', error: Buffer.from(JSON.stringify({ errorCodes: codes, message })).toString('base64') } }; }
  ewbRecord(no) {
    if (!this.ewbs.has(no)) this.ewbs.set(no, { ewbNo: Number(no), ewayBillDate: nicDate(new Date()), status: no.endsWith('000') ? 'CNL' : 'ACT', validUpto: null, VehiclListDetails: [] });
    return this.ewbs.get(no);
  }
  ewb(method, path, h, body) {
    if (path.endsWith('/auth')) {
      if (!h['client-id'] || !h['client-secret']) return this.ewbFail('108', 'Invalid client-id / client-secret');
      const a = this.decryptAuth(body.Data);
      if (a.action !== 'ACCESSTOKEN' || !a.username || a.password === 'wrong') return this.ewbFail('108', 'Invalid user name or password');
      const { token, sekEnc } = this.login('EWB', h.gstin, a.app_key);
      return { status: 200, json: { status: '1', authtoken: token, sek: sekEnc } };
    }
    const s = this.sessions.get(h.authtoken);
    if (!s || s.kind !== 'EWB' || s.gstin !== h.gstin) return this.ewbFail('238', 'Invalid auth token');
    const ok = (data) => ({ status: 200, json: { status: '1', data: this.enc(s.sek, data) } });
    const g = path.match(/\/GetEwayBill\?ewbNo=(\d{12})$/);
    if (method === 'GET' && g) return ok(this.ewbRecord(g[1]));
    if (method === 'POST' && body.action === 'VEHEWB') {
      const d = this.dec(s.sek, body.data); const no = String(d.ewbNo || '');
      if (!/^\d{12}$/.test(no)) return this.ewbFail('325', 'Invalid e-way bill number');
      const rec = this.ewbRecord(no);
      if (rec.status !== 'ACT') return this.ewbFail('312', 'This e-way bill is cancelled or not assigned to you');
      if (String(d.transMode) === '1' && !/^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{4}$|^TM[A-Z0-9]{6}$/.test(String(d.vehicleNo || ''))) return this.ewbFail('302', 'Invalid vehicle number format');
      if (!d.fromPlace || !d.fromState || !d.reasonCode || !d.reasonRem) return this.ewbFail('301', 'Mandatory fields missing');
      const now = new Date(); const till = new Date(now.getTime() + 2 * 86400000);
      rec.validUpto = nicDate(till).replace(/\d\d:\d\d:\d\d [AP]M$/, '11:59:00 PM');
      rec.VehiclListDetails.push({ vehicleNo: d.vehicleNo, fromPlace: d.fromPlace, fromState: d.fromState, transDocNo: d.transDocNo, transDocDate: d.transDocDate, enteredDate: nicDate(now) });
      return ok({ vehUpdDate: nicDate(now), validUpto: rec.validUpto });
    }
    if (method === 'POST' && body.action === 'EXTENDVALIDITY') {
      const d = this.dec(s.sek, body.data); const no = String(d.ewbNo || ''); const rec = this.ewbRecord(no);
      if (rec.status === 'CNL') return this.ewbFail('379', 'Eway Bill can not be extended.. Already Cancelled');
      if (!rec.validUpto && this.lenient) rec.validUpto = `${nicDate(this.now ? this.now() : new Date(), false)} 11:59:00 PM`;
      if (!rec.validUpto) return this.ewbFail('381', 'There is No PART-B/Vehicle Entry.. So Please Update Vehicle Information..');
      const [dd, mm, yy] = rec.validUpto.slice(0, 10).split('/'); const end = new Date(`${yy}-${mm}-${dd}T23:59:59+05:30`); const now = this.now ? this.now() : new Date();
      if (Math.abs(now - end) > 8 * 3600000) return this.ewbFail('382', 'You Cannot Extend as EWB can be Extended only 8 hour before or after w.r.t Validity of EWB..!!');
      if (!d.extnRsnCode || !d.extnRemarks) return this.ewbFail('386', 'Reason Code, Remarks is mandatory.');
      if (!(d.remainingDistance > 0) || !/^[1-9]\d{5}$/.test(String(d.fromPincode))) return this.ewbFail('301', 'Remaining distance / PIN code missing');
      if (String(d.transMode) === '5' ? (d.consignmentStatus !== 'T' || !['R', 'W', 'O'].includes(d.transitType)) : (d.consignmentStatus !== 'M' || d.transitType)) return this.ewbFail('705', 'Invalid transit type');
      const days = Math.ceil(d.remainingDistance / 200); const till = new Date(end.getTime() + days * 86400000);
      rec.validUpto = nicDate(till).replace(/\d\d:\d\d:\d\d [AP]M$/, '11:59:00 PM');
      return ok({ ewayBillNo: no, updatedDate: nicDate(now), validUpto: rec.validUpto });
    }
    return { status: 404, json: { status: '0', error: Buffer.from(JSON.stringify({ errorCodes: '404', message: 'No such API' })).toString('base64') } };
  }
  handle(kind, method, path, headers, body) {
    this.calls.push({ kind, method, path });
    const h = {}; Object.entries(headers || {}).forEach(([k, v]) => { h[k] = v; h[k.toLowerCase()] = v; });
    if (kind === 'EINV') { h.Gstin = h.Gstin || h.gstin; h.AuthToken = h.AuthToken || h.authtoken; h.client_id = h.client_id; }
    return kind === 'EINV' ? this.einv(method, path, h, body) : this.ewb(method, path, h, body);
  }
  // Run as an HTTP server (tests use this as a stand-in sandbox): paths starting /eivital or /eicore are e-invoice, the rest e-way bill
  listen(port = 0) {
    const srv = http.createServer((req, res) => {
      let raw = ''; req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        let body = null; try { body = raw ? JSON.parse(raw) : null; } catch (e) { body = null; }
        const kind = /^\/(eivital|eicore)/.test(req.url) ? 'EINV' : 'EWB';
        const headers = {}; Object.entries(req.headers).forEach(([k, v]) => { headers[k] = v; });
        if (kind === 'EINV') { headers.Gstin = req.headers.gstin; headers.AuthToken = req.headers.authtoken; }
        const out = this.handle(kind, req.method, req.url, headers, body);
        res.writeHead(out.status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(out.json));
      });
    });
    return new Promise((resolve) => srv.listen(port, '127.0.0.1', () => resolve(srv)));
  }
}
let shared = null;
function useSimulator() { if (!shared) { shared = new Simulator({ lenient: true }); require('./gov-api').setSimulator(shared); } return shared; }
module.exports = { Simulator, useSimulator, nicDate };
