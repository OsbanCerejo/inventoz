# Edit or delete a vendor agreement (Dec 14 and 15 2026)

Status: **Edit: live Dec 15 (`production` `2268b5f`, together with Returns release 1). Delete: built Dec 15 on
`purchasing/delete-agreements`, from `2268b5f`; not deployed. No migration.**

Delete is described at the end.

The owner asked on Dec 14 for a way to edit vendor agreements: recording a new agreement to replace a wrong one
("overriding") was not convenient. Before this, an agreement could never be changed once it had started. The only way
was a new agreement starting on a later day, and the wrong one still counted for the days before it.

## What it does

On a vendor's **Terms and credit** tab, the agreement in force today, and any agreement that hasn't started yet, has an
**Edit** button. It opens the same form as *New agreement*, filled in, plus **Why it changes** (at least 5 characters).

1. **Continue** works out everything saving would do and shows it. Nothing is saved yet:
   - what changes on the agreement (for example "Terms: Net 30 from invoice date → Net 45 from invoice date");
   - every invoice whose open amount gets a new due date, with its lines now and after (for example "Now: $1,200.00 due
     Jan 4, 2027 / After: $1,200.00 due Jan 19, 2027");
   - the invoices that keep their dates, and why.
2. **Save changes** saves it all at once, or nothing if anything fails. The tab then says how many invoices got new
   due dates.

The agreement is changed in place, as if it always said this. Its old values and the reason are kept in the history
(`purchasingEvents`, action `vendor.agreement_edited`). *New agreement* still works for a deal that changes from a set
date.

## Decisions

**The owner (Dec 14): invoices still owing move to the edited terms**, after a preview of which invoices move. The
alternative was "only invoices entered after the edit use the new terms".

How the move works (`ledger/followTerms.js`, `ledger.followVendorTerms`):

- Which invoices: those that use the vendor's terms (`invoiceTerms.source = 'vendor_default'`), are not archived, still
  owe something, and whose terms come from the edited agreement, either before or after the edit.
- Each one gets the terms in force on its order date after the edit. The schedule is worked out again for what its lines
  add up to now. Money already paid pays the new lines in order: a deposit first, then the balance; installments in
  turn. Only what is left becomes the new open lines.
- Paid parts keep their dates. A partly paid line is split: its paid part stays on the old date (as in every schedule
  change).
- Example: Net 30 changed to a 30% deposit with the balance Net 30, on a $1,000 invoice ordered Dec 1 with $200 paid.
  The result is $100 of deposit due Dec 1 and $700 of balance due Dec 31.
- If the dates come out the same (for example "from invoice date" changed to "from order date"), only the invoice's
  terms change. The schedule doesn't (event `invoice.terms_followed`).
- The credit-limit rule runs afterwards, as it does after every ledger change. A part over the limit is due on the order
  date again.

Chosen without asking the owner (can be changed):

- **What can be edited:** the agreement in force today, and ones that haven't started. Ended, replaced and cancelled
  agreements stay as they are. The kind can't change.
- **Moving the start date** moves the end of the agreement of the same kind before it to the day before the new start.
  The new start must stay after that agreement's start and before the next agreement's start. Invoices ordered in
  between follow whichever agreement now covers their order date.
- **These keep their dates, and the preview says why:**
  - an invoice whose schedule was changed by hand (*Change schedule*);
  - an invoice with a hold on one line.
- **These are not touched at all** (they don't use the vendor's terms, or owe nothing):
  - invoices with a due date typed on them;
  - invoices with terms set just for them;
  - archived invoices;
  - paid invoices.
- **A credit limit edited:** the credit-limit rule runs for that vendor in the same save, so the preview shows its
  effect. With the rule switched off, no due dates change.
- **Rebate, pricing and other agreements:** they can be edited too. They change no invoice.
- **Who can edit:** the same people who can add an agreement (vendors, edit).

How the preview works: it does the whole edit in a database transaction and rolls it back (`ledger/agreementEdit.js`),
so it shows exactly what saving does.

## Files

- `backend/modules/purchasing/vendors/agreementService.js`: `update` (the checks, the start-date move, history), and
  `editable` on each listed agreement.
- `backend/modules/purchasing/ledger/followTerms.js` (new): plans one invoice.
- `backend/modules/purchasing/ledger/ledgerService.js`: the `followVendorTerms` command.
- `backend/modules/purchasing/ledger/agreementEdit.js` (new): preview and save in one transaction. Exported through
  `ledger/public.js`, with `vendors/public.js` `createAgreementWriter`.
- `backend/modules/purchasing/vendors/router.js`, `http/router.js`: `POST /vendors/:id/agreements/:agreementId/edit-preview`,
  `PUT /vendors/:id/agreements/:agreementId`.
- `frontend/.../vendors/drawers/AgreementDrawer.tsx`, `vendors/tabs/TermsTab.tsx`, `vendors/types.ts`,
  `vendors/vendorApi.ts`: the Edit button, the two-step drawer and the message after saving.
- Tests: `backend/test/purchasing/ledger/agreement-edit.test.js` (8), `e2e/agreement-edit.e2e.test.js` (1).

## Checks run (Dec 14, local test MySQL)

| Check | Result |
| --- | --- |
| New server tests (agreement-edit) | 8/8 |
| Full backend suite (with the two new routes in `core/access/routePolicies.js` and `screenMap.json` regenerated) | 708/708 |
| New browser test (agreement-edit) | 1/1 |
| Browser tests: purchasing-vendors, vendor-terms, credit-limit-rule, release4 | 30/30 |
| Frontend Purchasing tests (26), lint of Purchasing vendors, type check (no errors in Purchasing), production build | Pass |

Not run: the full browser suite.

## Go-live

No migration and no switch: it is live for everyone who can edit vendors once the backend and frontend are deployed.

## Delete an agreement (Dec 15)

The owner asked on Dec 15 for a way to delete a vendor agreement. Before this, only an agreement that hadn't started
could be removed (*Cancel*). **Delete** replaces Cancel and works on every agreement: the one in force, one that
hasn't started, and old ones.

1. **Delete** opens a panel that works out what deleting does and shows it: what applies to its dates instead, every
   invoice that gets new due dates (now and after), and the invoices that keep theirs, with why. Nothing is deleted yet.
2. With a reason (at least 5 characters), **Delete agreement** does it all at once, or nothing if anything fails.

What it does:

- The agreement stops counting for every date, as if it had never been recorded, and leaves the list. Its row stays in
  the database as `cancelled`, because invoices and history refer to it. The vendor's *Notes and activity* keeps
  "Agreement deleted" with the reason, and the event keeps what the agreement said (`vendor.agreement_deleted`).
- The agreement of the same kind that ended the day before it started takes over its dates. Example: Net 30 until
  Nov 30, then Net 60 from Dec 1. Deleting Net 60 puts Net 30 in force again with no end.
- Invoices still owing that used it follow the terms now in force on their order date, with the same rules as an edit
  (the owner's Dec 14 decision).
- **If no terms are left for an invoice's order date, the invoice keeps its due dates**, and the panel lists it. Chosen
  without asking the owner. When the terms are only wrong, Edit is better (the panel says so).
- A credit limit deleted: the credit-limit rule runs in the same save. A part that was due on the order date because it
  was over the limit goes back to its terms dates.
- Rebate, pricing and other agreements: deleting one changes no invoice.
- Who can delete: the same people who can add or edit an agreement (vendors, edit).
- There is no undo. A deleted agreement can be recorded again with *New agreement*; that doesn't move open invoices.

Agreements cancelled before this also leave the list; they never counted.

Code: `agreementService.remove` (replaces `cancel`), `agreementEdit.previewDelete` and `remove`,
`POST /vendors/:id/agreements/:agreementId/delete-preview`, `DELETE /vendors/:id/agreements/:agreementId` (the
`/cancel` route is gone), `DeleteAgreementDrawer.tsx`, `InvoiceEffects.tsx` (shared with the edit preview).

Fixed on the way: with the credit-limit rule on, editing a credit limit so that none is in force any more (an expiry
date in the past) said the rule was off.

### Checks run (Dec 15, local test MySQL)

| Check | Result |
| --- | --- |
| Server tests for agreements (5 new for delete) | Pass |
| Full backend suite | 724/725. The one failure, `payment-move.test.js` (an older test), happens only on Dec 15, 2026: its made-up invoice is due that day |
| New browser test for delete | Pass |
| Full browser suite | 168/170 in the full run. The other two, both agreement tests, clicked before the table had loaded; fixed to wait for the row, they then passed in 5 runs of 5 (not re-run in the full suite) |
| Frontend Purchasing tests (26), lint of Purchasing vendors, type check (no errors in Purchasing), production build | Pass |
