# What each screen needs, and a simpler way to give access

Dec 14, 2026. Written for the owner after checkpoint 3 went live (switch Off, nobody switched over).

> **As built (later on Dec 14, branch `security/screen-jobs`):** all three steps below are built; see
> `docs/security/JOBS-DEPLOY.md` for what changed, the tests and how to deploy. The report below is kept as written
> (the screen-by-screen appendix describes the app before step 1). The screen list now lives in
> `backend/core/access/screenMap.json`, rebuilt by `node backend/scripts/access/screen-map.js` and checked by a test.

## How this was checked

1. **The code, every screen.** A script read the code of all 55 screens, counting Purchasing's 8 areas and Operating
   Expenses' 4 pages. It listed every request each screen can send to the server, 484 in all, and matched each one to
   the server's rule for it, so we know which permission each request needs. Only one request has no rule: the eBay
   page's "update price" goes to an address the server doesn't have. It's a leftover, and that button can't work for
   anyone.
2. **A real browser, as you.** You hold everything, so opening every screen as the owner shows exactly what each
   screen asks for the moment it opens.
3. **A real browser, as each role.** On a throwaway test database, a test person was given each starter role, with
   your Dec 14 additions to Purchasing Manager and Accounts. Gains were approved and losses let go, so the person held
   exactly the role. They were switched over, signed in, and opened every screen in their menu. Every refusal was
   recorded.

What the browser check can't show: the order list on Marketplace Orders comes from the outside order service, which
the test has no connection to. Also, every screen asks "may this person use Operating Expenses?" to build the menu.
That one is refused for everyone not on the Operating Expenses list, as it is today, and is left out below.

## What we found

### 1. Four starter roles break on screens in their own menu

Seen in the browser, the moment the screen opens:

| Role | Screen | What the screen loads that the role doesn't have |
| --- | --- | --- |
| Packer | Packing | the product list ("See products") |
| Packer | TikTok Fulfillment, Whatnot Fulfillment | the shows list ("See TikTok shows", "See Whatnot shows") |
| Packer | Daily Checklist | the product checklist ("See products") |
| Sorter | TikTok Fulfillment, Whatnot Fulfillment | the shows list |
| Sorter | Sorting Analytics | the Whatnot shows list |
| Sorter | Daily Checklist | the product checklist |
| Warehouse Lead | TikTok Fulfillment, Whatnot Fulfillment | the shows list |
| Reports Viewer | Sorting Analytics | the Whatnot shows list |

And on a button, read from the code:

- **Packer, Packing:** each scan looks the order up, which needs "See marketplace orders". Without it, every scan says
  "Order not found".
- **Listing Specialist, Add Product:** if the "inbound" box is ticked, adding a product also records the delivery,
  which needs "Record inbound shipments". The product is created with 0 in stock and no delivery.

The other 7 roles open every screen in their menu without a refusal from the server. Two screens are the exception,
because the screen itself admits only Administrators (see 3).

### 2. Why: screens borrow data from other areas

The permissions were made per server area ("products", "orders", "TikTok shows"...), but screens are made per job,
and a job's screen often reads from another area. These are all the places where a screen, as it opens, loads
something its own permission doesn't cover:

| Screen (its permission) | Also loads when it opens |
| --- | --- |
| Packing (See packing scans) | the product list (See products); on each scan, the order (See marketplace orders) |
| TikTok Fulfillment (See TikTok shipments) | TikTok shows |
| Whatnot Fulfillment (See Whatnot shipments) | Whatnot shows |
| Whatnot Fulfillment Analytics (See Whatnot analytics) | Whatnot shows |
| Sorting Analytics (See Whatnot sorting analytics) | Whatnot shows |
| TikTok Fulfillment Analytics (See TikTok analytics) | brands |
| Daily Checklist (Fill in the daily checklist) | the product checklist (See products) |
| Marketplace Orders (See marketplace orders) | the product list (See products) |
| Add Product (Add products) | brands (See brands) |
| Users (See people and their access) | who is signed in (See who is signed in) |
| Purchasing: Invoices (Open Purchasing invoice entry) | the invoice list (See invoices, payments, balances and Purchasing reports) and vendors |
| Purchasing: Payments, Reports, Settings, Corrections | the vendor list (See vendors) |

