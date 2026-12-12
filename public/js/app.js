// Front-end behaviour (no inline scripts: the CSP blocks them)
(function () {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => Array.from(el.querySelectorAll(s));
  const n = (v) => { const x = parseFloat(v); return isFinite(x) ? x : 0; };
  const fmt = (v) => n(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  // Sidebar toggle (mobile)
  const t = $('#menuToggle');
  if (t) t.addEventListener('click', () => $('#sidebar').classList.toggle('open'));

  // Selects that submit their form on change
  $$('select.auto-submit').forEach((s) => s.addEventListener('change', () => s.form.submit()));

  // Confirmation prompts
  $$('form[data-confirm]').forEach((f) => f.addEventListener('submit', (e) => {
    if (!window.confirm(f.dataset.confirm)) e.preventDefault();
  }));

  $$('[data-back]').forEach((b) => b.addEventListener('click', () => history.back()));

  // Print buttons
  $$('[data-print]').forEach((b) => b.addEventListener('click', () => window.print()));

  // Check-all checkboxes + running totals of selected rows
  $$('[data-check-all]').forEach((all) => {
    const group = all.dataset.checkAll;
    const boxes = () => $$(`input[type=checkbox][data-group="${group}"]`);
    const update = () => {
      const sel = boxes().filter((b) => b.checked);
      $$(`[data-count="${group}"]`).forEach((el) => { el.textContent = sel.length; });
      $$(`[data-sum-of="${group}"]`).forEach((el) => {
        const key = el.dataset.key;
        el.textContent = fmt(sel.reduce((a, b) => a + n(b.dataset[key]), 0));
      });
    };
    all.addEventListener('change', () => { boxes().forEach((b) => { b.checked = all.checked; }); update(); });
    document.addEventListener('change', (e) => { if (e.target.dataset && e.target.dataset.group === group) update(); });
    update();
  });

  // GR booking form calculations
  const gr = $('#grForm');
  if (gr) {
    const f = (name) => gr.elements[name];
    const cust = f('customer_id');
    const recalc = () => {
      const actual = n(f('actual_weight').value);
      if (n(f('charged_weight').value) < actual) f('charged_weight').value = actual;
      const charged = n(f('charged_weight').value);
      const minF = n(f('min_freight').value);
      if (f('auto_freight').checked) {
        const basis = f('rate_basis').value; const rate = n(f('rate').value);
        const raw = basis === 'PKG' ? n(f('packages').value) * rate : basis === 'FTL' ? rate : charged * rate;
        f('freight').value = Math.max(raw, minF).toFixed(2);
      }
      const sub = ['freight', 'docket_charges', 'loading_charges', 'door_delivery', 'other_charges']
        .reduce((a, k) => a + n(f(k).value), 0);
      const gstRate = n(f('gst_rate').value);
      const gst = f('gst_paid_by').value === 'TRANSPORTER' ? sub * gstRate / 100 : 0;
      $('#subTotal').textContent = fmt(sub);
      $('#gstAmt').textContent = fmt(gst);
      $('#grandTotal').textContent = fmt(sub + gst);
    };
    // Rate from the customer's tariff (contract) for this route
    const getTariff = () => {
      const c = cust && cust.value; const dest = f('dest_branch_id').value;
      if (!c) { $('#tariffNote').textContent = ''; return; }
      fetch(`/tariff/quote?customer_id=${c}&to=${dest || ''}&date=${f('gr_date').value}`).then((r) => r.json()).then((q) => {
        if (!q) return;
        if (q.rate > 0) { f('rate').value = q.rate; f('rate_basis').value = q.basis; f('min_freight').value = q.min_freight || 0; if (q.docket_charges && !n(f('docket_charges').value)) f('docket_charges').value = q.docket_charges; }
        $('#tariffNote').textContent = q.source === 'CONTRACT' ? `Contract ${q.contract_no}: ₹${q.rate} ${q.basis === 'KG' ? 'per kg' : q.basis === 'PKG' ? 'per package' : 'per vehicle'}${q.min_freight ? ', minimum ₹' + q.min_freight : ''}`
          : q.source === 'CUSTOMER' ? 'No contract for this route: customer default rate per kg' : 'No tariff for this customer/route: enter the rate';
        recalc();
      }).catch(() => {});
    };
    if (cust) cust.addEventListener('change', () => {
      const opt = cust.selectedOptions[0];
      if (opt && opt.value) {
        if (!f('consignor_name').value) f('consignor_name').value = opt.dataset.name || '';
        if (!f('consignor_gstin').value) f('consignor_gstin').value = opt.dataset.gstin || '';
      }
      getTariff();
    });
    f('dest_branch_id').addEventListener('change', getTariff);
    if (!gr.dataset.grId) getTariff();
    gr.addEventListener('input', recalc);
    gr.addEventListener('change', recalc);
    recalc();
    // Credit position of the billing party (TBB only)
    let ct;
    const creditCheck = () => {
      clearTimeout(ct);
      ct = setTimeout(() => {
        const box = $('#creditBox'); if (!box) return;
        const c = cust && cust.value; const tbb = f('payment_type').value === 'TBB';
        if (!c || !tbb) { box.classList.add('d-none'); return; }
        const amt = n(($('#grandTotal') || {}).textContent.replace(/,/g, ''));
        fetch(`/credit/status?customer_id=${c}&amount=${amt}&gr_id=${gr.dataset.grId || ''}`).then((r) => r.json()).then((s) => {
          if (!s) return;
          box.classList.remove('d-none');
          box.classList.toggle('border-danger', !s.ok);
          const parts = [`Exposure ₹ ${fmt(s.exposure)}` + (s.limit ? ` of limit ₹ ${fmt(s.limit)} (${s.utilisation}%)` : ' (no limit set)')];
          if (s.overdueDays) parts.push(`oldest bill overdue ${s.overdueDays} days`);
          $('#creditText').innerHTML = '';
          const p = document.createElement('div'); p.textContent = parts.join(' · '); $('#creditText').appendChild(p);
          if (!s.ok) { const w = document.createElement('div'); w.className = 'text-danger fw-semibold'; w.textContent = 'Blocked: ' + s.reasons.join('; '); $('#creditText').appendChild(w); }
          const ob = $('#overrideBox'); if (ob) ob.classList.toggle('d-none', s.ok);
        }).catch(() => {});
      }, 300);
    };
    gr.addEventListener('change', creditCheck); gr.addEventListener('input', creditCheck); creditCheck();
  }

  // LHC calculations
  const lhc = $('#lhcForm');
  if (lhc) {
    const f = (name) => lhc.elements[name];
    const vendor = f('vendor_id');
    const recalc = () => {
      const gross = ['hire_amount', 'loading_charges', 'other_charges', 'detention'].reduce((a, k) => a + n(f(k).value), 0);
      const base = gross - n(f('deductions').value);
      const tds = Math.round(base * n(f('tds_rate').value) / 100 * 100) / 100;
      const net = base - tds;
      $('#lhcTds').textContent = fmt(tds);
      $('#lhcNet').textContent = fmt(net);
      $('#lhcBal').textContent = fmt(net - n(f('advance_amount').value));
    };
    vendor.addEventListener('change', () => {
      const o = vendor.selectedOptions[0];
      if (o && o.dataset.tds !== undefined) f('tds_rate').value = o.dataset.tds;
      recalc();
    });
    lhc.addEventListener('input', recalc);
    recalc();
  }

  // Voucher entry: running debit / credit totals
  const vf = $('#vForm');
  if (vf) {
    const upd = () => {
      const dr = $$('[data-vdr]', vf).reduce((a, i) => a + n(i.value), 0);
      const cr = $$('[data-vcr]', vf).reduce((a, i) => a + n(i.value), 0);
      $('#vDr').textContent = fmt(dr); $('#vCr').textContent = fmt(cr);
      const d = Math.round((dr - cr) * 100) / 100;
      $('#vDiff').textContent = d ? 'Difference ' + fmt(Math.abs(d)) + (d > 0 ? ' (more debit)' : ' (more credit)') : (dr ? 'Balanced ✓' : '');
      $('#vDiff').className = d ? 'text-danger' : 'text-success';
    };
    vf.addEventListener('input', upd); upd();
  }

  // Expense form: TDS suggestion and net payable
  const ef = $('#expForm');
  if (ef) {
    const f = (k) => ef.elements[k];
    let tdsAuto = 0; let timer;
    const net = () => {
      const amt = n(f('amount').value); const mode = f('gst_mode').value;
      const gst = ['ITC', 'NO_ITC'].includes(mode) ? n(f('gst_amount').value) : 0;
      const tds = f('tds_section').value ? (f('tds_amount').value === '' ? tdsAuto : n(f('tds_amount').value)) : 0;
      $('#expNet').textContent = '₹ ' + fmt(amt + gst - tds);
    };
    const suggest = () => {
      clearTimeout(timer);
      if (!f('tds_section').value) { $('#tdsHint').textContent = ''; tdsAuto = 0; net(); return; }
      timer = setTimeout(() => {
        const q = new URLSearchParams({ section: f('tds_section').value, vendor_id: f('vendor_id').value, amount: f('amount').value || 0, date: f('exp_date').value });
        fetch('/expenses/suggest-tds?' + q).then((r) => r.json()).then((x) => {
          tdsAuto = x.tds;
          $('#tdsHint').textContent = 'Automatic: ₹ ' + fmt(x.tds) + (x.reason === 'BELOW_THRESHOLD' ? ' (below threshold)' : x.reason === 'NO_PAN' ? ' (no PAN — 20%)' : '');
          net();
        }).catch(() => {});
      }, 250);
    };
    ef.addEventListener('input', (e) => { if (['amount', 'tds_section', 'vendor_id', 'exp_date'].includes(e.target.name)) suggest(); net(); });
    ef.addEventListener('change', (e) => { if (['tds_section', 'vendor_id'].includes(e.target.name)) suggest(); net(); });
    suggest(); net();
  }

  // GST knock-off: cash = tax payable − credit used, per head
  const ko = $('#koForm');
  if (ko) {
    const upd = () => {
      let total = 0; const warn = [];
      ['IGST', 'CGST', 'SGST'].forEach((k) => {
        const liab = n($(`[data-liab="${k}"]`, ko).value);
        const used = $$(`[data-use="${k}"]`, ko).reduce((a, i) => a + n(i.value), 0);
        const cash = Math.round((liab - used) * 100) / 100;
        $(`[data-cash="${k}"]`, ko).textContent = fmt(cash);
        if (cash < 0) warn.push(`Credit used for ${k} is more than the ${k} payable.`);
        total += Math.max(cash, 0);
      });
      total += $$('[data-rcm]', ko).reduce((a, i) => a + n(i.value), 0) + $$('[data-extra]', ko).reduce((a, i) => a + n(i.value), 0);
      $('#koCash').textContent = fmt(total);
      $('#koWarn').textContent = warn.join(' ');
    };
    ko.addEventListener('input', upd); upd();
  }

  // FPA: payable = outstanding − (deduction − TDS on it), for ticked challans
  const fpa = $('#fpaForm');
  if (fpa) {
    const upd = () => {
      const t = $$('input[data-row]', fpa).filter((c) => c.checked).reduce((a, c) => {
        const d = n(($(`[data-ded="${c.value}"]`, fpa) || {}).value);
        return a + n(c.dataset.out) - (d - Math.round(d * n(c.dataset.rate)) / 100);
      }, 0);
      $('#fpaTotal').textContent = fmt(t);
    };
    fpa.addEventListener('input', upd); fpa.addEventListener('change', upd); upd();
  }

  // Grid with search box and pages (FPA entry): rows stay in the form when hidden, so ticked ones are still saved
  $$('[data-pager]').forEach((box) => {
    box.addEventListener('change', (e) => { if (e.target.matches('tbody input[type=checkbox]')) e.target.closest('tr').classList.toggle('gt-sel', e.target.checked); else if (e.target.matches('[data-check-all]')) $$('tbody input[type=checkbox]', box).forEach((c) => c.closest('tr').classList.toggle('gt-sel', c.checked)); });
    const rows = $$('[data-pager-row]', box); if (!rows.length) return;
    const search = $('[data-pager-search]', box); const size = $('[data-pager-size]', box);
    let page = 0;
    const draw = () => {
      const q = (search.value || '').trim().toLowerCase();
      const hit = rows.filter((r) => !q || r.textContent.toLowerCase().includes(q));
      const per = Number(size.value) || 10; const pages = Math.max(1, Math.ceil(hit.length / per)); page = Math.min(Math.max(page, 0), pages - 1);
      rows.forEach((r) => { r.style.display = 'none'; });
      hit.slice(page * per, page * per + per).forEach((r) => { r.style.display = ''; });
      const info = $('[data-pager-info]', box); info.textContent = info.dataset.pagerInfo === 'num' ? String(page + 1) : `${page + 1} / ${pages}`;
      $('[data-pager-count]', box).textContent = hit.length ? `${page * per + 1} - ${Math.min(hit.length, page * per + per)} of ${hit.length} items` : 'No items to display';
    };
    $$('[data-pager-go]', box).forEach((b) => b.addEventListener('click', () => { const g = b.dataset.pagerGo; page = g === 'first' ? 0 : g === 'prev' ? page - 1 : g === 'next' ? page + 1 : 1e9; draw(); }));
    search.addEventListener('input', () => { page = 0; draw(); }); search.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
    size.addEventListener('change', () => { page = 0; draw(); });
    // click a column heading to sort (again to reverse)
    $$('th[data-sort]', box).forEach((th) => th.addEventListener('click', () => {
      const i = [...th.parentNode.children].indexOf(th); const dir = th.dataset.dir === 'asc' ? -1 : 1; th.dataset.dir = dir === 1 ? 'asc' : 'desc';
      const val = (r) => { const c = r.children[i]; const v = c ? (c.dataset.sortValue ?? c.textContent.trim()) : ''; const n2 = Number(String(v).replace(/[,₹\s]/g, '')); return v !== '' && Number.isFinite(n2) ? n2 : v.toLowerCase(); };
      rows.sort((x, y) => { const p2 = val(x); const q2 = val(y); return (p2 > q2 ? 1 : p2 < q2 ? -1 : 0) * dir; });
      const tb = rows[0].parentNode; rows.forEach((r) => tb.appendChild(r)); page = 0; draw();
    }));
    draw();
  });

  // Role rights: select all / none in a group
  $$('[data-all],[data-none]').forEach((a) => a.addEventListener('click', (e) => {
    e.preventDefault(); const g = a.dataset.all || a.dataset.none;
    $$(`input[data-grp="${g}"]`).forEach((c) => { c.checked = !!a.dataset.all; });
  }));

  // Money receipt: auto-allocate oldest bills first
  const mr = $('#mrForm');
  if (mr) {
    const inputs = () => $$('input[data-alloc]', mr);
    const update = () => {
      const total = n(mr.elements.amount.value) + n(mr.elements.tds_amount.value) + n(mr.elements.deduction.value);
      const used = inputs().reduce((a, i) => a + n(i.value), 0);
      $('#allocUsed').textContent = fmt(used);
      $('#allocLeft').textContent = fmt(total - used);
      $('#allocLeft').classList.toggle('text-danger', total - used < -0.001);
    };
    const auto = $('#autoAlloc');
    if (auto) auto.addEventListener('click', () => {
      let left = n(mr.elements.amount.value) + n(mr.elements.tds_amount.value) + n(mr.elements.deduction.value);
      inputs().forEach((i) => {
        const due = n(i.dataset.due);
        const a = Math.min(due, Math.max(left, 0));
        i.value = a ? a.toFixed(2) : '';
        left -= a;
      });
      update();
    });
    mr.addEventListener('input', update);
    update();
  }

  // Vehicle tracking map (Leaflet, served locally; map tiles from the configured tile server)
  const mapEl = $('#map');
  if (mapEl && window.L) {
    const esc = (t) => String(t == null ? '' : t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    fetch(mapEl.dataset.src, { credentials: 'same-origin' }).then((r) => r.json()).then((d) => {
      const map = L.map(mapEl, { scrollWheelZoom: false });
      L.tileLayer(d.tiles, { maxZoom: 18, attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
      const pts = [];
      if (d.trail) {
        const ll = d.trail.map((p) => [p[0], p[1]]);
        if (ll.length) {
          L.polyline(ll, { color: '#0d6efd', weight: 4 }).addTo(map);
          const last = d.trail[d.trail.length - 1];
          L.circleMarker([last[0], last[1]], { radius: 9, color: '#dc3545', fillOpacity: 0.9 }).addTo(map).bindPopup(`${esc(last[3])}<br>${esc(last[2])}`).openPopup();
          pts.push(...ll);
        }
        [d.from, d.to].forEach((b, i) => { if (b) { L.circleMarker([b[0], b[1]], { radius: 6, color: i ? '#198754' : '#6c757d', fillOpacity: 0.7 }).addTo(map).bindTooltip(esc(b[2])); pts.push([b[0], b[1]]); } });
      }
      (d.trips || []).forEach((t) => {
        const m = L.circleMarker([t.lat, t.lng], { radius: 8, color: t.alert ? '#dc3545' : '#0d6efd', fillOpacity: 0.85 }).addTo(map).bindTooltip(esc(t.label));
        m.on('click', () => { window.location.href = '/tracking/' + t.id; }); pts.push([t.lat, t.lng]);
      });
      if (pts.length) map.fitBounds(pts, { padding: [30, 30], maxZoom: 11 }); else map.setView([22.5, 79], 5);
    }).catch(() => { mapEl.textContent = 'Map could not be loaded.'; });
  }
})();
