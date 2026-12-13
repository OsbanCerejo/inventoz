# Users and permissions: how it works today, and the recommended redesign

Written Dec 12, 2026. Nothing here is built yet. This is a proposal for the owner to decide on.

The goal, in the owner's words: permissions that are customizable and secure, for different types of users and different modules, with the ability to restrict or allow parts of the software.

---

## 1. How it works today (short version)

There is no single place where access is decided. There are five:

| # | Where access is decided | What it controls | Who manages it |
|---|---|---|---|
| 1 | **Ticks per person** (Users page, "Edit Permissions") | most pages and buttons: `products.view`, `sales.edit`, `menu.products` ... | anyone with "edit users" |
| 2 | **The "admin" role** | admins skip every tick check, plus dozens of places in the code that say "admins only" (about 50 lines on the server, 100 in the screens) | anyone with "edit users" (see the security problems) |
| 3 | **Purchasing switches** (Purchasing → Settings) | each Purchasing area: Off / Read / Read-write, for Admins / Named people / Everyone with the permission | admins |
| 4 | **Operating Expenses access list** | who can open Operating Expenses (view / edit / owner) | the owner only |
| 5 | **The fulfillment PIN** | removing a linked product in TikTok/Whatnot fulfillment | one PIN for everyone, kept in the server settings |

The other five roles (listing, packing, warehouse_l1, warehouse_l2, accounts) do nothing. They were used once in March 2026 to set up starting ticks, and never again. A new user gets no access at all, whatever role is picked, so every new person needs dozens of switches set by hand.

---

## 2. What is wrong today

### 2a. Security problems (these should be fixed first, whatever design is chosen)

Ranked, most serious first. Each one was checked in the code.

1. **Some routes that change things need no login at all.** Anyone on the internet who knows the address can:
   - change eBay quantities and prices: `/ebayAPI/updateQuantity`, `/ebayAPI/updatePrice`, `/ebayAPI/bulk-migrate` (`backend/routes/EbayAPI.js:56, 114, 226`);
   - change stock by running the old eBay order sync: `/ebayOrders/sync` (`backend/routes/EbayOrders.js:7`);
   - rewrite listing quantities: `/listings` POST, PUT, `/updateQuantities` (`backend/routes/Listings.js`);
   - write fake entries into the audit log, under any user's name: `/logs/addLog` (`backend/routes/Logs.js:12`).
2. **Anyone with "edit users" can make themselves an admin.** The user edit route accepts `role: 'admin'`, and nothing stops a person editing their own permissions (`backend/routes/Users.js:97-151, 325-396`). They can also reset an admin's password, or deactivate or delete an admin.
3. **Money files can be downloaded without logging in.** `/uploads` is public. It holds invoice payment proofs, invoice attachments, sales invoices and price lists. Four price and stock lists are also committed to git (`backend/uploads/*.xlsx`). (Making `/uploads` private was already planned in Purchasing R1.1; the access counter is running.)
4. **Scanning and closing shipments needs only "view".** All 12 fulfillment actions (scan, close shipment, remove link, reset) check `tiktokFulfillment.view` / `whatnotFulfillment.view`. The `.edit` and `.delete` ticks exist but do nothing.
5. **The old Invoice Tracker can still record payments** with only "edit invoice tracker", skipping the Purchasing payment checks (`backend/routes/InvoiceTracker.js:1386, 1513, 1545`).
6. **What we paid for stock is visible to people who should not see it.** `averagePrice` comes back with plain "view products"; invoice unit prices with "view invoice tracker"; analytics with their own view tick. Meanwhile Price List uses `pricing.view` and Purchasing uses `costs.view`. Three different rules for the same information.
7. **Logging someone out does not really log them out.** Logging out of one device leaves its tokens working until they expire (up to 14 days for the refresh cookie). Changing a password, role or permissions, or deactivating someone, does not end their sessions.
8. **The login page tells an attacker which emails exist** ("No account found with this email" vs "Invalid password").
9. **One shared PIN** for removing fulfillment links: no record of which supervisor approved, and it cannot be taken away from one person.
10. **Admins are never logged out for being idle**, though they have the most power.
11. `backend/scripts/updateAdminRole.js` has a database password written in it (committed to git). If it is a real password, change it.
12. Smaller: `/productDetails` and `/sephora` are public (Sephora spends our paid API key), `/test-cors` is a leftover debug route, and the HBA tracking routes have no rate limit.

### 2b. Day-to-day problems for whoever manages access