Today's starter roles hit only the rows in section 1. The others are traps for any role you make yourself: for
example, a role with "SKU corrections" but not "See vendors" can't open Corrections.

Appendix A has the details screen by screen, every button included. Appendix B has them role by role.

### 3. Other things found on the way

- **Two screens admit only Administrators, whatever the permissions say:**
  - **Users** shows in the menu for anyone with "See people and their access". The page then says "Access denied.
    Admin privileges required." unless the person is an Administrator. So Operations Manager has it in the menu, but it
    doesn't open.
  - **Purchasing → Settings** appears only for Administrators. "Purchasing settings (areas, rules)" (Purchasing
    Manager, Accounts) doesn't make it appear.
- **Packing downloads the whole product list**, every column, average cost included, just to show product pictures
  while packing. A small lookup (SKU, name, picture) would be faster and wouldn't send costs to packers. People who have
  the products tick today get the costs this way too.
- **The eBay page's "update price"** goes to an address the server doesn't have (see above).
- **Edit Product** is open to anyone signed in, but only people with "Edit products" can save. It shows vendor prices
  only to people who may see them.
- **A product's page** is fine: it asks for inbound history and vendor prices only when the person may see them.

## What I recommend

Three steps, in this order. Nobody is switched over yet, so this is the cheapest moment to change the structure: no
switched person has to be moved, only draft reviews.

### Step 1. A screen's own permission makes the whole screen work (fix the cause)

Change the server's rules so that each list a screen loads also accepts that screen's permission:

- The TikTok shows list also accepts "See TikTok shipments" and "See TikTok analytics".
- The Whatnot shows list also accepts "See Whatnot shipments", "See Whatnot analytics" and "See Whatnot sorting
  analytics".
- The product checklist also accepts "Fill in the daily checklist".
- The brand list also accepts "Add products" and "See TikTok analytics".
- The order lookup also accepts "Scan packages (packing mode)".
- Purchasing's vendor list accepts any Purchasing area. The invoice list also accepts "Open Purchasing invoice entry".
- Packing and Marketplace Orders get the small product lookup (SKU, name, picture), which their own permission opens,
  instead of the whole list with costs.
- Add Product shows the "inbound" box only to people who can record deliveries.
- Users and Purchasing → Settings follow their permission, so the menu and the screen agree. For people not yet
  switched over, they stay as today.

Plus a **test that reads the screens' code** and fails the build if any screen loads something its own permission
doesn't cover. It also fails if a screen's request has no server rule, like the eBay leftover. Then this can't come
back unnoticed when screens change.

After this, giving a screen's permission always means the screen works. The starter roles work as they are.

### Step 2. Fewer, job-shaped permissions (consolidate)

The starter roles show which permissions always go together. Nobody gets "Scan TikTok shipments" without "Scan
Whatnot shipments". Nobody gets "See inbound shipments" without "Record" and "Edit" them. Merging what always goes
together gives **40 jobs instead of 77 permissions** in the everyday areas:

| Area | Jobs (the old permissions they replace) |
| --- | --- |
| Products (21 → 10) | See products and brands (2) · Add and edit products and brands (4) · Change stock quantities · See a product's change history · See vendor prices · Add and edit vendor prices (2) · See the price list · Work the price list: links, reorder cart, uploads, download (3) · Use the price scanner · Delete and merge: products, SKUs, vendor prices, uploaded price lists (4) |
| Deliveries (3 → 1) | Receive deliveries: see, record and edit inbound (3) |
| Orders (2 → 2) | See marketplace orders · Approve marketplace orders |
| Packing (2 → 1) | Pack orders: packing mode and barcode scan (2) |
| Shipments (12 → 3) | Scan shipments, TikTok and Whatnot (4) · Close shipments (2) · Fix shipments: import, reset, remove a link (6) |
| Live shows (4 → 1) | Run live shows: see and create, TikTok and Whatnot (4) |
| Reports (6 → 4) | Packing reports · Sorting reports, both platforms (2) · Sales analytics with money, both platforms (2) · HBA website analytics |
| Sales Tracker (4 → 2) | See sales records · Change sales records: create, edit, finalize, void, delete (3) |
| HBA website (4 → 4) | See listings · Edit listing settings · See orders · Update orders and resend emails |
| Marketplace listings (6 → 2) | eBay listings: look up, change quantity and price (3) · Bulk tools: eBay migrate, eBay order sync, bulk listing quantities (3) |
| Customer service (7 → 3) | Work tickets: see, create, edit, notes, resolve (4) · Supervise tickets: assign, archive (2) · Ticket notification settings |
| Daily checklist (1 → 1) | Fill in the daily checklist |
| Invoice Tracker, old (4 → 4) and Operations Cost, old (2 → 2) | unchanged; both are being retired |

