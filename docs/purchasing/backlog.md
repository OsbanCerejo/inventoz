# Purchasing backlog

Future features, one entry each (template in the addendum §23). Status: proposed → accepted → scheduled → done.

| ID | Feature | Owner of the request | Status | Builds on | Notes |
| --- | --- | --- | --- | --- | --- |
| FB-001 | WhatsApp Business Platform integration (official API only) | Owner, Dec 4 2026 | accepted, not scheduled | `core/notifications` channel adapters; `vendorContacts.whatsappE164`; `vendorContactSubscriptions` consent | Outbound: remittance, price-list requests, missing-merchandise follow-ups, credit confirmations. Inbound: replies, delivery and read status via authenticated webhooks, attachments where permitted. Approved templates where required. Never unofficial browser automation. Messages can never authorize a payment or change bank details |
| FB-002 | Two-way vendor conversations linked to vendors, invoices and claims | Owner, Dec 4 2026 | proposed | FB-001, `purchasingEvents` | Conversation history on the vendor page |
| FB-003 | SMS channel | Owner, Dec 4 2026 | proposed | `core/notifications` | Only if required |
| FB-004 | Notification rules for cross-module events (payment due, overdue, payment recorded, credit received, credit limit approaching, merchandise received, discrepancy, unresolved claim, out-of-stock listing, inventory protection, warehouse backlog, backup failure, application error, daily sales summary) | Owner, Dec 4 2026 | proposed | `core/notifications` topics | Modules publish events or notification requests; channels are chosen by rules and preferences |
| FB-005 | Vendor follow-up tasks and relationship management | Owner, Dec 4 2026 | proposed | `vendorNotes`, `purchasingEvents` | |
| FB-006 | Vendor product mappings and price-list comparison | Review, Dec 3 | proposed | `vendorPurchasingProfiles`, vendor SKU map (P4c) | |
| FB-007 | PDF-to-draft invoice extraction | Addendum §22 | backlog | | |
| FB-008 | Landed cost; costing method change | Addendum §22 | backlog | stock data project | |
| FB-009 | Approval workflows with thresholds | Addendum §22 | backlog (P3e) | | Bank-detail changes already need a second person (maker-checker) |
| FB-010 | QuickBooks sync | Addendum §18 | backlog | `externalRefs`, exports | |
| FB-011 | Merging vendors that already have ledger records | Build, Dec 4 | deferred (owner, Dec 7: "dont merge yet") | Vendor merge | Merge is refused today when the source vendor has payments or obligations |
| FB-012 | "Mark paid" shortcut on an invoice | Build, Dec 4 | done (Release 2, local) | `POST /payments` | Today the payment form is prefilled from the invoice's payable-now amount; a one-click shortcut would post the same payment |
| FB-013 | Reallocate a payment or credit in one step | Build, Dec 4 | done (Release 2, local): payments and credits; not legacy settlements | `vendorApplications.replacesId` (column exists, unused) | Today: reverse the application, then allocate again |
| FB-014 | Reverse a refund; reverse a legacy settlement | Build, Dec 4 | legacy settlement done (Release 2, local); refund still proposed | Ledger reversals | Both are refused today (a legacy settlement is fixed history) |
| FB-015 | Vendor merge screen | Build, Dec 4 | proposed | `POST /vendors/:id/merge` (built and tested) | The merge works through the API; there is no screen for it yet |
| FB-016 | Invoice terms override screen | Build, Dec 4 | proposed | `POST /invoices/:id/terms` with an override (built and tested) | Invoices use the vendor's default terms on screen; changing one invoice's terms has no screen yet |
| FB-017 | Ledger projection writes the invoice's save stamp in the computer's time zone | Release 4 rehearsal, Dec 8 | proposed | `ledger/projection.js` (`now` in replacements) | Sequelize formats a Date in `replacements` in the computer's zone, not the app's -04:00 (`core/cost/sqlTime.js` exists for this). `updatedAt` and `paymentProjectedAt` set by a payment can be hours off; nobody sees them (they are save stamps, compared for equality), so nothing goes wrong today. The same mistake in Release 4's file copy was fixed before release |
