# in-voice-in

A small, self-contained invoicing app. It is plain HTML, CSS and JavaScript: there are no dependencies and no build step.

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

- **Invoices:** line items, discount, tax rate, currency, issue and due dates, and notes. The status goes draft → sent → paid, and an invoice shows as overdue automatically after its due date.
- **Dashboard:** totals for outstanding, overdue and paid amounts, and a status filter.
- **Clients:** name, email and address, with each client's invoice count and total billed.
- **Settings:** your business details, default tax rate, payment terms, invoice number prefix and default notes.
- **PDF:** generate a PDF of any invoice; on phones it opens the share sheet to save, email or message it.
- **Duplicate** an invoice to bill the same work again.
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