Left as they are: people and access (6), Purchasing (26, already split between Accounts and Purchasing Manager),
Operating Expenses (3) and the sensitive information list (12, for checkpoint 5). Total: **87 instead of 124**.

The starter roles become short lists you can read:

| Role | Jobs |
| --- | --- |
| Packer | Pack orders · Scan shipments · Close shipments · Daily checklist |
| Sorter | Scan shipments · Sorting reports · Daily checklist |
| Reports Viewer | Packing reports · Sorting reports |
| Live Show Host | See products and brands · Run live shows |
| Receiving Employee | See products and brands · Receive deliveries · Daily checklist · Purchasing receiving |
| Customer Service | See products and brands · See marketplace orders · See HBA website orders · Work tickets (+1 sensitive item) |
| Listing Specialist | See products and brands · Add and edit products and brands · See the price list · Price scanner · See HBA listings · Edit HBA listing settings |
| Warehouse Lead | 9 jobs + Purchasing receiving |
| Operations Manager | 21 jobs + 4 people-and-access permissions |
| Purchasing Manager | 8 jobs + its Purchasing and sensitive-information permissions |
| Accounts | 2 Invoice Tracker jobs + its Purchasing and sensitive-information permissions |

No role loses anything. The only thing any role gains is "See brands", for Purchasing Manager, Customer Service and
Live Show Host. They already see each product's brand.

What it costs: the permission names change, so a database change moves every role, review decision and exception to
the new names. Each person's draft review carries over, because each old permission sits in exactly one job.

### Step 3. Show jobs and screens on the Access review page

Next to each job: "Used on: Packing, Barcode Scan". Next to each role: "Opens these screens". On a person's page: the
screens they will open after switching, and any that would break. It's built from the same screen map as the test in
step 1, so it stays true.

### Until then

Don't switch over anyone with Packer, Sorter, Warehouse Lead or Reports Viewer: their screens would break as in
section 1. That includes Reynalda (Packer). There's no need to add "See products" and "See marketplace orders" to
Packer: step 1 fixes it at the source. Everyone else's reviews can go ahead.

## Appendix A. Screen by screen

**In the menu for:** the permission that shows the screen. **Opening it loads:** what the screen asked the server for when it opened, seen in a real browser. **Its buttons and dialogs need:** read from the code: every other request the screen can send. Bold = not covered by the screen's own permission.

### Products (list)

- **In the menu for:** See products
- **Opening it loads:** See products
- **Its buttons and dialogs need:** nothing more

### Add Product

- **In the menu for:** Add products
- **Opening it loads:** **See brands**
- **Its buttons and dialogs need:** **See products**; **Record inbound shipments**; Add products; anyone signed in; one of Edit brands and their SKU counters / Add products; **Edit products**
- **Also checked inside an action:** Only admins can set the vendor invoice on an inbound row today (Edit Invoice Tracker invoices, files and inbound rows)

### A product's page

- **In the menu for:** See products
- **Opening it loads:** See products
- **Its buttons and dialogs need:** **See inbound shipments**; **See vendor prices of a product**; **Delete products**; **Change eBay prices**; **Change eBay quantities**; **Edit products**
- **Also checked inside an action:** Changing HBA website listing settings (checked inside the action) (Edit HBA website listing settings)

### Inbound (record a delivery)

