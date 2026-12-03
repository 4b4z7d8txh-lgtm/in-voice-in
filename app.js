/* In-Voice-In: a small invoicing app. All data is stored in the browser (localStorage). */
(function () {
  'use strict';

  const STORAGE_KEY = 'in-voice-in:v1';
  const app = document.getElementById('app');

  // ---------- State ----------

  const defaultState = () => ({
    settings: {
      name: '', email: '', phone: '', address: '', taxId: '',
      currency: 'USD', taxRate: 0, paymentTerms: 30,
      prefix: 'INV-', nextNumber: 1,
      notes: 'Thank you for your business.',
    },
    clients: [],
    invoices: [],
  });

  function load() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const data = JSON.parse(raw);
      const base = defaultState();
      return {
        settings: Object.assign(base.settings, data.settings),
        clients: Array.isArray(data.clients) ? data.clients : [],
        invoices: Array.isArray(data.invoices) ? data.invoices : [],
      };
    } catch (e) {
      console.error('Could not load saved data', e);
      return defaultState();
    }
  }

  let state = load();
  const save = () => localStorage.setItem(STORAGE_KEY, JSON.stringify(state));

  // ---------- Helpers ----------

  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; };
  const round2 = (n) => Math.round((n + Number.EPSILON) * 100) / 100;

  const today = () => {
    const d = new Date();
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  };
  const addDays = (iso, days) => {
    const d = new Date(iso + 'T00:00:00');
    d.setDate(d.getDate() + days);
    return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  };
  const fmtDate = (iso) => iso ? new Date(iso + 'T00:00:00').toLocaleDateString(undefined,
    { year: 'numeric', month: 'short', day: 'numeric' }) : '';

  function money(n, currency) {
    try {
      return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || state.settings.currency }).format(n);
    } catch (e) {
      return (currency || '') + ' ' + n.toFixed(2);
    }
  }

  function totals(inv) {
    const subtotal = round2(inv.items.reduce((s, it) => s + num(it.qty) * num(it.price), 0));
    const discount = round2(Math.min(num(inv.discount), subtotal));
    const taxable = subtotal - discount;
    const tax = round2(taxable * num(inv.taxRate) / 100);
    return { subtotal, discount, tax, total: round2(taxable + tax) };
  }

  function statusOf(inv) {
    if (inv.status === 'sent' && inv.dueDate && inv.dueDate < today()) return 'overdue';
    return inv.status;
  }

  const clientById = (id) => state.clients.find((c) => c.id === id);
  const invoiceById = (id) => state.invoices.find((i) => i.id === id);

  function newInvoice() {
    const s = state.settings;
    const issue = today();
    const inv = {
      id: uid(),
      number: s.prefix + String(s.nextNumber).padStart(4, '0'),
      clientId: state.clients[0] ? state.clients[0].id : '',
      issueDate: issue,
      dueDate: addDays(issue, num(s.paymentTerms)),
      status: 'draft',
      currency: s.currency,
      items: [{ description: '', qty: 1, price: 0 }],
      taxRate: num(s.taxRate),
      discount: 0,
      notes: s.notes,
    };
    s.nextNumber = num(s.nextNumber) + 1;
    state.invoices.unshift(inv);
    save();
    return inv;
  }

  // ---------- Router ----------

  function go(hash) { location.hash = hash; }

  function route() {
    const parts = location.hash.replace(/^#\/?/, '').split('/');
    const view = parts[0] || 'invoices';
    document.querySelectorAll('.topbar nav button').forEach((b) => {
      b.classList.toggle('active', b.dataset.view === (view === 'invoice' ? 'invoices' : view));
    });
    window.scrollTo(0, 0);
    if (view === 'invoice' && parts[1]) {
      const inv = invoiceById(parts[1]);
      if (!inv) return go('#/invoices');
      return parts[2] === 'edit' ? renderEditor(inv) : renderPreview(inv);
    }
    if (view === 'clients') return renderClients(parts[1]);
    if (view === 'settings') return renderSettings();
    return renderInvoices();
  }

  document.querySelectorAll('.topbar nav button').forEach((b) =>
    b.addEventListener('click', () => go('#/' + b.dataset.view)));
  window.addEventListener('hashchange', route);

  // ---------- Invoice list ----------

  let filter = 'all';

  function renderInvoices() {
    const cur = state.settings.currency;
    const sums = { outstanding: 0, overdue: 0, paid: 0 };
    state.invoices.forEach((inv) => {
      if (inv.currency !== cur) return; // stats only in the default currency
      const t = totals(inv).total;
      const st = statusOf(inv);
      if (st === 'paid') sums.paid += t;
      if (st === 'sent' || st === 'overdue') sums.outstanding += t;
      if (st === 'overdue') sums.overdue += t;
    });

    const list = state.invoices.filter((inv) => filter === 'all' || statusOf(inv) === filter);

    app.innerHTML = `
      <div class="stats">
        <div class="stat"><div class="label">Outstanding</div><div class="value">${money(sums.outstanding, cur)}</div></div>
        <div class="stat"><div class="label">Overdue</div><div class="value">${money(sums.overdue, cur)}</div></div>
        <div class="stat"><div class="label">Paid</div><div class="value">${money(sums.paid, cur)}</div></div>
        <div class="stat"><div class="label">Invoices</div><div class="value">${state.invoices.length}</div></div>
      </div>
      <div class="card">
        <div class="row between" style="margin-bottom:12px">
          <select id="filter" style="width:auto">
            ${['all', 'draft', 'sent', 'overdue', 'paid'].map((f) =>
              `<option value="${f}" ${f === filter ? 'selected' : ''}>${f[0].toUpperCase() + f.slice(1)}</option>`).join('')}
          </select>
          <button class="primary" id="new-invoice">+ New invoice</button>
        </div>
        ${list.length ? `
        <table>
          <thead><tr><th>Number</th><th>Client</th><th>Issued</th><th>Due</th><th>Status</th><th class="num">Total</th></tr></thead>
          <tbody>
            ${list.map((inv) => {
              const c = clientById(inv.clientId);
              const st = statusOf(inv);
              return `<tr class="clickable" data-id="${esc(inv.id)}">
                <td><strong>${esc(inv.number)}</strong></td>
                <td>${c ? esc(c.name) : '<span class="muted">No client</span>'}</td>
                <td>${fmtDate(inv.issueDate)}</td>
                <td>${fmtDate(inv.dueDate)}</td>
                <td><span class="badge ${st}">${st}</span></td>
                <td class="num">${money(totals(inv).total, inv.currency)}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>` : `<div class="empty">${state.invoices.length ? 'No invoices match this filter.' : 'No invoices yet. Create your first one.'}</div>`}
      </div>`;

    app.querySelector('#filter').onchange = (e) => { filter = e.target.value; renderInvoices(); };
    app.querySelector('#new-invoice').onclick = () => go('#/invoice/' + newInvoice().id + '/edit');
    app.querySelectorAll('tr[data-id]').forEach((tr) => tr.onclick = () => go('#/invoice/' + tr.dataset.id));
  }

  // ---------- Invoice editor ----------

  function renderEditor(inv) {
    app.innerHTML = `
      <div class="row between no-print" style="margin-bottom:16px">
        <button class="link" id="back">← All invoices</button>
        <div class="row">
          <button class="danger" id="delete">Delete</button>
          <button class="primary" id="done">Save &amp; preview</button>
        </div>
      </div>
      <div class="card">
        <div class="grid">
          <label>Invoice number<input data-f="number" value="${esc(inv.number)}"></label>
          <label>Client
            <select data-f="clientId">
              <option value="">— Select client —</option>
              ${state.clients.map((c) => `<option value="${esc(c.id)}" ${c.id === inv.clientId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
            </select>
          </label>
          <label>Issue date<input type="date" data-f="issueDate" value="${esc(inv.issueDate)}"></label>
          <label>Due date<input type="date" data-f="dueDate" value="${esc(inv.dueDate)}"></label>
          <label>Status
            <select data-f="status">
              ${['draft', 'sent', 'paid'].map((s) => `<option ${s === inv.status ? 'selected' : ''}>${s}</option>`).join('')}
            </select>
          </label>
          <label>Currency<input data-f="currency" maxlength="3" value="${esc(inv.currency)}"></label>
        </div>
        ${state.clients.length ? '' : '<p class="muted">Tip: add clients on the <a href="#/clients">Clients</a> tab first.</p>'}
      </div>

      <div class="card">
        <table class="items">
          <thead><tr><th style="width:55%">Description</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Amount</th><th></th></tr></thead>
          <tbody id="items"></tbody>
        </table>
        <button class="link" id="add-item" style="margin-top:8px">+ Add line</button>

        <div class="row" style="margin-top:20px; align-items:flex-start">
          <div class="grid" style="flex:1; max-width:360px">
            <label>Discount (amount)<input type="number" step="0.01" min="0" data-f="discount" value="${esc(inv.discount)}"></label>
            <label>Tax rate (%)<input type="number" step="0.01" min="0" data-f="taxRate" value="${esc(inv.taxRate)}"></label>
          </div>
          <div class="totals" id="totals"></div>
        </div>
      </div>

      <div class="card">
        <label>Notes / payment instructions<textarea data-f="notes">${esc(inv.notes)}</textarea></label>
      </div>`;

    const itemsEl = app.querySelector('#items');
    const totalsEl = app.querySelector('#totals');

    function drawTotals() {
      const t = totals(inv);
      totalsEl.innerHTML = `
        <div><span>Subtotal</span><span>${money(t.subtotal, inv.currency)}</span></div>
        ${t.discount ? `<div><span>Discount</span><span>−${money(t.discount, inv.currency)}</span></div>` : ''}
        <div><span>Tax (${num(inv.taxRate)}%)</span><span>${money(t.tax, inv.currency)}</span></div>
        <div class="grand"><span>Total</span><span>${money(t.total, inv.currency)}</span></div>`;
      itemsEl.querySelectorAll('tr').forEach((tr, i) => {
        const it = inv.items[i];
        tr.querySelector('.amount').textContent = money(num(it.qty) * num(it.price), inv.currency);
      });
    }

    function drawItems() {
      itemsEl.innerHTML = inv.items.map((it, i) => `
        <tr data-i="${i}">
          <td><input data-k="description" value="${esc(it.description)}" placeholder="Service or product"></td>
          <td><input data-k="qty" type="number" step="any" min="0" value="${esc(it.qty)}" style="width:80px;text-align:right"></td>
          <td><input data-k="price" type="number" step="0.01" min="0" value="${esc(it.price)}" style="width:110px;text-align:right"></td>
          <td class="num amount"></td>
          <td><button class="link danger" data-remove="${i}" title="Remove line">✕</button></td>
        </tr>`).join('');
      drawTotals();
    }

    itemsEl.addEventListener('input', (e) => {
      const tr = e.target.closest('tr');
      const k = e.target.dataset.k;
      if (!tr || !k) return;
      const it = inv.items[+tr.dataset.i];
      it[k] = k === 'description' ? e.target.value : num(e.target.value);
      save(); drawTotals();
    });
    itemsEl.addEventListener('click', (e) => {
      const i = e.target.dataset.remove;
      if (i === undefined) return;
      inv.items.splice(+i, 1);
      if (!inv.items.length) inv.items.push({ description: '', qty: 1, price: 0 });
      save(); drawItems();
    });

    app.querySelectorAll('[data-f]').forEach((el) => {
      el.addEventListener('input', () => {
        const f = el.dataset.f;
        let v = el.value;
        if (f === 'discount' || f === 'taxRate') v = num(v);
        if (f === 'currency') v = v.toUpperCase();
        inv[f] = v;
        if (f === 'issueDate' && v) inv.dueDate = app.querySelector('[data-f=dueDate]').value = addDays(v, num(state.settings.paymentTerms));
        save(); drawTotals();
      });
    });

    app.querySelector('#add-item').onclick = () => {
      inv.items.push({ description: '', qty: 1, price: 0 });
      save(); drawItems();
      itemsEl.querySelector('tr:last-child input').focus();
    };
    app.querySelector('#back').onclick = () => go('#/invoices');
    app.querySelector('#done').onclick = () => go('#/invoice/' + inv.id);
    app.querySelector('#delete').onclick = () => {
      if (!confirm(`Delete invoice ${inv.number}? This cannot be undone.`)) return;
      state.invoices = state.invoices.filter((x) => x.id !== inv.id);
      save(); go('#/invoices');
    };

    drawItems();
  }

  // ---------- Invoice preview / print ----------

  function renderPreview(inv) {
    const s = state.settings;
    const c = clientById(inv.clientId);
    const t = totals(inv);
    const st = statusOf(inv);

    app.innerHTML = `
      <div class="row between no-print" style="margin-bottom:16px">
        <button class="link" id="back">← All invoices</button>
        <div class="row">
          <span class="badge ${st}">${st}</span>
          ${inv.status !== 'paid' ? `<button id="mark">${inv.status === 'draft' ? 'Mark as sent' : 'Mark as paid'}</button>` : ''}
          <button id="duplicate">Duplicate</button>
          <button id="edit">Edit</button>
          <button class="primary" id="print">Print / Save PDF</button>
        </div>
      </div>
      <div class="invoice-doc">
        <div class="head">
          <div>
            <h2>INVOICE</h2>
            <div class="muted">${esc(inv.number)}</div>
          </div>
          <div style="text-align:right">
            <div><span class="muted">Issued:</span> ${fmtDate(inv.issueDate)}</div>
            <div><span class="muted">Due:</span> ${fmtDate(inv.dueDate)}</div>
          </div>
        </div>
        <div class="parties">
          <div>
            <h4>From</h4>
            <strong>${esc(s.name) || '<span class="muted no-print">Set your business details in Settings</span>'}</strong>
            <div class="pre">${esc(s.address)}</div>
            ${s.email ? `<div>${esc(s.email)}</div>` : ''}
            ${s.phone ? `<div>${esc(s.phone)}</div>` : ''}
            ${s.taxId ? `<div class="muted">Tax ID: ${esc(s.taxId)}</div>` : ''}
          </div>
          <div style="text-align:right">
            <h4>Bill to</h4>
            ${c ? `<strong>${esc(c.name)}</strong>
              <div class="pre">${esc(c.address)}</div>
              ${c.email ? `<div>${esc(c.email)}</div>` : ''}` : '<span class="muted">—</span>'}
          </div>
        </div>
        <table>
          <thead><tr><th>Description</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Amount</th></tr></thead>
          <tbody>
            ${inv.items.map((it) => `<tr>
              <td>${esc(it.description)}</td>
              <td class="num">${num(it.qty)}</td>
              <td class="num">${money(num(it.price), inv.currency)}</td>
              <td class="num">${money(num(it.qty) * num(it.price), inv.currency)}</td>
            </tr>`).join('')}
          </tbody>
        </table>
        <div class="totals" style="margin-top:16px">
          <div><span>Subtotal</span><span>${money(t.subtotal, inv.currency)}</span></div>
          ${t.discount ? `<div><span>Discount</span><span>−${money(t.discount, inv.currency)}</span></div>` : ''}
          <div><span>Tax (${num(inv.taxRate)}%)</span><span>${money(t.tax, inv.currency)}</span></div>
          <div class="grand"><span>Total due</span><span>${money(t.total, inv.currency)}</span></div>
        </div>
        ${inv.notes ? `<div class="notes pre">${esc(inv.notes)}</div>` : ''}
      </div>`;

    app.querySelector('#back').onclick = () => go('#/invoices');
    app.querySelector('#edit').onclick = () => go('#/invoice/' + inv.id + '/edit');
    app.querySelector('#print').onclick = () => {
      const prev = document.title;
      document.title = inv.number; // used as the default PDF file name
      window.print();
      document.title = prev;
    };
    app.querySelector('#duplicate').onclick = () => {
      const copy = newInvoice();
      Object.assign(copy, {
        clientId: inv.clientId, currency: inv.currency, taxRate: inv.taxRate,
        discount: inv.discount, notes: inv.notes,
        items: inv.items.map((it) => Object.assign({}, it)),
      });
      save(); go('#/invoice/' + copy.id + '/edit');
    };
    const mark = app.querySelector('#mark');
    if (mark) mark.onclick = () => {
      inv.status = inv.status === 'draft' ? 'sent' : 'paid';
      if (inv.status === 'paid') inv.paidDate = today();
      save(); renderPreview(inv);
    };
  }

  // ---------- Clients ----------

  function renderClients(editId) {
    const editing = editId === 'new' ? { id: '', name: '', email: '', address: '' } : clientById(editId);

    app.innerHTML = `
      ${editing ? `
      <div class="card">
        <h3 style="margin-top:0">${editing.id ? 'Edit client' : 'New client'}</h3>
        <form id="client-form" class="grid">
          <label>Name<input name="name" required value="${esc(editing.name)}"></label>
          <label>Email<input name="email" type="email" value="${esc(editing.email)}"></label>
          <label style="grid-column:1/-1">Address<textarea name="address">${esc(editing.address)}</textarea></label>
          <div class="row" style="grid-column:1/-1">
            <button class="primary" type="submit">Save client</button>
            <button type="button" id="cancel">Cancel</button>
            ${editing.id ? '<button type="button" class="danger" id="delete" style="margin-left:auto">Delete</button>' : ''}
          </div>
        </form>
      </div>` : ''}
      <div class="card">
        <div class="row between" style="margin-bottom:12px">
          <strong>Clients</strong>
          <button class="primary" id="new-client">+ New client</button>
        </div>
        ${state.clients.length ? `
        <table>
          <thead><tr><th>Name</th><th>Email</th><th class="num">Invoices</th><th class="num">Billed</th></tr></thead>
          <tbody>
            ${state.clients.map((c) => {
              const invs = state.invoices.filter((i) => i.clientId === c.id);
              const billed = invs.filter((i) => i.currency === state.settings.currency)
                .reduce((s, i) => s + totals(i).total, 0);
              return `<tr class="clickable" data-id="${esc(c.id)}">
                <td><strong>${esc(c.name)}</strong></td><td>${esc(c.email)}</td>
                <td class="num">${invs.length}</td><td class="num">${money(billed)}</td></tr>`;
            }).join('')}
          </tbody>
        </table>` : '<div class="empty">No clients yet.</div>'}
      </div>`;

    app.querySelector('#new-client').onclick = () => go('#/clients/new');
    app.querySelectorAll('tr[data-id]').forEach((tr) => tr.onclick = () => go('#/clients/' + tr.dataset.id));

    if (!editing) return;
    const form = app.querySelector('#client-form');
    form.elements['name'].focus();
    form.onsubmit = (e) => {
      e.preventDefault();
      const data = { name: form.elements['name'].value.trim(), email: form.email.value.trim(), address: form.address.value.trim() };
      if (editing.id) Object.assign(editing, data);
      else state.clients.push(Object.assign({ id: uid() }, data));
      state.clients.sort((a, b) => a.name.localeCompare(b.name));
      save(); go('#/clients');
    };
    app.querySelector('#cancel').onclick = () => go('#/clients');
    const del = app.querySelector('#delete');
    if (del) del.onclick = () => {
      const count = state.invoices.filter((i) => i.clientId === editing.id).length;
      const msg = count ? `${editing.name} has ${count} invoice(s). Delete the client anyway? The invoices will be kept.`
        : `Delete ${editing.name}?`;
      if (!confirm(msg)) return;
      state.clients = state.clients.filter((c) => c.id !== editing.id);
      save(); go('#/clients');
    };
  }

  // ---------- Settings ----------

  function renderSettings() {
    const s = state.settings;
    const field = (k, label, type = 'text', extra = '') =>
      `<label>${label}<input name="${k}" type="${type}" value="${esc(s[k])}" ${extra}></label>`;

    app.innerHTML = `
      <form class="card" id="settings-form">
        <h3 style="margin-top:0">Your business</h3>
        <div class="grid">
          ${field('name', 'Business name')}
          ${field('email', 'Email', 'email')}
          ${field('phone', 'Phone')}
          ${field('taxId', 'Tax / VAT ID')}
          <label style="grid-column:1/-1">Address<textarea name="address">${esc(s.address)}</textarea></label>
        </div>
        <h3>Invoice defaults</h3>
        <div class="grid">
          ${field('currency', 'Currency (ISO code)', 'text', 'maxlength="3"')}
          ${field('taxRate', 'Tax rate (%)', 'number', 'step="0.01" min="0"')}
          ${field('paymentTerms', 'Payment terms (days)', 'number', 'min="0"')}
          ${field('prefix', 'Number prefix')}
          ${field('nextNumber', 'Next invoice number', 'number', 'min="1"')}
          <label style="grid-column:1/-1">Default notes<textarea name="notes">${esc(s.notes)}</textarea></label>
        </div>
        <div class="row" style="margin-top:16px">
          <button class="primary" type="submit">Save settings</button>
          <span class="muted" id="saved"></span>
        </div>
      </form>
      <div class="card">
        <h3 style="margin-top:0">Your data</h3>
        <p class="muted">Everything is stored in this browser only. Export a backup regularly, or to move to another device.</p>
        <div class="row">
          <button id="export">Export backup (JSON)</button>
          <label class="btn" style="flex-direction:row;color:var(--text)">Import backup<input type="file" id="import" accept="application/json" hidden></label>
          <button class="danger" id="reset" style="margin-left:auto">Erase all data</button>
        </div>
      </div>`;

    const form = app.querySelector('#settings-form');
    form.onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(form);
      for (const [k, v] of fd.entries()) s[k] = ['taxRate', 'paymentTerms', 'nextNumber'].includes(k) ? num(v) : v.trim();
      s.currency = (s.currency || 'USD').toUpperCase();
      s.nextNumber = Math.max(1, Math.floor(s.nextNumber));
      save();
      app.querySelector('#saved').textContent = 'Saved.';
    };

    app.querySelector('#export').onclick = () => {
      const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `in-voice-in-backup-${today()}.json`;
      a.click();
      URL.revokeObjectURL(a.href);
    };
    app.querySelector('#import').onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        if (!data || !Array.isArray(data.invoices) || !Array.isArray(data.clients)) throw new Error('Not a backup file');
        if (!confirm('Replace all current data with this backup?')) return;
        localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
        state = load();
        go('#/invoices');
      } catch (err) {
        alert('Could not import: ' + err.message);
      }
    };
    app.querySelector('#reset').onclick = () => {
      if (!confirm('Erase all invoices, clients and settings from this browser?')) return;
      state = defaultState();
      save(); go('#/invoices');
    };
  }

  route();
})();
