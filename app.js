/* In-Voice-In: a small invoicing app.
 * Data is cached in the browser (localStorage). When the page is hosted as a Claude artifact,
 * it is also synced to private per-user cloud storage, so it follows you between devices. */
(function () {
  'use strict';

  const STORAGE_KEY = 'in-voice-in:v1';
  const app = document.getElementById('app');
  const HOSTED = !!(window.claude && typeof window.claude.use === 'function');
  const TOUCH = window.matchMedia && matchMedia('(pointer: coarse)').matches;

  // Installed / GitHub Pages version: cache the app so it opens offline.
  if (!HOSTED && 'serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
  }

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

  function normalize(data) {
    const base = defaultState();
    data = data || {};
    return {
      settings: Object.assign(base.settings, data.settings),
      clients: Array.isArray(data.clients) ? data.clients : [],
      invoices: Array.isArray(data.invoices) ? data.invoices : [],
    };
  }

  function loadLocal() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? normalize(JSON.parse(raw)) : defaultState();
    } catch (e) {
      return defaultState();
    }
  }

  let state = loadLocal();

  function save() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) { /* storage unavailable */ }
    cloud.schedule();
  }

  // ---------- Cloud sync (hosted only) ----------
  // Layout: data/users/<id>/profile  -> { settings, clients }
  //         data/users/<id>/inv_<x>  -> one invoice per document

  const cloud = {
    col: null,          // the viewer's private collection, once connected
    ready: false,       // first load from the cloud has finished
    synced: new Map(),  // docId -> JSON last written/read
    timer: null,
    flushing: false,
    again: false,

    docsFromState() {
      const m = new Map();
      m.set('profile', { settings: state.settings, clients: state.clients });
      state.invoices.forEach((inv) => m.set('inv_' + inv.id, inv));
      return m;
    },

    stateFromDocs(docs) {
      let profile = {};
      const invoices = [];
      docs.forEach((d) => {
        const body = d.data();
        if (d.id === 'profile') profile = body;
        else if (d.id.startsWith('inv_') && body && body.id) invoices.push(JSON.parse(JSON.stringify(body)));
      });
      // Newest first (by issue date, then number)
      invoices.sort((a, b) => (b.issueDate || '').localeCompare(a.issueDate || '') || (b.number || '').localeCompare(a.number || ''));
      return normalize({ settings: profile.settings, clients: JSON.parse(JSON.stringify(profile.clients || [])), invoices });
    },

    async connect() {
      if (!HOSTED) return setStatus('local');
      setStatus('syncing');
      const timeout = setTimeout(() => { if (!this.ready) setStatus('offline'); }, 10000);
      try {
        const [db, user] = await Promise.all([window.claude.use('db'), window.claude.use('user')]);
        const id = db && user ? await user.id() : null;
        if (!id) { clearTimeout(timeout); return setStatus('local'); }
        this.col = db.collection('data/users/' + id);
        await this.pull(true);
        clearTimeout(timeout);
      } catch (e) {
        clearTimeout(timeout);
        console.error('Cloud sync unavailable', e);
        setStatus('offline');
      }
    },

    async pull(initial) {
      const snap = await this.col.get();
      if (snap.empty) {
        // Nothing in the cloud yet: upload whatever is on this device.
        this.ready = true;
        if (initial && (state.invoices.length || state.clients.length || state.settings.name)) this.schedule(0);
        else setStatus('saved');
        return;
      }
      state = this.stateFromDocs(snap.docs);
      this.synced = new Map(snap.docs.map((d) => [d.id, JSON.stringify(d.data())]));
      try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch (e) { /* ignore */ }
      this.ready = true;
      setStatus('saved');
      route();
    },

    schedule(delay) {
      if (!this.col || !this.ready) return;
      setStatus('saving');
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.flush(), delay == null ? 700 : delay);
    },

    async flush() {
      if (this.flushing) { this.again = true; return; }
      this.flushing = true;
      try {
        const want = this.docsFromState();
        for (const [docId, body] of want) {
          const json = JSON.stringify(body);
          if (this.synced.get(docId) === json) continue;
          await this.write(() => this.col.doc(docId).set(JSON.parse(json)));
          this.synced.set(docId, json);
        }
        for (const docId of [...this.synced.keys()]) {
          if (want.has(docId)) continue;
          await this.write(() => this.col.doc(docId).delete());
          this.synced.delete(docId);
        }
        setStatus('saved');
      } catch (e) {
        console.error('Cloud save failed', e);
        setStatus(e && e.code === 'quota_exceeded' ? 'full' : 'error');
      } finally {
        this.flushing = false;
        if (this.again) { this.again = false; this.flush(); }
      }
    },

    async write(fn) {
      try { return await fn(); } catch (e) {
        if (e && e.code === 'unavailable') {
          await new Promise((r) => setTimeout(r, 500 + Math.random() * 1000));
          return fn();
        }
        throw e;
      }
    },

    // Pick up changes made on another device when this one comes back to the foreground.
    async refresh() {
      if (!this.col || !this.ready || this.flushing || status !== 'saved') return; // never drop unsaved edits
      if (currentPath().split('/')[2] === 'edit' || document.querySelector('.modal')) return;
      try { await this.pull(false); } catch (e) { /* keep local copy */ }
    },
  };

  let status = 'local';
  const STATUS_TEXT = {
    local: 'Saved on this device',
    syncing: 'Loading…',
    saving: 'Saving…',
    saved: 'Saved',
    offline: 'Offline: saved on this device',
    error: 'Couldn’t save to the cloud: saved on this device',
    full: 'Cloud storage is full',
  };
  function setStatus(s) {
    status = s;
    const el = document.getElementById('sync');
    if (el) { el.textContent = STATUS_TEXT[s]; el.dataset.s = s; }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') cloud.refresh();
  });

  // ---------- Icons (inline SVG, Lucide-style, 2px stroke) ----------

  const ICON = {
    plus: '<path d="M12 5v14M5 12h14"/>',
    back: '<path d="m15 18-6-6 6-6"/>',
    x: '<path d="M18 6 6 18M6 6l12 12"/>',
    trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>',
    edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
    copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>',
    download: '<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    send: '<path d="M22 2 11 13M22 2l-7 20-4-9-9-4z"/>',
  };
  const icon = (name) => `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICON[name]}</svg>`;

  // ---------- Dialogs (the hosted viewer blocks alert/confirm) ----------

  function ask(message, okLabel, danger) {
    return new Promise((resolve) => {
      const opener = document.activeElement;
      const wrap = document.createElement('div');
      wrap.className = 'modal';
      wrap.innerHTML = `<div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="dlg-msg">
        <p id="dlg-msg">${esc(message)}</p>
        <div class="row" style="justify-content:flex-end">
          <button data-a="no">Cancel</button>
          <button data-a="yes" class="${danger ? 'danger-solid' : 'primary'}">${esc(okLabel || 'OK')}</button>
        </div></div>`;
      const done = (v) => {
        wrap.remove();
        document.removeEventListener('keydown', onKey, true);
        if (opener && opener.focus) opener.focus();
        resolve(v);
      };
      const onKey = (e) => {
        if (e.key === 'Escape') { e.preventDefault(); done(false); }
        if (e.key === 'Tab') { // keep focus inside the dialog
          const btns = [...wrap.querySelectorAll('button')];
          const i = btns.indexOf(document.activeElement);
          e.preventDefault();
          btns[(i + (e.shiftKey ? btns.length - 1 : 1)) % btns.length].focus();
        }
      };
      wrap.addEventListener('click', (e) => {
        if (e.target === wrap) return done(false);
        const a = e.target.dataset.a;
        if (a) done(a === 'yes');
      });
      document.addEventListener('keydown', onKey, true);
      document.body.appendChild(wrap);
      wrap.querySelector(danger ? '[data-a=no]' : '[data-a=yes]').focus();
    });
  }

  // Toasts live in an aria-live region so screen readers announce them.
  function toast(message, action) {
    const region = document.getElementById('toasts');
    region.querySelectorAll('.toast').forEach((x) => x.remove());
    const t = document.createElement('div');
    t.className = 'toast';
    const span = document.createElement('span');
    span.textContent = message;
    t.appendChild(span);
    let timer;
    if (action) {
      const b = document.createElement('button');
      b.textContent = action.label;
      b.onclick = () => { clearTimeout(timer); t.remove(); action.onClick(); };
      t.appendChild(b);
    }
    region.appendChild(t);
    timer = setTimeout(() => t.remove(), action ? 7000 : 3500);
  }

  // Remove an item from a list and offer Undo instead of asking "Are you sure?".
  function removeWithUndo(list, item, message, after) {
    const idx = state[list].indexOf(item);
    if (idx < 0) return;
    state[list].splice(idx, 1);
    save();
    after();
    toast(message, {
      label: 'Undo',
      onClick: () => {
        state[list].splice(Math.min(idx, state[list].length), 0, item);
        save();
        route();
      },
    });
  }

  // ---------- Files: PDF and backup ----------

  let downloadsP = null;
  const getDownloads = () => HOSTED ? (downloadsP = downloadsP || window.claude.use('downloads')) : Promise.resolve(null);

  async function saveFile(filename, data, mime) {
    if (HOSTED) {
      const dl = await getDownloads();
      if (!dl) { toast('Downloads aren’t available here.'); return false; }
      try {
        await dl.save({ filename, data });
        return true;
      } catch (e) {
        if (e && e.code === 'declined') return false;
        if (e && e.code === 'host_unavailable') toast('This app can’t save files. Open the page in a browser to download it.');
        else toast('Couldn’t save the file' + (e && e.message ? ': ' + e.message : '.'));
        return false;
      }
    }
    const blob = data instanceof Blob ? data : new Blob([data], { type: mime });
    // On phones, the share sheet is the natural way to save, email or message a file.
    if (TOUCH && navigator.canShare) {
      const file = new File([blob], filename, { type: mime });
      if (navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: filename });
          return true;
        } catch (e) {
          if (e && e.name === 'AbortError') return false; // the user closed the share sheet
        }
      }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    return true;
  }

  let pdfLib = null;
  function loadPdfLib() {
    if (window.jspdf) return Promise.resolve(window.jspdf.jsPDF);
    const sources = [
      'https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js',
      'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
    ];
    const tryLoad = (i) => new Promise((resolve, reject) => {
      if (i >= sources.length) return reject(new Error('the PDF library couldn’t be loaded. Check your connection.'));
      const s = document.createElement('script');
      s.src = sources[i];
      s.onload = () => window.jspdf ? resolve(window.jspdf.jsPDF) : tryLoad(i + 1).then(resolve, reject);
      s.onerror = () => { s.remove(); tryLoad(i + 1).then(resolve, reject); };
      document.head.appendChild(s);
    });
    pdfLib = pdfLib || tryLoad(0).catch((e) => { pdfLib = null; throw e; });
    return pdfLib;
  }

  // The PDF's built-in fonts only cover Western European characters.
  const WINANSI = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
  const pdfText = (v) => String(v == null ? '' : v)
    .replace(/[\u00a0\u202f\u2009]/g, ' ').replace(/\u2212/g, '-')
    .replace(/[^\n\x20-\xff]/g, (c) => WINANSI.includes(c) ? c : '?');

  // Draws the invoice with real text, so it looks the same from any device.
  async function invoicePdf(inv) {
    const JsPDF = await loadPdfLib();
    const s = state.settings;
    const c = clientById(inv.clientId);
    const t = totals(inv);
    const letter = ['USD', 'CAD'].includes((inv.currency || '').toUpperCase());
    const pdf = new JsPDF({ unit: 'mm', format: letter ? 'letter' : 'a4' });
    const W = pdf.internal.pageSize.getWidth();
    const H = pdf.internal.pageSize.getHeight();
    const M = 18;
    const R = W - M;
    const ink = [29, 35, 48], muted = [107, 114, 128], line = [227, 230, 235];
    const m = (n) => pdfText(money(n, inv.currency));

    const text = (str, x, y, o = {}) => {
      pdf.setFont('helvetica', o.bold ? 'bold' : 'normal');
      pdf.setFontSize(o.size || 10);
      pdf.setTextColor(...(o.color || ink));
      pdf.text(pdfText(str), x, y, { align: o.align || 'left' });
    };
    const lines = (str, width, size) => {
      pdf.setFontSize(size || 10);
      return str ? pdf.splitTextToSize(pdfText(str), width) : [];
    };
    const block = (arr, x, y, align) => { arr.forEach((l, k) => text(l, x, y + k * 4.6, { align })); return y + arr.length * 4.6; };

    // Heading
    text('INVOICE', M, 26, { bold: true, size: 22 });
    text(inv.number, M, 33, { color: muted });
    text('Issued: ' + fmtDate(inv.issueDate), R, 24, { align: 'right' });
    text('Due: ' + fmtDate(inv.dueDate), R, 29.5, { align: 'right' });

    // Parties
    let y = 48;
    const half = (W - 2 * M) / 2 - 6;
    text('FROM', M, y, { size: 8, bold: true, color: muted });
    text('BILL TO', R, y, { size: 8, bold: true, color: muted, align: 'right' });
    y += 5.5;
    const from = [s.address, s.email, s.phone, s.taxId ? 'Tax ID: ' + s.taxId : ''].filter(Boolean).join('\n');
    const to = c ? [c.address, c.email].filter(Boolean).join('\n') : '';
    text(s.name || '', M, y, { bold: true });
    if (c) text(c.name, R, y, { bold: true, align: 'right' });
    const yl = block(lines(from, half), M, y + 5);
    const yr = block(lines(to, half), R, y + 5, 'right');
    y = Math.max(yl, yr) + 10;

    // Line items
    const cQty = R - 62, cPrice = R - 30, descW = cQty - M - 18;
    const header = () => {
      text('DESCRIPTION', M, y, { size: 8, bold: true, color: muted });
      text('QTY', cQty, y, { size: 8, bold: true, color: muted, align: 'right' });
      text('PRICE', cPrice, y, { size: 8, bold: true, color: muted, align: 'right' });
      text('AMOUNT', R, y, { size: 8, bold: true, color: muted, align: 'right' });
      y += 3; pdf.setDrawColor(...line); pdf.line(M, y, R, y); y += 6;
    };
    header();
    inv.items.forEach((it) => {
      const d = lines(it.description || ' ', descW);
      if (y + d.length * 4.6 > H - 24) { pdf.addPage(); y = 22; header(); }
      block(d, M, y);
      text(String(num(it.qty)), cQty, y, { align: 'right' });
      text(m(num(it.price)), cPrice, y, { align: 'right' });
      text(m(num(it.qty) * num(it.price)), R, y, { align: 'right' });
      y += d.length * 4.6 + 1.5; pdf.line(M, y, R, y); y += 6;
    });

    // Totals
    if (y > H - 50) { pdf.addPage(); y = 22; }
    y += 2;
    const tx = R - 70;
    const row = (label, value, bold) => { text(label, tx, y, { bold }); text(value, R, y, { bold, align: 'right' }); y += 6; };
    row('Subtotal', m(t.subtotal));
    if (t.discount) row('Discount', '-' + m(t.discount));
    row('Tax (' + num(inv.taxRate) + '%)', m(t.tax));
    pdf.setDrawColor(...ink); pdf.setLineWidth(0.6); pdf.line(tx, y - 3, R, y - 3); pdf.setLineWidth(0.2);
    y += 2.5;
    text('Total due', tx, y, { bold: true, size: 12 }); text(m(t.total), R, y, { bold: true, size: 12, align: 'right' });

    // Notes
    if (inv.notes) {
      y += 14;
      const n = lines(inv.notes, W - 2 * M);
      if (y + n.length * 4.6 > H - 15) { pdf.addPage(); y = 22; }
      block(n, M, y);
    }
    return pdf.output('blob');
  }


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

  // Standalone: routes live in the URL hash (#/invoice/abc). Hosted: the viewer only passes plain
  // #names through, so routes are kept in memory instead.
  let memPath = '#/invoices';
  const currentPath = () => HOSTED ? memPath : (location.hash || '#/invoices');
  function go(hash) {
    if (HOSTED) { memPath = hash; route(); } else location.hash = hash;
  }

  function route() {
    const parts = currentPath().replace(/^#\/?/, '').split('/');
    const view = parts[0] || 'invoices';
    document.querySelectorAll('.tabs button').forEach((b) => {
      const on = b.dataset.view === (view === 'invoice' ? 'invoices' : view);
      b.classList.toggle('active', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    document.body.dataset.view = view === 'invoice' ? (parts[2] === 'edit' ? 'editor' : 'preview') : view;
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

  document.querySelectorAll('.tabs button').forEach((b) =>
    b.addEventListener('click', () => go('#/' + b.dataset.view)));
  if (!HOSTED) window.addEventListener('hashchange', route);
  app.addEventListener('click', (e) => {
    const link = e.target.closest('[data-go]');
    if (link) {
      e.preventDefault();
      go(link.dataset.go === 'new' ? '#/invoice/' + newInvoice().id + '/edit' : link.dataset.go);
    }
  });
  app.addEventListener('keydown', (e) => {
    const row = e.target.closest('tr[data-id]');
    if (row && e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); row.click(); }
  });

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
        <div class="stat ${sums.overdue > 0 ? 'overdue' : ''}"><div class="label">Overdue</div><div class="value">${money(sums.overdue, cur)}</div></div>
        <div class="stat"><div class="label">Paid</div><div class="value">${money(sums.paid, cur)}</div></div>
        <div class="stat"><div class="label">Invoices</div><div class="value">${state.invoices.length}</div></div>
      </div>
      <div class="card">
        <div class="row between" style="margin-bottom:12px">
          <select id="filter" style="width:auto">
            ${['all', 'draft', 'sent', 'overdue', 'paid'].map((f) =>
              `<option value="${f}" ${f === filter ? 'selected' : ''}>${f[0].toUpperCase() + f.slice(1)}</option>`).join('')}
          </select>
          <button class="primary" id="new-invoice">${icon('plus')}New invoice</button>
        </div>
        ${list.length ? `
        <table class="list inv-list">
          <thead><tr><th>Number</th><th>Client</th><th>Issued</th><th>Due</th><th>Status</th><th class="num">Total</th></tr></thead>
          <tbody>
            ${list.map((inv) => {
              const c = clientById(inv.clientId);
              const st = statusOf(inv);
              return `<tr class="clickable" data-id="${esc(inv.id)}" tabindex="0" role="link"
                aria-label="${esc(inv.number)}, ${c ? esc(c.name) : 'no client'}, ${st}, ${esc(money(totals(inv).total, inv.currency))}">
                <td><strong>${esc(inv.number)}</strong></td>
                <td>${c ? esc(c.name) : '<span class="muted">No client</span>'}</td>
                <td>${fmtDate(inv.issueDate)}</td>
                <td>${fmtDate(inv.dueDate)}</td>
                <td><span class="badge ${st}">${st}</span></td>
                <td class="num">${money(totals(inv).total, inv.currency)}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>` : state.invoices.length ? '<div class="empty">No invoices match this filter.</div>' : onboarding()}
      </div>`;

    app.querySelector('#filter').onchange = (e) => { filter = e.target.value; renderInvoices(); };
    app.querySelector('#new-invoice').onclick = () => go('#/invoice/' + newInvoice().id + '/edit');
    app.querySelectorAll('tr[data-id]').forEach((tr) => tr.onclick = () => go('#/invoice/' + tr.dataset.id));
  }

  function onboarding() {
    const steps = [
      { done: !!state.settings.name, label: 'Add your business details', hint: 'Your name and address appear on every invoice.', go: '#/settings' },
      { done: state.clients.length > 0, label: 'Add a client', hint: 'Who you’re billing.', go: '#/clients/new' },
      { done: false, label: 'Create your first invoice', hint: 'Line items, tax and due date. You can download it as a PDF.', go: 'new' },
    ];
    return `<div class="onboard">
      <h2>Get set up in three steps</h2>
      <ol>${steps.map((st, i) => `<li class="${st.done ? 'done' : ''}">
        <span class="step-n" aria-hidden="true">${st.done ? icon('check') : i + 1}</span>
        <div><strong>${st.label}</strong><span class="muted">${st.hint}</span></div>
        ${st.done ? '<span class="sr-only">Done</span>' : st.go ? `<button data-go="${st.go}">Start</button>` : ''}
      </li>`).join('')}</ol>
    </div>`;
  }

  // ---------- Invoice editor ----------

  function renderEditor(inv) {
    app.innerHTML = `
      <div class="row between no-print" style="margin-bottom:16px">
        <button class="link" id="back">${icon('back')}All invoices</button>
        <button class="danger" id="delete">${icon('trash')}Delete</button>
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
          <label>Currency<input data-f="currency" maxlength="3" list="currencies" autocapitalize="characters" value="${esc(inv.currency)}"></label>
        </div>
        ${state.clients.length ? '' : '<p class="muted">Tip: add clients on the <a href="#" data-go="#/clients">Clients</a> tab first.</p>'}
      </div>

      <div class="card">
        <table class="items">
          <thead><tr><th style="width:55%">Description</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Amount</th><th></th></tr></thead>
          <tbody id="items"></tbody>
        </table>
        <button class="link" id="add-item" style="margin-top:8px">${icon('plus')}Add line</button>

        <div class="row" style="margin-top:20px; align-items:flex-start">
          <div class="grid" style="flex:1; max-width:360px">
            <label>Discount (amount)<input type="number" inputmode="decimal" step="0.01" min="0" data-f="discount" value="${esc(inv.discount)}"></label>
            <label>Tax rate (%)<input type="number" inputmode="decimal" step="0.01" min="0" data-f="taxRate" value="${esc(inv.taxRate)}"></label>
          </div>
          <div class="totals" id="totals"></div>
        </div>
      </div>

      <div class="card">
        <label>Notes / payment instructions<textarea data-f="notes">${esc(inv.notes)}</textarea></label>
      </div>
      <div class="editbar">
        <div><span class="muted">Total</span> <strong id="bar-total"></strong> <span class="muted saved-note">Changes save automatically</span></div>
        <button class="primary" id="done">Preview</button>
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
      app.querySelector('#bar-total').textContent = money(t.total, inv.currency);
      itemsEl.querySelectorAll('tr').forEach((tr, i) => {
        const it = inv.items[i];
        tr.querySelector('.amount').textContent = money(num(it.qty) * num(it.price), inv.currency);
      });
    }

    function drawItems() {
      itemsEl.innerHTML = inv.items.map((it, i) => `
        <tr data-i="${i}">
          <td><input data-k="description" value="${esc(it.description)}" placeholder="Service or product" aria-label="Line ${i + 1} description"></td>
          <td><input data-k="qty" type="number" inputmode="decimal" step="any" min="0" value="${esc(it.qty)}" class="n qty" aria-label="Line ${i + 1} quantity"></td>
          <td><input data-k="price" type="number" inputmode="decimal" step="0.01" min="0" value="${esc(it.price)}" class="n price" aria-label="Line ${i + 1} price"></td>
          <td class="num amount"></td>
          <td><button class="icon-btn danger" data-remove="${i}" aria-label="Remove line ${i + 1}" title="Remove line">${icon('x')}</button></td>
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
      const btn = e.target.closest('[data-remove]');
      if (!btn) return;
      const i = btn.dataset.remove;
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
    app.querySelector('#delete').onclick = () =>
      removeWithUndo('invoices', inv, `Invoice ${inv.number} deleted`, () => go('#/invoices'));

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
        <button class="link" id="back">${icon('back')}All invoices</button>
        <div class="row actions">
          <span class="badge ${st}">${st}</span>
          ${inv.status !== 'paid' ? `<button id="mark">${inv.status === 'draft' ? icon('send') + 'Mark as sent' : icon('check') + 'Mark as paid'}</button>` : ''}
          <button id="duplicate">${icon('copy')}Duplicate</button>
          <button id="edit">${icon('edit')}Edit</button>
          <button class="primary" id="print">${icon('download')}<span>${!HOSTED && TOUCH && navigator.canShare ? 'Share PDF' : 'Download PDF'}</span></button>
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
    app.querySelector('#print').onclick = async (e) => {
      const btn = e.currentTarget;
      const label = btn.querySelector('span').textContent;
      btn.disabled = true;
      btn.querySelector('span').textContent = 'Preparing PDF…';
      try {
        const blob = await invoicePdf(inv);
        await saveFile(inv.number.replace(/[^\w.-]+/g, '_') + '.pdf', blob, 'application/pdf');
      } catch (err) {
        if (HOSTED) toast('Couldn’t create the PDF: ' + err.message);
        else {
          // Offline before the PDF tool was ever loaded: fall back to the browser's print dialog.
          const prev = document.title;
          document.title = inv.number;
          window.print();
          document.title = prev;
        }
      } finally {
        btn.disabled = false;
        btn.querySelector('span').textContent = label;
      }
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
          <button class="primary" id="new-client">${icon('plus')}New client</button>
        </div>
        ${state.clients.length ? `
        <table class="list client-list">
          <thead><tr><th>Name</th><th>Email</th><th class="num">Invoices</th><th class="num">Billed</th></tr></thead>
          <tbody>
            ${state.clients.map((c) => {
              const invs = state.invoices.filter((i) => i.clientId === c.id);
              const billed = invs.filter((i) => i.currency === state.settings.currency)
                .reduce((s, i) => s + totals(i).total, 0);
              return `<tr class="clickable" data-id="${esc(c.id)}" tabindex="0" role="link" aria-label="${esc(c.name)}">
                <td><strong>${esc(c.name)}</strong></td><td>${esc(c.email)}</td>
                <td class="num">${invs.length}</td><td class="num">${money(billed)}</td></tr>`;
            }).join('')}
          </tbody>
        </table>` : '<div class="empty">No clients yet. Add the people and companies you bill.</div>'}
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
    if (del) del.onclick = () =>
      removeWithUndo('clients', editing, `${editing.name} deleted`, () => go('#/clients'));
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
          ${field('phone', 'Phone', 'tel')}
          ${field('taxId', 'Tax / VAT ID')}
          <label style="grid-column:1/-1">Address<textarea name="address">${esc(s.address)}</textarea></label>
        </div>
        <h3>Invoice defaults</h3>
        <div class="grid">
          ${field('currency', 'Currency (ISO code)', 'text', 'maxlength="3" list="currencies" autocapitalize="characters"')}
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
        <p class="muted">${HOSTED ? 'Your data is saved privately to your account and syncs to any device where you open this page. Only you can see it.' : 'Everything is stored in this browser only.'} Export a backup now and then to keep your own copy.</p>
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

    app.querySelector('#export').onclick = () =>
      saveFile(`in-voice-in-backup-${today()}.json`, JSON.stringify(state, null, 2), 'application/json');
    app.querySelector('#import').onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const data = JSON.parse(await file.text());
        if (!data || !Array.isArray(data.invoices) || !Array.isArray(data.clients)) throw new Error('Not a backup file');
        if (!await ask('Replace all current data with this backup?', 'Replace', true)) return;
        state = normalize(data);
        save();
        toast('Backup imported.');
        go('#/invoices');
      } catch (err) {
        toast('Could not import: ' + err.message);
      } finally {
        e.target.value = '';
      }
    };
    app.querySelector('#reset').onclick = async () => {
      const where = cloud.col ? 'everywhere (this device and the cloud)' : 'from this browser';
      if (!await ask(`Erase all invoices, clients and settings ${where}? This cannot be undone.`, 'Erase all', true)) return;
      state = defaultState();
      save(); go('#/invoices');
    };
  }

  route();
  cloud.connect();
})();