- **In the menu for:** Record inbound shipments or See inbound shipments
- **Opening it loads:** nothing until you search or scan
- **Its buttons and dialogs need:** Record inbound shipments
- **Also checked inside an action:** Only admins can set the vendor invoice on an inbound row today (Edit Invoice Tracker invoices, files and inbound rows)

### Inbound list

- **In the menu for:** See inbound shipments or Record inbound shipments
- **Opening it loads:** See inbound shipments
- **Its buttons and dialogs need:** nothing more

### Sales Tracker

- **In the menu for:** See sales records
- **Opening it loads:** See sales records
- **Its buttons and dialogs need:** **Delete sales records**; **Edit, finalize and void sales records**; **Create sales records**

### Marketplace Orders

- **In the menu for:** See marketplace orders or Look up eBay listings
- **Opening it loads:** See marketplace orders; **See products**
- **Its buttons and dialogs need:** **Approve marketplace orders**

### Packing (packing mode)

- **In the menu for:** See packing scans
- **Opening it loads:** **See products**
- **Its buttons and dialogs need:** **See marketplace orders**

### eBay listings

- **In the menu for:** Look up eBay listings or See marketplace orders
- **Opening it loads:** nothing until you search or scan
- **Its buttons and dialogs need:** Look up eBay listings; **Change eBay quantities**

### Whatnot / TikTok shows

- **In the menu for:** See Whatnot shows or See TikTok shows
- **Opening it loads:** See Whatnot shows
- **Its buttons and dialogs need:** **Create Whatnot shows**

### Whatnot Fulfillment

- **In the menu for:** See Whatnot shipments
- **Opening it loads:** **See Whatnot shows**
- **Its buttons and dialogs need:** See Whatnot shipments; **Close Whatnot shipments**; **Remove a linked product from a Whatnot shipment**; **Import Whatnot shipments**; **Reset unlinked auction scans (Whatnot)**; **Scan Whatnot shipments**; **Create Whatnot shows**

### TikTok Fulfillment

- **In the menu for:** See TikTok shipments
- **Opening it loads:** **See TikTok shows**
- **Its buttons and dialogs need:** See TikTok shipments; **Close TikTok shipments**; **Remove a linked product from a TikTok shipment**; **Import TikTok shipments**; **Reset unlinked auction scans (TikTok)**; **Scan TikTok shipments**; **Create TikTok shows**

### Whatnot Fulfillment Analytics

- **In the menu for:** See Whatnot analytics
- **Opening it loads:** **See Whatnot shows**; See Whatnot analytics
- **Its buttons and dialogs need:** nothing more

### TikTok Fulfillment Analytics

- **In the menu for:** See TikTok analytics
- **Opening it loads:** See TikTok analytics; **See brands**
- **Its buttons and dialogs need:** nothing more

### TikTok Sorting Analytics

- **In the menu for:** See TikTok sorting analytics
- **Opening it loads:** See TikTok sorting analytics
- **Its buttons and dialogs need:** nothing more

### Sorting Analytics (Whatnot)

- **In the menu for:** See Whatnot sorting analytics
- **Opening it loads:** **See Whatnot shows**; See Whatnot sorting analytics
- **Its buttons and dialogs need:** nothing more

### Operations Cost (old)

- **In the menu for:** See the old Operations Cost screen
- **Opening it loads:** See the old Operations Cost screen
- **Its buttons and dialogs need:** **Change the old Operations Cost screen**

### Price List

- **In the menu for:** See the price list
- **Opening it loads:** See the price list
- **Its buttons and dialogs need:** **Price list links and the reorder cart**; **Delete uploaded price lists**; **Download the reorder cart**; **Upload vendor price lists**
- **Also checked inside an action:** Cost columns appear only for people who may see vendor prices (See vendor prices of a product)

### Price Scanner

- **In the menu for:** Use the price scanner
- **Opening it loads:** nothing until you search or scan
- **Its buttons and dialogs need:** **See products**; Use the price scanner

### HBA Orders

- **In the menu for:** See HBA website orders
- **Opening it loads:** See HBA website orders
- **Its buttons and dialogs need:** **Update HBA website orders and resend their emails**

### HBA Analytics