- **Four places to grant access** (ticks, Purchasing switches, Operating Expenses list, the PIN).
- **Roles do nothing**, and there are no presets, so a new packer means ticking switches one by one.
- **Ticks that do nothing**: `operationsCost.*` (the server checks "admin" instead), `menu.skuMerge`, `brands.view`, `packing.view`, `labelGenerator.view`, the fulfillment `.edit`/`.delete`, and more. 27 ticks are never checked by the server, and no menu tick is checked by the server at all.
- **Things that cannot be given to anyone except admins**, whatever is ticked: the Users page, Operating Cost, SKU Merge, Audit Log, deleting products, vendor and cost fields, creating shows, uploading show files.
- **Ticks that cannot be set**: `pricing.view` is hidden on the Users page, so it can only be given by SQL.
- **Every page needs two ticks** (the menu tick and the view tick). With only one, the person sees a menu link that goes to "no access", or has access with no menu link.
- **Purchasing ticks show as raw codes** ("vendorBanking.approve") with no plain names.
- **Changes only reach someone at their next login**, because the screen loads permissions once.
- **No record of who gave whom what.** Only saving the permission screen is logged, and only as a count.

---

## 3. The recommended design

### 3a. Seven rules the design follows

1. **The server decides.** Hiding a button is only for tidiness. Every action is checked on the server.
2. **Closed unless opened.** A new route, page or button is blocked for everyone until it is given a permission. A test fails if any route has no permission.
3. **One list of permissions**, written once in the code, with a plain name and a short explanation for each. The menu, the Users page and the server all read that same list.
4. **Roles are job templates; people can have exceptions.** Give someone a role ("Packer"), then add or remove single permissions for that person if needed.
5. **Nobody can give more than they have.** You cannot change your own access, you can only grant permissions you hold yourself, and only the owner can create admins.
6. **Every change is recorded**: who changed what, for whom, before and after, and when.
7. **Changes apply straight away**, on every device, without logging out.

### 3b. Who is who

| Type | What they can do | How many |
|---|---|---|
| **Owner** | Everything. Cannot be locked out, demoted or deleted. The only one who can create admins and grant "owner-only" permissions (money screens, Operating Expenses, bank details). | exactly 1 |
| **Admin** | Everything except owner-only permissions. Can manage staff, but cannot touch the owner or other admins, and cannot give themselves more. | a few |
| **Staff** | Whatever their role and exceptions allow. | everyone else |

"Admin" stops being a special case in the code. It becomes an ordinary role that happens to include almost everything. The only built-in exception is the owner.

### 3c. What a permission looks like

Permissions are grouped **Module → Feature → Action**, written as one key, for example `purchasing.payments.record`.

Example, Purchasing:

| Feature | Actions |
|---|---|
| Vendors | view, add, edit, merge |
| Vendor bank details | view, change, approve a change (the approver must be a different person) |
| Invoices | view, enter, edit, archive |
| Receiving | receive items |
| Payments | view, record, reverse |
| Settings | manage |

Example, TikTok fulfillment:

| Feature | Actions |
|---|---|
| Shows | view, create, upload show file |
| Shipments | scan items, close shipments, remove a linked product (supervisor), reset |
| Reports | view sales reports, view sorting reports |

**Opening a module:** a module appears in the menu and on the home page if the person has at least one permission in it. No more separate menu ticks.

**Sensitive information** gets its own permissions, used the same way everywhere:

| Sensitive permission | Covers | Without it |
|---|---|---|
| See costs | what we paid: average cost, invoice prices, vendor prices, cost columns in reports | the server leaves those fields out |
| See money | payments, balances, what we owe, Operating Expenses totals | the server leaves them out |
| See customer details | buyer names, addresses, phone numbers | shown as hidden |
| See vendor tax and bank details | tax IDs, bank accounts | already separate in Purchasing; folded into this list |

The server removes those fields before sending data, so a person without "see costs" cannot find them even with browser tools.

### 3d. Roles (job templates)

Each person has **one role**, plus optional exceptions ("also allow ..." / "but not ..."). The owner and admins can create and edit roles. Changing a role changes it for everyone in it.

Starter roles (all editable):

| Role | Roughly what it includes |
|---|---|
| Owner | everything (built in) |
| Admin | everything except owner-only |
| Warehouse lead | products, inbound, receiving, TikTok/Whatnot fulfillment including supervisor actions, checklists, reports without costs |
| Packer / sorter | scan and close shipments, barcode scan, packing mode |
| Lister | add and edit products, listings, price list without costs, label generator |
| Customer service | tickets, order lookup, customer details |
| Accounts | Purchasing invoices and payments, costs, money; no user management |
| No access | nothing (for people waiting for a role) |

Exceptions can have an **end date**, for example "Maria also gets Receiving until Dec 31" while someone is away. On that date the exception stops by itself.

### 3e. What the screens look like

- **Roles page:** one card per module, with switches in plain words ("Record payments: lets this role record a payment against an invoice"). Sensitive permissions carry a coloured tag ("money", "costs", "customer details"). Owner-only permissions are locked for admins.
- **Person page:** pick a role; below it, the full list showing for every permission whether it comes **from the role**, is **added for this person**, or is **removed for this person**. Buttons: "copy access from another person" and "see the app as this person" (read-only preview).
- **History tab** on each person: every access change, by whom, before and after.
- **Sessions:** see where someone is logged in and end one session or all of them.

