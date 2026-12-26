# Locum GP

Invoicing for locum GPs: log sessions on a calendar, price them by time-of-day rates, and invoice each practice monthly. A small, self-contained app. It is plain HTML, CSS and JavaScript: there is no build step, and the font and PDF library are bundled in `vendor/`.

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
- **Bank holidays:** England & Wales dates for 2025–2028 are pre-marked and ticked; untick per session if needed.
- **Monthly invoices:** the month summary shows hours and amounts per practice, with one button to invoice that practice's sessions. Invoiced sessions are locked until the invoice is deleted.
- **Invoices:** GMC number, period covered, bank details (bank, account name, sort code and account number, entered once in Settings; digits only for the numbers), one line per session and rate band, VAT only if you charge it. PDF download (share sheet on phones).
- **GBP and UK formats** throughout; weeks start on Monday.
- **Dashboard:** for each UK tax year (April to March), a stacked column chart of £ per month coloured by status (not invoiced, draft, sent, paid), a donut of the year's split by status, and a table view.
- **Expenses and mileage:** the **Expenses** tab logs costs by category (indemnity, GMC and BMA fees, CPD, equipment, parking and more), with a receipt-kept tick, plus business mileage. Mileage is valued at HMRC's rates on the day of the journey. For a car or van that's 55p a mile for the first 10,000 miles in the tax year, then 25p (35p from 6 April 2027). Before 6 April 2026 it was 45p, then 25p. (24p motorcycle, 20p bicycle; set in Settings → Tax return). Give a practice its round-trip distance and the calendar offers one-tap mileage on days you work there. If a practice pays mileage (£/mile) or you re-bill a cost, it goes on that practice's monthly invoice. These lines are left out of the pensionable fee. Totals by category, and a CSV export of the year for your accountant.
- **Tax set-aside:** enter your yearly salary and expected locum income in Settings → Tax return. Until you give an expected income, the Dashboard asks for it rather than showing £0. Logged expenses and mileage are deducted automatically, plus any other yearly costs you enter there. The Dashboard estimates the extra income tax and Class 4 NI on your locum profit (England, Wales and NI rates, 2024/25–2027/28) and shows how much to put aside per invoice, per month and per tax year. A fixed % can be set instead (e.g. Scottish taxpayers). An estimate, not tax advice.
- **NHS pension (GP locum Forms A and B):** turn it on in Settings → NHS pension. Invoices to pensionable practices add the employer contribution (14.38% of pensionable pay, which is 90% of the fee). The **Pension** tab shows, for each month of work:
  - a **Form A** per invoice: dates worked (consecutive days joined into one period), boxes 1–3, practice ODS and EA codes, and the 10-week submission deadline (counted from the earliest session, because each session has its own ten weeks), with a *Submitted* tick;
  - the month's **Form B**: one line per period, boxes a, b, g, h, i and j, the payment reference (UPR) and the date contributions are due (the 7th of the month after you're paid);
  - your **tier**: annualised GP pensionable pay (including a salaried post, if you have one) sets the employee rate, or you can pick it yourself.

  Each form downloads as a PDF summary of the values to enter on PCSE Online or the official form. It is not the official form itself. Rates are from the NHS Pensions 2026/27 Form A, with the tier bands last published on Form B (from April 2025).
- **Practices** are managed in Settings, with their ODS and NHS Pension Scheme EA codes.
- **Backup:** export and import all data as JSON.

## Data

- **GitHub Pages, installed app, local file or your own server:** data is saved in the browser on that device only: in `localStorage`, with a second copy in IndexedDB that is used if the first is lost. The browser can still clear both, so keep a backup. A native iOS build should store records in an on-device database instead.
- **Hosted as a Claude artifact:** data is also saved to private, per-user cloud storage (`data/users/<id>/…`), so it syncs across your devices. Only you can read it. Invoices download as PDFs through the viewer.

Use **Settings → Export backup** to keep your own copy.

## Files

| File         | Purpose                                     |
|--------------|---------------------------------------------|
| `index.html` | Page shell and navigation                   |
| `styles.css` | Styling, including the print layout         |
| `app.js`     | State, routing, and all views               |
| `sw.js`      | Offline support for the installed app       |
| `vendor/` | jsPDF 2.5.2 (MIT) and the Figtree font (OFL), with their licences |
| `manifest.webmanifest`, `icons/` | App name and icons for installing |