- **In the menu for:** See HBA website analytics
- **Opening it loads:** See HBA website analytics
- **Its buttons and dialogs need:** nothing more

### Users

- **In the menu for:** See people and their access
- **Opening it loads:** **See who is signed in**; See people and their access
- **Its buttons and dialogs need:** **Add people, edit them, turn them off**; **Set people's ticket notification settings**; **Reset someone's two-step sign-in**; **Sign people out**
- **Also checked inside an action:** Making someone an Administrator: only the owner (checkpoint 3, question 2; checked inside the action) (Make someone an administrator)

### Barcode Scan

- **In the menu for:** See packing scans or Scan packages (packing mode)
- **Opening it loads:** nothing until you search or scan
- **Its buttons and dialogs need:** See packing scans; Scan packages (packing mode)

### Packing Analytics

- **In the menu for:** See packing analytics
- **Opening it loads:** See packing analytics
- **Its buttons and dialogs need:** nothing more

### Inventory Checklist

- **In the menu for:** See products
- **Opening it loads:** nothing until you search or scan
- **Its buttons and dialogs need:** See products

### Daily Checklist

- **In the menu for:** Fill in the daily checklist
- **Opening it loads:** **See products**
- **Its buttons and dialogs need:** Fill in the daily checklist
- **Also checked inside an action:** Submitting a second time the same day (checked inside the action) (Add people, edit them, turn them off)

### Label Generator

- **In the menu for:** See products
- **Opening it loads:** nothing until you search or scan
- **Its buttons and dialogs need:** nothing more

### Customer Service

- **In the menu for:** See tickets
- **Opening it loads:** See tickets
- **Its buttons and dialogs need:** **Archive tickets**; **Edit tickets and add notes**; **Create tickets**
- **Also checked inside an action:** The ticket's activity log; Resolving a ticket (Resolve and reopen tickets); Reopening a resolved ticket (checked inside the action) (Resolve and reopen tickets / Assign tickets to people); Changing who the ticket is assigned to (checked inside the action) (Assign tickets to people)

### Invoice Tracker

- **In the menu for:** See Invoice Tracker invoices
- **Opening it loads:** See Invoice Tracker invoices
- **Its buttons and dialogs need:** **Archive Invoice Tracker invoices**; **Edit Invoice Tracker invoices, files and inbound rows**; **Edit Invoice Tracker invoices, files and inbound rows + Record payments and payment terms**; **Add Invoice Tracker invoices and vendors**

### Brands

- **In the menu for:** See brands
- **Opening it loads:** See brands
- **Its buttons and dialogs need:** **Add brands**; **Edit brands and their SKU counters**

### SKU Merge

- **In the menu for:** Merge two SKUs
- **Opening it loads:** nothing until you search or scan
- **Its buttons and dialogs need:** Merge two SKUs

### Audit Log

- **In the menu for:** Administrators
- **Opening it loads:** nothing until you search or scan
- **Its buttons and dialogs need:** **See a product's change history**

### Purchasing: Overview

- **In the menu for:** See invoices, payments, balances and Purchasing reports
- **Opening it loads:** See invoices, payments, balances and Purchasing reports
- **Its buttons and dialogs need:** nothing more

### Purchasing: Invoices

- **In the menu for:** Open Purchasing invoice entry
- **Opening it loads:** Open Purchasing invoice entry; **See invoices, payments, balances and Purchasing reports**; **See vendors**
- **Its buttons and dialogs need:** **one of Open Purchasing documents (ordinary) / Open financial and tax documents / See vendor bank details**; **Open Purchasing invoice entry + one of Edit Purchasing invoices / Archive and restore Purchasing invoices**; **Record payments and payment terms**; **Upload and delete Purchasing documents**; **one of Record payments and payment terms / Record credits and refunds**; **Record credits and refunds**; **Put payments on hold and release them**; **Enter Purchasing invoices**; **Archive and restore Purchasing invoices**; **Edit Purchasing invoices**; **Receive invoices into stock**
- **Also checked inside an action:** Dated before today, or correcting history (checked inside the action) (Date a payment or a correction in the past)

### Purchasing: Receiving

