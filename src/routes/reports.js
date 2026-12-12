// Reports with on-screen view and CSV (Excel) export
const router = require('express').Router();
const db = require('../db');
const h = require('../lib/helpers');
const { requirePerm, userError } = require('../lib/auth');

router.use(requirePerm('reports', 'billing', 'ops'));

const monthStart = () => h.today().slice(0, 8) + '01';
// Each report: filters it uses, and a run(f, req) returning { columns, rows, totals? }
// Column: { key, label, type: 'money'|'num'|'date'|'link', href?: (row) => url }
const REPORTS = {
  'gr-register': {
    title: 'GR register (booking register)', group: 'Operations', filters: ['dates', 'branch', 'customer', 'payment'],
    run(f) {
      const w = ['g.gr_date BETWEEN ? AND ?']; const p = [f.from, f.to];
      if (f.branch) { w.push('g.origin_branch_id = ?'); p.push(f.branch); }
      if (f.customer) { w.push('g.customer_id = ?'); p.push(f.customer); }
      if (f.payment) { w.push('g.payment_type = ?'); p.push(f.payment); }
      if (!f.include_cancelled) w.push('g.cancelled = 0');
      const rows = db.prepare(`SELECT g.id, g.gr_no, g.gr_date, ob.name origin, db2.name dest, c.name customer, g.payment_type, g.consignor_name, g.consignee_name,
        g.invoice_no, g.invoice_value, g.ewaybill_no, g.packages, g.actual_weight, g.charged_weight, g.freight, g.sub_total, g.gst_amount, g.total, g.status, bl.bill_no
        FROM grs g JOIN branches ob ON ob.id = g.origin_branch_id JOIN branches db2 ON db2.id = g.dest_branch_id LEFT JOIN customers c ON c.id = g.customer_id
        LEFT JOIN bills bl ON bl.id = g.bill_id WHERE ${w.join(' AND ')} ORDER BY g.gr_date, g.gr_no`).all(...p);
      return { rows, columns: [
        { key: 'gr_no', label: 'GR no.', type: 'link', href: (r) => '/gr/' + r.id }, { key: 'gr_date', label: 'Date', type: 'date' },
        { key: 'origin', label: 'From' }, { key: 'dest', label: 'To' }, { key: 'customer', label: 'Billing party' }, { key: 'payment_type', label: 'Pay' },
        { key: 'consignor_name', label: 'Consignor' }, { key: 'consignee_name', label: 'Consignee' }, { key: 'invoice_no', label: 'Invoice' },
        { key: 'invoice_value', label: 'Inv. value', type: 'money' }, { key: 'ewaybill_no', label: 'E-way bill' }, { key: 'packages', label: 'Pkgs', type: 'num', total: true },
        { key: 'actual_weight', label: 'Actual wt', type: 'num', total: true }, { key: 'charged_weight', label: 'Charged wt', type: 'num', total: true },
        { key: 'freight', label: 'Freight', type: 'money', total: true }, { key: 'sub_total', label: 'Taxable', type: 'money', total: true },
        { key: 'gst_amount', label: 'GST', type: 'money', total: true }, { key: 'total', label: 'Total', type: 'money', total: true },
        { key: 'status', label: 'Status' }, { key: 'bill_no', label: 'Bill no.' }] };
    },
  },
  'stock': {
    title: 'Booked but not despatched (branch stock)', group: 'Operations', filters: ['branch'],
    run(f) {
      const w = [`g.status IN ('BOOKED','AT_BRANCH')`, 'g.cancelled = 0']; const p = [];
      if (f.branch) { w.push('g.current_branch_id = ?'); p.push(f.branch); }
      const rows = db.prepare(`SELECT g.id, g.gr_no, g.gr_date, cb.name at_branch, db2.name dest, g.consignee_name, g.packages, g.charged_weight, g.ewaybill_expiry,
        CAST(julianday(date('now','localtime')) - julianday(g.gr_date) AS INTEGER) age FROM grs g JOIN branches cb ON cb.id = g.current_branch_id
        JOIN branches db2 ON db2.id = g.dest_branch_id WHERE ${w.join(' AND ')} ORDER BY g.gr_date`).all(...p);
      return { rows, columns: [{ key: 'gr_no', label: 'GR no.', type: 'link', href: (r) => '/gr/' + r.id }, { key: 'gr_date', label: 'Date', type: 'date' },
        { key: 'at_branch', label: 'Lying at' }, { key: 'dest', label: 'Destination' }, { key: 'consignee_name', label: 'Consignee' },
        { key: 'packages', label: 'Pkgs', type: 'num', total: true }, { key: 'charged_weight', label: 'Wt', type: 'num', total: true },
        { key: 'ewaybill_expiry', label: 'E-way bill till', type: 'date' }, { key: 'age', label: 'Days lying', type: 'num' }] };
    },
  },
  'undelivered': {
    title: 'Received but not delivered', group: 'Operations', filters: ['branch'],
    run(f) {
      const w = [`g.status IN ('ARRIVED','OUT_FOR_DELIVERY')`, 'g.cancelled = 0']; const p = [];
      if (f.branch) { w.push('g.current_branch_id = ?'); p.push(f.branch); }
      const rows = db.prepare(`SELECT g.id, g.gr_no, g.gr_date, ob.name origin, cb.name at_branch, g.consignee_name, g.consignee_phone, g.packages, g.payment_type, g.total, g.status,
        (SELECT MAX(at) FROM gr_events e WHERE e.gr_id = g.id AND e.event = 'ARRIVED') arrived_at
        FROM grs g JOIN branches ob ON ob.id = g.origin_branch_id JOIN branches cb ON cb.id = g.current_branch_id WHERE ${w.join(' AND ')} ORDER BY g.gr_date`).all(...p);
      return { rows, columns: [{ key: 'gr_no', label: 'GR no.', type: 'link', href: (r) => '/gr/' + r.id }, { key: 'gr_date', label: 'GR date', type: 'date' },
        { key: 'origin', label: 'From' }, { key: 'at_branch', label: 'At' }, { key: 'arrived_at', label: 'Arrived' }, { key: 'consignee_name', label: 'Consignee' },
        { key: 'consignee_phone', label: 'Phone' }, { key: 'packages', label: 'Pkgs', type: 'num', total: true }, { key: 'payment_type', label: 'Pay' }, { key: 'status', label: 'Status' }] };
    },
  },
  'below-tariff': {
    title: 'GRs booked below tariff', group: 'Sales', filters: ['dates', 'branch', 'customer'],
    run(f) {
      const w = ['g.gr_date BETWEEN ? AND ?', 'g.cancelled = 0', 'g.tariff_freight IS NOT NULL', 'g.freight < g.tariff_freight - 0.5']; const p = [f.from, f.to];
      if (f.branch) { w.push('g.origin_branch_id = ?'); p.push(f.branch); }
      if (f.customer) { w.push('g.customer_id = ?'); p.push(f.customer); }
      const rows = db.prepare(`SELECT g.id, g.gr_no, g.gr_date, ob.name origin, db2.name dest, c.name customer, k.contract_no, g.charged_weight, g.tariff_freight, g.freight,
        g.tariff_freight - g.freight AS short, u.name booked_by FROM grs g JOIN branches ob ON ob.id = g.origin_branch_id JOIN branches db2 ON db2.id = g.dest_branch_id
        LEFT JOIN customers c ON c.id = g.customer_id LEFT JOIN contracts k ON k.id = g.contract_id LEFT JOIN users u ON u.id = g.created_by WHERE ${w.join(' AND ')} ORDER BY g.gr_date`).all(...p);
      return { rows, columns: [{ key: 'gr_no', label: 'GR no.', type: 'link', href: (r) => '/gr/' + r.id }, { key: 'gr_date', label: 'Date', type: 'date' }, { key: 'origin', label: 'From' }, { key: 'dest', label: 'To' },
        { key: 'customer', label: 'Customer' }, { key: 'contract_no', label: 'Contract' }, { key: 'charged_weight', label: 'Wt', type: 'num' }, { key: 'tariff_freight', label: 'As per tariff', type: 'money', total: true },
        { key: 'freight', label: 'Charged', type: 'money', total: true }, { key: 'short', label: 'Short by', type: 'money', total: true }, { key: 'booked_by', label: 'Booked by' }] };
    },
  },
  'despatch-register': {
    title: 'Despatch register (manifests)', group: 'Operations', filters: ['dates', 'branch'],
    run(f) {
      const w = ['m.manifest_date BETWEEN ? AND ?', 'm.cancelled = 0']; const p = [f.from, f.to];
      if (f.branch) { w.push('m.from_branch_id = ?'); p.push(f.branch); }
      const rows = db.prepare(`SELECT m.id, m.manifest_no, m.manifest_date, fb.name from_b, tb.name to_b, v.number vehicle, m.status, m.dispatched_at, m.arrived_at,
        COUNT(mi.gr_id) grs, COALESCE(SUM(g.packages),0) pkgs, COALESCE(SUM(g.charged_weight),0) wt, COALESCE(SUM(g.sub_total),0) freight
        FROM manifests m JOIN branches fb ON fb.id = m.from_branch_id JOIN branches tb ON tb.id = m.to_branch_id LEFT JOIN vehicles v ON v.id = m.vehicle_id
        LEFT JOIN manifest_items mi ON mi.manifest_id = m.id LEFT JOIN grs g ON g.id = mi.gr_id WHERE ${w.join(' AND ')} GROUP BY m.id ORDER BY m.manifest_date, m.id`).all(...p);
      return { rows, columns: [{ key: 'manifest_no', label: 'Manifest', type: 'link', href: (r) => '/manifest/' + r.id }, { key: 'manifest_date', label: 'Date', type: 'date' },
        { key: 'from_b', label: 'From' }, { key: 'to_b', label: 'To' }, { key: 'vehicle', label: 'Vehicle' }, { key: 'grs', label: 'GRs', type: 'num', total: true },
        { key: 'pkgs', label: 'Pkgs', type: 'num', total: true }, { key: 'wt', label: 'Wt', type: 'num', total: true }, { key: 'freight', label: 'Freight', type: 'money', total: true },
        { key: 'dispatched_at', label: 'Despatched' }, { key: 'arrived_at', label: 'Arrived' }, { key: 'status', label: 'Status' }] };
    },
  },
  'pending-pod': {
    title: 'Pending POD', group: 'Operations', filters: ['branch', 'customer'],
    run(f) {
      const w = [`g.status = 'DELIVERED'`, `g.pod_status = 'PENDING'`]; const p = [];
      if (f.branch) { w.push('g.dest_branch_id = ?'); p.push(f.branch); }
      if (f.customer) { w.push('g.customer_id = ?'); p.push(f.customer); }
      const rows = db.prepare(`SELECT g.id, g.gr_no, g.gr_date, db2.name dest, c.name customer, g.consignee_name, g.delivered_at, g.delivered_to,
        CAST(julianday('now','localtime') - julianday(g.delivered_at) AS INTEGER) days FROM grs g JOIN branches db2 ON db2.id = g.dest_branch_id
        LEFT JOIN customers c ON c.id = g.customer_id WHERE ${w.join(' AND ')} ORDER BY g.delivered_at`).all(...p);
      return { rows, columns: [{ key: 'gr_no', label: 'GR no.', type: 'link', href: (r) => '/gr/' + r.id }, { key: 'gr_date', label: 'GR date', type: 'date' },
        { key: 'dest', label: 'Delivery branch' }, { key: 'customer', label: 'Billing party' }, { key: 'consignee_name', label: 'Consignee' },
        { key: 'delivered_at', label: 'Delivered' }, { key: 'delivered_to', label: 'Received by' }, { key: 'days', label: 'Days pending', type: 'num' }] };
    },
  },
  'branch-sales': {
    title: 'Branch-wise booking summary', group: 'Sales', filters: ['dates'],
    run(f) {
      const rows = db.prepare(`SELECT b.name branch, COUNT(g.id) grs, COALESCE(SUM(g.packages),0) pkgs, COALESCE(SUM(g.charged_weight),0) wt,
        COALESCE(SUM(CASE WHEN g.payment_type='TBB' THEN g.sub_total END),0) tbb, COALESCE(SUM(CASE WHEN g.payment_type='PAID' THEN g.sub_total END),0) paid,
        COALESCE(SUM(CASE WHEN g.payment_type='TOPAY' THEN g.sub_total END),0) topay, COALESCE(SUM(g.sub_total),0) total
        FROM branches b JOIN grs g ON g.origin_branch_id = b.id AND g.cancelled = 0 AND g.gr_date BETWEEN ? AND ? GROUP BY b.id ORDER BY total DESC`).all(f.from, f.to);
      return { rows, columns: [{ key: 'branch', label: 'Branch' }, { key: 'grs', label: 'GRs', type: 'num', total: true }, { key: 'pkgs', label: 'Pkgs', type: 'num', total: true },
        { key: 'wt', label: 'Weight', type: 'num', total: true }, { key: 'tbb', label: 'TBB', type: 'money', total: true }, { key: 'paid', label: 'Paid', type: 'money', total: true },
        { key: 'topay', label: 'To pay', type: 'money', total: true }, { key: 'total', label: 'Total freight', type: 'money', total: true }] };
    },
  },
  'customer-sales': {
    title: 'Customer-wise sales', group: 'Sales', filters: ['dates'],
    run(f) {
      const rows = db.prepare(`SELECT c.code, c.name, COUNT(g.id) grs, COALESCE(SUM(g.charged_weight),0) wt, COALESCE(SUM(g.sub_total),0) taxable,
        COALESCE(SUM(g.gst_amount),0) gst, COALESCE(SUM(g.total),0) total FROM customers c JOIN grs g ON g.customer_id = c.id AND g.cancelled = 0 AND g.gr_date BETWEEN ? AND ?
        GROUP BY c.id ORDER BY taxable DESC`).all(f.from, f.to);
      return { rows, columns: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Customer' }, { key: 'grs', label: 'GRs', type: 'num', total: true },
        { key: 'wt', label: 'Weight', type: 'num', total: true }, { key: 'taxable', label: 'Taxable', type: 'money', total: true }, { key: 'gst', label: 'GST', type: 'money', total: true },
        { key: 'total', label: 'Total', type: 'money', total: true }] };
    },
  },
  'unbilled': {
    title: 'Unbilled TBB GRs', group: 'Accounts', filters: ['customer'],
    run(f) {
      const w = [`g.payment_type = 'TBB'`, 'g.bill_id IS NULL', 'g.acc_hold = 0', 'g.cancelled = 0']; const p = [];
      if (f.customer) { w.push('g.customer_id = ?'); p.push(f.customer); }
      const rows = db.prepare(`SELECT g.id, g.gr_no, g.gr_date, c.name customer, g.status, g.pod_status, g.sub_total, g.total,
        CAST(julianday('now','localtime') - julianday(g.gr_date) AS INTEGER) age FROM grs g JOIN customers c ON c.id = g.customer_id
        WHERE ${w.join(' AND ')} ORDER BY c.name, g.gr_date`).all(...p);
      return { rows, columns: [{ key: 'gr_no', label: 'GR no.', type: 'link', href: (r) => '/gr/' + r.id }, { key: 'gr_date', label: 'Date', type: 'date' },
        { key: 'customer', label: 'Customer' }, { key: 'status', label: 'Status' }, { key: 'pod_status', label: 'POD' }, { key: 'age', label: 'Days', type: 'num' },
        { key: 'sub_total', label: 'Taxable', type: 'money', total: true }, { key: 'total', label: 'Total', type: 'money', total: true }] };
    },
  },
  'outstanding': {
    title: 'Customer outstanding (ageing)', group: 'Accounts', filters: ['customer', 'asof'],
    run(f) {
      const w = ['b.cancelled = 0', 'b.total - b.received > 0.005', 'b.bill_date <= ?']; const p = [f.asof];
      if (f.customer) { w.push('b.customer_id = ?'); p.push(f.customer); }
      const bills = db.prepare(`SELECT b.*, c.name customer, c.code FROM bills b JOIN customers c ON c.id = b.customer_id WHERE ${w.join(' AND ')}`).all(...p);
      const by = new Map();
      for (const b of bills) {
        const r = by.get(b.customer_id) || { id: b.customer_id, code: b.code, customer: b.customer, bills: 0, not_due: 0, d0_30: 0, d31_60: 0, d61_90: 0, d90: 0, total: 0 };
        const bal = h.r2(b.total - b.received);
        const od = h.daysBetween(b.due_date, f.asof);
        if (od <= 0) r.not_due += bal; else if (od <= 30) r.d0_30 += bal; else if (od <= 60) r.d31_60 += bal; else if (od <= 90) r.d61_90 += bal; else r.d90 += bal;
        r.total += bal; r.bills++;
        by.set(b.customer_id, r);
      }
      const onAcc = db.prepare('SELECT customer_id, SUM(unallocated) u FROM money_receipts WHERE cancelled = 0 GROUP BY customer_id').all();
      const rows = [...by.values()].map((r) => ({ ...r, on_account: (onAcc.find((x) => x.customer_id === r.id) || {}).u || 0 }))
        .map((r) => ({ ...r, net: r.total - r.on_account })).sort((a, b) => b.total - a.total);
      return { rows, columns: [{ key: 'code', label: 'Code' }, { key: 'customer', label: 'Customer', type: 'link', href: (r) => '/billing?customer_id=' + r.id },
        { key: 'bills', label: 'Bills', type: 'num', total: true }, { key: 'not_due', label: 'Not due', type: 'money', total: true },
        { key: 'd0_30', label: '1–30 days overdue', type: 'money', total: true }, { key: 'd31_60', label: '31–60', type: 'money', total: true },
        { key: 'd61_90', label: '61–90', type: 'money', total: true }, { key: 'd90', label: '90+', type: 'money', total: true },
        { key: 'total', label: 'Outstanding', type: 'money', total: true }, { key: 'on_account', label: 'Unadjusted receipts', type: 'money', total: true },
        { key: 'net', label: 'Net', type: 'money', total: true }] };
    },
  },
  'bill-register': {
    title: 'Bill register', group: 'Accounts', filters: ['dates', 'customer'],
    run(f) {
      const w = ['b.bill_date BETWEEN ? AND ?']; const p = [f.from, f.to];
      if (f.customer) { w.push('b.customer_id = ?'); p.push(f.customer); }
      const rows = db.prepare(`SELECT b.id, b.bill_no, b.bill_date, c.name customer, c.gstin, b.sub_total, b.gst_amount, b.total, b.received, b.total - b.received balance,
        b.due_date, b.submitted_on, CASE WHEN b.cancelled THEN 'CANCELLED' ELSE b.status END status FROM bills b JOIN customers c ON c.id = b.customer_id
        WHERE ${w.join(' AND ')} ORDER BY b.bill_date, b.id`).all(...p);
      return { rows, columns: [{ key: 'bill_no', label: 'Bill no.', type: 'link', href: (r) => '/billing/' + r.id }, { key: 'bill_date', label: 'Date', type: 'date' },
        { key: 'customer', label: 'Customer' }, { key: 'gstin', label: 'GSTIN' }, { key: 'sub_total', label: 'Taxable', type: 'money', total: true },
        { key: 'gst_amount', label: 'GST', type: 'money', total: true }, { key: 'total', label: 'Total', type: 'money', total: true },
        { key: 'received', label: 'Received', type: 'money', total: true }, { key: 'balance', label: 'Balance', type: 'money', total: true },
        { key: 'due_date', label: 'Due', type: 'date' }, { key: 'submitted_on', label: 'Submitted', type: 'date' }, { key: 'status', label: 'Status' }] };
    },
  },
  'mr-register': {
    title: 'Money receipt register', group: 'Accounts', filters: ['dates', 'customer'],
    run(f) {
      const w = ['m.mr_date BETWEEN ? AND ?', 'm.cancelled = 0']; const p = [f.from, f.to];
      if (f.customer) { w.push('m.customer_id = ?'); p.push(f.customer); }
      const rows = db.prepare(`SELECT m.id, m.mr_no, m.mr_date, c.name customer, m.mode, m.ref_no, m.amount, m.tds_amount, m.deduction, m.unallocated
        FROM money_receipts m JOIN customers c ON c.id = m.customer_id WHERE ${w.join(' AND ')} ORDER BY m.mr_date, m.id`).all(...p);
      return { rows, columns: [{ key: 'mr_no', label: 'MR no.', type: 'link', href: (r) => '/receipts/' + r.id }, { key: 'mr_date', label: 'Date', type: 'date' },
        { key: 'customer', label: 'Customer' }, { key: 'mode', label: 'Mode' }, { key: 'ref_no', label: 'Ref' }, { key: 'amount', label: 'Amount', type: 'money', total: true },
        { key: 'tds_amount', label: 'TDS', type: 'money', total: true }, { key: 'deduction', label: 'Deduction', type: 'money', total: true },
        { key: 'unallocated', label: 'On account', type: 'money', total: true }] };
    },
  },
  'lhc-register': {
    title: 'Lorry hire register', group: 'Lorry hire', filters: ['dates', 'vendor'],
    run(f) {
      const w = ['l.lhc_date BETWEEN ? AND ?', 'l.cancelled = 0']; const p = [f.from, f.to];
      if (f.vendor) { w.push('l.vendor_id = ?'); p.push(f.vendor); }
      const rows = db.prepare(`SELECT l.id, l.lhc_no, l.lhc_date, vd.name vendor, vd.pan, v.number vehicle, fb.name from_b, tb.name to_b, l.hire_amount,
        l.loading_charges + l.other_charges + l.detention extras, l.deductions, l.tds_amount, l.net_payable, l.advance_paid, l.balance_paid,
        l.net_payable - l.advance_paid - l.balance_paid outstanding, l.status FROM lhcs l JOIN vendors vd ON vd.id = l.vendor_id
        LEFT JOIN vehicles v ON v.id = l.vehicle_id LEFT JOIN branches fb ON fb.id = l.from_branch_id LEFT JOIN branches tb ON tb.id = l.to_branch_id
        WHERE ${w.join(' AND ')} ORDER BY l.lhc_date, l.id`).all(...p);
      return { rows, columns: [{ key: 'lhc_no', label: 'LHC no.', type: 'link', href: (r) => '/lhc/' + r.id }, { key: 'lhc_date', label: 'Date', type: 'date' },
        { key: 'vendor', label: 'Vendor' }, { key: 'pan', label: 'PAN' }, { key: 'vehicle', label: 'Vehicle' }, { key: 'from_b', label: 'From' }, { key: 'to_b', label: 'To' },
        { key: 'hire_amount', label: 'Hire', type: 'money', total: true }, { key: 'extras', label: 'Extras', type: 'money', total: true },
        { key: 'deductions', label: 'Deductions', type: 'money', total: true }, { key: 'tds_amount', label: 'TDS', type: 'money', total: true },
        { key: 'net_payable', label: 'Net', type: 'money', total: true }, { key: 'advance_paid', label: 'Advance paid', type: 'money', total: true },
        { key: 'balance_paid', label: 'Balance paid', type: 'money', total: true }, { key: 'outstanding', label: 'Outstanding', type: 'money', total: true },
        { key: 'status', label: 'Status' }] };
    },
  },
  'tds-payable': {
    title: 'TDS deducted on lorry hire (194C)', group: 'Lorry hire', filters: ['dates'],
    run(f) {
      const rows = db.prepare(`SELECT vd.name vendor, vd.pan, COUNT(l.id) challans, SUM(l.hire_amount) hire, SUM(l.tds_amount) tds FROM lhcs l
        JOIN vendors vd ON vd.id = l.vendor_id WHERE l.cancelled = 0 AND l.acc_hold = 0 AND l.lhc_date BETWEEN ? AND ? GROUP BY vd.id ORDER BY tds DESC`).all(f.from, f.to);
      return { rows, columns: [{ key: 'vendor', label: 'Vendor' }, { key: 'pan', label: 'PAN' }, { key: 'challans', label: 'Challans', type: 'num', total: true },
        { key: 'hire', label: 'Hire amount', type: 'money', total: true }, { key: 'tds', label: 'TDS deducted', type: 'money', total: true }] };
    },
  },
  'trip-profit': {
    title: 'Trip profitability (manifest freight vs lorry hire)', group: 'Management', filters: ['dates', 'branch'],
    run(f) {
      const w = ['m.manifest_date BETWEEN ? AND ?', 'm.cancelled = 0']; const p = [f.from, f.to];
      if (f.branch) { w.push('m.from_branch_id = ?'); p.push(f.branch); }
      const rows = db.prepare(`SELECT m.id, m.manifest_no, m.manifest_date, fb.name from_b, tb.name to_b, v.number vehicle,
        (SELECT COALESCE(SUM(g.sub_total),0) FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = m.id AND (mi.received = 1 OR m.status != 'ARRIVED')) revenue,
        (SELECT COALESCE(SUM(g.charged_weight),0) FROM manifest_items mi JOIN grs g ON g.id = mi.gr_id WHERE mi.manifest_id = m.id AND (mi.received = 1 OR m.status != 'ARRIVED')) wt,
        COALESCE((SELECT l.hire_amount + l.loading_charges + l.other_charges + l.detention - l.deductions FROM lhcs l WHERE l.manifest_id = m.id AND l.cancelled = 0), 0) cost
        FROM manifests m JOIN branches fb ON fb.id = m.from_branch_id JOIN branches tb ON tb.id = m.to_branch_id LEFT JOIN vehicles v ON v.id = m.vehicle_id
        WHERE ${w.join(' AND ')} ORDER BY m.manifest_date`).all(...p)
        .map((r) => ({ ...r, profit: r.revenue - r.cost, margin: r.revenue ? Math.round((r.revenue - r.cost) / r.revenue * 1000) / 10 : null }));
      return { rows, columns: [{ key: 'manifest_no', label: 'Manifest', type: 'link', href: (r) => '/manifest/' + r.id }, { key: 'manifest_date', label: 'Date', type: 'date' },
        { key: 'from_b', label: 'From' }, { key: 'to_b', label: 'To' }, { key: 'vehicle', label: 'Vehicle' }, { key: 'wt', label: 'Wt', type: 'num', total: true },
        { key: 'revenue', label: 'Freight', type: 'money', total: true }, { key: 'cost', label: 'Lorry hire', type: 'money', total: true },
        { key: 'profit', label: 'Contribution', type: 'money', total: true }, { key: 'margin', label: 'Margin %', type: 'num' }] };
    },
  },
};

