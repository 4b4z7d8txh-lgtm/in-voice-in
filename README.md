# Locum GP Invoice

Invoicing for locum GPs: log sessions on a calendar, price them by time-of-day rates, and invoice each practice monthly. A small, self-contained app. It is plain HTML, CSS and JavaScript: there are no dependencies and no build step.

## Use it

**On your phone or computer:** https://4b4z7d8txh-lgtm.github.io/in-voice-in/

To install it like an app:
- **iPhone (Safari):** Share → **Add to Home Screen**.
- **Android (Chrome):** ⋮ menu → **Install app** (or **Add to Home screen**).
- **Desktop (Chrome / Edge):** the install icon in the address bar.

Once installed it opens full screen, has its own icon, and works offline.

## Run it locally

Open `index.html` in a browser, or serve the folder:

```sh
python3 -m http.server 8000   # then visit http://localhost:8000
```

## Features

- **Calendar:** tap a day, then a session (Morning, Afternoon, Full day, Evening or Custom) to log it for a practice in one tap. Unpaid breaks, notes, and sessions past midnight are supported.
- **Rates by time of day:** a standard hourly rate plus rate bands (for example weekday evenings, weekends and bank holidays). Each session is split across the bands automatically. Practices can have their own rates.
- **Bank holidays:** England & Wales dates for 2025–2027 are pre-marked and ticked; untick per session if needed.
- **Monthly invoices:** the month summary shows hours and amounts per practice, with one button to invoice that practice's sessions. Invoiced sessions are locked until the invoice is deleted.
- **Invoices:** GMC number, period covered, bank details (bank, account name, sort code, account number and reference each on their own line with a Copy button, for pasting into a banking app), one line per session and rate band, VAT only if you charge it. PDF download (share sheet on phones).
- **GBP and UK formats** throughout; weeks start on Monday.
- **Dashboard:** for each UK tax year (April to March), a stacked column chart of £ per month coloured by status (not invoiced, draft, sent, paid), a donut of the year's split by status, and a table view.
- **Tax set-aside:** enter your yearly salary and expenses in Settings → Tax return. The Dashboard estimates the extra income tax and Class 4 NI on your locum profit (England, Wales and NI rates, 2024/25–2027/28) and shows how much to put aside per invoice, per month and per tax year. A fixed % can be set instead (e.g. Scottish taxpayers). An estimate, not tax advice.
- **Practices** are managed in Settings.
- **Backup:** export and import all data as JSON.

## Data

- **GitHub Pages, installed app, local file or your own server:** data is saved in the browser's `localStorage`, on that device only.
- **Hosted as a Claude artifact:** data is also saved to private, per-user cloud storage (`data/users/<id>/…`), so it syncs across your devices. Only you can read it. Invoices download as PDFs through the viewer.

Use **Settings → Export backup** to keep your own copy.

## Files

| File         | Purpose                                     |
|--------------|---------------------------------------------|
| `index.html` | Page shell and navigation                   |
| `styles.css` | Styling, including the print layout         |
| `app.js`     | State, routing, and all views               |
| `sw.js`      | Offline support for the installed app       |
| `manifest.webmanifest`, `icons/` | App name and icons for installing |