### 3f. The other access systems

| Today | Recommendation |
|---|---|
| Purchasing switches (Off / Read / Read-write per area) | **Keep the switches**: they turn an area on or off for releases. Move the "who" part (Admins / Named people) into ordinary permissions, so there is one place to decide who. |
| Operating Expenses access list | Your Dec 11 choice stands: only the owner decides who sees it. In the new design this simply becomes "owner-only permissions" on the same Users page. That should be done only if you want it; it can stay as it is. |
| Shared fulfillment PIN | Replace with a **supervisor permission**. A supervisor confirms with their own PIN or login on the packer's screen, so the record shows who approved, and the permission can be taken away from one person. |
| Hard-coded "admins only" spots (dozens) | Each one gets a proper permission, so it can be given to a non-admin if wanted (for example, "create shows" for a show host). |

### 3g. Later, only if you need it

Not part of the first version. Listed so the design leaves room for them:
- **Limits:** "record payments up to $2,000", "approve bank changes over $X needs the owner".
- **Scope:** "only TikTok shows", "only tickets assigned to me" (customer service already works like this).
- **2-step login** (a code from a phone app) for the owner and admins.
- **Password reset by email** (today an admin types a new password; the new design adds "must change at next login").

---

## 4. How it is built (for whoever writes the code)

- **One permission list in code**, for example `backend/core/access/catalog.js`: key, module, feature, action, plain name, explanation, sensitivity, owner-only flag. A migration copies it into the `Permissions` table. The Users page, menu and home page are built from it, replacing `MODULE_CONFIG` in `Users.tsx`, the NavBar item lists and the home tile list.
- **New tables:** `roles`, `rolePermissions`, `userPermissionExceptions` (allow or deny, optional end date, reason, who added it), `accessHistory` (every change, before and after). `Users` gets `roleId`, `isOwner` and `permissionsVersion`.
- **One server check**, `requires('purchasing.payments.record')`, replaces `checkPermission`, `adminOnly`, `adminAuth` and the inline `role === 'admin'` checks.
- **A route test**: it walks every Express route and fails if a route has no `requires(...)` and is not on a short public list (login, refresh, HBA storefront, health). That stops new gaps from being added.
- **Sensitive fields** are removed in one shared helper, used by products, invoices, Purchasing and reports.
- **Instant changes:** every access change bumps `permissionsVersion`. The server cache is keyed by it, so every server process sees the change straight away. The screen reloads permissions when the window gets focus and after any "not allowed" answer.
- **Sessions:** deactivating, changing the password or role, or ending a session bumps `tokenVersion` or closes that session, and refresh checks the session is still open.
- **Escalation rules**, in one service, with tests: no changes to your own access; grant only what you hold; only the owner creates admins and grants owner-only permissions; the owner cannot be edited, deactivated or deleted by anyone else.

---

## 5. Order of work

| Phase | What | Changes for staff |
|---|---|---|
| **0. Security fixes** | Section 2a items 1, 2, 4, 5, 7, 8, 11, 12, plus making `/uploads` private (Purchasing R1.1). Fulfillment actions move from "view" to "edit"; a migration gives "edit" to everyone who has "view" today, so nobody is blocked. | none |
| **1. One list and roles** | Permission list, roles, exceptions, history, new Users and Roles pages, menu built from the list. Each person's current ticks are copied as exceptions on the "No access" role, so **everyone keeps exactly what they have**. Then the owner puts people into roles and the exceptions shrink. | none on day one |
| **2. Hard-coded admin spots** | Replace the hard-coded "admins only" spots with permissions, one module at a time. Admins keep everything, so nothing changes until someone else is given the new permission. | none |
| **3. Sensitive fields** | "See costs", "see money", "see customer details" applied on the server everywhere. | people without "see costs" stop seeing cost columns |
| **4. Purchasing, Opex and PIN** | Fold the Purchasing "who" settings, optionally the Opex list, and the supervisor confirmation into the same system. | supervisors confirm with their own PIN |

Phase 0 can start straight away and does not depend on any decision below.

---

## 6. Decisions for the owner

1. Who manages users and access: only you, or admins too (within the limits above)?
2. One role per person plus exceptions (recommended), or several roles per person?
3. Which information is sensitive: costs, money, customer details, vendor tax and bank details. Anything to add or remove?
4. Should Operating Expenses access move onto the Users page as owner-only permissions, or stay on its own list?
5. Should supervisors confirm with their own PIN (recommended) or by logging in on the packer's screen?
6. Which starter roles do you want, and roughly what should each include?