- **In the menu for:** Receive invoices into stock
- **Opening it loads:** Receive invoices into stock
- **Its buttons and dialogs need:** **See vendors**

### Purchasing: Payments

- **In the menu for:** See invoices, payments, balances and Purchasing reports
- **Opening it loads:** See invoices, payments, balances and Purchasing reports; **See vendors**
- **Its buttons and dialogs need:** **one of Record payments and payment terms / Record credits and refunds**; **Record credits and refunds**; **Record payments and payment terms**; **Reverse payments**
- **Also checked inside an action:** Dated before today, or correcting history (checked inside the action) (Date a payment or a correction in the past)

### Purchasing: Vendors

- **In the menu for:** See vendors
- **Opening it loads:** See vendors
- **Its buttons and dialogs need:** **See invoices, payments, balances and Purchasing reports**; **one of Open Purchasing documents (ordinary) / Open financial and tax documents / See vendor bank details**; **See vendor bank details**; **Upload and delete Purchasing documents**; **Edit vendors**; **Download the vendor list**; **Add vendors**; **Add and turn off vendor bank accounts**; **Approve and verify vendor bank accounts**; **Merge, turn off and turn on vendors**; **See vendor tax IDs**

### Purchasing: Reports

- **In the menu for:** See invoices, payments, balances and Purchasing reports
- **Opening it loads:** See invoices, payments, balances and Purchasing reports; **See vendors**
- **Its buttons and dialogs need:** **Download Purchasing exports**

### Purchasing: Settings

- **In the menu for:** Purchasing settings (areas, rules)
- **Opening it loads:** **See people and their access**; Purchasing settings (areas, rules); **See vendors**
- **Its buttons and dialogs need:** nothing more

### Purchasing: Corrections

- **In the menu for:** SKU corrections
- **Opening it loads:** SKU corrections; **See vendors**
- **Its buttons and dialogs need:** nothing more

### Operating Expenses: Overview

- **In the menu for:** See Operating Expenses
- **Opening it loads:** See Operating Expenses
- **Its buttons and dialogs need:** nothing more

### Operating Expenses: Expenses

- **In the menu for:** See Operating Expenses
- **Opening it loads:** See Operating Expenses
- **Its buttons and dialogs need:** **Change Operating Expenses, budgets and alerts**

### Operating Expenses: Budgets

- **In the menu for:** See Operating Expenses
- **Opening it loads:** See Operating Expenses
- **Its buttons and dialogs need:** **Operating Expenses access and records start**; **Change Operating Expenses, budgets and alerts**

### Operating Expenses: Settings

- **In the menu for:** See Operating Expenses
- **Opening it loads:** See Operating Expenses; **Operating Expenses access and records start**
- **Its buttons and dialogs need:** **Change Operating Expenses, budgets and alerts**

## Appendix B. Role by role

The 11 starter roles that open screens, with your Dec 14 additions (Purchasing Manager, Accounts). **Refused when it opens** was seen in the real browser check (a test person with exactly that role, switched over). **Needs another area** and **Can't use** are read from the code: buttons on that screen the role can't use. "Can't use" is often intended (a viewer can't edit); "needs another area" usually isn't.

### Operations Manager (49 permissions)

| Screen | When it opens | Needs another area | Can't use (the screen's own extra actions) |
| --- | --- | --- | --- |
| Products (list) | works | – | – |
| Add Product | works | – | – |
| A product's page | works | Change eBay prices, Change eBay quantities | See vendor prices of a product, Delete products |
| Inbound (record a delivery) | works | – | – |
| Inbound list | works | – | – |
| Marketplace Orders | works | – | – |
| Packing (packing mode) | works | – | – |
| Whatnot / TikTok shows | works | – | – |
| Whatnot Fulfillment | works | – | – |
| TikTok Fulfillment | works | – | – |
| TikTok Sorting Analytics | works | – | – |
| Sorting Analytics (Whatnot) | works | – | – |
| Price List | works | – | Price list links and the reorder cart, Delete uploaded price lists, Download the reorder cart, Upload vendor price lists |
| Price Scanner | works | – | – |
| HBA Orders | works | – | – |
| Users | **the screen admits only Administrators** | Set people's ticket notification settings | Reset someone's two-step sign-in |
| Barcode Scan | works | – | – |
| Packing Analytics | works | – | – |
| Inventory Checklist | works | – | – |
| Daily Checklist | works | – | – |
| Label Generator | works | – | – |
| Customer Service | works | – | – |
| Brands | works | – | – |
| Purchasing: Settings | **the screen admits only Administrators** | – | Purchasing settings (areas, rules), See vendors |

