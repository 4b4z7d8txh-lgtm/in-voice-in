# in-voice-in

A small, self-contained invoicing app. It is plain HTML, CSS and JavaScript: there are no dependencies and no build step.

## Run it

Open `index.html` in a browser. To serve it locally instead:

```sh
python3 -m http.server 8000   # then visit http://localhost:8000
```

## Features

- **Invoices:** line items, discount, tax rate, currency, issue and due dates, and notes. The status goes draft → sent → paid, and an invoice shows as overdue automatically after its due date.
- **Dashboard:** totals for outstanding, overdue and paid amounts, and a status filter.
- **Clients:** name, email and address, with each client's invoice count and total billed.
- **Settings:** your business details, default tax rate, payment terms, invoice number prefix and default notes.
- **PDF:** print or save from the browser's print dialog, or (when hosted) download a generated PDF.
- **Duplicate** an invoice to bill the same work again.
- **Backup:** export and import all data as JSON.

## Data

- **Opened as a local file or from your own server:** data is saved in the browser's `localStorage`, on that device only.
- **Hosted as a Claude artifact:** data is also saved to private, per-user cloud storage (`data/users/<id>/…`), so it syncs across your devices. Only you can read it. Invoices download as PDFs through the viewer.

Use **Settings → Export backup** to keep your own copy.

## Files

| File         | Purpose                                     |
|--------------|---------------------------------------------|
| `index.html` | Page shell and navigation                   |
| `styles.css` | Styling, including the print layout         |
| `app.js`     | State, routing, and all views               |
