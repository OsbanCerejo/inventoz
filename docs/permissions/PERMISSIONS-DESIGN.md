# Users and permissions: the revised design

Written Dec 13, 2026, from the owner's review of `PERMISSIONS-PROPOSAL.md` (Dec 12). Phase 0 (the security fixes) is
built on branch `security/phase0`, see `docs/security/PHASE0-DEPLOY.md`. Checkpoint 1 (history, two-step sign-in,
owner, sessions) is built on branch `security/checkpoint1`, see `docs/security/CHECKPOINT1-DEPLOY.md`. The rest is not
built yet: each checkpoint starts only after the owner confirms its decisions.

The aim: one place that decides who may do what, safe against people giving themselves more access, flexible enough
for new modules and marketplaces, and small enough to maintain without extra servers or services.

---

## 1. The design in one page

- **One owner.** Exactly one account is the owner: complete authority, can't be edited, turned off or deleted by
  anyone else, and has its own recovery path (section 6).
- **Permissions are a list in code**, grouped Module → Feature → Action, for example
  `purchasing.payments.record`. Every server route names the permission it needs. Anything not granted is refused.
- **People get access through roles** (job templates such as Packer or Accounts). A person can have several roles.
  On top, a person can have **exceptions**: "also allow X" or "never allow Y", optionally until a date, always with a
  reason.
- **Deny wins.** A "never allow" exception beats every role and every "also allow". Mandatory security rules (for
  example "MFA not set up yet") beat everything, and apply to the owner too.
- **Using a permission and giving it are separate.** Holding "record payments" doesn't let you give it to anyone.
  Giving access is its own authority, assigned by the owner, per role (section 4).
- **Sensitive information has its own permissions** (costs, revenue, bank details, customer details ...). The server
  builds each answer from a list of allowed fields, so a field the person may not see is never sent, in screens,
  reports, searches, downloads or exports.
- **Two-step sign-in (MFA)** with passkeys and security keys (YubiKey), or an authenticator app, required for the
  owner, anyone who can manage access and anyone who can see money.
- **Supervisor PINs** replace the shared fulfillment PIN: each supervisor has their own, and an approval works once,
  for one action on one item for one employee.
- **Every change to access is recorded** in a history that can't be edited or deleted without it showing.

**Example.** Maria has the roles Receiving Employee and Packer. While Ana is on holiday the owner adds "also allow:
Purchasing invoices, enter", until Dec 31, reason "covering for Ana". On Jan 1 it stops by itself; the history shows
who added it, when, why and when it ended. Maria also has "never allow: see purchase costs", so even if someone later
adds costs to the Receiving role, she still doesn't see them.

What this design deliberately doesn't add: no separate login service, no outside identity provider, no extra cache
server (Redis), no rules language. The database and the Express server already in use carry all of it.

---

## 2. How access is decided

For every request the server works out the person's **effective access**:

```
effective = (permissions of all their active roles + their active "also allow" exceptions)
            minus their active "never allow" exceptions
            minus anything a mandatory security rule removes
```

Then:

1. **Signed in?** A valid session (Phase 0 rules: not ended, not idle, not past its maximum age). Otherwise 401.
2. **Mandatory rules** (section 2a). They can only remove access.
3. **Permission** for the route, for example `purchasing.payments.record`. Not in effective access → 403.
4. **Record-level rule**, where the module has one (section 5): "only tickets assigned to me", "only files of
   invoices I may see".
5. **Field list**: the answer is built only from fields the person may see (section 7).

The owner skips steps 3 and 4 (they hold everything) but not steps 1 and 2.

**Dependencies.** Some permissions only make sense with another. The list in code says so, and a permission whose
dependency is missing isn't effective. Examples: `edit` needs `view` of the same feature; "see profit" needs "see
purchase costs" (a margin next to a price reveals the cost, so profit can't be shown to someone who mustn't see
costs).

### 2a. Mandatory security rules

These are written in code, not settings, and are few:

| Rule | Effect |
| --- | --- |
| MFA required but not set up | Only "set up MFA" and "sign out" work until it is done. |
| MFA required but this session didn't use it | Same, until the person confirms with their second step. |
| Account turned off | Nothing works; every session already ended (Phase 0). |
| Owner-controlled permission held by anyone but the owner, without the owner having granted it | Removed. (Protects against a data change slipping one in.) |
| Supervisor PIN approval asked for a money or access action | Refused, whatever the settings say. |

### 2b. Changes reach every device at once

