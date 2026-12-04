# ADR 017: No references to Invoice Tracker item ids

Status: accepted (owner review, Dec 3–4 2026)  
Source: parallel-operation.md §2

## Decision
New tables never reference invoiceTrackerInvoiceItems.id while the Invoice Tracker re-creates item rows on every save (PUT /invoice-tracker/:id).

## Why
Those ids change on every edit (pinned by test/invoiceTracker/invoices.test.js).

## Notes
Reference the invoice, the SKU, the inbound row or the receipt instead. If line references are ever needed, InvoiceService takes over line editing with stable ids first.