router.get('/', (req, res) => {
  const groups = {};
  for (const [k, r] of Object.entries(REPORTS)) (groups[r.group] = groups[r.group] || []).push({ key: k, title: r.title });
  res.render('reports/index', { title: 'Reports', groups });
});

router.get('/:key', (req, res) => {
  const rep = REPORTS[req.params.key];
  if (!rep) throw userError('Report not found', 404);
  const q = req.query;
  const date = (v, d) => (/^\d{4}-\d{2}-\d{2}$/.test(v || '') ? v : d);
  const f = {
    from: date(q.from, monthStart()), to: date(q.to, h.today()), asof: date(q.asof, h.today()),
    branch: Number(q.branch) || (h.allBranches(req.session.user) ? null : req.session.branchId),
    customer: Number(q.customer) || null, vendor: Number(q.vendor) || null, payment: ['TBB', 'PAID', 'TOPAY'].includes(q.payment) ? q.payment : null,
    include_cancelled: q.include_cancelled === '1',
  };
  if (!h.allBranches(req.session.user) && rep.filters.includes('branch')) f.branch = req.session.branchId;
  const out = rep.run(f, req);
  const totals = {};
  out.columns.filter((c) => c.total).forEach((c) => { totals[c.key] = out.rows.reduce((a, r) => a + (Number(r[c.key]) || 0), 0); });
  if (q.format === 'csv') {
    const rows = out.rows.map((r) => { const o = { ...r }; out.columns.forEach((c) => { if (c.type === 'date') o[c.key] = h.fmtDate(r[c.key]); }); return o; });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${req.params.key}-${h.today()}.csv"`);
    return res.send(h.toCSV(out.columns, rows));
  }
  res.render('reports/report', {
    title: rep.title, rep, key: req.params.key, f, out, totals, query: new URLSearchParams(q).toString(),
    customers: db.prepare('SELECT id, name FROM customers ORDER BY name').all(),
    vendors: db.prepare('SELECT id, name FROM vendors ORDER BY name').all(),
    allBranchList: db.prepare('SELECT id, name FROM branches ORDER BY name').all(),
  });
});

module.exports = router;