Each user row gets an `accessVersion` number. Any change that can alter someone's access (a role edit, a role
assignment, an exception, turning the account off, MFA reset) adds 1 to it, in the same database transaction, for
every person affected. The server already loads the user on every request (Phase 0); the cached effective access is
kept per `(user, accessVersion)`, so the next request anywhere, on any server process, uses the new access. A cached
entry also ends at the moment the earliest temporary exception expires. Screens reload access after any 403 and when
the window gets focus.

---

## 3. The permission list (catalog)

> **Dec 14, 2026: jobs.** The everyday permissions below were merged into 40 jobs (87 permissions in all instead of
> 124): "Scan shipments" instead of six TikTok and Whatnot ticks, and so on. Each job lists the old permissions it
> `includes`; `catalog.js` keeps the old names in `RETIRED` for the history. Purchasing, Operating Expenses, the money
> fields and the access permissions are unchanged. Why and how: `SCREENS-AND-PERMISSIONS.md` and
> `docs/security/JOBS-DEPLOY.md`. The tables below are the design as first written.

### 3a. Shape

One file in code, `backend/core/access/catalog.js`, is the only definition. A migration copies it into the existing
`Permissions` table (new columns, below), and the Users page, menu and home tiles are built from it.

Each entry:

| Field | Example | Meaning |
| --- | --- | --- |
| key | `purchasing.payments.record` | module.feature.action |
| category | `operation` | `page`, `data`, `operation`, `admin`, `approval`, `export` |
| label, help | "Record payments", "Record a payment against an invoice and allocate it" | plain words on the Users page |
| sensitive | `payments` | which sensitive group, if any (section 7) |
| ownerControlled | false | only the owner can give it |
| requiresMfa | true | holding it makes MFA required |
| pinApprovable | false | may a supervisor PIN approve it (only some warehouse actions) |
| requires | `purchasing.payments.view` | dependencies |

The categories keep different kinds of access apart, as the review asked:

| Category | What it is | Example |
| --- | --- | --- |
| page | open a screen and its ordinary lists | `products.catalog.view` |
| data | see a sensitive kind of information | `data.costs.view` |
| operation | change things in daily work | `inbound.shipments.create` |
| admin | manage people, roles, settings | `access.users.manage` |
| approval | approve someone else's request | `tiktok.shipments.removeLinkApprove` |
| export | download data in bulk | `products.catalog.export` |

A module appears in the menu when the person has at least one permission in it. The separate `menu.*` ticks of today
disappear.

### 3b. Modules, features and actions

Today's list has 135 keys over 41 areas, plus about 75 places in the server and 100 in the screens that say "admins
only". The new list covers both. Below are the modules and features; the full key list is produced in checkpoint 2,
where a test proves every route in the server is mapped to one key (or is on the short public list).

| Module | Features (actions) |
| --- | --- |
| Products | catalog (view, create, edit, delete, dataEntry, export), brands (view, create, edit), stock (adjust, track), pricing (view, edit), labels and barcodes (use), price scanner (use), price list (view, edit, export) |
| Inbound | shipments (view, create, edit, delete) |
| Orders | marketplace orders (view, create, edit, delete, approve), holds (manage) |
| Sales | sales records (view, create, edit, delete, export) |
| Packing | packing mode (use), packing and sorting analytics (view) |
| TikTok | shows (view, create, upload show file), shipments (scan, close, reset, removeLink, removeLinkApprove), analytics (view), sorting analytics (view) |
| Whatnot | the same features as TikTok |
| eBay | listings (change quantity, change price, migrate), orders (sync) |
| HBA site | listings (view, edit), orders (view, edit), analytics (view) |
| Customer service | tickets (view, create, edit, assign, resolve, archive, viewAll, editAll) |
| Purchasing | vendors (view, create, edit, merge), invoices (view, create, edit, archive), receiving (receive), payments (view, record, reverse), credits (record), documents (view, upload), corrections (make), settings (manage) |
| Invoice Tracker (legacy) | invoices (view, create, edit, delete); its payment buttons use Purchasing payments (Phase 0) |
| Operating Expenses | expenses (view, edit), budgets and alerts (edit), access (manage). All owner-controlled. |
| Reports | each report (view, export) |
| Access | users (view, manage), roles (view, edit), exceptions (manage), sessions (view, end), MFA (reset), history (view), security settings (manage) |
| Data (sensitive) | section 7 |

Future marketplaces (for example Walmart) get their own module, so "only Walmart" access needs no special mechanism:
give the Walmart module's permissions.

---

## 4. Owner, administrators and giving access

### 4a. Who may give what

"Admin" stops being a role that skips checks. Managing people becomes permissions like any other, plus a separate
**grant authority** that only the owner sets:

- `access.users.manage`, `access.exceptions.manage` and the rest are ordinary admin-category permissions. They let a
  person open the screens and act, but only within their grant authority.
