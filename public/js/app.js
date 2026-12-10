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

  const grBookingMode = $('#grBookingMode');
  if (grBookingMode) grBookingMode.addEventListener('change', () => {
    if (grBookingMode.value) window.location.assign(grBookingMode.value);
  });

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

  const manifestForm = $('#manifestEntryForm');
  if (manifestForm) {
    const type = $('#manifestVehicleType');
    const vehicle = $('#manifestVehicle');
    const vendor = $('#manifestVendor');
    const capacity = $('#manifestCapacity');
    const updateVehicles = () => {
      Array.from(vehicle.options).forEach((option) => {
        if (!option.value) return;
        option.hidden = option.dataset.ownership !== type.value;
      });
      if (vehicle.selectedOptions[0] && vehicle.selectedOptions[0].hidden) vehicle.value = '';
      updateVehicleDetails();
    };
    const updateVehicleDetails = () => {
      const option = vehicle.selectedOptions[0];
      vendor.value = option && option.value ? option.dataset.vendor : '';
      capacity.value = option && option.value ? option.dataset.capacity : '';
    };
    type.addEventListener('change', updateVehicles);
    vehicle.addEventListener('change', updateVehicleDetails);
    updateVehicles();

    [['manifestDriver1', 'manifestDriver1Phone'], ['manifestDriver2', 'manifestDriver2Phone']].forEach(([selectId, phoneId]) => {
      const select = $('#' + selectId);
      const phone = $('#' + phoneId);
      const updatePhone = () => { phone.value = select.selectedOptions[0]?.dataset.phone || ''; };
      select.addEventListener('change', updatePhone);
      updatePhone();
    });
  }

  const legacyRegister = $('[data-legacy-register]');
  if (legacyRegister) {
    const rows = $$('[data-legacy-row]', legacyRegister);
    const search = $('[data-legacy-search]');
    const pageSize = $('[data-legacy-page-size]');
    const previous = $$('[data-legacy-prev]', legacyRegister);
    const next = $$('[data-legacy-next]', legacyRegister);
    const pageLabel = $('[data-legacy-page]');
    const countLabel = $('[data-legacy-count]');
    const empty = $('[data-legacy-empty]');
    let page = 1;
    let matchingRows = rows;
    let pageCount = 1;
    const update = () => {
      const query = search.value.trim().toLocaleLowerCase();
      matchingRows = rows.filter((row) => !query || row.textContent.toLocaleLowerCase().includes(query));
      const size = Number(pageSize.value) || 10;
      pageCount = Math.max(1, Math.ceil(matchingRows.length / size));
      page = Math.min(page, pageCount);
      const start = (page - 1) * size;
      const visible = new Set(matchingRows.slice(start, start + size));
      rows.forEach((row) => { row.hidden = !visible.has(row); });
      pageLabel.textContent = matchingRows.length ? String(page) : '0';
      countLabel.textContent = matchingRows.length ? `${start + 1}-${Math.min(start + size, matchingRows.length)} of ${matchingRows.length}` : 'No items to display';
      previous.forEach((button, index) => { button.disabled = page <= 1 || !matchingRows.length; button.dataset.firstPage = index === 0 ? 'true' : 'false'; });
      next.forEach((button, index) => { button.disabled = page >= pageCount || !matchingRows.length; button.dataset.lastPage = index === 1 ? 'true' : 'false'; });
      empty.hidden = matchingRows.length > 0;
    };
    search.addEventListener('input', () => { page = 1; update(); });
    pageSize.addEventListener('change', () => { page = 1; update(); });
    previous.forEach((button) => button.addEventListener('click', () => { page = button.dataset.firstPage === 'true' ? 1 : page - 1; update(); }));
    next.forEach((button) => button.addEventListener('click', () => { page = button.dataset.lastPage === 'true' ? pageCount : page + 1; update(); }));
    $$('[data-legacy-search-button]', legacyRegister).forEach((button) => button.addEventListener('click', () => search.dispatchEvent(new Event('input'))));
    update();
  }

  const vehicleArrivalForm = $('#vehicleArrivalEntryForm');
  if (vehicleArrivalForm) {
    const categories = $$('[data-va-panel]', vehicleArrivalForm).map((panel) => panel.dataset.vaPanel);
    const refreshCategory = (category) => {
      const panel = $(`[data-va-panel="${category}"]`, vehicleArrivalForm);
      const search = $(`[data-va-search="${category}"]`, panel);
      const rows = $$('[data-va-row]', panel);
      const query = search.value.trim().toLocaleLowerCase();
      const matching = rows.filter((row) => !query || row.textContent.toLocaleLowerCase().includes(query));
      rows.forEach((row) => { row.hidden = !matching.includes(row); });
      const count = $(`[data-va-count="${category}"]`, panel);
      count.textContent = `${matching.length} ${matching.length === 1 ? 'item' : 'items'}`;
      rows.forEach((row, index) => { row.cells[0].textContent = String(index + 1); });
    };
    const activateCategory = (category) => {
      $$('[data-va-tab]', vehicleArrivalForm).forEach((button) => {
        const active = button.dataset.vaTab === category;
        button.classList.toggle('active', active);
        button.setAttribute('aria-selected', String(active));
      });
      $$('[data-va-panel]', vehicleArrivalForm).forEach((panel) => { panel.hidden = panel.dataset.vaPanel !== category; });
    };
    $$('[data-va-tab]', vehicleArrivalForm).forEach((button) => button.addEventListener('click', () => activateCategory(button.dataset.vaTab)));
    categories.forEach((category) => {
      const panel = $(`[data-va-panel="${category}"]`, vehicleArrivalForm);
      const rows = $(`[data-va-rows="${category}"]`, panel);
      const template = $(`[data-va-template="${category}"]`, panel);
      const search = $(`[data-va-search="${category}"]`, panel);
      const addRow = () => {
        const row = template.content.firstElementChild.cloneNode(true);
        rows.appendChild(row);
        refreshCategory(category);
      };
      $(`[data-va-add="${category}"]`, panel).addEventListener('click', addRow);
      search.addEventListener('input', () => refreshCategory(category));
      $(`[data-va-search-button="${category}"]`, panel).addEventListener('click', () => search.dispatchEvent(new Event('input')));
      rows.addEventListener('click', (event) => {
        if (event.target.matches('[data-va-remove]')) {
          event.target.closest('[data-va-row]').remove();
          refreshCategory(category);
        }
      });
      refreshCategory(category);
    });
    const branch = $('[data-va-branch]');
    const branchAll = $('[data-va-branch-all]');
    if (branch && branchAll) {
      branchAll.addEventListener('change', () => {
        branch.value = branchAll.checked ? 'all' : branch.dataset.currentBranch;
      });
      branch.addEventListener('change', () => { branchAll.checked = branch.value === 'all'; });
    }
  }

  $$('[data-arrival-all-toggle]').forEach((checkbox) => {
    const form = checkbox.closest('form');
    const input = $(`[data-arrival-all-input="${checkbox.dataset.arrivalAllToggle}"]`, form);
    const sync = () => {
      input.disabled = checkbox.checked;
      input.value = checkbox.checked ? 'ALL' : input.value === 'ALL' ? '' : input.value;
    };
    checkbox.addEventListener('change', sync);
    sync();
  });
  $$('[data-arrival-branch]').forEach((branch) => {
    const checkbox = $('[data-arrival-branch-all]', branch.form);
    if (!checkbox) return;
    checkbox.addEventListener('change', () => {
      branch.value = checkbox.checked ? 'all' : branch.dataset.currentBranch;
    });
    branch.addEventListener('change', () => { checkbox.checked = branch.value === 'all'; });
  });

  const arrivalForm = $('#arrivalEntryForm');
  if (arrivalForm) {
    const arrivalRows = $$('[data-arrival-line]', arrivalForm);
    const summary = (key, value) => {
      const target = $(`[data-arrival-summary="${key}"]`, arrivalForm);
      if (target) target.textContent = value;
    };
    const updateArrivalSummary = () => {
      let receivedGrs = 0;
      let receivedPackages = 0;
      let receivedWeight = 0;
      let damage = 0;
      let manifestPackages = 0;
      let manifestWeight = 0;
      let short = 0;
      let excess = 0;
      arrivalRows.forEach((row) => {
        const dispatched = n(row.dataset.dispatchedPkgs);
        const dispatchedWeight = n(row.dataset.dispatchedWeight);
        const received = $('[data-arrival-received]', row).checked;
        const packages = received ? Math.max(0, Math.round(n($('[data-arrival-pkgs]', row).value))) : 0;
        const weight = received ? Math.max(0, n($('[data-arrival-weight]', row).value)) : 0;
        const damageInput = $('[data-arrival-damage]', row) || arrivalForm.elements[`damage_${row.dataset.grId}`];
        const damaged = received ? Math.max(0, Math.round(n(damageInput.value))) : 0;
        manifestPackages += dispatched;
        manifestWeight += dispatchedWeight;
        if (received) receivedGrs++;
        receivedPackages += packages;
        receivedWeight += weight;
        damage += damaged;
        short += Math.max(0, dispatched - packages);
        excess += Math.max(0, packages - dispatched);
        const damageRow = $(`[data-damage-row="${row.dataset.grId}"]`, arrivalForm);
        if (damageRow) {
          $(`[data-damage-received-packages="${row.dataset.grId}"]`, damageRow).textContent = String(packages);
          $(`[data-damage-received-weight="${row.dataset.grId}"]`, damageRow).textContent = weight.toFixed(2);
        }
      });
      summary('grs', String(receivedGrs));
      summary('manifestPackages', String(manifestPackages));
      summary('arrivalPackages', String(receivedPackages));
      summary('manifestWeight', fmt(manifestWeight));
      summary('arrivalWeight', fmt(receivedWeight));
      summary('damage', String(damage));
      summary('short', String(short));
      summary('excess', String(excess));
    };
    const updateTat = () => {
      const output = $('[data-arrival-tat]', arrivalForm);
      const scheduledDate = $('input[readonly][type="date"]', arrivalForm);
      const scheduledTime = $('input[readonly][type="time"]', arrivalForm);
      const actualDate = arrivalForm.elements.vehicle_arrival_date.value;
      const actualTime = arrivalForm.elements.vehicle_arrival_time.value;
      if (!output || !scheduledDate || !scheduledTime || !scheduledDate.value || !scheduledTime.value || !actualDate || !actualTime) return;
      const minutes = Math.round((new Date(`${actualDate}T${actualTime}:00`).getTime() - new Date(`${scheduledDate.value}T${scheduledTime.value}:00`).getTime()) / 60000);
      output.value = Number.isFinite(minutes) ? String(minutes) : '';
    };
    const extraToggle = $('[data-excess-toggle]', arrivalForm);
    const extraPanel = $('[data-excess-panel]', arrivalForm);
    const syncExtras = () => { if (extraPanel && extraToggle) extraPanel.hidden = !extraToggle.checked; };
    const extraRows = $('[data-extra-rows]', arrivalForm);
    const extraTemplate = $('#arrivalExtraTemplate');
    arrivalForm.addEventListener('input', (event) => {
      if (event.target.matches('[data-arrival-pkgs], [data-arrival-weight], [data-arrival-damage]')) updateArrivalSummary();
      if (event.target.name === 'vehicle_arrival_date' || event.target.name === 'vehicle_arrival_time') updateTat();
    });
    arrivalForm.addEventListener('change', (event) => {
      if (event.target.matches('[data-arrival-received]')) updateArrivalSummary();
      if (event.target.matches('[data-check-all]')) updateArrivalSummary();
      if (event.target.name === 'vehicle_arrival_date' || event.target.name === 'vehicle_arrival_time') updateTat();
      if (event.target === extraToggle) syncExtras();
    });
    arrivalForm.addEventListener('click', (event) => {
      if (event.target.matches('[data-add-extra]') && extraTemplate && extraRows) {
        extraRows.appendChild(extraTemplate.content.cloneNode(true));
      }
      if (event.target.matches('[data-remove-extra]')) {
        const row = event.target.closest('[data-extra-row]');
        if (row && extraRows.querySelectorAll('[data-extra-row]').length > 1) row.remove();
      }
    });
    updateArrivalSummary();
    updateTat();
    syncExtras();
  }

  // GR booking invoice and package detail rows
  const gr = $('#grForm');
  if (gr) {
    const f = (name) => gr.elements[name];
    const n = (v) => { const x = parseFloat(v); return isFinite(x) ? x : 0; };
    const invoiceBody = $('#invoiceRows');
    const packageBody = $('#packageRows');
    const renumberInvoiceRows = () => {
      $$('[data-invoice-row]', invoiceBody).forEach((row, i) => {
        const number = $('.legacy-row-number', row);
        if (number) number.textContent = i + 1;
      });
    };
    const syncInvoiceRows = () => {
      const rows = $$('[data-invoice-row]', invoiceBody).map((row) => {
        const get = (key) => $('[data-field="' + key + '"]', row).value.trim();
        return { invoice_no: get('invoice_no'), invoice_date: get('invoice_date'), value: n(get('value')),
          ewaybill_no: get('ewaybill_no').replace(/\s/g, ''), ewaybill_date: get('ewaybill_date'), valid_upto: get('valid_upto') };
      });
      f('invoice_details_json').value = JSON.stringify(rows);
      f('invoice_no').value = (rows.find((r) => r.invoice_no) || {}).invoice_no || '';
      f('invoice_date').value = (rows.find((r) => r.invoice_no || r.invoice_date) || {}).invoice_date || '';
      f('invoice_value').value = rows.reduce((sum, r) => sum + r.value, 0).toFixed(2);
      const firstEway = rows.find((r) => r.ewaybill_no) || {};
      f('ewaybill_no').value = firstEway.ewaybill_no || '';
      f('ewaybill_expiry').value = firstEway.valid_upto || '';
      const total = rows.reduce((sum, r) => sum + r.value, 0);
      $('#invoiceTotal').textContent = fmt(total);
      $('#insuranceInvoiceTotal').value = fmt(total);
    };
    const syncPackageRows = () => {
      const rows = $$('[data-package-row]', packageBody).map((row) => {
        const get = (key) => $('[data-field="' + key + '"]', row).value.trim();
        const actual = n(get('actual_weight'));
        const volumetric = n(get('volumetric_weight'));
        const chargeInput = $('[data-field="charged_weight"]', row);
        if (n(chargeInput.value) < Math.max(actual, volumetric)) chargeInput.value = Math.max(actual, volumetric).toFixed(2);
        return { packages: Math.round(n(get('packages'))), content: get('content'), packing: get('packing'),
          actual_weight: actual, volumetric_weight: volumetric, charged_weight: n(chargeInput.value) };
      });
      f('package_details_json').value = JSON.stringify(rows);
      const sum = (key) => rows.reduce((total, row) => total + n(row[key]), 0);
      f('packages').value = sum('packages');
      f('goods_desc').value = rows.map((r) => r.content).filter(Boolean).join(', ');
      f('packing_type').value = (rows.find((r) => r.packing) || {}).packing || '';
      f('actual_weight').value = sum('actual_weight').toFixed(2);
      f('volumetric_weight').value = sum('volumetric_weight').toFixed(2);
      f('charged_weight').value = sum('charged_weight').toFixed(2);
      $('#packageCount').textContent = sum('packages');
      $('#actualWeightTotal').textContent = fmt(sum('actual_weight'));
      $('#volWeightTotal').textContent = fmt(sum('volumetric_weight'));
      $('#chargedWeightTotal').textContent = fmt(sum('charged_weight'));
    };
    const invoiceRowMarkup = '<tr data-invoice-row><td class="legacy-row-number"></td><td><input class="legacy-input" data-field="invoice_no"></td><td><input type="date" class="legacy-input" data-field="invoice_date"></td><td><input type="number" step="any" min="0" class="legacy-input legacy-number" data-field="value"></td><td><input class="legacy-input" inputmode="numeric" maxlength="12" data-field="ewaybill_no"></td><td><input type="date" class="legacy-input" data-field="ewaybill_date"></td><td><input type="date" class="legacy-input" data-field="valid_upto"></td><td><button type="button" class="legacy-remove-button" data-remove-row aria-label="Remove invoice row">×</button></td></tr>';
    const packageRowMarkup = '<tr data-package-row><td><input type="number" min="0" step="1" class="legacy-input legacy-number" data-field="packages"></td><td><input class="legacy-input" data-field="content"></td><td><input class="legacy-input" data-field="packing" value="BOX"></td><td><input type="number" min="0" step="any" class="legacy-input legacy-number" data-field="actual_weight"></td><td><input type="number" min="0" step="any" class="legacy-input legacy-number" data-field="volumetric_weight"></td><td><input type="number" min="0" step="any" class="legacy-input legacy-number" data-field="charged_weight"></td><td><button type="button" class="legacy-remove-button" data-remove-row aria-label="Remove package row">×</button></td></tr>';
    const ewayModal = $('#ewayBookingModal');
    if (ewayModal) {
      const ewayRows = $('#ewayModalRows');
      const ewayCount = $('#ewayBookingCount');
      const renderEwayRows = (values) => {
        const existing = values || $$('[data-modal-eway]', ewayRows).map((input) => input.value);
        const count = Math.max(1, Math.min(100, Math.round(n(ewayCount.value)) || 1));
        ewayCount.value = count;
        ewayRows.replaceChildren();
        for (let i = 0; i < count; i++) {
          const row = document.createElement('tr');
          const number = document.createElement('td');
          number.textContent = i + 1;
          const cell = document.createElement('td');
          const input = document.createElement('input');
          input.type = 'text';
          input.inputMode = 'numeric';
          input.maxLength = 12;
          input.className = 'legacy-input';
          input.dataset.modalEway = '';
          input.setAttribute('aria-label', `E-way Bill number ${i + 1}`);
          input.value = existing[i] || '';
          cell.appendChild(input);
          row.append(number, cell);
          ewayRows.appendChild(row);
        }
      };
      const mainEwayValues = () => $$('[data-invoice-row]', invoiceBody)
        .map((row) => $('[data-field="ewaybill_no"]', row).value);
      const updateModalInvoiceTotal = () => {
        const total = $$('[data-invoice-row]', invoiceBody).reduce((sum, row) => {
          return sum + n($('[data-field="value"]', row).value);
        }, 0);
        $('#ewayBookingInvoiceTotal').value = fmt(total);
      };
      const openEwayModal = () => {
        $('#ewayBookingDestination').value = f('dest_branch_id').value;
        $('#ewayBookingPayment').value = f('payment_type').value;
        $('#ewayBookingCustomer').value = f('customer_id').value;
        const selectedCustomer = $('#ewayBookingCustomer').selectedOptions[0];
        $('#ewayBookingGst').value = selectedCustomer && selectedCustomer.value ? selectedCustomer.dataset.gstin || '' : '';
        const currentEways = mainEwayValues();
        const lastEway = currentEways.reduce((last, value, i) => value.trim() ? i + 1 : last, 0);
        ewayCount.value = Math.max(1, lastEway);
        renderEwayRows(currentEways);
        updateModalInvoiceTotal();
        bootstrap.Modal.getOrCreateInstance(ewayModal).show();
      };
      $('#openEwayBooking').addEventListener('click', openEwayModal);
      ewayCount.addEventListener('input', () => renderEwayRows());
      $('#ewayBookingCustomer').addEventListener('change', (event) => {
        $('#ewayBookingGst').value = event.target.selectedOptions[0]?.dataset.gstin || '';
        event.target.classList.remove('is-invalid');
      });
      $('#ewayBookingDestination').addEventListener('change', (event) => event.target.classList.remove('is-invalid'));
      invoiceBody.addEventListener('input', updateModalInvoiceTotal);
      invoiceBody.addEventListener('change', updateModalInvoiceTotal);
      $('#continueEwayBooking').addEventListener('click', () => {
        const destination = $('#ewayBookingDestination');
        const customer = $('#ewayBookingCustomer');
        const requiresCustomer = gr.dataset.manualMode === 'true' || $('#ewayBookingPayment').value === 'TBB';
        if (!destination.value || (requiresCustomer && !customer.value)) {
          const invalid = !destination.value ? destination : customer;
          invalid.classList.add('is-invalid');
          invalid.focus();
          return;
        }
        f('dest_branch_id').value = destination.value;
        f('payment_type').value = $('#ewayBookingPayment').value;
        f('customer_id').value = customer.value;
        [f('dest_branch_id'), f('payment_type'), f('customer_id')].forEach((select) => {
          select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        const count = Math.max(1, Math.min(100, Math.round(n(ewayCount.value)) || 1));
        const values = $$('[data-modal-eway]', ewayRows).map((input) => input.value.trim());
        while ($$('[data-invoice-row]', invoiceBody).length < count) {
          invoiceBody.insertAdjacentHTML('beforeend', invoiceRowMarkup);
        }
        $$('[data-invoice-row]', invoiceBody).forEach((row, i) => {
          if (i < count) $('[data-field="ewaybill_no"]', row).value = values[i] || '';
        });
        renumberInvoiceRows();
        syncInvoiceRows();
        bootstrap.Modal.getOrCreateInstance(ewayModal).hide();
      });
      ewayModal.addEventListener('shown.bs.modal', () => $('#ewayBookingDestination').focus());
      renderEwayRows(mainEwayValues());
      updateModalInvoiceTotal();
    }
    $('#addInvoiceRow').addEventListener('click', () => { invoiceBody.insertAdjacentHTML('beforeend', invoiceRowMarkup); renumberInvoiceRows(); syncInvoiceRows(); });
    $('#addPackageRow').addEventListener('click', () => { packageBody.insertAdjacentHTML('beforeend', packageRowMarkup); syncPackageRows(); });
    [invoiceBody, packageBody].forEach((body) => {
      body.addEventListener('input', () => { if (body === invoiceBody) syncInvoiceRows(); else syncPackageRows(); });
      body.addEventListener('change', () => { if (body === invoiceBody) syncInvoiceRows(); else syncPackageRows(); });
      body.addEventListener('click', (event) => {
        const remove = event.target.closest('[data-remove-row]');
        if (!remove) return;
        const row = remove.closest('tr');
        if (body === packageBody && body.querySelectorAll('[data-package-row]').length === 1) {
          $$('input', row).forEach((input) => { input.value = input.dataset.field === 'packing' ? 'BOX' : ''; });
        } else row.remove();
        if (body === invoiceBody) { renumberInvoiceRows(); syncInvoiceRows(); } else syncPackageRows();
      });
    });
    gr.addEventListener('submit', () => { syncInvoiceRows(); syncPackageRows(); });
    gr.addEventListener('invalid', (event) => {
      const pane = event.target.closest('.tab-pane');
      if (!pane || pane.classList.contains('show')) return;
      const tab = gr.querySelector('[data-bs-target="#' + pane.id + '"]');
      if (tab) bootstrap.Tab.getOrCreateInstance(tab).show();
    }, true);
    $('[data-reset-gr]').addEventListener('click', () => { window.location.assign(gr.action); });
    renumberInvoiceRows();
    syncInvoiceRows();
    syncPackageRows();
  }

  // GR booking form calculations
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
    const calculateButton = $('#calculateFreight');
    if (calculateButton) calculateButton.addEventListener('click', recalc);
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
      const gstin = $('#customerGstin');
      if (gstin) gstin.value = opt && opt.value ? (opt.dataset.gstin || '') : '';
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

  // Legacy GR search and cancelled-list table filters and paging
  const grRegister = $('#grRegister');
  if (grRegister) {
    const table = $('#grRegisterTable', grRegister);
    const rows = $$('[data-gr-row]', table);
    const columnFilters = $$('[data-column-filter]', table);
    const quickSearch = $('[data-list-search]', grRegister);
    const pageSize = $('[data-page-size]', grRegister);
    const pageNumber = $('[data-page-number]', grRegister);
    const pageCount = $('[data-page-count]', grRegister);
    const emptyState = $('[data-empty-results]', grRegister);
    const firstButton = $('[data-page-first]', grRegister);
    const previousButton = $('[data-page-prev]', grRegister);
    const nextButton = $('[data-page-next]', grRegister);
    const lastButton = $('[data-page-last]', grRegister);
    let currentPage = 1;
    let matchingRows = [];
    const update = () => {
      const filters = columnFilters.map((input) => ({
        column: Number(input.dataset.columnFilter),
        value: input.value.trim().toLocaleLowerCase(),
      })).filter((filter) => filter.value);
      const query = quickSearch ? quickSearch.value.trim().toLocaleLowerCase() : '';
      const matching = rows.filter((row) => {
        const cells = Array.from(row.cells);
        return filters.every((filter) => (cells[filter.column]?.textContent || '').toLocaleLowerCase().includes(filter.value))
          && (!query || row.textContent.toLocaleLowerCase().includes(query));
      });
      matchingRows = matching;
      const size = Number(pageSize.value) || 10;
      const pages = Math.max(1, Math.ceil(matching.length / size));
      currentPage = Math.min(currentPage, pages);
      const start = (currentPage - 1) * size;
      const end = Math.min(start + size, matching.length);
      const visibleRows = new Set(matching.slice(start, end));
      rows.forEach((row) => { row.hidden = !visibleRows.has(row); });
      pageNumber.textContent = matching.length ? currentPage : '0';
      pageCount.textContent = matching.length ? `${start + 1}-${end} of ${matching.length}` : 'No items to display';
      emptyState.classList.toggle('d-none', matching.length > 0);
      firstButton.disabled = previousButton.disabled = currentPage <= 1 || matching.length === 0;
      nextButton.disabled = lastButton.disabled = currentPage >= pages || matching.length === 0;
    };
    const resetPage = () => { currentPage = 1; update(); };
    columnFilters.forEach((input) => input.addEventListener('input', resetPage));
    if (quickSearch) quickSearch.addEventListener('input', resetPage);
    pageSize.addEventListener('change', resetPage);
    firstButton.addEventListener('click', () => { currentPage = 1; update(); });
    previousButton.addEventListener('click', () => { currentPage--; update(); });
    nextButton.addEventListener('click', () => { currentPage++; update(); });
    lastButton.addEventListener('click', () => {
      currentPage = Math.max(1, Math.ceil(matchingRows.length / (Number(pageSize.value) || 10)));
      update();
    });
    update();
  }

  // LHC calculations
  const lhc = $('#lhcForm');
  if (lhc) {
    const f = (name) => lhc.elements[name];
    const vendor = f('vendor_id');
    const vehicle = $('#lhcVehicle');
    const driver = $('#lhcDriver');
    const driver2 = $('#lhcDriver2');
    const manifest = $('#lhcManifest');
    const updateVehicle = () => {
      const option = vehicle.selectedOptions[0];
      if (!option || !option.value) return;
      $('#lhcVehicleType').value = option.dataset.ownership || '';
      $('#lhcModeType').value = option.dataset.type || '';
      $('#lhcCapacity').value = option.dataset.capacity || '';
      $('#lhcRegistrationNo').value = option.dataset.number || '';
      if (option.dataset.fitness) f('fitness_expiry').value = option.dataset.fitness;
      if (option.dataset.insurance) f('insurance_expiry').value = option.dataset.insurance;
      if (option.dataset.vendor && vendor.value !== option.dataset.vendor) {
        vendor.value = option.dataset.vendor;
        vendor.dispatchEvent(new Event('change', { bubbles: true }));
      }
    };
    const updateDriver = () => {
      const option = driver.selectedOptions[0];
      $('#lhcDriverPhone').value = option ? option.dataset.phone || '' : '';
      if (option && option.value) {
        if (!f('dl_no').value) f('dl_no').value = option.dataset.license || '';
        if (!f('dl_expiry').value) f('dl_expiry').value = option.dataset.expiry || '';
      }
    };
    const updateDriver2 = () => {
      const option = driver2.selectedOptions[0];
      $('#lhcDriver2Phone').value = option ? option.dataset.phone || '' : '';
    };
    const updateVendor = () => {
      const option = vendor.selectedOptions[0];
      if (!option || !option.value) return;
      if (option.dataset.tds !== undefined) f('tds_rate').value = option.dataset.tds;
      ['lhcOwnerName', 'lhcOwnerPan', 'lhcOwnerAddress', 'lhcOwnerPhone', 'lhcVendorCode', 'lhcBankAc', 'lhcPaidTo'].forEach((id) => {
        const element = $('#' + id);
        const key = { lhcOwnerName: 'name', lhcOwnerPan: 'pan', lhcOwnerAddress: 'address', lhcOwnerPhone: 'phone', lhcVendorCode: 'code', lhcBankAc: 'bankAc', lhcPaidTo: 'name' }[id];
        if (element) element.value = option.dataset[key] || '';
      });
      recalc();
    };
    const recalc = () => {
      const gross = ['hire_amount', 'loading_charges', 'other_charges', 'detention'].reduce((a, k) => a + n(f(k).value), 0);
      const base = gross - n(f('deductions').value);
      const tds = Math.round(base * n(f('tds_rate').value) / 100 * 100) / 100;
      const net = base - tds;
      const tdsField = $('#lhcTds');
      if (tdsField) tdsField.value !== undefined ? tdsField.value = fmt(tds) : tdsField.textContent = fmt(tds);
      const applicable = $('#lhcApplicableOn'); if (applicable) applicable.value = fmt(base);
      const lessAdvance = $('#lhcLessAdvance'); if (lessAdvance) lessAdvance.value = fmt(n(f('advance_amount').value));
      const balance = $('#lhcBalance'); if (balance) balance.value = fmt(net - n(f('advance_amount').value));
      const netText = $('#lhcNet'); if (netText) netText.textContent = fmt(net);
      const balText = $('#lhcBal'); if (balText) balText.textContent = fmt(net - n(f('advance_amount').value));
    };
    vendor.addEventListener('change', updateVendor);
    vehicle.addEventListener('change', updateVehicle);
    driver.addEventListener('change', updateDriver);
    driver2.addEventListener('change', updateDriver2);
    if (manifest) manifest.addEventListener('change', () => {
      const option = manifest.selectedOptions[0];
      if (!option || !option.value) return;
      if (option.dataset.from) f('from_branch_id').value = option.dataset.from;
      if (option.dataset.to) f('to_branch_id').value = option.dataset.to;
      const match = Array.from(vehicle.options).find((o) => o.dataset.number === option.dataset.vehicle);
      if (match) { vehicle.value = match.value; updateVehicle(); }
    });

    const syncRows = () => {
      const balanceRows = $$('[data-balance-row]', lhc).map((row) => ({
        branch_id: $('[data-balance-branch]', row).value, amount: $('[data-balance-amount]', row).value,
      }));
      $('#lhcBalanceRows').value = JSON.stringify(balanceRows);
      const itemRows = $$('[data-item-row]', lhc).map((row) => ({
        item: $('[data-item-name]', row).value, collecting_branch: $('[data-item-branch]', row).value,
        issued: $('[data-item-issued]', row).checked ? '1' : '', serial_no: $('[data-item-serial]', row).value,
        remarks: $('[data-item-remarks]', row).value,
      }));
      $('#lhcItemsIssued').value = JSON.stringify(itemRows);
      const checklistRows = $$('[data-checklist-row]', lhc).map((row) => ({
        particulars: $('[data-checklist-name]', row).value, attached: $('[data-checklist-attached]', row).checked ? '1' : '',
        document_no: $('[data-checklist-document]', row).value, remarks: $('[data-checklist-remarks]', row).value,
      }));
      $('#lhcChecklist').value = JSON.stringify(checklistRows);
    };
    const balanceBody = $('#lhcBalanceRowsBody');
    const renumberBalance = () => $$('[data-balance-row]', balanceBody).forEach((row, i) => { row.cells[0].textContent = i + 1; });
    const addBalance = () => {
      const row = balanceBody.insertRow();
      row.dataset.balanceRow = '';
      const number = row.insertCell(); number.textContent = balanceBody.rows.length;
      const branchCell = row.insertCell(); const branchSelect = document.createElement('select'); branchSelect.dataset.balanceBranch = '';
      const emptyOption = document.createElement('option'); emptyOption.value = ''; emptyOption.textContent = 'Select'; branchSelect.appendChild(emptyOption);
      Array.from($$('[data-balance-branch] option')).filter((o) => o.value).forEach((option) => {
        const newOption = document.createElement('option'); newOption.value = option.value; newOption.textContent = option.textContent; branchSelect.appendChild(newOption);
      });
      branchCell.appendChild(branchSelect);
      const amountCell = row.insertCell(); const amount = document.createElement('input'); amount.type = 'number'; amount.min = '0'; amount.step = 'any'; amount.dataset.balanceAmount = ''; amountCell.appendChild(amount);
      const actionCell = row.insertCell(); const remove = document.createElement('button'); remove.type = 'button'; remove.dataset.removeBalance = ''; remove.textContent = '×'; actionCell.appendChild(remove);
    };
    $('[data-add-balance]', lhc).addEventListener('click', addBalance);
    lhc.addEventListener('click', (event) => {
      if (event.target.matches('[data-remove-balance]')) {
        if (balanceBody.rows.length > 1) event.target.closest('tr').remove();
        renumberBalance(); syncRows();
      }
      if (event.target.matches('[data-add-route]')) {
        const route = f('route');
        const value = window.prompt('Add route point');
        if (value && value.trim()) route.value = [route.value, value.trim()].filter(Boolean).join(' → ');
      }
      if (event.target.matches('[data-toggle-multifuel]')) {
        const panel = $('[data-multifuel-panel]', lhc);
        if (panel) panel.hidden = !panel.hidden;
      }
    });
    lhc.addEventListener('submit', syncRows);
    lhc.addEventListener('input', recalc);
    lhc.addEventListener('change', recalc);
    updateVehicle(); updateDriver(); updateDriver2();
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
})();
