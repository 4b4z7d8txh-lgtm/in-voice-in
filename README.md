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
- **Print / Save PDF:** a clean printable layout that uses the browser's print dialog.
- **Duplicate** an invoice to bill the same work again.
- **Backup:** export and import all data as JSON.

## Data

All data is saved in the browser's `localStorage`, on this device only. Use **Settings → Export backup** to keep a copy or to move to another device.

## Files

| File         | Purpose                                     |
|--------------|---------------------------------------------|
| `index.html` | Page shell and navigation                   |
| `styles.css` | Styling, including the print layout         |
| `app.js`     | State, routing, and all views               |