### Warehouse Lead (23 permissions)

| Screen | When it opens | Needs another area | Can't use (the screen's own extra actions) |
| --- | --- | --- | --- |
| Products (list) | works | – | – |
| A product's page | works | Change eBay prices, Change eBay quantities | See vendor prices of a product, Delete products, Edit products |
| Inbound (record a delivery) | works | – | – |
| Inbound list | works | – | – |
| Packing (packing mode) | works | See marketplace orders | – |
| Whatnot Fulfillment | **refused: See Whatnot shows** (seen in the browser) | – | Create Whatnot shows |
| TikTok Fulfillment | **refused: See TikTok shows** (seen in the browser) | – | Create TikTok shows |
| Price Scanner | works | – | – |
| Barcode Scan | works | – | – |
| Inventory Checklist | works | – | – |
| Daily Checklist | works | – | – |
| Label Generator | works | – | – |
| Brands | works | – | Add brands, Edit brands and their SKU counters |
| Purchasing: Receiving | works | – | See vendors |

### Receiving Employee (7 permissions)

| Screen | When it opens | Needs another area | Can't use (the screen's own extra actions) |
| --- | --- | --- | --- |
| Products (list) | works | – | – |
| A product's page | works | Change eBay prices, Change eBay quantities | See vendor prices of a product, Delete products, Edit products |
| Inbound (record a delivery) | works | – | – |
| Inbound list | works | – | – |
| Inventory Checklist | works | – | – |
| Daily Checklist | works | – | – |
| Label Generator | works | – | – |
| Brands | works | – | Add brands, Edit brands and their SKU counters |
| Purchasing: Receiving | works | – | See vendors |

### Packer (9 permissions)

| Screen | When it opens | Needs another area | Can't use (the screen's own extra actions) |
| --- | --- | --- | --- |
| Packing (packing mode) | **refused: See products** (seen in the browser) | See marketplace orders | – |
| Whatnot Fulfillment | **refused: See Whatnot shows** (seen in the browser) | – | Remove a linked product from a Whatnot shipment, Import Whatnot shipments, Reset unlinked auction scans (Whatnot), Create Whatnot shows |
| TikTok Fulfillment | **refused: See TikTok shows** (seen in the browser) | – | Remove a linked product from a TikTok shipment, Import TikTok shipments, Reset unlinked auction scans (TikTok), Create TikTok shows |
| Barcode Scan | works | – | – |
| Daily Checklist | **refused: See products** (seen in the browser) | – | – |

### Sorter (7 permissions)

| Screen | When it opens | Needs another area | Can't use (the screen's own extra actions) |
| --- | --- | --- | --- |
| Whatnot Fulfillment | **refused: See Whatnot shows** (seen in the browser) | – | Close Whatnot shipments, Remove a linked product from a Whatnot shipment, Import Whatnot shipments, Reset unlinked auction scans (Whatnot), Create Whatnot shows |
| TikTok Fulfillment | **refused: See TikTok shows** (seen in the browser) | – | Close TikTok shipments, Remove a linked product from a TikTok shipment, Import TikTok shipments, Reset unlinked auction scans (TikTok), Create TikTok shows |
| TikTok Sorting Analytics | works | – | – |
| Sorting Analytics (Whatnot) | **refused: See Whatnot shows** (seen in the browser) | – | – |
| Daily Checklist | **refused: See products** (seen in the browser) | – | – |

### Listing Specialist (10 permissions)