- **Grant authority** is a list, per person, of the roles that person may give to others. The owner sets it. Example:
  the owner gives Carlos (Operations Manager) authority over Packer, Sorter, Receiving Employee and Warehouse Lead.
  Carlos can put people into those roles, and add "also allow" exceptions only for permissions contained in those
  roles. He can add "never allow" exceptions only for permissions he could give.
- Roles that contain admin or owner-controlled permissions can never appear in anyone's grant authority. So only the
  owner gives administrative authority, owner-controlled permissions (Operating Expenses), or grant authority itself.

### 4b. The containment rule (stops indirect escalation)

A person may act on another account (edit it, turn it off, reset its password, end its sessions, change its roles or
exceptions, copy access to or from it) **only if that account's whole effective access, before and after the change,
is within what the acting person may give.** On top:

1. Nobody changes their own roles, exceptions, grant authority, status or MFA requirement. (The owner holds
   everything already.)
2. Nobody can act on the owner, except the owner.
3. Roles are edited by the owner only, in the first version. (An admin who could edit a role they may give could
   grow that role and so grow their own grant authority.) The owner can open this later per role if wanted.
4. "Copy access from another person" copies roles and exceptions only when the containment rule holds for both
   people.
5. Password reset for someone else creates a one-time link valid 24 hours that the person uses to choose their own
   password; it never shows a password to the admin. It ends the person's sessions. It is refused for an account
   that requires MFA unless done by the owner, because resetting both factors is taking over the account.
6. Every check runs inside the database transaction that makes the change, with the target and actor rows locked,
   so two admins acting at the same moment can't combine changes past these limits. The screen sends the
   `accessVersion` it showed; if it changed meanwhile, the save is refused with "this person's access changed,
   reload".

**Example.** Carlos may give Packer and Sorter. Lee has the roles Packer and Accounts. Carlos can't reset Lee's
password, turn Lee off or change Lee's roles, because Accounts isn't within his authority. Otherwise Carlos could
sign in as Lee and see the money.

### 4c. The owner

- Stored as `Users.ownerSlot = 1`, a unique column, so the database itself allows at most one owner.
- Owner transfer: only through the recovery script (section 6c) with the current owner's confirmation, recorded in
  the history.
- The owner must use MFA, with at least two security keys or passkeys registered (one kept somewhere safe) and backup
  codes.

---

## 5. Record-level rules

Where a permission isn't enough on its own, the module adds one rule function, in the module, tested with the module:

