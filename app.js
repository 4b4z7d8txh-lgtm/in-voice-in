/* Locum GP: invoicing for locum GPs.
 * Log sessions on a calendar, price them by time-of-day rate bands, invoice practices monthly.
 * Data is kept in the browser: localStorage, with a second copy in IndexedDB. When the page is hosted as a Claude artifact,
 * it is also synced to private per-user cloud storage, so it follows you between devices. */
(function () {
  'use strict';

  const STORAGE_KEY = 'in-voice-in:v1';
  const app = document.getElementById('app');
  const HOSTED = !!(window.claude && typeof window.claude.use === 'function');
  const TOUCH = window.matchMedia && matchMedia('(pointer: coarse)').matches;
  // iPhone or iPad, in a browser tab rather than opened from the Home Screen.
  const IOS_TAB = 'standalone' in navigator && !navigator.standalone && TOUCH;

  // The top bar is fixed, so the page is padded by its real height (it wraps on narrow screens).
  const topbar = document.querySelector('.topbar');
  const setTopbarH = () => document.documentElement.style.setProperty('--topbar-h', topbar.offsetHeight + 'px');
  setTopbarH();
  if (window.ResizeObserver) new ResizeObserver(setTopbarH).observe(topbar);
  else window.addEventListener('resize', setTopbarH);

  // Installed / GitHub Pages version: cache the app so it opens offline.
  if (!HOSTED && 'serviceWorker' in navigator && /^https?:$/.test(location.protocol)) {
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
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
  const LOCALE = 'en-GB';
  const dateOf = (iso) => new Date(iso + 'T00:00:00');
  const isoOf = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const fmtDate = (iso) => iso ? dateOf(iso).toLocaleDateString(LOCALE, { year: 'numeric', month: 'short', day: 'numeric' }) : '';
  const fmtDay = (iso) => dateOf(iso).toLocaleDateString(LOCALE, { weekday: 'short', day: 'numeric', month: 'short' });
  const fmtDayLong = (iso) => dateOf(iso).toLocaleDateString(LOCALE, { weekday: 'long', day: 'numeric', month: 'long' });
  const fmtHours = (h) => (Math.round(h * 100) / 100).toLocaleString(LOCALE, { maximumFractionDigits: 2 }) + ' h';

  function money(n, currency) {
    try {
      return new Intl.NumberFormat(LOCALE, { style: 'currency', currency: currency || state.settings.currency || 'GBP' }).format(n);
    } catch (e) {
      return (currency || '') + ' ' + n.toFixed(2);
    }
  }

  // NHS Pension Scheme, freelance GP locum (England & Wales), from the NHS Pensions GP locum
  // Forms A and B. Pensionable pay is 90% of the fee; the practice adds the employer contribution
  // (14.38% of pensionable pay, including the 0.08% levy) to the fee, and the locum forwards it to
  // NHS England/PCSE (or the LHB) with their own tiered employee contribution.
  const PENSION = {
    share: 0.9,
    employer: 0.1438,
    // Tiered employee rates by annualised pensionable pay (bands from 1 April 2025, last
    // published on Form B; the 2026/27 rates are unchanged).
    tiers: [[13259, 5.2], [27797, 6.5], [33868, 8.3], [50845, 9.8], [65190, 10.7], [Infinity, 12.5]],
  };
  const tierFor = (annual) => PENSION.tiers.find(([upTo]) => Math.floor(annual) <= upTo)[1];

  // Form A boxes 1–3 from an invoice's fee (excluding VAT and the employer contribution itself).
  function pensionBoxes(fee) {
    const pay = round2(fee * PENSION.share);
    return { fee: round2(fee), pay, employer: round2(pay * PENSION.employer) };
  }

  function totals(inv) {
    const subtotal = round2(inv.items.reduce((s, it) => s + num(it.qty) * num(it.price), 0));
    const discount = round2(Math.min(num(inv.discount), subtotal));
    const taxable = subtotal - discount;
    const tax = round2(taxable * num(inv.taxRate) / 100);
    // The pensionable fee leaves out re-billed mileage and expenses (lines with an expenseId).
    const work = round2(inv.items.filter((it) => !it.expenseId).reduce((s, it) => s + num(it.qty) * num(it.price), 0));
    const fee = round2(Math.max(0, work - discount));
    const employer = inv.pension ? pensionBoxes(fee).employer : 0;
    return { subtotal, discount, tax, fee, employer, total: round2(taxable + tax + employer) };
  }

  function statusOf(inv) {
    if (inv.status === 'sent' && inv.dueDate && inv.dueDate < today()) return 'overdue';
    return inv.status;
  }

  // Practice colours on the calendar (distinct, readable on white and dark).
  const PALETTE = ['#2563EB', '#059669', '#D97706', '#7C3AED', '#DB2777', '#0891B2', '#65A30D', '#DC2626'];

  // England & Wales bank holidays (pre-ticked on the calendar; untick for Scotland / NI differences).
  const BANK_HOLIDAYS = new Set([
    '2025-01-01', '2025-04-18', '2025-04-21', '2025-05-05', '2025-05-26', '2025-08-25', '2025-12-25', '2025-12-26',
    '2026-01-01', '2026-04-03', '2026-04-06', '2026-05-04', '2026-05-25', '2026-08-31', '2026-12-25', '2026-12-28',
    '2027-01-01', '2027-03-26', '2027-03-29', '2027-05-03', '2027-05-31', '2027-08-30', '2027-12-27', '2027-12-28',
    '2028-01-03', '2028-04-14', '2028-04-17', '2028-05-01', '2028-05-29', '2028-08-28', '2028-12-25', '2028-12-26',
  ]);

  // ---------- Rates: split a session across time bands ----------

  const DAY_MIN = 1440;
  const toMin = (hhmm) => { const [h, m] = String(hhmm || '0:0').split(':').map(Number); return (h || 0) * 60 + (m || 0); };
  const hasVal = (v) => v !== undefined && v !== null && v !== '';

  // A practice can override the standard rate and any band's rate.
  function ratesFor(client) {
    const s = state.settings;
    const o = client && client.customRates ? client.rates || {} : {};
    return {
      standard: hasVal(o.standard) ? num(o.standard) : num(s.rate),
      band: (b) => (o.bands && hasVal(o.bands[b.id]) ? num(o.bands[b.id]) : num(b.rate)),
    };
  }

  function inBand(b, minuteOfDay, dow, holiday) {
    const weekend = dow === 0 || dow === 6 || holiday;
    if (b.days === 'weekdays' && weekend) return false;
    if (b.days === 'weekends' && !weekend) return false;
    const s = toMin(b.start), e = toMin(b.end);
    if (s === e) return true; // all day
    return s < e ? minuteOfDay >= s && minuteOfDay < e : minuteOfDay >= s || minuteOfDay < e;
  }

  // -> { parts: [{ name, rate, hours, amount }], hours, amount }
  function priceShift(sh) {
    const r = ratesFor(clientById(sh.clientId));
    const start = toMin(sh.start);
    let end = toMin(sh.end);
    if (end <= start) end += DAY_MIN; // runs past midnight
    const dow0 = dateOf(sh.date).getDay();
    const buckets = new Map();
    for (let t = start; t < end; t++) {
      const dayOff = Math.floor(t / DAY_MIN);
      const band = state.settings.bands.find((b) => inBand(b, t % DAY_MIN, (dow0 + dayOff) % 7, dayOff === 0 && !!sh.bankHoliday));
      const key = band ? band.id : '_std';
      if (!buckets.has(key)) buckets.set(key, { name: band ? band.name : 'Standard', rate: band ? r.band(band) : r.standard, mins: 0 });
      buckets.get(key).mins++;
    }
    const brk = Math.min(Math.max(0, num(sh.breakMins)), end - start);
    if (brk > 0) [...buckets.values()].sort((a, b) => b.mins - a.mins)[0].mins -= brk; // unpaid break off the largest part
    const parts = [...buckets.values()].filter((p) => p.mins > 0).map((p) => {
      const hours = round2(p.mins / 60);
      return { name: p.name, rate: p.rate, hours, amount: round2(hours * p.rate) };
    });
    return {
      parts,
      hours: round2(parts.reduce((a, p) => a + p.hours, 0)),
      amount: round2(parts.reduce((a, p) => a + p.amount, 0)),
    };
  }

  // ---------- State ----------

  const SCHEMA = 2;
  const defaultBands = () => ([
    { id: 'evening', name: 'Evening', days: 'weekdays', start: '18:30', end: '08:00', rate: 110 },
    { id: 'weekend', name: 'Weekend / bank holiday', days: 'weekends', start: '00:00', end: '00:00', rate: 120 },
  ]);
  const defaultSessions = () => ([
    { name: 'Morning', start: '08:00', end: '13:00' },
    { name: 'Afternoon', start: '14:00', end: '18:30' },
    { name: 'Full day', start: '08:00', end: '18:30' },
    { name: 'Evening', start: '18:30', end: '21:00' },
  ]);

  const defaultState = () => ({
    settings: {
      schema: SCHEMA,
      name: '', gmc: '', email: '', phone: '', address: '', taxId: '',
      bankName: '', accountName: '', sortCode: '', accountNumber: '',
      payment: '',           // other payment details (IBAN, building society roll no. …)
      currency: 'GBP', taxRate: 0, paymentTerms: 30,
      prefix: 'INV-',
      notes: 'Thank you.',
      rate: 90,              // standard hourly rate: any time no band covers
      bands: defaultBands(), // time-of-day / weekend rates, first match wins
      sessions: defaultSessions(),
      ratesChecked: false,
      taxSalary: 0,          // yearly salary from employment (PAYE), before tax
      taxExpenses: 0,        // yearly allowable locum expenses (indemnity, GMC, BMA, travel…)
      taxExpected: 0,        // expected locum income this tax year (optional: sets the rate early in the year)
      taxOverride: '',       // fixed % to set aside instead of the estimate (e.g. Scottish taxpayers)
      pensionOn: false,      // pension locum income in the NHS Pension Scheme (Forms A and B)
      niNumber: '', pensionEa: '', pensionRef: '', dob: '',
      pensionTier: '',       // employee tier %, '' = work it out from annualised pay
      pensionOtherPay: 0,    // other GP pensionable pay this year (e.g. salaried post)
      pensionOtherDays: 0,   // days of pensionable service in that post this year
      vehicle: 'car',        // for HMRC mileage rates: car (or van), motorcycle, bicycle
    },
    clients: [],   // GP practices
    invoices: [],
    shifts: [],    // { id, clientId, date, start, end, breakMins, bankHoliday, note, invoiceId }
    expenses: [],  // { id, kind: 'expense'|'mileage', date, category, note, amount, miles, rate, clientId, bill, receipt, invoiceId }
  });

  function normalize(data) {
    const base = defaultState();
    data = data || {};
    const out = {
      settings: Object.assign(base.settings, data.settings),
      clients: Array.isArray(data.clients) ? data.clients : [],
      invoices: Array.isArray(data.invoices) ? data.invoices : [],
      shifts: Array.isArray(data.shifts) ? data.shifts : [],
      expenses: Array.isArray(data.expenses) ? data.expenses : [],
    };
    const st = out.settings;
    if (!Array.isArray(st.bands)) st.bands = defaultBands();
    if (!Array.isArray(st.sessions)) st.sessions = defaultSessions();
    // Older data was set up for USD: switch everything to GBP once.
    if (!(data.settings && num(data.settings.schema) >= 2)) {
      if (!st.currency || st.currency === 'USD') st.currency = 'GBP';
      out.invoices.forEach((inv) => { if (!inv.currency || inv.currency === 'USD') inv.currency = 'GBP'; });
      if (st.notes === 'Thank you for your business.') st.notes = 'Thank you.';
      st.schema = SCHEMA;
    }
    // Older data kept bank details in one text box: split recognised lines into their own fields once.
    if (!(data.settings && 'accountNumber' in data.settings)) splitPayment(st);
    out.clients.forEach((c, i) => { if (!c.color) c.color = PALETTE[i % PALETTE.length]; });
    return out;
  }

  const PAY_KEYS = [
    ['bankName', /^bank(\s*name)?$/i],
    ['accountName', /^(account|acc|a\/c)\.?\s*(name|holder|title)$|^(payee|name)$/i],
    ['sortCode', /^sort\s*code$/i],
    ['accountNumber', /^(account|acc|a\/c)\.?\s*(number|no\.?)$/i],
  ];
  function splitPayment(st) {
    const rest = [];
    String(st.payment || '').split('\n').forEach((ln) => {
      const m = ln.match(/^\s*([^:]+?)\s*:\s*(.*?)\s*$/);
      const hit = m && m[2] && PAY_KEYS.find(([k, re]) => re.test(m[1]) && !st[k]);
      if (hit) st[hit[0]] = m[2]; else rest.push(ln);
    });
    PAY_KEYS.forEach(([k]) => { if (typeof st[k] !== 'string') st[k] = ''; });
    st.sortCode = fmtSortCode(st.sortCode);
    st.accountNumber = st.accountNumber.replace(/\D/g, '');
    st.payment = rest.join('\n').trim();
  }

  // Payment details as label / value rows, for the invoice and the PDF.
  function paymentRows(s) {
    return [['Bank', s.bankName], ['Account name', s.accountName], ['Sort code', s.sortCode], ['Account number', s.accountNumber]]
      .filter((r) => r[1]).map(([label, value]) => ({ label, value }));
  }
  const hasPayment = (s) => !!(s.bankName || s.accountName || s.sortCode || s.accountNumber);
  const fmtSortCode = (v) => String(v || '').replace(/\D/g, '').slice(0, 6).replace(/(\d\d)(?=\d)/g, '$1-');

  // Each saved copy carries the time it was written, so the newer of the two copies wins.
  let savedAt = 0;
  const stamped = () => JSON.stringify(Object.assign({ savedAt }, state));

  function loadLocal() {
    let raw = null;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return defaultState();
      const data = JSON.parse(raw);
      const loaded = normalize(data);
      savedAt = num(data.savedAt) || 1; // 1: saved by a version without the time stamp
      return loaded;
    } catch (e) {
      // Unreadable: keep what was there, so the next save doesn't destroy it.
      if (raw) try { localStorage.setItem(STORAGE_KEY + ':unreadable', raw); } catch (e2) { /* no room */ }
      return defaultState();
    }
  }

  let state = loadLocal();

  function saveLocal() {
    try { localStorage.setItem(STORAGE_KEY, stamped()); return true; } catch (e) { return false; }
  }

  // Second copy, in IndexedDB. If localStorage is emptied or damaged, the app starts from this one.
  // A phone can still clear both, so this doesn't replace a backup file.
  const mirror = {
    db: null,
    open() {
      return new Promise((resolve, reject) => {
        const req = indexedDB.open('in-voice-in', 1);
        req.onupgradeneeded = () => req.result.createObjectStore('state');
        req.onsuccess = () => {
          req.result.onversionchange = () => { req.result.close(); this.db = null; };
          resolve(req.result);
        };
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error('blocked'));
      });
    },
    read(db) {
      return new Promise((resolve, reject) => {
        const req = db.transaction('state').objectStore('state').get('current');
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    },
    write(json) {
      if (!this.db) return Promise.resolve(false);
      return new Promise((resolve) => {
        try {
          const tx = this.db.transaction('state', 'readwrite');
          tx.objectStore('state').put(json, 'current');
          tx.oncomplete = () => resolve(true);
          tx.onerror = tx.onabort = () => resolve(false);
        } catch (e) { resolve(false); }
      });
    },
    // Runs once, before the first screen is drawn. Resolves true if this copy was the one to use.
    async start() {
      if (HOSTED || !window.indexedDB) return false;
      const work = (async () => {
        const db = await this.open();
        return { db, json: await this.read(db) };
      })();
      const late = new Promise((resolve) => setTimeout(() => resolve(null), 3000)); // never hold the app up
      const got = await Promise.race([work, late]).catch(() => null);
      if (!got) return false;
      this.db = got.db;
      let used = false;
      try {
        const data = got.json ? JSON.parse(got.json) : null;
        if (data && num(data.savedAt) > savedAt) {
          state = normalize(data);
          savedAt = num(data.savedAt);
          used = true;
        }
      } catch (e) { /* damaged copy: replaced below */ }
      if (savedAt) { saveLocal(); this.write(stamped()); }
      return used;
    },
  };

  // Ask the browser not to clear this app's data to free up space. It may say no.
  let keepAsked = false;
  function askToKeep() {
    if (keepAsked || HOSTED || !backup.hasData() || !(navigator.storage && navigator.storage.persist)) return;
    keepAsked = true;
    navigator.storage.persist().catch(() => {});
  }

  function save() {
    savedAt = Math.max(Date.now(), savedAt + 1);
    const local = saveLocal();
    mirror.write(stamped()).then((copied) => {
      if (!local && !copied && !HOSTED) toast('Couldn’t save on this device. Export a backup from Settings now.');
    });
    askToKeep();
    backup.changed();
    backupNudge();
    cloud.schedule();
  }

  // ---------- Backup reminder (this device only) ----------
  // A web app can't write to a folder on its own, so it reminds you instead: one tap opens the
  // share sheet (Save to Files on iPhone). Kept apart from the app data, so it isn't in backups.

  const BACKUP_KEY = 'in-voice-in:backup';
  const DAY_MS = 86400000;
  const backup = {
    meta: (() => {
      try { return Object.assign({ every: 7 }, JSON.parse(localStorage.getItem(BACKUP_KEY)) || {}); } catch (e) { return { every: 7 }; }
    })(),
    // meta: { every: days between reminders (0 = off), lastAt: ms, changedAt: ms, invoicesAt: invoice count at last backup, snoozeUntil: ms }
    store() { try { localStorage.setItem(BACKUP_KEY, JSON.stringify(this.meta)); } catch (e) { /* storage unavailable */ } },
    changed() { this.meta.changedAt = Date.now(); this.store(); },
    done() { this.meta.lastAt = Date.now(); this.meta.invoicesAt = state.invoices.length; delete this.meta.snoozeUntil; this.store(); },
    snooze() { this.meta.snoozeUntil = Date.now() + DAY_MS; this.store(); },
    hasData: () => state.shifts.length > 0 || state.invoices.length > 0 || state.expenses.length > 0,
    due() {
      const m = this.meta, now = Date.now();
      if (HOSTED || !m.every || !this.hasData()) return false;    // hosted copies sync to the cloud already
      if (m.snoozeUntil && now < m.snoozeUntil) return false;
      if (!m.lastAt) return true;                                  // never backed up on this device
      if (m.changedAt && m.changedAt <= m.lastAt) return false;    // nothing new since the last backup
      return now - m.lastAt >= m.every * DAY_MS || state.invoices.length > (m.invoicesAt || 0);
    },
    async run() {
      const ok = await saveFile(`locum-gp-backup-${today()}.json`, JSON.stringify(state, null, 2), 'application/json');
      if (ok) { this.done(); toast('Backup saved'); }
      return ok;
    },
    lastText() {
      if (!this.meta.lastAt) return 'Not backed up yet on this device.';
      const days = Math.floor((Date.now() - this.meta.lastAt) / DAY_MS);
      return 'Last backup: ' + (days === 0 ? 'today' : days === 1 ? 'yesterday' : days + ' days ago') + '.';
    },
  };

  function backupNudge() {
    const el = document.getElementById('backup-nudge');
    if (!el) return;
    const view = document.body.dataset.view;
    if (!backup.due() || view === 'editor' || view === 'preview') { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.innerHTML = `
      <div class="nudge-text"><strong>Time to back up</strong><span>${backup.meta.lastAt ? esc(backup.lastText()) : `Your data is only on this ${TOUCH ? 'phone' : 'device'}.`} ${TOUCH ? 'Save a copy to Files.' : 'Download a copy.'}</span></div>
      <div class="nudge-actions"><button class="link" id="nudge-later">Later</button><button class="primary small" id="nudge-go">Back up now</button></div>`;
    el.querySelector('#nudge-later').onclick = () => { backup.snooze(); backupNudge(); };
    el.querySelector('#nudge-go').onclick = async () => { if (await backup.run()) backupNudge(); };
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
      const months = {};
      state.shifts.forEach((sh) => { (months[sh.date.slice(0, 7)] = months[sh.date.slice(0, 7)] || []).push(sh); });
      Object.keys(months).forEach((k) => m.set('shifts_' + k, { shifts: months[k] }));
      const expMonths = {};
      state.expenses.forEach((e) => { (expMonths[e.date.slice(0, 7)] = expMonths[e.date.slice(0, 7)] || []).push(e); });
      Object.keys(expMonths).forEach((k) => m.set('exp_' + k, { expenses: expMonths[k] }));
      return m;
    },

    stateFromDocs(docs) {
      let profile = {};
      const invoices = [];
      const shifts = [];
      const expenses = [];
      docs.forEach((d) => {
        const body = d.data();
        if (d.id === 'profile') profile = body;
        else if (d.id.startsWith('inv_') && body && body.id) invoices.push(JSON.parse(JSON.stringify(body)));
        else if (d.id.startsWith('shifts_') && body && Array.isArray(body.shifts)) shifts.push(...JSON.parse(JSON.stringify(body.shifts)));
        else if (d.id.startsWith('exp_') && body && Array.isArray(body.expenses)) expenses.push(...JSON.parse(JSON.stringify(body.expenses)));
      });
      // Newest first (by issue date, then number)
      invoices.sort((a, b) => (b.issueDate || '').localeCompare(a.issueDate || '') || (b.number || '').localeCompare(a.number || ''));
      return normalize({ settings: JSON.parse(JSON.stringify(profile.settings || {})), clients: JSON.parse(JSON.stringify(profile.clients || [])), invoices, shifts, expenses });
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
        if (initial && (state.invoices.length || state.clients.length || state.shifts.length || state.expenses.length || state.settings.name)) this.schedule(0);
        else setStatus('saved');
        return;
      }
      state = this.stateFromDocs(snap.docs);
      this.synced = new Map(snap.docs.map((d) => [d.id, JSON.stringify(d.data())]));
      saveLocal();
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
    timer = setTimeout(() => t.remove(), action ? 5000 : 3000);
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
    // Bundled with the app, so PDFs work offline and nothing is fetched from another site.
    const sources = ['vendor/jspdf.umd.min.js'].concat(!HOSTED ? [] : [
      'https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js',
      'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
    ]);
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
    if (inv.period) text('Period: ' + fmtDate(inv.period.from) + (inv.period.to !== inv.period.from ? ' - ' + fmtDate(inv.period.to) : ''), R, 35, { align: 'right' });

    // Parties
    let y = 48;
    const half = (W - 2 * M) / 2 - 6;
    text('FROM', M, y, { size: 8, bold: true, color: muted });
    text('BILL TO', R, y, { size: 8, bold: true, color: muted, align: 'right' });
    y += 5.5;
    const from = [s.gmc ? 'GMC no. ' + s.gmc : '', s.address, s.email, s.phone, s.taxId ? 'VAT no. ' + s.taxId : ''].filter(Boolean).join('\n');
    const to = c ? [c.contact ? 'FAO ' + c.contact : '', c.address, c.email].filter(Boolean).join('\n') : '';
    text(s.name || '', M, y, { bold: true });
    if (c) text(c.name, R, y, { bold: true, align: 'right' });
    const yl = block(lines(from, half), M, y + 5);
    const yr = block(lines(to, half), R, y + 5, 'right');
    y = Math.max(yl, yr) + 10;

    // Line items
    const cQty = R - 62, cPrice = R - 30, descW = cQty - M - 18;
    const header = () => {
      text('DESCRIPTION', M, y, { size: 8, bold: true, color: muted });
      text(inv.items.every((it) => it.shiftId) ? 'HOURS' : 'QTY', cQty, y, { size: 8, bold: true, color: muted, align: 'right' });
      text('RATE', cPrice, y, { size: 8, bold: true, color: muted, align: 'right' });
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
    const tx = R - (t.employer ? 92 : 70);
    const row = (label, value, bold) => { text(label, tx, y, { bold }); text(value, R, y, { bold, align: 'right' }); y += 6; };
    row('Subtotal', m(t.subtotal));
    if (t.discount) row('Discount', '-' + m(t.discount));
    if (num(inv.taxRate)) row('VAT (' + num(inv.taxRate) + '%)', m(t.tax));
    if (t.employer) {
      text('NHS pension employer contribution', tx, y); text(m(t.employer), R, y, { align: 'right' }); y += 4.2;
      text('14.38% of pensionable pay (90% of fee)', tx, y, { size: 8, color: muted }); y += 6;
    }
    pdf.setDrawColor(...ink); pdf.setLineWidth(0.6); pdf.line(tx, y - 3, R, y - 3); pdf.setLineWidth(0.2);
    y += 2.5;
    text('Total due', tx, y, { bold: true, size: 12 }); text(m(t.total), R, y, { bold: true, size: 12, align: 'right' });

    // Payment details (one field per line, so each copies cleanly) and notes
    y += 8;
    const prow = paymentRows(s);
    const pl = lines(s.payment, W - 2 * M);
    if (prow.length || pl.length) {
      if (y + 10 + (prow.length * 5.5) + pl.length * 4.6 > H - 15) { pdf.addPage(); y = 22; }
      y += 6;
      text('PAYMENT DETAILS', M, y, { size: 8, bold: true, color: muted });
      y += 5;
      prow.forEach((r) => { text(r.label, M, y, { color: muted }); text(r.value, M + 36, y, { bold: true }); y += 5.5; });
      if (pl.length) y = block(pl, M, y + (prow.length ? 1 : 0));
    }
    if (inv.notes) {
      const n = lines(inv.notes, W - 2 * M);
      y += 6;
      if (y + n.length * 4.6 > H - 15) { pdf.addPage(); y = 22; }
      block(n, M, y);
    }
    return pdf.output('blob');
  }


  const clientById = (id) => state.clients.find((c) => c.id === id);
  const invoiceById = (id) => state.invoices.find((i) => i.id === id);
  // Pension this practice's work? (Your setting, and the practice isn't excluded.)
  const pensionApplies = (clientId) => {
    const c = clientById(clientId);
    return !!(state.settings.pensionOn && c && c.pensionable !== false);
  };

  // Invoice numbers look like INV-2026-12-001: prefix, year and month of issue, then a
  // three-digit count that starts again at 001 each month.
  function nextInvoiceNumber(issue) {
    const head = (state.settings.prefix || 'INV-') + issue.slice(0, 7) + '-';
    const used = state.invoices
      .filter((i) => (i.number || '').startsWith(head))
      .map((i) => parseInt(i.number.slice(head.length), 10) || 0);
    return head + String(Math.max(0, ...used) + 1).padStart(3, '0');
  }

  function newInvoice() {
    const s = state.settings;
    const issue = today();
    const inv = {
      id: uid(),
      number: nextInvoiceNumber(issue),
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
    inv.pension = pensionApplies(inv.clientId);
    state.invoices.unshift(inv);
    save();
    return inv;
  }

  // ---------- Sessions ----------

  const shiftInvoice = (sh) => (sh.invoiceId ? invoiceById(sh.invoiceId) : null);
  const byTime = (a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start);
  const unbilled = (sh) => !shiftInvoice(sh);

  function shiftLabel(sh) {
    return `${fmtDay(sh.date)}, ${sh.start}–${sh.end}`;
  }

  // One invoice for a practice from a set of sessions: a line per session and rate band.
  function invoiceFromShifts(clientId, shifts, exps) {
    const list = shifts.slice().sort(byTime);
    const inv = newInvoice();
    inv.clientId = clientId;
    inv.pension = pensionApplies(clientId);
    inv.items = [];
    list.forEach((sh) => {
      const pr = priceShift(sh);
      const extra = [sh.breakMins ? `${num(sh.breakMins)} min unpaid break` : '', sh.note || ''].filter(Boolean).join('; ');
      pr.parts.forEach((part) => {
        const band = pr.parts.length > 1 || part.name !== 'Standard' ? ` · ${part.name}` : '';
        inv.items.push({ description: `${shiftLabel(sh)}${band}${extra ? ` (${extra})` : ''}`, qty: part.hours, price: part.rate, shiftId: sh.id });
      });
      sh.invoiceId = inv.id;
    });
    const extras = (exps || []).slice().sort((a, b) => a.date.localeCompare(b.date));
    extras.forEach((e) => { inv.items.push(expenseLine(e)); e.invoiceId = inv.id; });
    if (!inv.items.length) inv.items.push({ description: '', qty: 1, price: 0 });
    const dates = list.map((sh) => sh.date).concat(list.length ? [] : extras.map((e) => e.date)).sort();
    if (dates.length) inv.period = { from: dates[0], to: dates[dates.length - 1] };
    save();
    return inv;
  }

  // ---------- Router ----------

  // Standalone: routes live in the URL hash (#/invoice/abc). Hosted: the viewer only passes plain
  // #names through, so routes are kept in memory instead.
  let memPath = '#/calendar';
  const currentPath = () => HOSTED ? memPath : (location.hash || '#/calendar');
  function go(hash) {
    if (HOSTED) { memPath = hash; route(); } else location.hash = hash;
  }

  function route() {
    const parts = currentPath().replace(/^#\/?/, '').split('/');
    const view = parts[0] || 'calendar';
    document.querySelectorAll('.tabs button').forEach((b) => {
      const on = b.dataset.view === (view === 'invoice' ? 'invoices' : view === 'clients' ? 'settings' : view);
      b.classList.toggle('active', on);
      if (on) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    document.body.dataset.view = view === 'invoice' ? (parts[2] === 'edit' ? 'editor' : 'preview') : view;
    window.scrollTo(0, 0);
    backupNudge();
    if (view === 'invoice' && parts[1]) {
      const inv = invoiceById(parts[1]);
      if (!inv) return go('#/invoices');
      return parts[2] === 'edit' ? renderEditor(inv) : renderPreview(inv);
    }
    if (view === 'clients') return renderClients(parts[1]);
    if (view === 'settings') return renderSettings(parts[1]);
    if (view === 'dashboard') return renderDashboard();
    if (view === 'pension') return renderPension(parts[1]);
    if (view === 'expenses') return renderExpenses(parts.slice(1));
    if (view === 'invoices') return renderInvoices();
    return renderCalendar();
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
    const row = e.target.closest('tr[data-id], tr[data-client], tr[data-inv]');
    if (row && e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); row.click(); }
  });

  // ---------- Calendar ----------

  let calMonth = today().slice(0, 7);  // 'YYYY-MM' shown
  let selDay = today();                // selected date
  let lastClientId = '';               // practice used last, preselected
  let editShiftId = null;              // session open in the form ('' = new custom)

  function monthDays(ym) {
    const first = dateOf(ym + '-01');
    const lead = (first.getDay() + 6) % 7;            // weeks start on Monday
    const start = new Date(first); start.setDate(1 - lead);
    const daysInMonth = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
    const cells = Math.ceil((lead + daysInMonth) / 7) * 7;
    return Array.from({ length: cells }, (_, i) => { const d = new Date(start); d.setDate(start.getDate() + i); return isoOf(d); });
  }
  const shiftMonth = (ym, n) => { const d = dateOf(ym + '-01'); d.setMonth(d.getMonth() + n); return isoOf(d).slice(0, 7); };
  const shortName = (c) => (c ? c.name.replace(/\b(the|surgery|medical|practice|centre|center|health|group)\b/gi, '').trim().split(/\s+/)[0] || c.name : '?');

  function renderCalendar() {
    const days = monthDays(calMonth);
    const monthLabel = dateOf(calMonth + '-01').toLocaleDateString(LOCALE, { month: 'long', year: 'numeric' });
    const shiftsOn = (d) => state.shifts.filter((sh) => sh.date === d).sort(byTime);
    const t = today();
    // Status colours: invoiced = faded green; not invoiced from a past month = red (should have been invoiced).
    const late = (sh) => unbilled(sh) && sh.date.slice(0, 7) < t.slice(0, 7);
    const chipCls = (sh) => (shiftInvoice(sh) ? 'billed' : late(sh) ? 'late' : '');
    const setupLeft = onboardingSteps().some((st) => !st.done && !st.optional);

    app.innerHTML = `
      ${setupLeft ? `<div class="card">${onboarding()}</div>` : ''}
      <div class="cal-layout">
        <section class="card cal" aria-label="Calendar">
          <div class="cal-head">
            <button class="icon-btn" id="prev" aria-label="Previous month">${icon('back')}</button>
            <h2 id="cal-title">${esc(monthLabel)}</h2>
            <button class="icon-btn flip" id="next" aria-label="Next month">${icon('back')}</button>
            <button id="to-today" class="small">Today</button>
          </div>
          <div class="cal-dow" aria-hidden="true">${['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => `<span>${d}</span>`).join('')}</div>
          <div class="cal-grid">
            ${days.map((d) => {
              const list = shiftsOn(d);
              const hrs = list.reduce((a, sh) => a + priceShift(sh).hours, 0);
              const dow = dateOf(d).getDay();
              const cls = ['day', d.slice(0, 7) !== calMonth ? 'out' : '', d === t ? 'today' : '', d === selDay ? 'sel' : '',
                dow === 0 || dow === 6 || BANK_HOLIDAYS.has(d) ? 'wknd' : ''].filter(Boolean).join(' ');
              const label = `${fmtDayLong(d)}${BANK_HOLIDAYS.has(d) ? ', bank holiday' : ''}${list.length ? `, ${list.length} session${list.length > 1 ? 's' : ''}, ${fmtHours(hrs)}` : ''}${list.some(late) ? ', not invoiced yet' : list.length && list.every((sh) => !unbilled(sh)) ? ', invoiced' : ''}`;
              return `<button class="${cls}" data-date="${d}" aria-label="${esc(label)}" aria-pressed="${d === selDay}">
                <span class="dnum">${Number(d.slice(8))}</span>
                <span class="chips">${list.slice(0, 3).map((sh) => {
                  const c = clientById(sh.clientId);
                  return `<span class="chip ${chipCls(sh)}" style="--c:${esc(c ? c.color : '#64748B')}">${esc(fmtHours(priceShift(sh).hours).replace(' h', 'h'))}<span class="nm"> ${esc(shortName(c))}</span></span>`;
                }).join('')}${list.length > 3 ? `<span class="more">+${list.length - 3}</span>` : ''}</span>
              </button>`;
            }).join('')}
          </div>
          <p class="cal-key muted"><span class="key"><span class="key-sw billed"></span>Invoiced</span><span class="key"><span class="key-sw late"></span>Not invoiced, past month</span><span class="key">Weekends and bank holidays are shaded.</span></p>
        </section>
        <section class="card daypanel" id="daypanel" aria-live="polite"></section>
      </div>
      <section class="card" id="month-sum"></section>`;

    app.querySelector('#prev').onclick = () => { calMonth = shiftMonth(calMonth, -1); selDay = calMonth + '-01'; editShiftId = null; renderCalendar(); };
    app.querySelector('#next').onclick = () => { calMonth = shiftMonth(calMonth, 1); selDay = calMonth + '-01'; editShiftId = null; renderCalendar(); };
    app.querySelector('#to-today').onclick = () => { calMonth = t.slice(0, 7); selDay = t; editShiftId = null; renderCalendar(); };
    app.querySelectorAll('.day').forEach((b) => b.onclick = () => {
      selDay = b.dataset.date;
      editShiftId = null;
      if (selDay.slice(0, 7) !== calMonth) { calMonth = selDay.slice(0, 7); return renderCalendar(); }
      app.querySelectorAll('.day.sel').forEach((x) => { x.classList.remove('sel'); x.setAttribute('aria-pressed', 'false'); });
      b.classList.add('sel'); b.setAttribute('aria-pressed', 'true');
      drawDayPanel();
      if (TOUCH) app.querySelector('#daypanel').scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
    });
    drawDayPanel();
    drawMonthSummary();
  }

  function drawDayPanel() {
    const panel = app.querySelector('#daypanel');
    const list = state.shifts.filter((sh) => sh.date === selDay).sort(byTime);
    const holiday = BANK_HOLIDAYS.has(selDay);
    if (!state.clients.some((c) => c.id === lastClientId)) lastClientId = state.clients[0] ? state.clients[0].id : '';
    const editing = editShiftId ? state.shifts.find((x) => x.id === editShiftId) : null;
    const locked = editing && shiftInvoice(editing);

    panel.innerHTML = `
      <h3 class="day-title">${esc(fmtDayLong(selDay))}${holiday ? ' <span class="badge">Bank holiday</span>' : ''}</h3>
      ${list.length ? `<ul class="shift-list">${list.map((sh) => {
        const c = clientById(sh.clientId), pr = priceShift(sh), inv = shiftInvoice(sh);
        return `<li><button class="shift ${sh.id === editShiftId ? 'open' : ''}" data-shift="${esc(sh.id)}" style="--c:${esc(c ? c.color : '#64748B')}">
          <span class="bar" aria-hidden="true"></span>
          <span class="who"><strong>${c ? esc(c.name) : 'Practice deleted'}</strong>
            <span class="muted">${esc(sh.start)}–${esc(sh.end)} · ${fmtHours(pr.hours)}${inv ? ` · on ${esc(inv.number)}` : ''}</span></span>
          <span class="amt">${money(pr.amount)}</span>
        </button></li>`;
      }).join('')}</ul>` : '<p class="muted no-shifts">No sessions logged.</p>'}
      ${dayExpenses(list)}

      ${state.clients.length ? `
      <div class="add-session">
        <h4>${editing ? (locked ? 'Session (invoiced)' : 'Edit session') : 'Add a session'}</h4>
        <label>Practice
          <select id="sh-client" ${locked ? 'disabled' : ''}>
            ${state.clients.map((c) => `<option value="${esc(c.id)}" ${c.id === (editing ? editing.clientId : lastClientId) ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
          </select>
        </label>
        ${editing ? '' : `<div class="presets" role="group" aria-label="Quick add">
          ${state.settings.sessions.map((ps, i) => `<button class="preset" data-preset="${i}">
            <strong>${esc(ps.name)}</strong><span>${esc(ps.start)}–${esc(ps.end)}</span></button>`).join('')}
          <button class="preset" data-preset="custom"><strong>Custom</strong><span>Set times</span></button>
        </div>
        <p class="muted hint">Tap a session to add it straight away.</p>`}
        ${editShiftId !== null ? shiftForm(editing, locked, holiday) : ''}
      </div>` : `<div class="empty"><p>Add the practices you work for to start logging sessions.</p><button class="primary" data-go="#/clients/new">${icon('plus')}Add a practice</button></div>`}`;

    panel.querySelectorAll('[data-shift]').forEach((b) => b.onclick = () => { editShiftId = b.dataset.shift; drawDayPanel(); });
    panel.querySelectorAll('[data-exp-go]').forEach((b) => b.onclick = () => { expReturn = '#/calendar'; go(b.dataset.expGo); });
    panel.querySelectorAll('[data-quick-miles]').forEach((b) => b.onclick = () => {
      const c = clientById(b.dataset.quickMiles);
      const item = { id: uid(), kind: 'mileage', date: selDay, clientId: c.id, miles: num(c.miles), rate: num(c.mileageRate),
        bill: !!num(c.mileageRate), note: '', invoiceId: null };
      state.expenses.push(item);
      save(); drawDayPanel(); drawMonthSummary();
      toast(`${fmtMiles(item.miles)} logged · ${c.name}`, { label: 'Undo', onClick: () => { state.expenses = state.expenses.filter((x) => x !== item); save(); renderCalendar(); } });
    });
    const sel = panel.querySelector('#sh-client');
    if (sel) sel.onchange = () => { if (!editing) lastClientId = sel.value; if (editShiftId !== null) updatePreview(); };
    panel.querySelectorAll('[data-preset]').forEach((b) => b.onclick = () => {
      if (b.dataset.preset === 'custom') { editShiftId = ''; drawDayPanel(); panel.querySelector('#sh-start').focus(); return; }
      const ps = state.settings.sessions[+b.dataset.preset];
      addShift({ start: ps.start, end: ps.end, breakMins: 0, bankHoliday: holiday, note: '' }, ps.name);
    });
    if (editShiftId === null) return;

    const f = panel.querySelector('#sh-form');
    const read = () => ({
      clientId: sel.value, start: f.elements.start.value, end: f.elements.end.value,
      breakMins: num(f.elements.brk.value), bankHoliday: f.elements.bh.checked, note: f.elements.note.value.trim(),
    });
    function updatePreview() {
      const out = panel.querySelector('#sh-preview');
      if (!out || !f || !f.elements.start.value || !f.elements.end.value) return;
      const pr = priceShift(Object.assign({ date: selDay }, read()));
      out.innerHTML = `<strong>${fmtHours(pr.hours)} · ${money(pr.amount)}</strong>
        <span class="muted">${pr.parts.map((p) => `${esc(p.name)} ${fmtHours(p.hours)} × ${money(p.rate)}`).join(' + ')}</span>`;
    }
    f.addEventListener('input', updatePreview);
    updatePreview();
    f.onsubmit = (e) => {
      e.preventDefault();
      const data = read();
      if (!data.start || !data.end) return;
      if (editing) { Object.assign(editing, data); save(); editShiftId = null; renderCalendar(); toast('Session updated'); }
      else addShift(data, 'Session');
    };
    panel.querySelector('#sh-cancel').onclick = () => { editShiftId = null; drawDayPanel(); };
    const del = panel.querySelector('#sh-delete');
    if (del) del.onclick = () => removeWithUndo('shifts', editing, 'Session deleted', () => { editShiftId = null; renderCalendar(); });
  }

  // Mileage and costs logged on the selected day, with one-tap mileage for the practices worked at.
  function dayExpenses(shifts) {
    const mine = state.expenses.filter((e) => e.date === selDay);
    const yr = mine.length ? expenseYear(taxYearOf(selDay)) : null;
    const worked = [...new Set(shifts.map((sh) => sh.clientId))].map(clientById).filter(Boolean);
    const quick = worked.filter((c) => num(c.miles) && !mine.some((e) => e.kind === 'mileage' && e.clientId === c.id));
    if (!mine.length && !shifts.length) return '';
    return `<div class="day-exp">
      ${mine.length ? `<ul class="exp-chips">${mine.map((e) => {
        const c = clientById(e.clientId);
        return `<li><button class="exp-chip" data-exp-go="#/expenses/edit/${esc(e.id)}">
          <span>${e.kind === 'mileage' ? 'Mileage ' + esc(fmtMiles(e.miles)) : esc(e.category)}${c ? ' · ' + esc(shortName(c)) : ''}</span>
          <strong>${money(yr.byId.get(e.id))}</strong></button></li>`;
      }).join('')}</ul>` : ''}
      <div class="row exp-add">
        ${quick.map((c) => `<button class="small" data-quick-miles="${esc(c.id)}">${icon('plus')}${esc(fmtMiles(c.miles))} to ${esc(shortName(c))}</button>`).join('')}
        <button class="small" data-exp-go="#/expenses/new/mileage/${selDay}${worked[0] ? '/' + esc(worked[0].id) : ''}">${icon('plus')}Mileage</button>
        <button class="small" data-exp-go="#/expenses/new/expense/${selDay}">${icon('plus')}Expense</button>
      </div>
    </div>`;
  }

  function shiftForm(sh, locked, holiday) {
    const v = sh || { start: '08:00', end: '13:00', breakMins: 0, bankHoliday: holiday, note: '' };
    const inv = locked ? shiftInvoice(sh) : null;
    const dis = locked ? 'disabled' : '';
    return `<form id="sh-form" class="sh-form">
      <div class="times">
        <label>Start<input type="time" name="start" id="sh-start" value="${esc(v.start)}" required ${dis}></label>
        <label>Finish<input type="time" name="end" value="${esc(v.end)}" required ${dis}></label>
        <label>Unpaid break (min)<input type="number" inputmode="numeric" min="0" step="5" name="brk" value="${esc(v.breakMins || 0)}" ${dis}></label>
      </div>
      <label class="check"><input type="checkbox" name="bh" ${v.bankHoliday ? 'checked' : ''} ${dis}> Bank holiday rates</label>
      <label>Note (optional)<input name="note" value="${esc(v.note)}" placeholder="e.g. Duty doctor, home visits" ${dis}></label>
      <p class="preview" id="sh-preview" aria-live="polite"></p>
      ${locked ? `<p class="muted">This session is on invoice ${esc(inv.number)}. Delete that invoice to change it.</p>
        <div class="row"><button type="button" data-go="#/invoice/${esc(inv.id)}">Open ${esc(inv.number)}</button><button type="button" id="sh-cancel">Close</button></div>`
      : `<div class="row">
        <button class="primary" type="submit">${sh ? 'Save changes' : 'Add session'}</button>
        <button type="button" id="sh-cancel">Cancel</button>
        ${sh ? `<button type="button" class="danger" id="sh-delete" style="margin-left:auto">${icon('trash')}Delete</button>` : ''}
      </div>`}
    </form>`;
  }

  function addShift(data, label) {
    const sh = Object.assign({ id: uid(), clientId: lastClientId, date: selDay, invoiceId: null }, data);
    if (data.clientId) lastClientId = data.clientId;
    state.shifts.push(sh);
    save();
    editShiftId = null;
    renderCalendar();
    const c = clientById(sh.clientId);
    toast(`${label} added${c ? ' · ' + c.name : ''}`, {
      label: 'Undo',
      onClick: () => { state.shifts = state.shifts.filter((x) => x !== sh); save(); renderCalendar(); },
    });
  }

  function drawMonthSummary() {
    const el = app.querySelector('#month-sum');
    const inMonth = state.shifts.filter((sh) => sh.date.slice(0, 7) === calMonth);
    const monthName = dateOf(calMonth + '-01').toLocaleDateString(LOCALE, { month: 'long' });
    const expMonth = state.expenses.filter((e) => e.date.slice(0, 7) === calMonth && billable(e));
    if (!inMonth.length && !expMonth.length) { el.innerHTML = `<h3 class="sum-title">${esc(monthName)}</h3><p class="muted">No sessions this month yet.</p>`; return; }
    const rows = state.clients.map((c) => {
      const mine = inMonth.filter((sh) => sh.clientId === c.id);
      const open = mine.filter(unbilled);
      const exps = expMonth.filter((e) => e.clientId === c.id);
      const expAmt = round2(exps.reduce((a, e) => a + billAmount(e), 0));
      return { c, n: mine.length, hours: mine.reduce((a, sh) => a + priceShift(sh).hours, 0),
        amount: mine.reduce((a, sh) => a + priceShift(sh).amount, 0), open, exps, expAmt,
        openAmt: open.reduce((a, sh) => a + priceShift(sh).amount, 0) + expAmt };
    }).filter((r) => r.n || r.exps.length);
    const tot = rows.reduce((a, r) => ({ n: a.n + r.n, hours: a.hours + r.hours, amount: a.amount + r.amount }), { n: 0, hours: 0, amount: 0 });
    el.innerHTML = `
      <h3 class="sum-title">${esc(monthName)}: ${fmtHours(tot.hours)} · ${money(tot.amount)}</h3>
      <table class="list sum-list">
        <thead><tr><th>Practice</th><th class="num">Sessions</th><th class="num">Hours</th><th class="num">Amount</th><th></th></tr></thead>
        <tbody>${rows.map((r) => `<tr>
          <td><span class="dot" style="--c:${esc(r.c.color)}" aria-hidden="true"></span><strong>${esc(r.c.name)}</strong></td>
          <td class="num">${r.n}</td><td class="num">${fmtHours(r.hours)}</td><td class="num">${money(r.amount)}</td>
          <td class="num">${r.open.length || r.exps.length ? `<button class="primary small" data-bill="${esc(r.c.id)}">Invoice ${money(r.openAmt)}</button>${r.expAmt ? `<div class="muted sm">incl. ${money(r.expAmt)} mileage/expenses</div>` : ''}` : '<span class="badge paid">Invoiced</span>'}</td>
        </tr>`).join('')}</tbody>
      </table>`;
    el.querySelectorAll('[data-bill]').forEach((b) => b.onclick = () => {
      const open = inMonth.filter((sh) => sh.clientId === b.dataset.bill && unbilled(sh));
      const exps = expMonth.filter((e) => e.clientId === b.dataset.bill);
      const inv = invoiceFromShifts(b.dataset.bill, open, exps);
      toast(`Invoice ${inv.number} created from ${open.length} session${open.length === 1 ? '' : 's'}${exps.length ? ` and ${exps.length} expense${exps.length > 1 ? 's' : ''}` : ''}`);
      go('#/invoice/' + inv.id);
    });
  }

  // ---------- Invoice list ----------

  let filter = 'all';

  function renderInvoices() {
    const cur = state.settings.currency;
    const sums = { outstanding: 0, overdue: 0, paid: 0, unbilled: 0 };
    state.shifts.filter(unbilled).forEach((sh) => { sums.unbilled += priceShift(sh).amount; });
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
        <div class="stat"><div class="label">Not yet invoiced</div><div class="value">${money(sums.unbilled, cur)}</div></div>
        <div class="stat"><div class="label">Awaiting payment</div><div class="value">${money(sums.outstanding, cur)}</div></div>
        <div class="stat ${sums.overdue > 0 ? 'overdue' : ''}"><div class="label">Overdue</div><div class="value">${money(sums.overdue, cur)}</div></div>
        <div class="stat"><div class="label">Paid</div><div class="value">${money(sums.paid, cur)}</div></div>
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
          <thead><tr><th>Number</th><th>Practice</th><th>Issued</th><th>Due</th><th>Status</th><th class="num">Total</th></tr></thead>
          <tbody>
            ${list.map((inv) => {
              const c = clientById(inv.clientId);
              const st = statusOf(inv);
              return `<tr class="clickable" data-id="${esc(inv.id)}" tabindex="0" role="link"
                aria-label="${esc(inv.number)}, ${c ? esc(c.name) : 'no practice'}, ${st}, ${esc(money(totals(inv).total, inv.currency))}">
                <td><strong>${esc(inv.number)}</strong></td>
                <td>${c ? esc(c.name) : '<span class="muted">No practice</span>'}</td>
                <td>${fmtDate(inv.issueDate)}</td>
                <td>${fmtDate(inv.dueDate)}</td>
                <td><span class="badge ${st}">${st}</span></td>
                <td class="num">${money(totals(inv).total, inv.currency)}</td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>` : state.invoices.length ? '<div class="empty">No invoices match this filter.</div>'
          : `<div class="empty"><p>No invoices yet. Log sessions on the calendar, then tap <strong>Invoice</strong> under the month summary.</p>
             <button class="primary" data-go="#/calendar">Go to calendar</button></div>`}
      </div>`;

    app.querySelector('#filter').onchange = (e) => { filter = e.target.value; renderInvoices(); };
    app.querySelector('#new-invoice').onclick = () => go('#/invoice/' + newInvoice().id + '/edit');
    app.querySelectorAll('tr[data-id]').forEach((tr) => tr.onclick = () => go('#/invoice/' + tr.dataset.id));
  }

  function onboardingSteps() {
    const s = state.settings;
    return [
      { done: !!(s.name && s.gmc), label: 'Your details', hint: 'Name, GMC number, address and bank details for payment.', go: '#/settings' },
      { done: !!s.ratesChecked, label: 'Set your hourly rates', hint: 'Standard rate, plus evening and weekend rates.', go: '#/settings' },
      { done: state.clients.length > 0, label: 'Add a practice', hint: 'The surgeries you do locum work for.', go: '#/clients/new' },
      { done: num(s.taxExpected) > 0 || hasVal(s.taxOverride), optional: true, label: 'Your expected income', hint: 'A rough figure for this tax year, so the app can work out what to put aside for tax.', go: '#/settings/tax' },
      { done: state.shifts.length > 0, label: 'Log your first session', hint: 'Tap a day on the calendar, then Morning, Afternoon…', go: '' },
    ];
  }

  function onboarding() {
    const steps = onboardingSteps();
    return `<div class="onboard">
      <h2>Get set up</h2>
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
          <label>Practice
            <select data-f="clientId">
              <option value="">Select a practice</option>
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
          <label>Paid on<input type="date" data-f="paidDate" value="${esc(inv.paidDate || '')}"></label>
        </div>
        ${state.clients.length ? '' : '<p class="muted">Tip: add practices in <a href="#" data-go="#/settings">Settings</a> first.</p>'}
      </div>

      <div class="card">
        <table class="items">
          <thead><tr><th style="width:55%">Description</th><th class="num">Hours / qty</th><th class="num">Rate</th><th class="num">Amount</th><th></th></tr></thead>
          <tbody id="items"></tbody>
        </table>
        <button class="link" id="add-item" style="margin-top:8px">${icon('plus')}Add line</button>

        <div class="row" style="margin-top:20px; align-items:flex-start">
          <div class="grid" style="flex:1; max-width:360px">
            <label>Discount (amount)<input type="number" inputmode="decimal" step="0.01" min="0" data-f="discount" value="${esc(inv.discount)}"></label>
            <label>VAT rate (%)<input type="number" inputmode="decimal" step="0.01" min="0" data-f="taxRate" value="${esc(inv.taxRate)}"></label>
            <label class="check"><input type="checkbox" id="inv-pension" ${inv.pension ? 'checked' : ''}> Pension this work: add the NHS employer contribution (14.38% of 90% of the fee)</label>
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
        ${num(inv.taxRate) ? `<div><span>VAT (${num(inv.taxRate)}%)</span><span>${money(t.tax, inv.currency)}</span></div>` : ''}
        ${t.employer ? `<div><span>NHS pension employer contribution</span><span>${money(t.employer, inv.currency)}</span></div>` : ''}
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
          <td><input data-k="description" value="${esc(it.description)}" placeholder="Session, mileage…" aria-label="Line ${i + 1} description"></td>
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
        if (f === 'status' && v === 'paid' && !inv.paidDate) inv.paidDate = app.querySelector('[data-f=paidDate]').value = today();
        if (f === 'paidDate' && v && inv.status !== 'paid') inv.status = app.querySelector('[data-f=status]').value = 'paid';
        if (f === 'clientId') inv.pension = app.querySelector('#inv-pension').checked = pensionApplies(v);
        save(); drawTotals();
      });
    });

    app.querySelector('#inv-pension').onchange = (e) => { inv.pension = e.target.checked; save(); drawTotals(); };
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
          ${inv.pension ? `<button id="forma">${icon('download')}<span>Form A</span></button>` : ''}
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
            ${inv.period ? `<div><span class="muted">Period:</span> ${fmtDate(inv.period.from)}${inv.period.to !== inv.period.from ? ' – ' + fmtDate(inv.period.to) : ''}</div>` : ''}
          </div>
        </div>
        <div class="parties">
          <div>
            <h4>From</h4>
            <strong>${esc(s.name) || '<span class="muted no-print">Add your details in Settings</span>'}</strong>
            ${s.gmc ? `<div>GMC no. ${esc(s.gmc)}</div>` : ''}
            <div class="pre">${esc(s.address)}</div>
            ${s.email ? `<div>${esc(s.email)}</div>` : ''}
            ${s.phone ? `<div>${esc(s.phone)}</div>` : ''}
            ${s.taxId ? `<div class="muted">VAT no. ${esc(s.taxId)}</div>` : ''}
          </div>
          <div style="text-align:right">
            <h4>Bill to</h4>
            ${c ? `<strong>${esc(c.name)}</strong>
              ${c.contact ? `<div>FAO ${esc(c.contact)}</div>` : ''}
              <div class="pre">${esc(c.address)}</div>
              ${c.email ? `<div>${esc(c.email)}</div>` : ''}` : '<span class="muted">—</span>'}
          </div>
        </div>
        <table>
          <thead><tr><th>Description</th><th class="num">${inv.items.every((it) => it.shiftId) ? 'Hours' : 'Qty'}</th><th class="num">Rate</th><th class="num">Amount</th></tr></thead>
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
          ${num(inv.taxRate) ? `<div><span>VAT (${num(inv.taxRate)}%)</span><span>${money(t.tax, inv.currency)}</span></div>` : ''}
          ${t.employer ? `<div><span>NHS pension employer contribution<small class="muted er-note">14.38% of pensionable pay (90% of fee)</small></span><span>${money(t.employer, inv.currency)}</span></div>` : ''}
          <div class="grand"><span>Total due</span><span>${money(t.total, inv.currency)}</span></div>
        </div>
        ${hasPayment(s) || s.payment ? `<div class="notes pay"><h4>Payment details</h4>
          ${paymentRows(s).map((r) => `<div class="pay-row"><span class="pay-label">${esc(r.label)}</span><span class="pay-value">${esc(r.value)}</span></div>`).join('')}
          ${s.payment ? `<div class="pre">${esc(s.payment)}</div>` : ''}</div>` : ''}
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
    const fa = app.querySelector('#forma');
    if (fa) fa.onclick = () => downloadPdf(fa, () => formAPdf(formA(inv)), `Form-A-${inv.number}.pdf`);
    app.querySelector('#duplicate').onclick = () => {
      const copy = newInvoice();
      Object.assign(copy, {
        clientId: inv.clientId, currency: inv.currency, taxRate: inv.taxRate,
        discount: inv.discount, notes: inv.notes, pension: !!inv.pension,
        items: inv.items.map((it) => { const x = Object.assign({}, it); delete x.shiftId; return x; }),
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

  // ---------- Practices (edited from Settings) ----------

  function practicesCard() {
    return `<section class="card" id="practices">
        <div class="row between" style="margin-bottom:12px">
          <h3 style="margin:0">Practices</h3>
          <button class="primary" type="button" data-go="#/clients/new">${icon('plus')}New practice</button>
        </div>
        ${state.clients.length ? `
        <table class="list client-list">
          <thead><tr><th>Practice</th><th>Contact</th><th class="num">Not invoiced</th><th class="num">Invoiced</th></tr></thead>
          <tbody>
            ${state.clients.map((c) => {
              const open = state.shifts.filter((sh) => sh.clientId === c.id && unbilled(sh)).reduce((a, sh) => a + priceShift(sh).amount, 0);
              const billed = state.invoices.filter((i) => i.clientId === c.id).reduce((a, i) => a + totals(i).total, 0);
              return `<tr class="clickable" data-client="${esc(c.id)}" tabindex="0" role="link" aria-label="${esc(c.name)}">
                <td><span class="dot" style="--c:${esc(c.color)}" aria-hidden="true"></span><strong>${esc(c.name)}</strong>${c.customRates ? ' <span class="badge">Own rates</span>' : ''}</td>
                <td>${esc(c.contact || c.email)}</td>
                <td class="num">${money(open)}</td><td class="num">${money(billed)}</td></tr>`;
            }).join('')}
          </tbody>
        </table>` : '<div class="empty">No practices yet. Add the surgeries you do locum work for.</div>'}
      </section>`;
  }

  function renderClients(editId) {
    const blank = { id: '', name: '', contact: '', email: '', phone: '', address: '', customRates: false, rates: { standard: '', bands: {} } };
    const editing = editId === 'new' ? blank : clientById(editId);
    if (!editing) return go('#/settings');
    const st = state.settings;

    app.innerHTML = `
      <div class="row between" style="margin-bottom:16px">
        <button class="link" id="back">${icon('back')}Settings</button>
      </div>
      <div class="card">
        <h3 style="margin-top:0">${editing.id ? 'Edit practice' : 'New practice'}</h3>
        <form id="client-form" class="grid">
          <label>Practice name<input name="name" required value="${esc(editing.name)}" placeholder="e.g. Riverside Surgery"></label>
          <label>Contact (practice manager)<input name="contact" value="${esc(editing.contact)}" autocomplete="off"></label>
          <label>Email for invoices<input name="email" type="email" value="${esc(editing.email)}"></label>
          <label>Phone<input name="phone" type="tel" value="${esc(editing.phone)}"></label>
          <label style="grid-column:1/-1">Address<textarea name="address">${esc(editing.address)}</textarea></label>
          <fieldset class="rates-box" style="grid-column:1/-1">
            <legend>Travel</legend>
            <div class="grid">
              <label>Round trip from home (miles)<input name="miles" type="number" inputmode="decimal" step="0.1" min="0" value="${esc(editing.miles || '')}" placeholder="For one-tap mileage"></label>
              <label>Practice pays mileage (£/mile)<input name="mileageRate" type="number" inputmode="decimal" step="0.01" min="0" value="${esc(editing.mileageRate || '')}" placeholder="Leave empty if not"></label>
            </div>
            <p class="muted sm">If the practice pays mileage, it’s added to their invoice.</p>
          </fieldset>
          <fieldset class="rates-box" style="grid-column:1/-1">
            <legend>NHS pension</legend>
            <label class="check"><input type="checkbox" name="pensionable" ${editing.pensionable !== false ? 'checked' : ''}> Pension work at this practice${st.pensionOn ? '' : ' <span class="muted">(once NHS pension is on in Settings)</span>'}</label>
            <div class="grid">
              <label>Practice ODS code<input name="odsCode" value="${esc(editing.odsCode || '')}" autocomplete="off" autocapitalize="characters" placeholder="e.g. A12345"></label>
              <label>NHS Pension Scheme EA code<input name="eaCode" value="${esc(editing.eaCode || '')}" autocomplete="off" autocapitalize="characters" placeholder="If known"></label>
            </div>
          </fieldset>
          <fieldset class="rates-box" style="grid-column:1/-1">
            <legend>Rates</legend>
            <label class="check"><input type="checkbox" name="customRates" ${editing.customRates ? 'checked' : ''}> This practice pays different rates</label>
            <div class="rate-grid" ${editing.customRates ? '' : 'hidden'}>
              <label>Standard (£/hour)<input name="r_standard" type="number" inputmode="decimal" step="0.01" min="0"
                value="${esc(editing.rates && hasVal(editing.rates.standard) ? editing.rates.standard : '')}" placeholder="${esc(st.rate)}"></label>
              ${st.bands.map((b) => `<label>${esc(b.name)} (£/hour)<input name="r_${esc(b.id)}" type="number" inputmode="decimal" step="0.01" min="0"
                value="${esc(editing.rates && editing.rates.bands && hasVal(editing.rates.bands[b.id]) ? editing.rates.bands[b.id] : '')}" placeholder="${esc(b.rate)}"></label>`).join('')}
              <p class="muted" style="grid-column:1/-1;margin:0">Leave a box empty to use your usual rate (shown faintly).</p>
            </div>
          </fieldset>
          <div class="row" style="grid-column:1/-1">
            <button class="primary" type="submit">Save practice</button>
            <button type="button" id="cancel">Cancel</button>
            ${editing.id ? `<button type="button" class="danger" id="delete" style="margin-left:auto">${icon('trash')}Delete</button>` : ''}
          </div>
        </form>
      </div>`;

    const form = app.querySelector('#client-form');
    form.elements['name'].focus();
    form.elements.customRates.onchange = (e) => { form.querySelector('.rate-grid').hidden = !e.target.checked; };
    form.onsubmit = (e) => {
      e.preventDefault();
      const el = form.elements;
      const bands = {};
      st.bands.forEach((b) => { const v = el['r_' + b.id].value; if (hasVal(v)) bands[b.id] = num(v); });
      const data = {
        name: el['name'].value.trim(), contact: el.contact.value.trim(), email: el.email.value.trim(),
        phone: el.phone.value.trim(), address: el.address.value.trim(), customRates: el.customRates.checked,
        pensionable: el.pensionable.checked, miles: num(el.miles.value), mileageRate: num(el.mileageRate.value), odsCode: el.odsCode.value.trim().toUpperCase(), eaCode: el.eaCode.value.trim().toUpperCase(),
        rates: { standard: hasVal(el.r_standard.value) ? num(el.r_standard.value) : '', bands },
      };
      if (editing.id) Object.assign(editing, data);
      else {
        const used = new Set(state.clients.map((c) => c.color));
        const color = PALETTE.find((x) => !used.has(x)) || PALETTE[state.clients.length % PALETTE.length];
        const c = Object.assign({ id: uid(), color }, data);
        state.clients.push(c);
        lastClientId = c.id;
      }
      state.clients.sort((a, b) => a.name.localeCompare(b.name));
      save(); go('#/settings');
      toast('Practice saved');
    };
    app.querySelector('#back').onclick = () => go('#/settings');
    app.querySelector('#cancel').onclick = () => go('#/settings');
    const del = app.querySelector('#delete');
    if (del) del.onclick = () =>
      removeWithUndo('clients', editing, `${editing.name} deleted`, () => go('#/settings'));
  }

  // ---------- Tax (UK, England / Wales / Northern Ireland) ----------
  // Self-employed locum profit sits on top of any salary: the salary uses the personal allowance and
  // the lower bands first, so the extra income tax is tax(salary + profit) - tax(salary). Class 4 NI is
  // charged on the profit alone. Class 2 NI is no longer payable (from 2024/25).
  // Rates and thresholds are frozen from 2024/25 to 2027/28.
  const TAX = { pa: 12570, taperFrom: 100000, basicBand: 37700, addFrom: 125140, basic: 0.2, higher: 0.4, add: 0.45,
    c4Lower: 12570, c4Upper: 50270, c4Main: 0.06, c4Upper2: 0.02 };

  function incomeTax(income) {
    income = Math.max(0, income);
    const pa = Math.max(0, TAX.pa - Math.max(0, income - TAX.taperFrom) / 2);
    const taxable = Math.max(0, income - pa);
    return Math.min(taxable, TAX.basicBand) * TAX.basic
      + Math.max(0, Math.min(taxable, TAX.addFrom) - TAX.basicBand) * TAX.higher
      + Math.max(0, taxable - TAX.addFrom) * TAX.add;
  }
  const class4 = (p) => Math.max(0, Math.min(p, TAX.c4Upper) - TAX.c4Lower) * TAX.c4Main + Math.max(0, p - TAX.c4Upper) * TAX.c4Upper2;

  // -> { earnings, basis, profit, incomeTax, ni, total, rate }  rate = share of each £ earned to put aside
  function taxPlan(earnings, y) {
    const s = state.settings;
    // Expected income is for the current tax year. Finished years use what was logged.
    const basis = Math.max(earnings, y == null || y >= taxYearOf(today()) ? num(s.taxExpected) : 0);
    const logged = y == null ? 0 : expenseYear(y).allowable;
    const expenses = round2(num(s.taxExpenses) + logged);
    const profit = Math.max(0, basis - expenses);
    const salary = Math.max(0, num(s.taxSalary));
    const it = incomeTax(salary + profit) - incomeTax(salary);
    const ni = class4(profit);
    const estRate = basis > 0 ? (it + ni) / basis : 0;
    const override = hasVal(s.taxOverride) ? num(s.taxOverride) / 100 : null;
    const rate = override != null ? override : estRate;
    return { earnings, basis, logged, expenses, profit, incomeTax: it, ni, rate, override: override != null, total: round2(earnings * rate) };
  }

  // ---------- Dashboard ----------

  // UK tax years run 6 April to 5 April; sole traders may treat 31 March as the year end,
  // so a tax year here is the twelve calendar months April to March.
  const taxYearOf = (iso) => { const y = +iso.slice(0, 4), m = +iso.slice(5, 7); return m >= 4 ? y : y - 1; };
  const tyLabel = (y) => `${y}/${String((y + 1) % 100).padStart(2, '0')}`;
  const tyMonths = (y) => Array.from({ length: 12 }, (_, i) => { const m = (i + 3) % 12 + 1; return `${m >= 4 ? y : y + 1}-${String(m).padStart(2, '0')}`; });
  const monthShort = (ym) => dateOf(ym + '-01').toLocaleDateString(LOCALE, { month: 'short' });
  const monthLong = (ym) => dateOf(ym + '-01').toLocaleDateString(LOCALE, { month: 'long', year: 'numeric' });

  const CATS = [
    { key: 'unbilled', label: 'Not invoiced' },
    { key: 'draft', label: 'Draft' },
    { key: 'sent', label: 'Sent' },
    { key: 'paid', label: 'Paid' },
  ];
  // Invoices count towards the month of the work (start of the invoice period), else the issue date.
  const invDate = (inv) => (inv.period && inv.period.from) || inv.issueDate || today();
  const invNet = (inv) => { const t = totals(inv); return round2(t.subtotal - t.discount); }; // VAT is not income
  const invCat = (inv) => (inv.status === 'paid' ? 'paid' : inv.status === 'sent' ? 'sent' : 'draft');

  // Every amount earned, as { date, cat, amount, inv? }, in the default currency.
  function earningsEntries() {
    const cur = state.settings.currency;
    const out = state.shifts.filter(unbilled).map((sh) => ({ date: sh.date, cat: 'unbilled', amount: priceShift(sh).amount }));
    state.invoices.forEach((inv) => {
      if ((inv.currency || cur) !== cur) return;
      out.push({ date: invDate(inv), cat: invCat(inv), amount: invNet(inv), inv });
    });
    return out.filter((e) => e.date && e.amount);
  }

  let dashYear = taxYearOf(today());

  function niceMax(v) {
    if (v <= 0) return { max: 1000, step: 250 };
    const raw = v / 4;
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const step = [1, 2, 2.5, 5, 10].map((k) => k * p).find((k) => k >= raw);
    return { max: step * Math.ceil(v / step), step };
  }
  const moneyShort = (n) => n >= 1000 ? '£' + (n / 1000).toLocaleString(LOCALE, { maximumFractionDigits: 1 }) + 'k' : '£' + Math.round(n);
  const pct = (r) => (r * 100).toLocaleString(LOCALE, { maximumFractionDigits: 1 }) + '%';

  function renderDashboard() {
    const all = earningsEntries();
    const years = [...new Set(all.map((e) => taxYearOf(e.date)).concat(taxYearOf(today())))].sort((a, b) => a - b);
    const months = tyMonths(dashYear);
    const inYear = all.filter((e) => taxYearOf(e.date) === dashYear);
    const byMonth = months.map((ym) => {
      const row = { ym, unbilled: 0, draft: 0, sent: 0, paid: 0 };
      inYear.filter((e) => e.date.slice(0, 7) === ym).forEach((e) => { row[e.cat] += e.amount; });
      row.total = CATS.reduce((a, c) => a + row[c.key], 0);
      return row;
    });
    const sums = { unbilled: 0, draft: 0, sent: 0, paid: 0 };
    inYear.forEach((e) => { sums[e.cat] += e.amount; });
    const earned = CATS.reduce((a, c) => a + sums[c.key], 0);
    const plan = taxPlan(earned, dashYear);
    const s = state.settings;
    const taxSetUp = num(s.taxSalary) > 0 || num(s.taxExpenses) > 0 || plan.logged > 0 || num(s.taxExpected) > 0 || hasVal(s.taxOverride);
    // Part-way through the year, a rate worked out from the income so far is too low (often 0%).
    const needExpected = dashYear === taxYearOf(today()) && !num(s.taxExpected) && !plan.override;
    const noRate = needExpected && plan.rate === 0;
    const t = today();
    const overdue = inYear.filter((e) => e.inv && statusOf(e.inv) === 'overdue').reduce((a, e) => a + e.amount, 0);

    const aside = (v) => (noRate ? '–' : money(v));

    app.innerHTML = `
      <div class="dash-head">
        <div class="year-pick" role="group" aria-label="Tax year">
          <button class="icon-btn" id="ty-prev" aria-label="Previous tax year">${icon('back')}</button>
          <h2 id="ty-title">Tax year ${tyLabel(dashYear)}</h2>
          <button class="icon-btn flip" id="ty-next" aria-label="Next tax year">${icon('back')}</button>
        </div>
        <span class="muted">April ${dashYear} – March ${dashYear + 1}${dashYear === taxYearOf(t) ? ' · this year' : ''}</span>
      </div>

      <div class="stats">
        <div class="stat"><div class="label">Earned (logged)</div><div class="value">${money(earned)}</div></div>
        <div class="stat"><div class="label">Paid</div><div class="value">${money(sums.paid)}</div></div>
        <div class="stat ${overdue > 0 ? 'overdue' : ''}"><div class="label">Awaiting payment</div><div class="value">${money(sums.sent)}</div></div>
        <div class="stat"><div class="label">Tax to set aside</div><div class="value">${noRate ? '<a href="#h-tax" id="to-expected">Not worked out</a>' : money(plan.total)}</div></div>
      </div>

      <section class="card viz" aria-labelledby="h-earn">
        <div class="row between viz-top">
          <h3 id="h-earn">Earnings by month</h3>
          ${legend()}
        </div>
        <div class="dash-grid">
          <div class="cols-wrap" id="cols"></div>
          <div class="pie-wrap" id="pie"></div>
        </div>
        <details class="table-view">
          <summary>Show as a table</summary>
          <div class="scroll-x"><table>
            <thead><tr><th>Month</th>${CATS.map((c) => `<th class="num">${c.label}</th>`).join('')}<th class="num">Total</th></tr></thead>
            <tbody>${byMonth.map((r) => `<tr><td>${esc(monthLong(r.ym))}</td>${CATS.map((c) => `<td class="num">${money(r[c.key])}</td>`).join('')}<td class="num"><strong>${money(r.total)}</strong></td></tr>`).join('')}
              <tr class="tot"><td><strong>Year</strong></td>${CATS.map((c) => `<td class="num"><strong>${money(sums[c.key])}</strong></td>`).join('')}<td class="num"><strong>${money(earned)}</strong></td></tr></tbody>
          </table></div>
        </details>
        <p class="muted small-note">Amounts before VAT. Not invoiced includes sessions booked for later in the month or year. Invoices count in the month the work started.</p>
      </section>

      <section class="card" aria-labelledby="h-tax">
        <div class="row between">
          <h3 id="h-tax" style="margin:0">Tax return ${tyLabel(dashYear)}</h3>
          <button class="small" data-go="#/settings/tax">${taxSetUp ? 'Tax settings' : 'Set up'}</button>
        </div>
        ${taxSetUp ? '' : `<p class="note-box">Add your yearly salary and expenses in <a href="#" data-go="#/settings/tax">Settings</a> for an accurate figure. Until then the estimate assumes locum work is your only income.</p>`}
        ${needExpected ? `<form class="note-box" id="expected-form">
          <label for="expected-in"><strong>What do you expect to earn from locum work this tax year?</strong></label>
          <p>${noRate ? 'Without this, the app can’t tell you how much to put aside.' : 'Until you enter this, the figure below only counts what you’ve logged so far, so it’s likely to be too low.'} A rough figure is fine.</p>
          <div class="row"><input id="expected-in" type="number" inputmode="decimal" step="1" min="1" required placeholder="£ for ${tyLabel(dashYear)}">
          <button class="primary" type="submit">Work it out</button></div>
        </form>` : ''}
        <div class="tax-sum">
          <div class="rate-big"><span class="muted">Set aside</span><strong>${noRate ? '–' : pct(plan.rate)}</strong><span class="muted">of every £ you invoice</span></div>
          <dl class="tax-lines">
            <div><dt>Locum income${plan.basis > earned ? ' (expected)' : ''}</dt><dd>${money(plan.basis)}</dd></div>
            <div><dt>Less expenses${plan.logged ? ` (<a href="#" data-go="#/expenses">${money(plan.logged)} logged</a>${num(s.taxExpenses) ? ` + ${money(num(s.taxExpenses))} other` : ''})` : ''}</dt><dd>−${money(Math.min(plan.expenses, plan.basis))}</dd></div>
            <div><dt>Taxable profit</dt><dd>${money(plan.profit)}</dd></div>
            <div><dt>Salary (taxed through PAYE)</dt><dd>${money(num(s.taxSalary))}</dd></div>
            <div><dt>Extra income tax</dt><dd>${money(plan.incomeTax)}</dd></div>
            <div><dt>Class 4 National Insurance</dt><dd>${money(plan.ni)}</dd></div>
            <div class="grand"><dt>Set aside for ${money(earned)} logged</dt><dd>${aside(plan.total)}</dd></div>
          </dl>
        </div>
        ${plan.override ? `<p class="muted small-note">Using your fixed rate of ${pct(plan.rate)} from Settings (the estimate would be ${pct(plan.basis ? (plan.incomeTax + plan.ni) / plan.basis : 0)}).</p>` : ''}
        <p class="muted small-note">Pay by <strong>31 January ${dashYear + 2}</strong> (self assessment for ${tyLabel(dashYear)}). If your bill is over £1,000 HMRC may also ask for payments on account towards the next year, due 31 January and 31 July. England, Wales and NI rates; Scottish taxpayers should set a fixed rate in Settings. This is an estimate, not tax advice.</p>

        <h4 class="sub">By month</h4>
        <table class="tax-table">
          <thead><tr><th>Month</th><th class="num">Earned</th><th class="num">Set aside</th></tr></thead>
          <tbody>${byMonth.filter((r) => r.total).map((r) => `<tr><td>${esc(monthLong(r.ym))}</td><td class="num">${money(r.total)}</td><td class="num"><strong>${aside(round2(r.total * plan.rate))}</strong></td></tr>`).join('') || '<tr><td colspan="3" class="muted">Nothing logged in this tax year yet.</td></tr>'}</tbody>
        </table>

        <h4 class="sub">By invoice</h4>
        ${inYear.some((e) => e.inv) ? `<table class="tax-table inv-tax">
          <thead><tr><th>Invoice</th><th>Practice</th><th>Status</th><th class="num">Amount</th><th class="num">Set aside</th></tr></thead>
          <tbody>${inYear.filter((e) => e.inv).sort((a, b) => b.date.localeCompare(a.date)).map((e) => {
            const c = clientById(e.inv.clientId), st = statusOf(e.inv);
            return `<tr class="clickable" data-inv="${esc(e.inv.id)}" tabindex="0" role="link" aria-label="${esc(e.inv.number)}, set aside ${noRate ? 'not worked out' : esc(money(round2(e.amount * plan.rate)))}">
              <td><strong>${esc(e.inv.number)}</strong><div class="muted sm">${fmtDate(e.date)}</div></td><td>${c ? esc(c.name) : '<span class="muted">No practice</span>'}</td>
              <td><span class="badge ${st}">${st}</span></td><td class="num">${money(e.amount)}</td><td class="num"><strong>${aside(round2(e.amount * plan.rate))}</strong></td></tr>`;
          }).join('')}</tbody>
        </table>` : '<p class="muted">No invoices in this tax year yet.</p>'}

        <h4 class="sub">By tax year</h4>
        <table class="tax-table">
          <thead><tr><th>Tax year</th><th class="num">Earned</th><th class="num">Rate</th><th class="num">Set aside</th></tr></thead>
          <tbody>${years.slice().reverse().map((y) => {
            const e = all.filter((x) => taxYearOf(x.date) === y).reduce((a, x) => a + x.amount, 0);
            const p = taxPlan(e, y);
            return `<tr class="${y === dashYear ? 'cur' : ''}"><td>${tyLabel(y)}</td><td class="num">${money(e)}</td><td class="num">${noRate && y === dashYear ? '–' : pct(p.rate)}</td><td class="num"><strong>${y === dashYear ? aside(p.total) : money(p.total)}</strong></td></tr>`;
          }).join('')}</tbody>
        </table>
        <p class="muted small-note">Other years use this year’s salary and other expenses, plus what you logged in that year.</p>
      </section>`;

    const expForm = app.querySelector('#expected-form');
    if (expForm) expForm.onsubmit = (e) => {
      e.preventDefault();
      s.taxExpected = Math.max(0, num(app.querySelector('#expected-in').value));
      save(); renderDashboard();
    };
    const toExpected = app.querySelector('#to-expected');
    if (toExpected) toExpected.onclick = (e) => { e.preventDefault(); app.querySelector('#expected-in').focus(); };
    app.querySelector('#ty-prev').onclick = () => { dashYear--; renderDashboard(); };
    app.querySelector('#ty-next').onclick = () => { dashYear++; renderDashboard(); };
    app.querySelectorAll('tr[data-inv]').forEach((tr) => tr.onclick = () => go('#/invoice/' + tr.dataset.inv));
    drawColumns(byMonth);
    drawPie(sums, earned);
  }

  function legend() {
    return `<ul class="legend">${CATS.map((c) => `<li><span class="sw" style="background:var(--s-${c.key})"></span>${c.label}</li>`).join('')}</ul>`;
  }

  // Shared hover tooltip for both charts.
  function tipFor(wrap) {
    let tip = wrap.querySelector('.tip');
    if (!tip) { tip = document.createElement('div'); tip.className = 'tip'; tip.hidden = true; wrap.appendChild(tip); }
    return {
      show(html, x, y) {
        tip.innerHTML = html; tip.hidden = false;
        const w = tip.offsetWidth, W = wrap.clientWidth;
        tip.style.left = Math.max(0, Math.min(W - w, x - w / 2)) + 'px';
        tip.style.top = Math.max(0, y - tip.offsetHeight - 10) + 'px';
      },
      hide() { tip.hidden = true; },
    };
  }
  const tipRows = (rows) => rows.map((r) => `<div class="tip-row"><span class="sw" style="background:var(--s-${r.key})"></span><span>${esc(r.label)}</span><strong>${money(r.v)}</strong></div>`).join('');

  function drawColumns(byMonth) {
    const wrap = app.querySelector('#cols');
    const W = Math.max(280, wrap.clientWidth || 600), H = 260;
    const padL = 44, padR = 4, padT = 12, padB = 26;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const { max, step } = niceMax(Math.max(...byMonth.map((r) => r.total)));
    const y = (v) => padT + plotH - (v / max) * plotH;
    const slot = plotW / byMonth.length;
    const bw = Math.min(36, slot * 0.62);
    const ticks = []; for (let v = 0; v <= max + 1e-9; v += step) ticks.push(v);
    const order = ['paid', 'sent', 'draft', 'unbilled']; // bottom to top
    const curYm = today().slice(0, 7);

    const bars = byMonth.map((r, i) => {
      const x = padL + slot * i + (slot - bw) / 2;
      let base = 0;
      const segs = order.filter((k) => r[k] > 0);
      const rects = segs.map((k, j) => {
        const y0 = y(base), y1 = y(base + r[k]);
        base += r[k];
        const top = j === segs.length - 1;
        const h = Math.max(0, y0 - y1 - (j > 0 ? 2 : 0)); // 2px surface gap between segments
        const yy = y1;
        if (h <= 0) return '';
        // Rounded top only on the top segment; square where it meets the baseline or another segment.
        return top && h > 4
          ? `<path d="M${x},${yy + h} V${yy + 4} Q${x},${yy} ${x + 4},${yy} H${x + bw - 4} Q${x + bw},${yy} ${x + bw},${yy + 4} V${yy + h} Z" fill="var(--s-${k})"/>`
          : `<rect x="${x}" y="${yy}" width="${bw}" height="${h}" fill="var(--s-${k})"/>`;
      }).join('');
      const label = `${monthLong(r.ym)}: ${money(r.total)}${r.total ? ' (' + CATS.filter((c) => r[c.key]).map((c) => `${c.label} ${money(r[c.key])}`).join(', ') + ')' : ''}`;
      return `<g class="col" data-i="${i}">
        ${rects}
        <rect class="hit" x="${padL + slot * i}" y="${padT}" width="${slot}" height="${plotH + padB}" fill="transparent" tabindex="0" role="img" aria-label="${esc(label)}"/>
        <text x="${padL + slot * i + slot / 2}" y="${H - 8}" text-anchor="middle" class="ax${r.ym === curYm ? ' now' : ''}">${esc(slot < 34 ? monthShort(r.ym).slice(0, 1) : monthShort(r.ym).slice(0, 3))}</text>
      </g>`;
    }).join('');

    wrap.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" class="chart" role="group" aria-label="Earnings by month, stacked by invoice status">
      ${ticks.map((v) => `<line x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}" class="${v === 0 ? 'base' : 'grid'}"/>
        <text x="${padL - 8}" y="${y(v) + 4}" text-anchor="end" class="ax">${moneyShort(v)}</text>`).join('')}
      ${bars}
    </svg>`;

    const tip = tipFor(wrap);
    const show = (g) => {
      const r = byMonth[+g.dataset.i];
      wrap.querySelectorAll('.col').forEach((c) => c.classList.toggle('dim', c !== g));
      const rows = CATS.slice().reverse().filter((c) => r[c.key]).map((c) => ({ key: c.key, label: c.label, v: r[c.key] }));
      tip.show(`<div class="tip-h">${esc(monthLong(r.ym))}</div>${rows.length ? tipRows(rows) : '<div class="muted">Nothing logged</div>'}
        ${rows.length > 1 ? `<div class="tip-row tot"><span></span><span>Total</span><strong>${money(r.total)}</strong></div>` : ''}`,
        padL + slot * (+g.dataset.i) + slot / 2, Math.min(y(r.total), padT + plotH - 10));
    };
    const clear = () => { tip.hide(); wrap.querySelectorAll('.col').forEach((c) => c.classList.remove('dim')); };
    wrap.querySelectorAll('.col').forEach((g) => {
      g.addEventListener('pointerenter', () => show(g));
      g.querySelector('.hit').addEventListener('focus', () => show(g));
      g.querySelector('.hit').addEventListener('blur', clear);
    });
    wrap.querySelector('svg').addEventListener('pointerleave', clear);
  }

  function drawPie(sums, total) {
    const wrap = app.querySelector('#pie');
    const S = 200, cx = S / 2, cy = S / 2, R = 92, r = 58;
    const parts = CATS.filter((c) => sums[c.key] > 0);
    let a0 = -Math.PI / 2;
    const pt = (a, rad) => [cx + rad * Math.cos(a), cy + rad * Math.sin(a)];
    const arcs = parts.map((c) => {
      const frac = sums[c.key] / total;
      const a1 = a0 + frac * Math.PI * 2;
      let d;
      if (frac >= 0.9999) {
        d = `M${cx},${cy - R} A${R},${R} 0 1 1 ${cx - 0.01},${cy - R} Z M${cx},${cy - r} A${r},${r} 0 1 0 ${cx + 0.01},${cy - r} Z`;
      } else {
        const big = a1 - a0 > Math.PI ? 1 : 0;
        const [x0, y0] = pt(a0, R), [x1, y1] = pt(a1, R), [x2, y2] = pt(a1, r), [x3, y3] = pt(a0, r);
        d = `M${x0},${y0} A${R},${R} 0 ${big} 1 ${x1},${y1} L${x2},${y2} A${r},${r} 0 ${big} 0 ${x3},${y3} Z`;
      }
      const mid = (a0 + a1) / 2;
      a0 = a1;
      return { c, d, frac, mid };
    });
    wrap.innerHTML = `
      <svg viewBox="0 0 ${S} ${S}" class="chart donut" role="group" aria-label="Share of the year's earnings by status">
        ${total ? arcs.map((p) => `<path d="${p.d}" fill="var(--s-${p.c.key})" fill-rule="evenodd" class="slice" data-k="${p.c.key}" tabindex="0" role="img"
          aria-label="${esc(p.c.label)}: ${esc(money(sums[p.c.key]))}, ${pct(p.frac)}"/>`).join('')
          : `<circle cx="${cx}" cy="${cy}" r="${(R + r) / 2}" fill="none" stroke="var(--border)" stroke-width="${R - r}"/>`}
        <text x="${cx}" y="${cy - 4}" text-anchor="middle" class="donut-v">${esc(moneyShort(total))}</text>
        <text x="${cx}" y="${cy + 16}" text-anchor="middle" class="ax">this year</text>
      </svg>
      <ul class="pie-key">${CATS.map((c) => `<li><span class="sw" style="background:var(--s-${c.key})"></span><span>${c.label}</span>
        <strong>${money(sums[c.key])}</strong><span class="muted">${total ? pct(sums[c.key] / total) : '–'}</span></li>`).join('')}</ul>`;
    const tip = tipFor(wrap);
    const svg = wrap.querySelector('svg');
    const show = (el) => {
      const k = el.dataset.k, p = arcs.find((x) => x.c.key === k);
      wrap.querySelectorAll('.slice').forEach((x) => x.classList.toggle('dim', x !== el));
      const box = svg.getBoundingClientRect(), scale = box.width / S, off = svg.offsetLeft;
      const [px, py] = pt(p.mid, (R + r) / 2);
      tip.show(`${tipRows([{ key: k, label: p.c.label, v: sums[k] }])}<div class="muted sm">${pct(p.frac)} of ${esc(money(total))}</div>`, off + px * scale, svg.offsetTop + py * scale);
    };
    const clear = () => { tip.hide(); wrap.querySelectorAll('.slice').forEach((x) => x.classList.remove('dim')); };
    wrap.querySelectorAll('.slice').forEach((el) => {
      el.addEventListener('pointerenter', () => show(el));
      el.addEventListener('focus', () => show(el));
      el.addEventListener('blur', clear);
    });
    svg.addEventListener('pointerleave', clear);
  }

  // Redraw the column chart to fit when the window is resized.
  let resizeT, lastW = window.innerWidth;
  window.addEventListener('resize', () => {
    if (window.innerWidth === lastW) return; // phones fire resize when the address bar hides
    lastW = window.innerWidth;
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { if (document.body.dataset.view === 'dashboard') renderDashboard(); }, 150);
  });

  // ---------- NHS pension: GP locum Forms A and B ----------
  // One Form A per pensionable invoice (the practice validates Part 2); one Form B per month,
  // listing every Form A for work done that month, with the employee and employer contributions.

  const fmtSlash = (iso) => (iso ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '');
  const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

  // Dates worked as From–To periods: consecutive days join up; any break starts a new period.
  function periodsOf(dates) {
    const out = [];
    [...new Set(dates)].sort().forEach((d) => {
      const last = out[out.length - 1];
      if (last && addDays(last.to, 1) === d) last.to = d;
      else out.push({ from: d, to: d });
    });
    return out;
  }
  const periodDays = (p) => Math.round((dateOf(p.to) - dateOf(p.from)) / DAY_MS) + 1;

  function formA(inv) {
    const t = totals(inv);
    const dates = state.shifts.filter((sh) => sh.invoiceId === inv.id).map((sh) => sh.date);
    const periods = dates.length ? periodsOf(dates)
      : [{ from: (inv.period && inv.period.from) || inv.issueDate, to: (inv.period && inv.period.to) || inv.issueDate }];
    // Each session has its own ten weeks, so the form is due by the first one's cut-off.
    const first = periods[0].from;
    const last = periods[periods.length - 1].to;
    return Object.assign(pensionBoxes(t.fee), {
      inv, client: clientById(inv.clientId), periods, first, last,
      month: first.slice(0, 7),
      deadline: addDays(first, 70), // the 10-week rule, for the earliest session
      lastDeadline: addDays(last, 70), // after this, every session is too old
      paidOn: inv.status === 'paid' ? inv.paidDate || '' : '',
    });
  }
  const pensionForms = () => state.invoices.filter((inv) => inv.pension).map(formA).filter((f) => f.fee > 0);

  // Form B lists each period separately; the fee is split by what the sessions in each period earned.
  function formBLines(f) {
    const shifts = state.shifts.filter((sh) => sh.invoiceId === f.inv.id);
    const raw = f.periods.map((p) => shifts.filter((sh) => sh.date >= p.from && sh.date <= p.to).reduce((a, sh) => a + priceShift(sh).amount, 0));
    const sum = raw.reduce((a, x) => a + x, 0);
    let payLeft = f.pay, erLeft = f.employer;
    return f.periods.map((p, i) => {
      const share = sum ? raw[i] / sum : 1 / f.periods.length;
      const end = i === f.periods.length - 1;
      const pay = end ? round2(payLeft) : round2(f.pay * share);
      const employer = end ? round2(erLeft) : round2(f.employer * share);
      payLeft -= pay; erLeft -= employer;
      return { f, from: p.from, to: p.to, pay, employer };
    });
  }

  // Annualised pay sets the tier: all GP pensionable pay ÷ days of pensionable service × 365.
  function pensionYear(y) {
    const s = state.settings;
    const forms = pensionForms().filter((f) => taxYearOf(f.month + '-01') === y);
    const days = new Set();
    forms.forEach((f) => f.periods.forEach((p) => { for (let d = p.from; d <= p.to; d = addDays(d, 1)) days.add(d); }));
    const pay = round2(forms.reduce((a, f) => a + f.pay, 0));
    const otherPay = Math.max(0, num(s.pensionOtherPay));
    const otherDays = Math.max(0, num(s.pensionOtherDays));
    const service = Math.min(365, otherDays >= 365 ? 365 : otherDays + days.size);
    const annual = service ? Math.floor(round2((pay + otherPay) / service * 365)) : 0;
    const auto = tierFor(annual);
    const tier = hasVal(s.pensionTier) ? num(s.pensionTier) : auto;
    return { forms, pay, employer: round2(forms.reduce((a, f) => a + f.employer, 0)), locumDays: days.size,
      otherPay, otherDays, service, annual, auto, tier, chosen: hasVal(s.pensionTier) };
  }

  function formBData(ym) {
    const yr = pensionYear(taxYearOf(ym + '-01'));
    const forms = yr.forms.filter((f) => f.month === ym).sort((a, b) => a.periods[0].from.localeCompare(b.periods[0].from));
    const lines = forms.flatMap(formBLines);
    const a = round2(lines.reduce((x, l) => x + l.pay, 0));
    const h = round2(lines.reduce((x, l) => x + l.employer, 0));
    const b = round2(a * yr.tier / 100);
    const j = round2(yr.forms.filter((f) => f.month <= ym).reduce((x, f) => x + f.pay, 0));
    const lastDay = forms.reduce((m, f) => (f.last > m ? f.last : m), ym + '-01');
    const ref = (state.settings.pensionRef || '').replace(/\s/g, '');
    const upr = `${ref || '########'}LOC${MON[+lastDay.slice(5, 7) - 1]}${lastDay.slice(0, 4)}`;
    const paidDates = forms.map((f) => f.paidOn).filter(Boolean).sort();
    // Contributions are due by the 7th of the month after you're paid.
    const payBy = forms.length && paidDates.length === forms.length
      ? shiftMonth(paidDates[paidDates.length - 1].slice(0, 7), 1) + '-07' : '';
    return { yr, forms, lines, a, b, h, g: b, i: round2(b + h), j, upr, payBy };
  }

  const tyRange = (y) => `1 April ${y} to 31 March ${y + 1}`;
  const missingPensionDetails = () => {
    const s = state.settings;
    return [['name', 'your name'], ['niNumber', 'NI number'], ['pensionEa', 'PCSE/LHB EA code'], ['pensionRef', 'NHS Pensions membership number (for the payment reference)']]
      .filter(([k]) => !String(s[k] || '').trim()).map(([, label]) => label);
  };

  // A plain, readable summary PDF of the values the forms ask for (not the official form itself).
  async function pensionPdf(title, subtitle, sections) {
    const JsPDF = await loadPdfLib();
    const pdf = new JsPDF({ unit: 'mm', format: 'a4' });
    const W = pdf.internal.pageSize.getWidth(), H = pdf.internal.pageSize.getHeight();
    const M = 18, R = W - M;
    const ink = [29, 35, 48], muted = [107, 114, 128], rule = [227, 230, 235];
    const text = (str, x, yy, o = {}) => {
      pdf.setFont('helvetica', o.bold ? 'bold' : 'normal');
      pdf.setFontSize(o.size || 10);
      pdf.setTextColor(...(o.color || ink));
      pdf.text(pdfText(str), x, yy, { align: o.align || 'left' });
    };
    const wrap = (str, width, size) => { pdf.setFontSize(size || 10); return pdf.splitTextToSize(pdfText(str), width); };
    let y = 24;
    const need = (h) => { if (y + h > H - 16) { pdf.addPage(); y = 22; } };

    text(title, M, y, { bold: true, size: 18 }); y += 7;
    wrap(subtitle, R - M, 9).forEach((l) => { text(l, M, y, { size: 9, color: muted }); y += 4.2; });
    y += 6;

    sections.forEach((sec) => {
      need(16);
      text(sec.title.toUpperCase(), M, y, { size: 8, bold: true, color: muted });
      y += 2.5; pdf.setDrawColor(...rule); pdf.line(M, y, R, y); y += 6;
      (sec.rows || []).forEach(([label, value, box]) => {
        const ls = wrap(label, R - M - 52);
        need(ls.length * 4.6 + 2);
        ls.forEach((l, k) => text(l, M, y + k * 4.6));
        if (box) text(box, R - 46, y, { size: 8, color: muted, align: 'right' });
        text(value || '-', R, y, { bold: true, align: 'right' });
        y += ls.length * 4.6 + 2;
      });
      if (sec.table) {
        const { cols, rows } = sec.table;
        const total = cols.reduce((a, c) => a + c.w, 0);
        let x = M;
        const xs = cols.map((c) => { const at = c.align === 'right' ? x + (c.w / total) * (R - M) : x; x += (c.w / total) * (R - M); return at; });
        const head = () => {
          cols.forEach((c, k) => text(c.h, xs[k], y, { size: 7.5, bold: true, color: muted, align: c.align }));
          y += 2.5; pdf.line(M, y, R, y); y += 5;
        };
        head();
        rows.forEach((r) => {
          if (y + 6 > H - 16) { pdf.addPage(); y = 22; head(); }
          r.forEach((v, k) => text(v, xs[k], y, { size: 9, align: cols[k].align, bold: cols[k].bold }));
          y += 6;
        });
        if (!rows.length) { text('None', M, y, { color: muted }); y += 6; }
      }
      if (sec.note) wrap(sec.note, R - M, 9).forEach((l) => { need(5); text(l, M, y, { size: 9, color: muted }); y += 4.4; });
      y += 6;
    });
    return pdf.output('blob');
  }

  function formAPdf(f) {
    const s = state.settings, c = f.client || {};
    const y = taxYearOf(f.month + '-01');
    const m = (n) => pdfText(money(n, 'GBP'));
    return pensionPdf('GP locum Form A details', `NHS Pension Scheme, ${tyRange(y)} · Invoice ${f.inv.number} · Prepared ${fmtSlash(today())}`, [
      { title: 'Part 1: GP locum', rows: [
        ['Your name', s.name], ['NI number', s.niNumber], ['PCSE or LHB EA code', s.pensionEa],
        ['GMC registration number', s.gmc], ['Practice ODS code', c.odsCode],
      ] },
      { title: 'Dates worked', table: {
        cols: [{ h: 'FROM', w: 1 }, { h: 'TO', w: 1 }, { h: 'DAYS', w: 0.6, align: 'right' }],
        rows: f.periods.map((p) => [fmtSlash(p.from), fmtSlash(p.to), String(periodDays(p))]),
      } },
      { title: 'Part 2: for the practice to validate', rows: [
        ['GP locum’s basic fee (excluding employer contributions)', m(f.fee), 'Box 1'],
        ['GP locum’s pensionable pay (90% of box 1)', m(f.pay), 'Box 2'],
        ['NHS Pension Scheme employer contributions (14.38% of box 2)', m(f.employer), 'Box 3'],
        ['Work done for', c.name], ['NHS Pension Scheme EA code', c.eaCode],
        ['Practice address', (c.address || '').replace(/\s*\n\s*/g, ', ')],
      ] },
      { title: 'Deadlines', note: `Submit by ${fmtSlash(f.deadline)}: NHS Pensions rejects locum work that ended more than 10 weeks ago.${f.first !== f.last ? ` The date is counted from the first session, ${fmtSlash(f.first)}, because each session has its own 10 weeks.` : ''} Pay the employee and employer contributions to NHS England/PCSE (or your LHB) by the 7th of the month after you are paid. In England, submit on PCSE Online; the practice approves Part 2 there. This is a summary of the values to enter, prepared with Locum GP. It is not the official NHS Pensions form.` },
    ]);
  }

  function formBPdf(ym) {
    const s = state.settings, d = formBData(ym), y = taxYearOf(ym + '-01');
    const m = (n) => pdfText(money(n, 'GBP'));
    return pensionPdf('GP locum Form B details', `NHS Pension Scheme, ${tyRange(y)} · ${monthLong(ym)} · Prepared ${fmtSlash(today())}`, [
      { title: 'Personal details', rows: [
        ['Unique payment reference (UPR)', d.upr], ['Name', s.name], ['Date of birth', fmtSlash(s.dob)],
        ['NI number', s.niNumber], ['PCSE/LHB EA code', s.pensionEa], ['GMC number', s.gmc],
        ['Home address', (s.address || '').replace(/\s*\n\s*/g, ', ')], ['Email address', s.email],
        ['Month and year this form refers to', monthLong(ym)],
      ] },
      { title: `Part 1: tiered contribution rate ${d.yr.tier}%`, table: {
        cols: [{ h: 'EA CODE', w: 0.8 }, { h: 'PRACTICE', w: 1.9 }, { h: 'FIRST DAY', w: 1 }, { h: 'LAST DAY', w: 1 }, { h: 'PAY RECEIVED', w: 1.1 },
          { h: 'PENSIONABLE PAY', w: 1.25, align: 'right' }, { h: 'EMPLOYER', w: 1, align: 'right' }],
        rows: d.lines.map((l) => [(l.f.client && l.f.client.eaCode) || '', pdfText((l.f.client && l.f.client.name) || '').slice(0, 26),
          fmtSlash(l.from), fmtSlash(l.to), fmtSlash(l.f.paidOn), m(l.pay), m(l.employer)]),
      } },
      { title: 'Part 2', rows: [
        ['Total pensionable pay (box 2 of each Form A)', m(d.a), 'a'],
        [`Employee contributions (a × ${d.yr.tier}%)`, m(d.b), 'b'],
        ['Grand total of employee contributions (b to f)', m(d.g), 'g'],
        ['Grand total of employer contributions (14.38%, box 3 of each Form A)', m(d.h), 'h'],
        ['Grand total of employee and employer contributions (g + h)', m(d.i), 'i'],
        ['Cumulative freelance GP locum pensionable income this year', m(d.j), 'j'],
      ], note: 'Boxes c to f (added years, MPAVCs, additional pension, ERRBO) are not included: add them if you pay any.' },
      { title: 'Paying', note: `Pay ${pdfText(money(d.i, 'GBP'))} to NHS England/PCSE (or your LHB) by ${d.payBy ? fmtSlash(d.payBy) : 'the 7th of the month after you are paid'}, quoting the UPR. Every Form A must be in within 10 weeks of the work. Check your tier at year end: you pay arrears or get a refund if it changes. Prepared with Locum GP; not the official NHS Pensions form.` },
    ]);
  }

  async function downloadPdf(btn, make, filename) {
    const span = btn.querySelector('span');
    const label = span ? span.textContent : '';
    btn.disabled = true;
    if (span) span.textContent = 'Preparing PDF…';
    try {
      await saveFile(filename.replace(/[^\w.-]+/g, '_'), await make(), 'application/pdf');
    } catch (err) {
      toast('Couldn’t create the PDF: ' + err.message);
    } finally {
      btn.disabled = false;
      if (span) span.textContent = label;
    }
  }

  let penMonth = null;

  function renderPension(ym) {
    const s = state.settings;
    const all = pensionForms();
    const t = today();
    if (ym && /^\d{4}-\d\d$/.test(ym)) penMonth = ym;
    if (!penMonth) {
      const past = all.map((f) => f.month).filter((m) => m <= t.slice(0, 7)).sort();
      penMonth = past.length ? past[past.length - 1] : t.slice(0, 7);
    }
    if (!s.pensionOn && !all.length) {
      app.innerHTML = `<section class="card pension-intro">
        <h2 style="margin-top:0">NHS pension</h2>
        <p>Pension your locum income in the NHS Pension Scheme. The app works out GP locum Form A for each invoice and Form B for each month from the sessions you log: dates worked, pensionable pay (90% of the fee), the 14.38% employer contribution and your tiered employee contribution.</p>
        <p class="muted">Invoices to pensionable practices then include the employer contribution, so the practice pays it to you to pass on.</p>
        <button class="primary" data-go="#/settings/pension">Set up NHS pension</button>
      </section>`;
      return;
    }

    const d = formBData(penMonth);
    const y = taxYearOf(penMonth + '-01');
    const yr = d.yr;
    const missing = missingPensionDetails();
    const badge = (f) => {
      if (f.inv.pensionSubmitted) return '<span class="badge paid">Submitted</span>';
      if (t > f.lastDeadline) return '<span class="badge plain overdue">Over 10 weeks</span>';
      if (t > f.deadline) return '<span class="badge plain overdue">Part over 10 weeks</span>';
      const left = Math.round((dateOf(f.deadline) - dateOf(t)) / DAY_MS);
      return `<span class="badge plain ${left <= 14 ? 'sent' : ''}">Submit by ${esc(fmtDate(f.deadline))}</span>`;
    };
    const late = all.filter((f) => !f.inv.pensionSubmitted && f.month !== penMonth && dateOf(f.deadline) - dateOf(t) <= 14 * DAY_MS);

    app.innerHTML = `
      <div class="dash-head">
        <div class="year-pick" role="group" aria-label="Month">
          <button class="icon-btn" id="pm-prev" aria-label="Previous month">${icon('back')}</button>
          <h2>${esc(monthLong(penMonth))}</h2>
          <button class="icon-btn flip" id="pm-next" aria-label="Next month">${icon('back')}</button>
        </div>
        <span class="muted">NHS pension year ${tyLabel(y)}</span>
      </div>
      ${missing.length ? `<p class="note-box">Add ${esc(missing.join(', '))} in <a href="#" data-go="#/settings/pension">Settings</a> to complete the forms.</p>` : ''}
      ${late.length ? `<p class="note-box warn">${late.length} Form A${late.length > 1 ? 's' : ''} from other months ${late.length > 1 ? 'are' : 'is'} close to or past the 10-week limit: ${late.map((f) => `<a href="#" data-go="#/pension/${f.month}">${esc(f.inv.number)}</a>`).join(', ')}.</p>` : ''}

      <div class="stats">
        <div class="stat"><div class="label">Pensionable pay</div><div class="value">${money(d.a)}</div></div>
        <div class="stat"><div class="label">Employee (${yr.tier}%)</div><div class="value">${money(d.b)}</div></div>
        <div class="stat"><div class="label">Employer (14.38%)</div><div class="value">${money(d.h)}</div></div>
        <div class="stat"><div class="label">To pay PCSE</div><div class="value">${money(d.i)}</div></div>
      </div>

      <section class="card" aria-labelledby="h-forma">
        <h3 id="h-forma" style="margin-top:0">Form A: one per invoice</h3>
        ${d.forms.length ? d.forms.map((f) => `<div class="forma" data-inv="${esc(f.inv.id)}">
          <div class="row between forma-head">
            <div><strong>${f.client ? esc(f.client.name) : 'Practice deleted'}</strong>
              <span class="muted"> · <a href="#" data-go="#/invoice/${esc(f.inv.id)}">${esc(f.inv.number)}</a> · ${esc(f.inv.status === 'paid' ? 'paid ' + fmtDate(f.paidOn) : statusOf(f.inv))}</span></div>
            ${badge(f)}
          </div>
          <p class="muted forma-dates">${f.periods.map((p) => esc(p.from === p.to ? fmtDate(p.from) : fmtDate(p.from) + ' – ' + fmtDate(p.to))).join(' · ')}</p>
          ${f.first !== f.last && !f.inv.pensionSubmitted ? `<p class="muted sm forma-dates">${t > f.lastDeadline ? 'Every session on this form is over 10 weeks old.'
            : t > f.deadline ? `Work before ${esc(fmtDate(addDays(t, -70)))} is over 10 weeks old. Ask PCSE about it, and submit the rest now.`
            : `Counted from your first session, ${esc(fmtDate(f.first))}. Each session has its own 10 weeks.`}</p>` : ''}
          <dl class="boxes">
            <div><dt>Box 1 · Fee</dt><dd>${money(f.fee)}</dd></div>
            <div><dt>Box 2 · Pensionable pay (90%)</dt><dd>${money(f.pay)}</dd></div>
            <div><dt>Box 3 · Employer (14.38%)</dt><dd>${money(f.employer)}</dd></div>
          </dl>
          <div class="row forma-actions">
            <button class="small" data-forma="${esc(f.inv.id)}">${icon('download')}<span>Form A PDF</span></button>
            <label class="check"><input type="checkbox" data-submitted="${esc(f.inv.id)}" ${f.inv.pensionSubmitted ? 'checked' : ''}> Submitted</label>
            ${f.client && !f.client.odsCode ? `<span class="muted sm">Add the practice ODS code in <a href="#" data-go="#/clients/${esc(f.client.id)}">its settings</a>.</span>` : ''}
          </div>
        </div>`).join('') : `<p class="muted">No pensionable invoices for work in ${esc(monthLong(penMonth))}. Invoice a practice from the calendar's month summary and the Form A appears here.</p>`}
      </section>

      <section class="card" aria-labelledby="h-formb">
        <div class="row between">
          <h3 id="h-formb" style="margin:0">Form B: ${esc(monthLong(penMonth))}</h3>
          ${d.forms.length ? `<button class="primary small" id="formb">${icon('download')}<span>Form B PDF</span></button>` : ''}
        </div>
        ${d.forms.length ? `
        <p class="muted small-note">Payment reference (UPR): <strong class="mono">${esc(d.upr)}</strong>${s.pensionRef ? '' : ' (add your membership number in Settings)'}</p>
        <div class="scroll-x"><table class="tax-table">
          <thead><tr><th>Practice</th><th>First day</th><th>Last day</th><th>Pay received</th><th class="num">Pensionable pay</th><th class="num">Employer</th></tr></thead>
          <tbody>${d.lines.map((l) => `<tr><td>${l.f.client ? esc(l.f.client.name) : '–'}${l.f.client && l.f.client.eaCode ? `<div class="muted sm">EA ${esc(l.f.client.eaCode)}</div>` : ''}</td>
            <td>${fmtSlash(l.from)}</td><td>${fmtSlash(l.to)}</td><td>${l.f.paidOn ? fmtSlash(l.f.paidOn) : '<span class="muted">Not yet</span>'}</td>
            <td class="num">${money(l.pay)}</td><td class="num">${money(l.employer)}</td></tr>`).join('')}</tbody>
        </table></div>
        <dl class="tax-lines formb-lines">
          <div><dt>a · Total pensionable pay</dt><dd>${money(d.a)}</dd></div>
          <div><dt>b · Employee contributions (a × ${yr.tier}%)</dt><dd>${money(d.b)}</dd></div>
          <div><dt>h · Employer contributions (14.38%)</dt><dd>${money(d.h)}</dd></div>
          <div class="grand"><dt>i · Total to pay (g + h)</dt><dd>${money(d.i)}</dd></div>
          <div><dt>j · Cumulative pensionable pay this year</dt><dd>${money(d.j)}</dd></div>
        </dl>
        <p class="muted small-note">${d.payBy ? `Pay by <strong>${esc(fmtDate(d.payBy))}</strong> (the 7th of the month after you were paid)` : 'Pay by the 7th of the month after the practices pay you'}, quoting the UPR. Boxes c to f (added years, AVCs, additional pension, ERRBO) aren’t included.</p>` : '<p class="muted">Nothing to declare for this month.</p>'}
      </section>

      <section class="card" aria-labelledby="h-tier">
        <div class="row between">
          <h3 id="h-tier" style="margin:0">Your tier for ${tyLabel(y)}</h3>
          <button class="small" data-go="#/settings/pension">Pension settings</button>
        </div>
        <dl class="tax-lines">
          <div><dt>Locum pensionable pay (${yr.locumDays} day${yr.locumDays === 1 ? '' : 's'})</dt><dd>${money(yr.pay)}</dd></div>
          ${yr.otherPay || yr.otherDays ? `<div><dt>Other GP pensionable pay (${yr.otherDays} days)</dt><dd>${money(yr.otherPay)}</dd></div>` : ''}
          <div><dt>Annualised pay (÷ ${yr.service} days × 365)</dt><dd>${money(yr.annual)}</dd></div>
          <div><dt>Tier from annualised pay</dt><dd>${yr.auto}%</dd></div>
          <div class="grand"><dt>Rate used on Form B${yr.chosen ? ' (your choice)' : ''}</dt><dd>${yr.tier}%</dd></div>
        </dl>
        ${yr.chosen && yr.tier < yr.auto ? `<p class="note-box warn">Your annualised pay so far is in the ${yr.auto}% tier. If it stays there, you’ll owe ${money(round2(yr.pay * (yr.auto - yr.tier) / 100))} of arrears at year end.</p>` : ''}
        <p class="muted small-note">The tier counts all your GP pensionable pay. Any break in service, even one day, means annualising, so most freelance locums pay 12.5%. Add a salaried post’s pay and days in Settings. Bands as published from 1 April 2025. Check the current Form B and confirm with PCSE or your accountant; this is an estimate, not advice.</p>
      </section>`;

    app.querySelector('#pm-prev').onclick = () => { penMonth = shiftMonth(penMonth, -1); renderPension(); };
    app.querySelector('#pm-next').onclick = () => { penMonth = shiftMonth(penMonth, 1); renderPension(); };
    app.querySelectorAll('[data-forma]').forEach((b) => b.onclick = () => {
      const f = d.forms.find((x) => x.inv.id === b.dataset.forma);
      downloadPdf(b, () => formAPdf(f), `Form-A-${f.inv.number}.pdf`);
    });
    app.querySelectorAll('[data-submitted]').forEach((cb) => cb.onchange = () => {
      const inv = invoiceById(cb.dataset.submitted);
      inv.pensionSubmitted = cb.checked ? today() : '';
      save(); renderPension();
    });
    const fb = app.querySelector('#formb');
    if (fb) fb.onclick = () => downloadPdf(fb, () => formBPdf(penMonth), `Form-B-${penMonth}.pdf`);
  }

  // ---------- Expenses and mileage ----------
  // Costs are allowable against tax in the tax year they fall in. Mileage uses HMRC's approved
  // mileage rates. For a car or van, the first 10,000 business miles in the tax year get the higher
  // rate; motorcycles 24p; bicycles 20p.
  // 55p from 6 April 2026: https://www.gov.uk/government/publications/increase-to-approved-mileage-allowance-payments-amaps-and-self-employed-simplified-mileage-rates
  // 35p above 10,000 miles from 6 April 2027: announced at Budget 2026. Check it once the Finance Act passes.

  const EXP_CATS = [
    'Indemnity / medical defence', 'GMC, BMA and professional fees', 'Training, courses and CPD',
    'Equipment and medical supplies', 'Parking, tolls and fares', 'Phone and internet', 'Accountancy',
    'Locum chambers or agency fees', 'Use of home as office', 'Other',
  ];
  // Each rate applies to journeys on or after its date. Newest first.
  const AMAP = {
    car: { label: 'Car or van', rates: [
      { from: '2027-04-06', first: 0.55, after: 0.35 },
      { from: '2026-04-06', first: 0.55, after: 0.25 },
      { from: '', first: 0.45, after: 0.25 },
    ] },
    motorcycle: { label: 'Motorcycle', rates: [{ from: '', first: 0.24, after: 0.24 }] },
    bicycle: { label: 'Bicycle', rates: [{ from: '', first: 0.20, after: 0.20 }] },
  };
  const amapRate = (v, date) => v.rates.find((r) => date >= r.from);
  const AMAP_LIMIT = 10000;

  const expInvoice = (e) => (e.invoiceId ? invoiceById(e.invoiceId) : null);
  const billAmount = (e) => round2(e.kind === 'mileage' ? num(e.miles) * num(e.rate) : num(e.amount));
  const billable = (e) => !!(e.bill && e.clientId && clientById(e.clientId) && !expInvoice(e) && billAmount(e) > 0);
  const fmtMiles = (m) => (Math.round(num(m) * 10) / 10).toLocaleString(LOCALE, { maximumFractionDigits: 1 }) + ' mi';

  function expenseLine(e) {
    if (e.kind === 'mileage') {
      return { description: `Mileage ${fmtDay(e.date)}${e.note ? ': ' + e.note : ''}`, qty: num(e.miles), price: num(e.rate), expenseId: e.id };
    }
    return { description: `${e.category}${e.note ? ': ' + e.note : ''} (${fmtDay(e.date)})`, qty: 1, price: num(e.amount), expenseId: e.id };
  }

  // -> { entries, cost, miles, mileage, allowable, billed, byId: Map(id -> tax value), byCat }
  function expenseYear(y) {
    const v = AMAP[state.settings.vehicle] || AMAP.car;
    const entries = state.expenses.filter((e) => taxYearOf(e.date) === y).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
    const byId = new Map();
    const byCat = {};
    let miles = 0, mileage = 0, cost = 0, billed = 0;
    entries.forEach((e) => {
      let value;
      if (e.kind === 'mileage') {
        const m = Math.max(0, num(e.miles));
        const atFirst = Math.max(0, Math.min(m, AMAP_LIMIT - miles));
        const r = amapRate(v, e.date);
        value = round2(atFirst * r.first + (m - atFirst) * r.after);
        miles += m; mileage += value;
      } else {
        value = round2(Math.max(0, num(e.amount)));
        cost += value;
        byCat[e.category] = (byCat[e.category] || 0) + value;
      }
      if (e.bill && e.clientId) billed += billAmount(e);
      byId.set(e.id, value);
    });
    return { entries, cost: round2(cost), miles, mileage: round2(mileage), allowable: round2(cost + mileage), billed: round2(billed), byId, byCat, vehicle: v };
  }

  let expYear = taxYearOf(today());
  let expReturn = '#/expenses'; // where the form's Back and Save go: the list, or the calendar

  function renderExpenses(parts) {
    if (parts[0] === 'new' || parts[0] === 'edit') return renderExpenseForm(parts);
    expReturn = '#/expenses';
    const y = expYear;
    const yr = expenseYear(y);
    const years = [...new Set(state.expenses.map((e) => taxYearOf(e.date)).concat(taxYearOf(today())))].sort((a, b) => a - b);
    const months = [...new Set(yr.entries.map((e) => e.date.slice(0, 7)))].sort().reverse();
    const v = yr.vehicle;
    const vr = amapRate(v, `${y}-04-06`);

    app.innerHTML = `
      <div class="dash-head">
        <div class="year-pick" role="group" aria-label="Tax year">
          <button class="icon-btn" id="ey-prev" aria-label="Previous tax year">${icon('back')}</button>
          <h2>Tax year ${tyLabel(y)}</h2>
          <button class="icon-btn flip" id="ey-next" aria-label="Next tax year">${icon('back')}</button>
        </div>
        <div class="row">
          <button data-go="#/expenses/new/mileage">${icon('plus')}Mileage</button>
          <button class="primary" data-go="#/expenses/new/expense">${icon('plus')}Expense</button>
        </div>
      </div>

      <div class="stats">
        <div class="stat"><div class="label">Expenses</div><div class="value">${money(yr.cost)}</div></div>
        <div class="stat"><div class="label">Mileage (${esc(fmtMiles(yr.miles))})</div><div class="value">${money(yr.mileage)}</div></div>
        <div class="stat"><div class="label">Allowable for tax</div><div class="value">${money(yr.allowable)}</div></div>
        <div class="stat"><div class="label">Billed to practices</div><div class="value">${money(yr.billed)}</div></div>
      </div>

      <section class="card">
        ${yr.entries.length ? months.map((ym) => {
          const list = yr.entries.filter((e) => e.date.slice(0, 7) === ym).slice().reverse();
          return `<h3 class="sum-title">${esc(monthLong(ym))}</h3>
          <table class="list exp-list"><tbody>${list.map((e) => {
            const c = clientById(e.clientId), inv = expInvoice(e);
            const what = e.kind === 'mileage' ? `Mileage · ${esc(fmtMiles(e.miles))}` : esc(e.category);
            return `<tr class="clickable" data-exp="${esc(e.id)}" tabindex="0" role="link" aria-label="${esc(fmtDate(e.date))}, ${what}, ${esc(money(yr.byId.get(e.id)))}">
              <td class="exp-date">${esc(fmtDay(e.date))}</td>
              <td><strong>${what}</strong>${e.note ? `<div class="muted sm">${esc(e.note)}</div>` : ''}</td>
              <td>${c ? `<span class="dot" style="--c:${esc(c.color)}" aria-hidden="true"></span>${esc(c.name)}` : ''}
                ${inv ? `<div class="muted sm">Billed on ${esc(inv.number)}</div>` : e.bill && c ? '<div class="muted sm">To bill</div>' : ''}</td>
              <td class="num"><strong>${money(yr.byId.get(e.id))}</strong>${e.kind === 'expense' && !e.receipt ? '<div class="muted sm">No receipt</div>' : ''}</td>
            </tr>`;
          }).join('')}</tbody></table>`;
        }).join('') : `<div class="empty"><p>No expenses or mileage logged for ${tyLabel(y)}.</p>
          <p class="muted">Log mileage straight from a day on the calendar, or add costs here: indemnity, GMC and BMA fees, courses, parking.</p></div>`}
      </section>

      ${yr.entries.length ? `<section class="card">
        <h3 style="margin-top:0">For your tax return</h3>
        <dl class="tax-lines">
          ${Object.keys(yr.byCat).sort().map((k) => `<div><dt>${esc(k)}</dt><dd>${money(yr.byCat[k])}</dd></div>`).join('')}
          <div><dt>Mileage: ${esc(fmtMiles(yr.miles))} (${esc(v.label.toLowerCase())}, HMRC rates)</dt><dd>${money(yr.mileage)}</dd></div>
          <div class="grand"><dt>Total allowable</dt><dd>${money(yr.allowable)}</dd></div>
        </dl>
        <p class="muted small-note">Mileage is valued at ${Math.round(vr.first * 100)}p a mile${vr.first !== vr.after ? ` for the first 10,000 miles in the tax year, then ${Math.round(vr.after * 100)}p` : ''}.${v.rates.some((r) => r.from.slice(0, 4) === String(y)) ? ` That rate starts on 6 April ${y}: earlier journeys use the old one.` : ''} Claiming mileage replaces the actual running costs of the vehicle. Travel from home to a practice counts as business travel for most locums, but check with your accountant. Mileage and expenses a practice pays you back are income too: they’re already in your invoices.</p>
        <div class="row"><button id="exp-csv">${icon('download')}<span>Export ${tyLabel(y)} as CSV</span></button>
          <button class="small" data-go="#/settings/tax">Vehicle and tax settings</button></div>
      </section>` : ''}`;

    app.querySelector('#ey-prev').onclick = () => { expYear--; renderExpenses([]); };
    app.querySelector('#ey-next').onclick = () => { expYear++; renderExpenses([]); };
    app.querySelectorAll('tr[data-exp]').forEach((tr) => tr.onclick = () => go('#/expenses/edit/' + tr.dataset.exp));
    const csv = app.querySelector('#exp-csv');
    if (csv) csv.onclick = () => {
      const q = (x) => `"${String(x == null ? '' : x).replace(/"/g, '""')}"`;
      const rows = [['Date', 'Type', 'Category', 'Details', 'Practice', 'Miles', 'Amount paid (£)', 'Allowable for tax (£)', 'Billed to practice (£)', 'Invoice', 'Receipt kept']];
      yr.entries.forEach((e) => {
        const c = clientById(e.clientId), inv = expInvoice(e);
        rows.push([e.date, e.kind === 'mileage' ? 'Mileage' : 'Expense', e.kind === 'mileage' ? 'Mileage' : e.category, e.note, c ? c.name : '',
          e.kind === 'mileage' ? num(e.miles) : '', e.kind === 'mileage' ? '' : num(e.amount).toFixed(2), yr.byId.get(e.id).toFixed(2),
          e.bill && c ? billAmount(e).toFixed(2) : '', inv ? inv.number : '', e.kind === 'mileage' ? '' : e.receipt ? 'Yes' : 'No']);
      });
      saveFile(`expenses-${tyLabel(y).replace('/', '-')}.csv`, rows.map((r) => r.map(q).join(',')).join('\r\n') + '\r\n', 'text/csv');
    };
  }

  // #/expenses/new/<kind>[/<date>[/<practice id>]]  or  #/expenses/edit/<id>
  function renderExpenseForm(parts) {
    const editing = parts[0] === 'edit' ? state.expenses.find((e) => e.id === parts[1]) : null;
    if (parts[0] === 'edit' && !editing) return go('#/expenses');
    const c0 = editing ? clientById(editing.clientId) : clientById(parts[3] || '');
    const e = editing || {
      kind: parts[1] === 'mileage' ? 'mileage' : 'expense', date: /^\d{4}-\d\d-\d\d$/.test(parts[2] || '') ? parts[2] : today(),
      category: EXP_CATS[0], note: '', amount: '', miles: c0 && num(c0.miles) ? num(c0.miles) : '',
      rate: c0 && num(c0.mileageRate) ? num(c0.mileageRate) : '', clientId: c0 ? c0.id : '',
      bill: !!(c0 && num(c0.mileageRate) && parts[1] === 'mileage'), receipt: true,
    };
    const inv = editing ? expInvoice(editing) : null;
    const dis = inv ? 'disabled' : '';
    const back = () => go(expReturn);

    app.innerHTML = `
      <div class="row between" style="margin-bottom:16px">
        <button class="link" id="back">${icon('back')}${expReturn === '#/calendar' ? 'Calendar' : 'Expenses'}</button>
      </div>
      <div class="card">
        <h3 style="margin-top:0">${editing ? (inv ? 'Billed ' : 'Edit ') : 'Add '}${e.kind === 'mileage' ? 'mileage' : 'expense'}</h3>
        <form id="exp-form" class="grid">
          ${editing ? '' : `<div class="seg" role="radiogroup" aria-label="Type" style="grid-column:1/-1">
            <label><input type="radio" name="kind" value="mileage" ${e.kind === 'mileage' ? 'checked' : ''}><span>Mileage</span></label>
            <label><input type="radio" name="kind" value="expense" ${e.kind === 'expense' ? 'checked' : ''}><span>Expense</span></label>
          </div>`}
          <label>Date<input type="date" name="date" value="${esc(e.date)}" required ${dis}></label>
          <label>Practice${e.kind === 'mileage' ? '' : ' (optional)'}
            <select name="clientId" ${dis}><option value="">${e.kind === 'mileage' ? 'Other journey' : 'None'}</option>
              ${state.clients.map((c) => `<option value="${esc(c.id)}" ${c.id === e.clientId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
            </select></label>
          ${e.kind === 'mileage' ? `
            <label>Miles<input name="miles" type="number" inputmode="decimal" step="0.1" min="0" value="${esc(e.miles)}" required placeholder="Round trip" ${dis}></label>
            <label>Journey (optional)<input name="note" value="${esc(e.note)}" placeholder="e.g. Home to surgery and back, home visits" ${dis}></label>`
          : `
            <label>Category<select name="category" ${dis}>${EXP_CATS.concat(EXP_CATS.includes(e.category) ? [] : [e.category]).map((k) => `<option ${k === e.category ? 'selected' : ''}>${esc(k)}</option>`).join('')}</select></label>
            <label>Amount (£)<input name="amount" type="number" inputmode="decimal" step="0.01" min="0" value="${esc(e.amount)}" required ${dis}></label>
            <label style="grid-column:1/-1">Details (optional)<input name="note" value="${esc(e.note)}" placeholder="e.g. MDU annual subscription, RCGP course" ${dis}></label>
            <label class="check"><input type="checkbox" name="receipt" ${e.receipt ? 'checked' : ''} ${dis}> I’ve kept the receipt</label>`}
          <fieldset class="rates-box" style="grid-column:1/-1" ${e.clientId ? '' : 'hidden'} id="bill-box">
            <legend>Bill the practice</legend>
            <label class="check"><input type="checkbox" name="bill" ${e.bill ? 'checked' : ''} ${dis}> Add to this practice’s next invoice</label>
            ${e.kind === 'mileage' ? `<label class="rate-in" ${e.bill ? '' : 'hidden'}>Rate the practice pays (£/mile)<input name="rate" type="number" inputmode="decimal" step="0.01" min="0" value="${esc(e.rate)}" ${dis}></label>` : ''}
            <p class="muted sm" id="bill-preview" aria-live="polite"></p>
          </fieldset>
          ${inv ? `<p class="muted" style="grid-column:1/-1">This is on invoice ${esc(inv.number)}. Delete that invoice to change it.</p>
            <div class="row" style="grid-column:1/-1"><button type="button" data-go="#/invoice/${esc(inv.id)}">Open ${esc(inv.number)}</button></div>`
          : `<div class="row" style="grid-column:1/-1">
            <button class="primary" type="submit">${editing ? 'Save changes' : 'Add'}</button>
            <button type="button" id="cancel">Cancel</button>
            ${editing ? `<button type="button" class="danger" id="delete" style="margin-left:auto">${icon('trash')}Delete</button>` : ''}
          </div>`}
        </form>
      </div>`;

    const f = app.querySelector('#exp-form');
    const el = f.elements;
    app.querySelector('#back').onclick = back;
    const cancel = app.querySelector('#cancel');
    if (cancel) cancel.onclick = back;
    // Switching type keeps what's been typed in common fields.
    f.querySelectorAll('[name=kind]').forEach((r) => r.onchange = () => {
      const clientId = el.clientId.value;
      go(`#/expenses/new/${r.value}/${el.date.value || today()}${clientId ? '/' + clientId : ''}`);
    });
    const preview = () => {
      const out = app.querySelector('#bill-preview');
      const rateIn = f.querySelector('.rate-in');
      if (rateIn) rateIn.hidden = !el.bill.checked;
      out.textContent = el.bill.checked ? 'Adds ' + money(billAmount({ kind: e.kind, miles: el.miles && el.miles.value, rate: el.rate && el.rate.value, amount: el.amount && el.amount.value })) + ' to the invoice.' : '';
    };
    el.clientId.onchange = () => {
      const c = clientById(el.clientId.value);
      app.querySelector('#bill-box').hidden = !c;
      if (c && e.kind === 'mileage') {
        if (!num(el.miles.value) && num(c.miles)) el.miles.value = num(c.miles);
        el.rate.value = num(c.mileageRate) ? num(c.mileageRate) : '';
        el.bill.checked = !!num(c.mileageRate);
      }
      preview();
    };
    f.addEventListener('input', preview);
    preview();
    f.onsubmit = (ev) => {
      ev.preventDefault();
      const data = {
        kind: e.kind, date: el.date.value || today(), clientId: el.clientId.value, note: el.note.value.trim(),
        bill: !!(el.clientId.value && el.bill.checked),
      };
      if (e.kind === 'mileage') Object.assign(data, { miles: num(el.miles.value), rate: num(el.rate.value) });
      else Object.assign(data, { category: el.category.value, amount: round2(num(el.amount.value)), receipt: el.receipt.checked });
      if (editing) { Object.assign(editing, data); save(); toast('Saved'); }
      else {
        const item = Object.assign({ id: uid(), invoiceId: null }, data);
        state.expenses.push(item);
        save();
        toast(e.kind === 'mileage' ? `${fmtMiles(item.miles)} logged` : 'Expense added', {
          label: 'Undo', onClick: () => { state.expenses = state.expenses.filter((x) => x !== item); save(); route(); },
        });
      }
      expYear = taxYearOf(data.date);
      back();
    };
    const del = app.querySelector('#delete');
    if (del) del.onclick = () => removeWithUndo('expenses', editing, 'Deleted', () => go('#/expenses'));
  }

  // ---------- Settings ----------

  function renderSettings(section) {
    const s = state.settings;
    const field = (k, label, type = 'text', extra = '') =>
      `<label>${label}<input name="${k}" type="${type}" value="${esc(/^(tax|pensionOther)[A-Z]/.test(k) && !num(s[k]) ? '' : s[k])}" ${extra}></label>`;
    const DAYS = { weekdays: 'Weekdays', weekends: 'Weekends & bank holidays', all: 'Every day' };

    app.innerHTML = `
      ${practicesCard()}
      <form id="settings-form">
        <section class="card">
          <h3 style="margin-top:0">Your details</h3>
          <div class="grid">
            ${field('name', 'Full name', 'text', 'autocomplete="name" placeholder="Dr Jane Smith"')}
            ${field('gmc', 'GMC number', 'text', 'inputmode="numeric" autocomplete="off"')}
            ${field('email', 'Email', 'email', 'autocomplete="email"')}
            ${field('phone', 'Phone', 'tel', 'autocomplete="tel"')}
            <label style="grid-column:1/-1">Address<textarea name="address" autocomplete="street-address">${esc(s.address)}</textarea></label>
          </div>
        </section>

        <section class="card" id="bank">
          <h3 style="margin-top:0">Bank details</h3>
          <p class="muted">Enter these once; they’re added to every invoice. For the sort code and account number, just type the digits.</p>
          <div class="grid">
            ${field('bankName', 'Bank', 'text', 'autocomplete="off" placeholder="e.g. Barclays"')}
            ${field('accountName', 'Account name', 'text', 'autocomplete="off" placeholder="Dr Jane Smith"')}
            ${field('sortCode', 'Sort code', 'text', 'inputmode="numeric" pattern="[0-9-]*" autocomplete="off" placeholder="00-00-00" maxlength="8" data-digits="sort"')}
            ${field('accountNumber', 'Account number', 'text', 'inputmode="numeric" pattern="[0-9]*" autocomplete="off" placeholder="00000000" maxlength="8" data-digits="acct"')}
            <label style="grid-column:1/-1">Other payment details (optional)
              <textarea name="payment" placeholder="e.g. IBAN, BIC, building society roll number">${esc(s.payment)}</textarea></label>
          </div>
        </section>

        <section class="card" id="rates">
          <h3 style="margin-top:0">Hourly rates</h3>
          <p class="muted">Each session is split by time: any part inside a band below is paid at that band’s rate, the rest at your standard rate. The first matching band wins. Practices can have their own rates.</p>
          <div class="grid">
            ${field('rate', 'Standard rate (£/hour)', 'number', 'inputmode="decimal" step="0.01" min="0"')}
          </div>
          <div class="rows" id="bands">
            ${s.bands.map((b) => bandRow(b, DAYS)).join('')}
          </div>
          <button type="button" class="link" id="add-band">${icon('plus')}Add a rate band</button>
        </section>

        <section class="card">
          <h3 style="margin-top:0">Quick-add sessions</h3>
          <p class="muted">The buttons on the calendar for adding a session in one tap.</p>
          <div class="rows" id="sessions">
            ${s.sessions.map((ps) => sessionRow(ps)).join('')}
          </div>
          <button type="button" class="link" id="add-session">${icon('plus')}Add a session type</button>
        </section>

        <section class="card">
          <h3 style="margin-top:0">Invoices</h3>
          <div class="grid">
            ${field('paymentTerms', 'Payment terms (days)', 'number', 'inputmode="numeric" min="0"')}
            ${field('prefix', 'Invoice number prefix')}
            ${field('taxId', 'VAT number (only if registered)')}
            ${field('taxRate', 'VAT rate (%), 0 if not charged', 'number', 'inputmode="decimal" step="0.01" min="0"')}
            ${field('currency', 'Currency', 'text', 'maxlength="3" list="currencies" autocapitalize="characters"')}
            <label style="grid-column:1/-1">Note at the bottom of invoices<textarea name="notes">${esc(s.notes)}</textarea></label>
          </div>
        </section>

        <section class="card" id="tax">
          <h3 style="margin-top:0">Tax return</h3>
          <p class="muted">Used on the Dashboard to work out how much of each invoice to put aside for your self assessment bill. Your salary is taxed through PAYE, so locum income is taxed at the rates above it.</p>
          <div class="grid">
            ${field('taxSalary', 'Yearly salary before tax (£)', 'number', 'inputmode="decimal" step="1" min="0" placeholder="0"')}
            ${field('taxExpenses', 'Other yearly expenses you don’t log (£)', 'number', 'inputmode="decimal" step="1" min="0" placeholder="Logged expenses and mileage are added"')}
            <label>Vehicle for mileage<select name="vehicle">${Object.keys(AMAP).map((k) => `<option value="${k}" ${k === (s.vehicle || 'car') ? 'selected' : ''}>${AMAP[k].label}</option>`).join('')}</select></label>
            ${field('taxExpected', 'Expected locum income this tax year (£)', 'number', 'inputmode="decimal" step="1" min="0" placeholder="A rough figure is fine"')}
            ${field('taxOverride', 'Fixed set-aside rate (%, optional)', 'number', 'inputmode="decimal" step="0.1" min="0" max="100" placeholder="Leave empty to estimate"')}
          </div>
          <p class="muted small-note">The estimate uses England, Wales and Northern Ireland income tax and Class 4 National Insurance (2024/25 to 2027/28 rates). Without your expected income, the estimate only counts what you’ve logged so far, so it starts near zero each April. Update it every tax year. Scottish taxpayer, or your accountant gave you a figure? Set a fixed rate.</p>
        </section>

        <section class="card" id="pension">
          <h3 style="margin-top:0">NHS pension</h3>
          <p class="muted">For freelance GP locum work in England or Wales. Tell each practice before you start that you’ll pension the work. Work through a limited company can’t be pensioned this way, and out-of-hours or ICB work goes on the provider’s Solo form instead.</p>
          <label class="check"><input type="checkbox" name="pensionOn" ${s.pensionOn ? 'checked' : ''}> I pension my locum income: add the 14.38% employer contribution to invoices and prepare Forms A and B</label>
          <div class="grid">
            ${field('niNumber', 'National Insurance number', 'text', 'autocomplete="off" autocapitalize="characters" placeholder="QQ 12 34 56 C"')}
            ${field('pensionEa', 'PCSE or LHB EA code', 'text', 'autocomplete="off" autocapitalize="characters"')}
            ${field('pensionRef', 'NHS Pensions membership number', 'text', 'inputmode="numeric" autocomplete="off" placeholder="8 digits, for the payment reference"')}
            ${field('dob', 'Date of birth (for Form B)', 'date')}
            <label>Employee contribution tier
              <select name="pensionTier">
                <option value="">Work it out for me</option>
                ${PENSION.tiers.map(([, r]) => `<option value="${r}" ${hasVal(s.pensionTier) && num(s.pensionTier) === r ? 'selected' : ''}>${r}%</option>`).join('')}
              </select></label>
            ${field('pensionOtherPay', 'Other GP pensionable pay this year (£)', 'number', 'inputmode="decimal" step="1" min="0" placeholder="e.g. a salaried post"')}
            ${field('pensionOtherDays', 'Days of service in that post this year', 'number', 'inputmode="numeric" step="1" min="0" max="366" placeholder="365 if all year, no breaks"')}
          </div>
          <p class="muted small-note">Pensionable pay is 90% of your fee. Your tier is set by annualised pay: all GP pensionable pay ÷ days of service × 365.</p>
        </section>

        <div class="savebar">
          <button class="primary" type="submit">Save settings</button>
          <span class="muted" id="saved" role="status"></span>
        </div>
      </form>
      <div class="card">
        <h3 style="margin-top:0">Your data</h3>
        <p class="muted">${HOSTED ? 'Your data is saved privately to your account and syncs to any device where you open this page. Only you can see it. Export a backup now and then to keep your own copy.' : 'Everything is stored on this device only. The browser can clear it, and we can’t get it back, so keep a backup: on iPhone, choose <strong>Save to Files</strong> and pick your folder.'}</p>
        ${!HOSTED && IOS_TAB ? '<p class="note-box warn">You’re using the app in a browser tab. iPhone and iPad can clear a website’s data if you don’t open it for a week. Tap Share, then <strong>Add to Home Screen</strong>. The Home Screen app starts empty, so export a backup here first and import it there.</p>' : ''}
        ${HOSTED ? '' : `<div class="row backup-row">
          <label>Remind me to back up<select id="backup-every">
            ${[[7, 'Every week'], [14, 'Every 2 weeks'], [30, 'Every month'], [0, 'Never']].map(([v, t]) => `<option value="${v}"${backup.meta.every === v ? ' selected' : ''}>${t}</option>`).join('')}
          </select></label>
          <span class="muted" id="backup-last">${esc(backup.lastText())}</span>
        </div>
        <p class="muted small-note">You’re also reminded after creating an invoice.</p>`}
        <div class="row">
          <button id="export">Export backup</button>
          <label class="btn" style="flex-direction:row;color:var(--text)">Import backup<input type="file" id="import" accept="application/json" hidden></label>
          <button class="danger" id="reset" style="margin-left:auto">Erase all data</button>
        </div>
      </div>`;

    const form = app.querySelector('#settings-form');
    app.querySelectorAll('tr[data-client]').forEach((tr) => tr.onclick = () => go('#/clients/' + tr.dataset.client));
    if (section) { const target = app.querySelector('#' + section); if (target) target.scrollIntoView(); }
    const bandsEl = app.querySelector('#bands');
    const sessEl = app.querySelector('#sessions');
    app.querySelector('#add-band').onclick = () => {
      bandsEl.insertAdjacentHTML('beforeend', bandRow({ id: uid(), name: '', days: 'weekdays', start: '18:30', end: '22:00', rate: s.rate }, DAYS));
      bandsEl.lastElementChild.querySelector('input').focus();
    };
    app.querySelector('#add-session').onclick = () => {
      sessEl.insertAdjacentHTML('beforeend', sessionRow({ name: '', start: '09:00', end: '17:00' }));
      sessEl.lastElementChild.querySelector('input').focus();
    };
    // Digits only: the dashes in a sort code are added as you type.
    form.addEventListener('input', (e) => {
      const t = e.target, kind = t.dataset && t.dataset.digits;
      if (!kind) return;
      const v = kind === 'sort' ? fmtSortCode(t.value) : t.value.replace(/\D/g, '').slice(0, 8);
      if (v !== t.value) t.value = v;
    });
    form.addEventListener('click', (e) => {
      const rm = e.target.closest('[data-rm]');
      if (rm) rm.closest('.rowline').remove();
    });
    form.onsubmit = (e) => {
      e.preventDefault();
      const el = form.elements;
      ['name', 'gmc', 'email', 'phone', 'address', 'bankName', 'accountName', 'sortCode', 'accountNumber', 'payment', 'prefix', 'taxId', 'notes',
        'niNumber', 'pensionEa', 'pensionRef', 'dob'].forEach((k) => { s[k] = el[k].value.trim(); });
      ['rate', 'paymentTerms', 'taxRate', 'taxSalary', 'taxExpenses', 'taxExpected', 'pensionOtherPay'].forEach((k) => { s[k] = num(el[k].value); });
      s.pensionOtherDays = Math.min(366, Math.max(0, Math.round(num(el.pensionOtherDays.value))));
      s.niNumber = s.niNumber.toUpperCase();
      s.vehicle = AMAP[el.vehicle.value] ? el.vehicle.value : 'car';
      s.pensionTier = el.pensionTier.value === '' ? '' : num(el.pensionTier.value);
      const turnedOn = el.pensionOn.checked && !s.pensionOn;
      s.pensionOn = el.pensionOn.checked;
      // Switching pensions on: draft invoices to pensionable practices pick up the employer contribution.
      if (turnedOn) state.invoices.forEach((inv) => { if (inv.status === 'draft' && pensionApplies(inv.clientId)) inv.pension = true; });
      s.taxOverride = hasVal(el.taxOverride.value.trim()) ? Math.min(100, Math.max(0, num(el.taxOverride.value))) : '';
      s.currency = (el.currency.value.trim() || 'GBP').toUpperCase();
      s.sortCode = fmtSortCode(s.sortCode);
      s.accountNumber = s.accountNumber.replace(/\D/g, '');
      s.bands = [...bandsEl.querySelectorAll('.rowline')].map((r) => ({
        id: r.dataset.id, name: r.querySelector('[data-k=name]').value.trim() || 'Rate band',
        days: r.querySelector('[data-k=days]').value, start: r.querySelector('[data-k=start]').value || '00:00',
        end: r.querySelector('[data-k=end]').value || '00:00', rate: num(r.querySelector('[data-k=rate]').value),
      }));
      s.sessions = [...sessEl.querySelectorAll('.rowline')].map((r) => ({
        name: r.querySelector('[data-k=name]').value.trim() || 'Session',
        start: r.querySelector('[data-k=start]').value || '08:00', end: r.querySelector('[data-k=end]').value || '13:00',
      }));
      s.ratesChecked = true;
      save();
      app.querySelector('#saved').textContent = 'Saved.';
      toast('Settings saved');
    };

    app.querySelector('#export').onclick = async () => {
      if (await backup.run()) {
        const last = app.querySelector('#backup-last');
        if (last) last.textContent = backup.lastText();
        backupNudge();
      }
    };
    const every = app.querySelector('#backup-every');
    if (every) every.onchange = () => { backup.meta.every = num(every.value); backup.store(); backupNudge(); };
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
        go('#/calendar');
      } catch (err) {
        toast('Could not import: ' + err.message);
      } finally {
        e.target.value = '';
      }
    };
    app.querySelector('#reset').onclick = async () => {
      const where = cloud.col ? 'everywhere (this device and the cloud)' : 'from this browser';
      if (!await ask(`Erase all sessions, expenses, invoices, practices and settings ${where}? This cannot be undone.`, 'Erase all', true)) return;
      state = defaultState();
      save(); go('#/calendar');
    };
  }

  function bandRow(b, DAYS) {
    return `<div class="rowline band" data-id="${esc(b.id)}">
      <label class="w-name">Name<input data-k="name" value="${esc(b.name)}" placeholder="e.g. Evening"></label>
      <label class="w-days">Applies<select data-k="days">${Object.keys(DAYS).map((k) => `<option value="${k}" ${k === b.days ? 'selected' : ''}>${DAYS[k]}</option>`).join('')}</select></label>
      <label class="w-time">From<input type="time" data-k="start" value="${esc(b.start)}"></label>
      <label class="w-time">To<input type="time" data-k="end" value="${esc(b.end)}"></label>
      <label class="w-rate">£/hour<input type="number" inputmode="decimal" step="0.01" min="0" data-k="rate" value="${esc(b.rate)}"></label>
      <button type="button" class="icon-btn danger" data-rm aria-label="Remove ${esc(b.name || 'band')}">${icon('x')}</button>
      <p class="muted band-hint">Same From and To means all day. A To earlier than From runs past midnight.</p>
    </div>`;
  }

  function sessionRow(ps) {
    return `<div class="rowline sess">
      <label class="w-name">Name<input data-k="name" value="${esc(ps.name)}" placeholder="e.g. Morning"></label>
      <label class="w-time">From<input type="time" data-k="start" value="${esc(ps.start)}"></label>
      <label class="w-time">To<input type="time" data-k="end" value="${esc(ps.end)}"></label>
      <button type="button" class="icon-btn danger" data-rm aria-label="Remove ${esc(ps.name || 'session')}">${icon('x')}</button>
    </div>`;
  }

  mirror.start().then((used) => {
    route();
    askToKeep();
    if (used && backup.hasData()) toast('Your records were restored from the second copy on this device.');
    cloud.connect();
  });
})();