| Screen | When it opens | Needs another area | Can't use (the screen's own extra actions) |
| --- | --- | --- | --- |
| Products (list) | works | – | – |
| Add Product | works | Record inbound shipments | – |
| A product's page | works | See inbound shipments, Change eBay prices, Change eBay quantities | See vendor prices of a product, Delete products |
| Price List | works | – | Price list links and the reorder cart, Delete uploaded price lists, Download the reorder cart, Upload vendor price lists |
| Price Scanner | works | – | – |
| Inventory Checklist | works | – | – |
| Label Generator | works | – | – |
| Brands | works | – | – |

### Purchasing Manager (30 permissions)

| Screen | When it opens | Needs another area | Can't use (the screen's own extra actions) |
| --- | --- | --- | --- |
| Products (list) | works | – | – |
| A product's page | works | See inbound shipments, Change eBay prices, Change eBay quantities | Delete products, Edit products |
| Price List | works | – | Delete uploaded price lists |
| Inventory Checklist | works | – | – |
| Label Generator | works | – | – |
| Invoice Tracker | works | – | Archive Invoice Tracker invoices, Edit Invoice Tracker invoices, files and inbound rows + Record payments and payment terms |
| Purchasing: Overview | works | – | – |
| Purchasing: Invoices | works | – | Record payments and payment terms, one of Record payments and payment terms / Record credits and refunds, Record credits and refunds, Put payments on hold and release them |
| Purchasing: Receiving | works | – | – |
| Purchasing: Payments | works | – | one of Record payments and payment terms / Record credits and refunds, Record credits and refunds, Record payments and payment terms, Reverse payments |
| Purchasing: Vendors | works | – | See vendor bank details, Add and turn off vendor bank accounts, Approve and verify vendor bank accounts, See vendor tax IDs |
| Purchasing: Reports | works | – | Download Purchasing exports |
| Purchasing: Settings | **the screen admits only Administrators** | – | Purchasing settings (areas, rules) |
| Purchasing: Corrections | **refused: SKU corrections** | – | SKU corrections |

### Accounts (25 permissions)

| Screen | When it opens | Needs another area | Can't use (the screen's own extra actions) |
| --- | --- | --- | --- |
| Invoice Tracker | works | – | Archive Invoice Tracker invoices, Add Invoice Tracker invoices and vendors |
| Purchasing: Overview | works | – | – |
| Purchasing: Invoices | works | – | Archive and restore Purchasing invoices, Receive invoices into stock |
| Purchasing: Receiving | **refused: Receive invoices into stock** | – | Receive invoices into stock |
| Purchasing: Payments | works | – | – |
| Purchasing: Vendors | works | – | Edit vendors, Download the vendor list, Add vendors, Merge, turn off and turn on vendors |
| Purchasing: Reports | works | – | – |
| Purchasing: Settings | **the screen admits only Administrators** | – | Purchasing settings (areas, rules) |
| Purchasing: Corrections | **refused: SKU corrections** | – | SKU corrections |

### Customer Service (8 permissions)

| Screen | When it opens | Needs another area | Can't use (the screen's own extra actions) |
| --- | --- | --- | --- |
| Products (list) | works | – | – |
| A product's page | works | See inbound shipments, Change eBay prices, Change eBay quantities | See vendor prices of a product, Delete products, Edit products |
| Marketplace Orders | works | – | Approve marketplace orders |
| HBA Orders | works | – | Update HBA website orders and resend their emails |
| Inventory Checklist | works | – | – |
| Label Generator | works | – | – |
| Customer Service | works | – | Archive tickets |

### Live Show Host (5 permissions)

| Screen | When it opens | Needs another area | Can't use (the screen's own extra actions) |
| --- | --- | --- | --- |
| Products (list) | works | – | – |
| A product's page | works | See inbound shipments, Change eBay prices, Change eBay quantities | See vendor prices of a product, Delete products, Edit products |
| Whatnot / TikTok shows | works | – | – |
| Inventory Checklist | works | – | – |
| Label Generator | works | – | – |

### Reports Viewer (3 permissions)

| Screen | When it opens | Needs another area | Can't use (the screen's own extra actions) |
| --- | --- | --- | --- |
| TikTok Sorting Analytics | works | – | – |
| Sorting Analytics (Whatnot) | **refused: See Whatnot shows** (seen in the browser) | – | – |
| Packing Analytics | works | – | – |