| Where | Rule |
| --- | --- |
| Customer service tickets | `tickets.edit` covers tickets assigned to you or unassigned; `tickets.editAll` covers all. Viewing: `viewAll` the same way. (Today's list already filters by `assignedTo`; this makes it a rule instead of screen logic.) |
| Files (invoice files, payment proofs, sales invoices, price lists) | A file opens only through its record: you need to see that record, and `data.financialFiles.view` for financial files. No public address (Phase 0 closed `/uploads`). |
| Purchasing records | Archived invoices need `invoices.view` plus "show old data" when that switch is on, as today. |
| Supervisor approvals | An approval is tied to one action, one item, one employee (section 8). |

---

## 6. Sign-in, MFA and sessions

### 6a. MFA

- **Methods:** passkeys and security keys such as YubiKey (WebAuthn), and authenticator apps (6-digit codes,
  TOTP). Built with established libraries, no home-made cryptography: `@simplewebauthn/server` and
  `@simplewebauthn/browser` for WebAuthn, `otpauth` for codes, `bcrypt` (already used) for backup codes. Checkpoint 1 uses
  `@simplewebauthn/server` 13.3.3 (Node 20 or later; 14 needs Node 22), `@simplewebauthn/browser` 13.3.0, `otpauth`
  9.6.0 and `qrcode` 1.5.4; tested on Node 26.
- **For now, nobody must use it** (owner, Dec 13, after checkpoint 1 went live): two-step sign-in is optional for
  everyone, the owner included. `MFA_ENFORCEMENT` stays off. Anyone who turns it on is asked at every sign-in.
- **Who would have to use it, once the owner turns it on:** the owner, and anyone whose effective access includes a
  permission marked `requiresMfa` (every admin-category permission and every money, bank and customer data
  permission). So giving someone payments makes MFA required for them; until they set it up they can only set it up.
  Checkpoint 1 keeps this list in `backend/core/security/mfaPolicy.js`, unused while `MFA_ENFORCEMENT` is off.
- **Everyone else:** decided Dec 13, not required at the start. Each role has a "requires MFA" switch, off for all
  roles except those holding `requiresMfa` permissions; the owner can turn it on for a role later (for example
  Listing Specialist) and its members are asked to set it up at their next sign-in.
- **Enrollment:** after signing in with the password, the person registers a key or an app, then gets 10 one-time
  backup codes shown once (stored hashed).
- **Re-confirming:** giving access, resetting MFA, changing bank details and changing security settings need an MFA
  confirmation within the last 10 minutes, even in an open session.
- **Passkeys are tied to the site's address.** Decided Dec 13: the address stays
  `inventoz-frontend.lprpnx.easypanel.host`, and passkeys are registered for exactly that name. If it ever changes
  (a new Easypanel project name, or a domain of our own later), everyone registers their keys again; until they do,
  they sign in with a backup code or an authenticator app, so nobody is locked out.

### 6b. Sessions (Phase 0 has most of this)

Done in Phase 0: server-side idle limit (60 minutes) and maximum age (16 hours), refresh only for a live session,
logout ends the session, End one session and End all (password change and turning an account off end all).

Added in the redesign:
- The session records when MFA was used (`mfaAt`); the mandatory rules read it.
- The access token stays in memory in the screens instead of the browser's storage; reloading the page uses the
  refresh cookie. A script injected into the page then can't carry the token away.
- The refresh request must come from the app's own address (Origin check), since the refresh cookie is cross-site.
- "Sign out everywhere" for each person on their own account page.

### 6c. Recovery

Decided Dec 13 (owner): two security keys, 10 printed backup codes, and the console script as the last resort. The
Easypanel and AWS accounts get their own two-step sign-in.

| Who lost what | Recovery |
| --- | --- |
| Staff, lost their phone or key | Someone with authority over them (containment rule) resets their MFA; if MFA is required for them, only the owner can. They set it up again at the next sign-in. |
| Staff, forgot the password | One-time link from an authorized person (rule 5 above). |
| Owner, lost one key | Sign in with the other key or a backup code, remove the lost key. |
| Owner, lost everything | A script run from the backend's console in Easypanel (`node scripts/owner-recovery.js`), which only someone with the hosting account can reach. It asks for the owner's email, prints a one-time sign-in code valid 15 minutes, ends every owner session, and writes a history entry that shows on the owner's next sign-in. The Easypanel and AWS accounts must therefore have their own MFA. |

---

## 7. Sensitive information

### 7a. The permissions

| Permission | Covers |
| --- | --- |
| `data.costs.view` | what we paid: average cost, invoice line prices, inventory value, cost columns in any report |
| `data.vendorPricing.view` | vendor price lists, price history per vendor, last price paid |
| `data.revenue.view` | sale prices received, order totals, marketplace payouts, sales totals |
| `data.profit.view` | margins, profit, fees per order (needs `data.costs.view` and `data.revenue.view`) |
| `data.vendorBalances.view` | what we owe vendors, credit limits used, due amounts |
| `data.payments.view` | payments made, their methods and dates |
| `data.bankDetails.view` | full vendor bank account numbers (without it: last 4 digits only) |
| `data.taxDocuments.view` | vendor tax IDs and tax forms |
| `data.compensation.view` | pay of employees (owner-controlled) |
| `data.customers.view` | buyer names, addresses, phone numbers, emails |
| `data.financialFiles.view` | invoice files, payment proofs, sales invoices, price lists |
| `data.analytics.view` | analytics screens that show money (the per-module analytics pages need it as well as their own view permission) |
| Operating Expenses | owner-controlled permissions of its own (section 3b) |
| Bulk exports | an `export` permission per module or report; the export uses the same field list as the screen |

### 7b. How it is enforced

- **Field allowlists.** Each kind of answer has one function that builds it from a list of allowed fields, for
  example `productView(row, access)`. Cost fields are added only when `data.costs.view` is effective. The rest of the
  row is never sent. This replaces "remove the fields we know are sensitive", which misses new columns.
- **Derived values** count as the data they come from: inventory value, margin, "price is below cost" warnings,
  totals, and sorting or filtering by cost (sorted results reveal the order of costs). Without the permission,
  sorting or filtering by such a field is refused.
- **Search and lookups** use the same view functions, so a search can't return a field the screen wouldn't show.
- **Downloads and exports** go through the same view functions and need the export permission.
- **Logs and history** never record bank numbers unmasked, passwords, PINs, tokens or MFA secrets (section 9).

**Example.** A Listing Specialist opens a product: name, brand, size, stock and sale price are sent; average cost
and last invoice price are not in the answer at all, and an attempt to sort the product list by cost is refused.

---

## 8. Supervisor approvals (replaces the shared PIN)

Today one PIN in the server settings lets anyone who knows it remove a linked product in TikTok and Whatnot
fulfillment, and the record can't say who approved.

New:

1. Each supervisor sets a personal PIN (6 digits or more) on their own account page, after signing in. It is stored
   hashed with bcrypt.
2. The packer's screen asks for an approval for one exact action, for example "remove the link of item 4417 from
   shipment 908, asked by Maria". The server records it as waiting, valid 2 minutes.
3. The supervisor types their username and PIN on that screen. The server checks the supervisor holds the approval
   permission for that action (`tiktok.shipments.removeLinkApprove`), isn't the person asking, and the PIN is right.
4. The approval can be used once, only for that action, that item and that employee. The record keeps who asked and
   who approved, separately.
5. Five wrong PINs lock that supervisor's PIN for 15 minutes; the device asking is limited as well. A lock shows in the
   history.
6. Only actions marked `pinApprovable` can use a PIN. Money and access actions never can (mandatory rule), whatever
   the settings.

---

## 9. History (audit)

- One table, `securityAudit`, gets a row for every security-sensitive event: sign-in success and failure, MFA
  changes, session ends, role and exception changes, grant authority, account status, password resets, owner
  recovery, supervisor approvals, sensitive settings changes, exports of sensitive data.
- Each row: when, who (user and session), what, which account or record, before and after (allowlisted fields
  only), reason, address.
- **Append-only:** the app only ever inserts. Database triggers refuse updates and deletes on the table. Each row also
  stores a hash of itself plus the previous row's hash, so any edit made around the app breaks the chain. The nightly
  checks verify the chain and report a break. (Production uses binary logging, which may need the RDS setting
  `log_bin_trust_function_creators` for triggers; if the owner prefers not to change it, the chain still detects
  edits.)
- **Never recorded:** passwords, PINs, tokens, MFA secrets, backup codes, full bank numbers. A test feeds them in and
  checks none reach the table.
- The Users page shows each person's history; the owner sees all of it.

---

## 10. Purchasing, Operating Expenses and feature switches

- **Feature switches stay separate** from permissions. Purchasing's Off / Read / Read-write switches keep deciding
  whether an area is open for a release. They no longer decide who: their "Admins / Named people / Everyone with the
  permission" choice is replaced by permissions. During migration, "Named people" lists become role grants or
  exceptions (section 12).
- `ADMIN_ONLY_AREAS` (Corrections) becomes the permission `purchasing.corrections.make`, admin category, which the
  owner gives.
- **Operating Expenses** moves from its own `opexAccess` list into the same system, all owner-controlled: only the
  owner can give it, and the module's "owner" level is the system owner. Its screens and rules otherwise stay as they
  are. The old list is kept, unused, for one release in case of a step back, then removed.

---

## 11. Starter roles

All editable by the owner. Owner is built in and can't be edited; No Access is empty. "Without costs" means the
role doesn't include `data.costs.view`.

| Role | Roughly includes |
| --- | --- |
| Owner | everything (built in) |
| Operations Manager | products, inbound, orders, packing, TikTok and Whatnot including supervisor approvals, customer service, reports without money; `access.users.manage` (what he may give is set separately by the owner) |
| Warehouse Lead | products view and stock, inbound, receiving, TikTok and Whatnot shipments with supervisor approvals, packing, checklists |
| Receiving Employee | inbound shipments create and edit, Purchasing receiving, products view, without costs |
| Packer | packing mode, TikTok and Whatnot shipment scanning and closing, barcode scanner |
| Sorter | sorting screens and scanning, sorting analytics of their own work |
| Listing Specialist | products create and edit, brands, pricing, price list without costs, label generator, HBA listings |
| Purchasing Manager | vendors, invoices, receiving, documents, costs, vendor pricing; payments view only |
| Accounts | invoices, payments record and reverse, credits, vendor balances, bank details, tax documents, financial files |
| Customer Service | tickets (own and unassigned), order lookup, customer details |
| Live Show Host | TikTok and Whatnot shows view and create, show analytics without money |
| Reports Viewer | report pages without money |
| No Access | nothing (for new people until given a role) |

The exact list per role is reviewed with the owner, role by role, before checkpoint 3.

**Reviewed Dec 14 (decision 5).** The starter roles are seeded by migration `20261213_security_030_access_review` and
live in the database, so the owner changes them on the Access review page (Roles tab); the seed is not changed. The
owner went through all 12 editable roles and kept them as seeded, with two additions made on the Roles tab:

- **Purchasing Manager** also gets `data.vendorBalances.view`, `data.payments.view` and `data.financialFiles.view`,
  so its "payments view only" shows the amounts owed, the payments and the financial files once checkpoint 5 hides
  them from everyone without these permissions.
- **Accounts** also gets `data.costs.view`, so someone entering or checking an invoice sees its line prices after
  checkpoint 5.

Clarified on the way: Live Show Host has no analytics (every analytics screen for shows has money in it); the sorting
analytics pages show everyone's work (totals and a leaderboard), not only the viewer's; Operations Manager can't
receive Purchasing invoices into stock (Warehouse Lead, Receiving Employee and Purchasing Manager can). Extra work for
one person is given as a second role or an exception rather than by widening a role (for example Customer Service
resending HBA order emails, receivers opening packing slips once receiving opens to staff).

---

## 12. Moving everyone over

Nobody's ticks are copied blindly. The steps:

1. **Access comparison report.** For every user: what they can do today (their ticks, the admin bypass, Purchasing
   audiences and named lists, the Operating Expenses list, admin-only places in code) next to what the proposed roles
   would give. Each difference is marked "gains" or "loses". Run on a recent production copy, restored with the
   existing `ops/restore` tooling into a test database.
2. **Owner review.** For each person, the owner picks roles and keeps or drops each difference. Kept differences
   become exceptions with the reason "carried over from the old system", so they stay visible and can be cleaned up
   later.
3. **Shadow mode.** The new check runs next to the old one on every request in production for about a week. The old
   one still decides; any disagreement is logged. The owner sees the disagreement list; each is fixed in the roles or
   accepted.
4. **Switch.** One setting moves decisions to the new check. The setting can be flipped back for two weeks; the old
   tables stay untouched until then.
5. **Clean up.** Old tick tables, `menu.*` keys, `opexAccess` and the Purchasing audience columns are removed in a
   later migration, after a backup.

Admins today have everything. After the switch they have what their roles give. The comparison report shows exactly
what each admin loses, and the owner decides before the switch.

---

## 13. Security rules (each one has a test)

1. Every route needs a session and a named permission, except the public list (sign-in, refresh, logout, HBA
   storefront, health). A test walks every route and fails on any other.
2. Access not granted is refused.
3. "Never allow" beats roles and "also allow"; mandatory rules beat everything.
4. Expired exceptions and role assignments stop at their end time, without a job having to run.
5. Nobody changes their own access, status or MFA requirement.
6. Nobody acts on the owner except the owner.
7. Containment: you act only on accounts whose access is within what you may give, before and after the change.
8. Only the owner gives admin permissions, owner-controlled permissions and grant authority, and edits roles.
9. Password resets never show a password; MFA-required accounts are reset only by the owner.
10. Changes reach every server process on the next request (`accessVersion`).
11. Ended, idle and expired sessions stop working at once, including tokens issued before the end.
12. Sensitive fields are sent only with their permission, in every kind of answer, including derived values, sorting,
    search and exports.
13. Files open only through their record and its permission.
14. A supervisor PIN approves one action on one item for one employee, once, and never money or access actions.
15. The history is insert-only, chained, and never holds secrets.
16. Screens hiding a button is never the protection; the server check is.

---

## 14. Tests

The existing harness (`backend/test`, `node --test`, local test database, network and jobs off) and the browser tests
(`e2e`) carry all of it. Every checkpoint is accepted only after they **run and pass**, not just after they are
written.

- **Every route, as a person with no access:** call each of the server's routes (about 420) as a signed-in No Access
  user; every one must answer 401 or 403 except the public list. This tests outcomes, not whether a middleware is
  attached.
- **Every permission:** for each catalog key, a user with only that key (and its dependencies) can use its routes and
  gets 403 on a sample of others.
- **Escalation:** all of section 4, directly and indirectly (role edit, role assignment, copy access, password reset,
  MFA reset, recovery link, ending sessions, two admins at the same moment).
- **Sensitive data leaks, by canary values:** the test database gets a product cost of 12345.67, a bank number
  ending 98765432, a customer "Zebulon Quartz". As users without the matching permissions, every GET route, report,
  search and export is called, and the answers are searched for those values. Any hit fails.
- **Expiry:** an exception that ends during a test stops working without a restart.
- **Sessions:** ended, idle, expired and turned-off accounts, on two server processes started side by side.
- **Supervisor approvals:** wrong action, wrong item, reused approval, own approval, lockout, money action refused.
- **History:** every event writes one row; secrets never appear; an edited row breaks the chain check.
- **Browser tests:** sign in with a security key (the browser's virtual authenticator), the Users and Roles screens,
  the role-change preview, a packer with a supervisor approval, Invoice Tracker and Purchasing as today.
- **Migration:** the comparison report and the switch rehearsed on a production copy.

---

## 15. Database changes

All in `inventory`, by migrations with working `down` steps.

| Table | Purpose |
| --- | --- |
| `Permissions` (existing, new columns) | `module`, `feature`, `category`, `sensitive`, `ownerControlled`, `requiresMfa`, `pinApprovable`, `requires`; filled from the catalog |
| `Users` (new columns) | `ownerSlot` (unique, 1 or empty), `accessVersion`, `mfaEnrolledAt` |
| `UserSessions` (new column) | `mfaAt` |
| `accessRoles` | id, name, description, isSystem, requiresMfa, createdBy, updatedAt |
| `accessRolePermissions` | roleId, permissionId |
| `accessUserRoles` | userId, roleId, assignedBy, assignedAt, expiresAt, reason |
| `accessExceptions` | userId, permissionId, effect (allow or deny), reason, startsAt, expiresAt, createdBy, revokedAt, revokedBy |
| `accessGrantAuthority` | userId, roleId (roles this person may give), grantedBy, grantedAt |
| `mfaCredentials` | userId, type (webauthn or totp), name, credentialId, publicKey, counter, encrypted TOTP secret, lastUsedAt, revokedAt |
| `mfaBackupCodes` | userId, codeHash, usedAt |
| `supervisorPins` | userId, pinHash, failedCount, lockedUntil, setAt |
| `supervisorApprovals` | action, resourceType, resourceId, requestHash, requestedBy, approvedBy, status, expiresAt, usedAt |
| `securityAudit` | at, actorUserId, actorSessionId, event, targetType, targetId, before, after, reason, ip, prevHash, hash |

---

## 16. Checkpoints

Each checkpoint is deployable on its own, with a database snapshot before, a rehearsal on a production copy, and its
acceptance tests run and passing. The order puts the highest protection first.

| # | What | Acceptance | Visible to staff |
| --- | --- | --- | --- |
| 0 | Phase 0 security fixes (built, `security/phase0`) | its tests pass (done); deployed; access review run | see `PHASE0-DEPLOY.md` |
| 1 | History table, MFA (keys, passkeys, app codes, backup codes, recovery script), sessions (token in memory, Origin check, `mfaAt`) (built, `security/checkpoint1`) | backend and browser tests pass (done, Dec 13); owner and current admins sign in with a key; recovery rehearsed | owner and admins set up MFA; see `CHECKPOINT1-DEPLOY.md` |
| 2 | Catalog, engine, new tables, shadow mode, access comparison report (built, `security/checkpoint2`; scope as adjusted by the owner, section 16a) | every route mapped (done, tests); comparison reviewed by the owner on the live Access review page; shadow mode reviewed, plus separate tests of rare, sensitive and unused routes | nothing (the owner gets the Access review page) |
| 3 | Users, Roles, exceptions, grant authority, previews, sessions and history screens; switch to the new engine | escalation and canary tests pass; switch rehearsed and reversible | the new Users and Roles pages; access as agreed in the review |
| 4 | Admin-only places in code become permissions; record-level rules | no `role === "admin"` left in server code; tests per module | nothing unless the owner gives new access |
| 5 | Sensitive data views, exports | canary tests across all routes pass | people without costs or money stop seeing them |
| 6 | Purchasing audiences and Operating Expenses into the central system | Purchasing and Opex browser tests pass unchanged | none |
| 7 | Supervisor PINs replace the shared PIN | approval tests and a packer browser test pass | supervisors set their PIN; the shared PIN is removed |

### 16a. Checkpoint 2 as the owner adjusted it (Dec 13)

The owner approved the checkpoint 2 plan with these adjustments; they replace anything above that says otherwise.

1. **Roles live in the database.** Permission definitions, dependencies, security rules and route rules stay in code
   (`backend/core/access/catalog.js`, `routePolicies.js`). Roles and which permissions each role holds are database
   rows (`accessRoles`, `accessRolePermissions`), seeded with the 13 starter roles as templates, so the owner can make
   and change roles in Inventoz without a deploy. Checkpoint 2 has basic role editing; the full role screens are
   checkpoint 3.
2. **Every route has an explicit rule**, not one permission each: all of several, any of several, Purchasing area
   switches, record rules, conditions read from the request, sensitive fields, and explicit public, signed-in-only,
   owner-only and service routes. Coverage is tested per HTTP method, through routers inside routers and routes added
   in loops, and checked again in the running server. A route's main permission never replaces the checks its
   actions need.
3. **The Access review page** (live, owner only): several roles per person, a preview of what they'd have, individual
   "also allow" and "never allow" exceptions, temporary roles and exceptions, today's access next to the draft
   (carried-over access shown apart), explicit approval of every gain and a decision on every loss, reasons and
   history for each change, role and rule versions kept with each decision. A decision turns outdated when what it
   was based on changes (today's access, the person's roles or exceptions, a role's contents, the permission's
   definition or its routes) and asks again. Suggested roles are suggestions only. Everything stays a draft until
   checkpoint 3.
4. **The engine:** "never allow" beats every role and "also allow"; a dependency never adds access and never overrides
   a "never allow": if something a permission needs is denied, the permission is off and the page shows the conflict.
   Temporary roles and exceptions stop exactly at their end time, cached or not. The owner holds everything; only the
   owner manages the draft in checkpoint 2.
5. **Shadow mode:** today's checks stay the only thing that decides. Shadow mode compares requests that were let in
   and refused (by sign-in, ticks, admins-only routers, Purchasing and Operating Expenses checks alike), after the
   answer, without running anything again. It can be turned off at once from the page (or held off with
   `ACCESS_SHADOW=off`), and shows totals, coverage, matches, both kinds of difference separately, failures and
   health per server process, first and last time of each difference, the versions in force, retention, and the time
   it costs. Missing tables, failed writes and failed checks never disturb a request and always show on the page.
   A clean week is not enough by itself: rare, sensitive and unused routes are tested separately before checkpoint 3.
6. **Testing:** the live comparison replaces a production restore for the routine review, but a restored production
   copy is still tested before the deploy (migration, compatibility, real people's access). Database changes are
   additive; the existing permission system is untouched.
7. **Scope:** two-step sign-in, keys and passkeys, and sessions are already live (checkpoint 1); switching to the new
   system, instant device updates and the full role screens are checkpoint 3; supervisor PINs are checkpoint 7.

### 16b. Checkpoint 3 as built (Dec 14; plan `docs/security/CHECKPOINT3-PLAN.md`, deploy `docs/security/CHECKPOINT3-DEPLOY.md`)

1. **Person by person** (question 1): a switch with three positions (Off, Some people, Everyone), kept in
   `accessSettings.enforceMode` and `accessEnforcement` (one open row per switched person). A person is switched only
   when their review is done, checked again inside the transaction. Everyone needs every active person ready. Off ends
   every person's switch. `ACCESS_ENFORCE=off` forces everyone back.
2. **Where it decides:** `backend/core/access/enforce.js`, called by `auth` (after the session and two-step checks)
   and `authAllowingPendingMfa`. For a switched person it decides the route by its rule (`decideRoute`, Purchasing
   area switches left to Purchasing) and today's tick, menu and admins-only gates step aside for that request
   (`decidedByNewRules`). No route or no rule: refused. A check that can't be made: 503, never let through. Checks
   inside actions keep running; `PermissionService` answers them from the new access through the tick map
   (`legacyMap.js`), so for anyone not an Administrator they can only refuse more.
3. **The Administrator setting** stays per person until checkpoint 4 (question 2); only the owner gives it, on the
   Users page and the older create route. Inside-action checks that ask "is this an Administrator" still pass for a
   switched Administrator.
4. **Today's ticks** are read-only for switched people and for everyone on Everyone (question 3); switched people
   give roles, not ticks.
5. **Next click:** `Users.accessVersion` is raised in the same transaction as every change that can alter a person's
   access; each process keeps access per (accessVersion, configuration counter, owner) until the next start or end date
   and at most 60 seconds. The switch setting is re-read every 2 seconds (at once in the process that changed it).
   Screens reload `/auth/permissions` after a refusal and on window focus.
6. **Decision 6 as built:** grant authority (`accessGrantAuthority`) per person and role, owner only; roles holding
   admin-category or owner-controlled permissions can't be in it, and can't gain them while in it. The containment
   rule (`service.containment`) runs in the transaction that holds the target's row, for role changes on the Users page
   and, for switched non-owners, for today's account actions.

---

## 17. Decisions for the owner (asked one at a time before each checkpoint)

1. ~~The frontend's permanent address~~. Decided Dec 13: it stays `inventoz-frontend.lprpnx.easypanel.host`.
2. ~~Owner recovery~~. Decided Dec 13: as in section 6c (two keys, backup codes, console script).
3. ~~MFA for everyone else~~. Decided Dec 13: only the required groups; a per-role switch turns it on later.
   Changed Dec 13, after checkpoint 1 went live: optional for everyone for now; nobody is forced.
4. ~~Session limits~~. Decided Dec 13: keep 30 minutes idle on screens, 60 on the server, 16 hours maximum.
5. ~~Each starter role's contents~~. Decided Dec 14: as seeded, plus two additions (section 11).
6. ~~Who gets grant authority at the start~~. Decided Dec 14: nobody but the owner. Managers with `access.users.manage` can add people (they start with No Access) but give no roles and act on nobody who holds one; the owner can give a person grant authority later, one person at a time, on the Users page (checkpoint 3).
7. The sensitive list in section 7a: anything to add, remove or merge (before checkpoint 5).
8. Supervisor PIN length and lockout (before checkpoint 7).
