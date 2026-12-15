# Returns module: plan

Status: plan, December 14, 2026. All ten decisions (RT-1 to RT-10, section 13) are made. Nothing is built yet.

## 1. What it is for

Inventoz already records most of what goes out and comes in:
- inbound and invoices bring stock in;
- marketplace orders, the Sales Tracker and TikTok/Whatnot fulfillment take it out.

**Returns are the gap.** When a customer sends something back, nothing records:
- that the package arrived;
- what was in it;
- what condition it was in;
- what we did with it.

If a staff member puts a returned perfume back on the shelf, the shelf has one more than Inventoz thinks. If they throw a broken one away, nobody knows it ever came back.

The module answers four questions for every returned item:
1. **Did it come back?** The tracking number, the date, and who received it.
2. **What was it?** The SKU and how many.
3. **What condition was it in?** Sealed, opened, used, damaged, wrong item, or missing.
4. **Where did it go?** Back into stock, onto the hold shelf, thrown away, or sent to market.

Every package keeps its tracking number, so you can scan or type it months later and see exactly what came back and what happened to it.

## 2. What the code has today (checked December 14)

- **Nothing records customer returns.** Reshipment Tickets were removed on Nov 27, and no table or screen for returns is left.
- **Customer Service tickets** have a "Return / refund request" and a "Damaged item" category. They hold an order number, but no SKU, no tracking number and no link to stock. They cover TikTok and Whatnot only.
- **Stock goes back up automatically in only two cases, both before an item leaves:**
  - an eBay order cancelled before shipping;
  - voiding a Sales Tracker sale.

  No path exists for an item that left and came back.
- **The original sale can be found for some channels:**
  - **TikTok and Whatnot:** Inventoz keeps each package's outbound tracking number, order number, buyer and items (`tiktokShipmentItems`, `whatnotShipmentItems`).
  - **eBay and Walmart:** these orders live in ShipStation and can only be looked up by order number. Inventoz keeps the approved sale (order number, store, SKU, quantity) in `marketplaceSales`, without tracking or buyer.
- **Stock that is added back reaches listings automatically.** The Listing Management app reads the product quantity, so a returned item put back into stock shows up for sale again with no extra step.
- **The condition is part of the SKU** (Sealed `SE`, Unboxed `UB`, Unsealed `US`). So a sealed item that comes back opened can't go back under its Sealed SKU; it has to go under the Unsealed or Unboxed one.
- **The average cost does not change when stock is added back.** The average comes from purchase prices, not from units on hand. A return puts back a unit we already paid for, so the average stays as it is. That is correct, and the module will not touch prices.
- **The product's History page** (Audit Log) shows every log line for a SKU. If returns write the same kind of line, they appear there next to inbound and edits, for free.

## 3. How it works day to day (an example)

A package arrives with a USPS label `9400 1118 9922 3344 5566 77`.

1. **Scan the label.** Maria opens **Returns → Receive** and scans the tracking number.
   - If that tracking number was already received, she sees: "Already received Dec 3 by Luis, RET-00042". This stops one box from being counted twice.
   - If it matches a TikTok or Whatnot package we shipped (common for "return to sender" packages), Inventoz fills in the channel, order, buyer and items for her.
2. **Fill in what is known.** Channel (TikTok, Whatnot, eBay Buy4LessToday, eBay OneLifeLuxuries4, Walmart, wholesale/direct, unknown), plus the order number and the customer's reason if they're on the paperwork. The package gets a return number, e.g. **RET-00057**.
3. **Open the box and scan each item** by UPC or SKU, with the product photo shown so she can check she has the right one, then the quantity.
4. **Choose each item's condition** (section 4). That decides what happens next:
   - A **sealed, perfect** item goes **back into stock** at once. The product quantity goes up by 1, and the product's History shows "Returned, RET-00057, Dec 14, Maria".
   - **Anything else** goes onto the **hold shelf**, with RET-00057 written on it, and waits for a lead to decide.
5. **Can't open it now?** On a busy day she can scan the label only and leave the box. It shows in **"Waiting to open"** until someone opens it, so a package can't sit forgotten.

**Later, the lead** opens **Returns → Hold shelf** and decides each held item:
- back into stock under its own SKU;
- back into stock under a lower-condition SKU, e.g. the Unsealed one;
- throw away;
- send to market: sold as-is somewhere outside the normal channels. Inventoz records the date, who took it and the return number, and stops following it there (no market sales are tracked).

Each decision records who made it and when.

## 4. Conditions and what happens

| Condition (what staff choose) | Example | What happens |
| --- | --- | --- |
| Sealed / new | Cellophane intact | Back into stock right away (the person opening the box may do this) |
| Opened, unused | Box opened, bottle full | Hold shelf; the lead decides (often back under the Unsealed SKU) |
| Used | Bottle partly used | Hold shelf; the lead decides |
| Damaged | Cracked bottle, leaking | Hold shelf; usually thrown away |
| Wrong item | Customer sent back something we didn't sell them | Recorded with a description; hold shelf |
| Missing / empty box | Box arrived empty, or with fewer items than the order | Recorded as missing; nothing goes into stock (evidence for a marketplace claim) |

## 5. The hold shelf

Items waiting for a decision are not in sellable stock, but they are still counted. The hold shelf page shows:
- every item on it;
- how long it has waited;
- its return number.

So nothing that came back can quietly disappear. The Returns home tile shows how many items are waiting, and how many packages are still waiting to be opened.

## 6. Finding a return later

One search box accepts any of these:
- a tracking number (scanned or typed, with or without the carrier's prefix; the same matching the Barcode Scan page already uses);
- a return number;
- an order number;
- a buyer name;
- a SKU.

Opening a return shows:
- the package details;
- every item with its condition and outcome;
- the full history: who received it, who decided what, and when;
- any stock change.

## 7. Reports

For a date range, with a CSV download:
- **Packages and units received**, per day or week, by channel.
- **Units by condition** (how many were resellable, used or damaged), and **where they went** (back to stock, thrown away, sent to market).
- **Most-returned products**, so you can spot a product that keeps breaking in shipping.
- **Value thrown away** (units × average cost). This is shown only to people who have "See vendor prices"; everyone else sees units only.
- **Waiting lists**: packages not opened yet, and items on the hold shelf, oldest first.
- **On each product's page:** a small "Returns" panel showing how many came back and what happened to them. This was already on the product-page wish list.

## 8. Stock rules (exact)

- **Only "back into stock" changes the product quantity.** Every other outcome leaves it alone.
- The stock change and its History line are saved together, in one step. Two people returning the same SKU at the same moment both count, the same way inbound works.
- **Back under a different SKU** (e.g. sealed → Unsealed): stock goes up on the SKU chosen. The return keeps both SKUs, so the reports still show which product came back.
- **Prices and the average cost are never changed** by a return.
- **Undo:** a lead can undo "back into stock" (for example if the wrong SKU was scanned). That takes the unit back out again, with its own History line. Nothing is ever deleted; mistakes are corrected with a new line.

## 9. Things you might be missing (my suggestions)

| # | Suggestion | Why | When |
| --- | --- | --- | --- |
| 1 | Warn on a tracking number that was already received | Stops one box being counted twice | First release |
| 2 | "Waiting to open" list (scan now, open later) | Busy days; no box sits forgotten | First release |
| 3 | Hold shelf with how long each item has waited | Nothing that came back disappears | First release |
| 4 | Returns with no tracking number (dropped off in person, label torn off) | They still need recording; staff give a reason instead | First release |
| 5 | "Missing / empty box" condition | Evidence when a customer claims they returned something | First release |
| 6 | Back under a lower-condition SKU | Opened items are still worth selling, as Unsealed | First release |
| 7 | Auto-fill from our own TikTok/Whatnot shipments | Return-to-sender packages often carry our own label | Second release |
| 8 | Photos of damaged, wrong or empty returns | eBay, TikTok and Walmart ask for photos when you dispute a return | Second release (decision RT-5) |
| 9 | Look up eBay/Walmart orders by order number | Fills in the items automatically | Second release; I need to check what ShipStation still returns for shipped orders |
| 10 | Link to a Customer Service ticket with the same order number | Staff see the customer's complaint next to the box | Later |
| 11 | A printed RET label for held items | Find the right box on the hold shelf | Later (the barcode printing already exists) |
| 12 | Refund amount per return | Money lost to returns | Not now (decision RT-6) |

Vendor returns (us sending stock back to a supplier) are a different thing. Purchasing already records vendor credits, so they are not part of this module.

## 10. Who can do what

It follows the new access system (jobs), plus the old ticks for people not switched over yet:
- **Receive returns** (job): scan packages, add items, choose conditions, put sealed items back into stock. For warehouse staff.
- **Decide returns** (job): decide hold-shelf items (back into stock, throw away, send to market), undo. For leads.
- **See returns** (job): search returns and see the reports. For leads, Customer Service and reports viewers.
- **Dollar amounts** (value thrown away) need the existing "See vendor prices" permission (decision RT-8).
- **Old ticks:** a "Returns" section on the Users page (view / create / edit, plus "Show in menu"), mapped to the jobs above.
- **Menu:** Returns appears in the Fulfillment menu, plus a tile on Home.

## 11. Technical design (short)

**New tables**, created by one database change, `backend/migrations/20261215_returns_010_tables.js` (it also adds the four old ticks: returns.view, returns.create, returns.edit and menu.returns):
- **`returnPackages`**, one row per box. It holds:
  - return number, tracking number (as scanned, plus a cleaned-up copy for matching), carrier;
  - channel and store, order number, buyer, customer reason, and the reason when there is no tracking number;
  - status (waiting to open / open / done); matching a TikTok/Whatnot package comes in the second release;
  - received by and at, notes.
- **`returnItems`**, one row per product line. It holds:
  - SKU, or a description for unknown or wrong items, and the quantity;
  - condition, outcome, and the SKU and quantity put back into stock;
  - the average cost at the time (for the written-off value);
  - who decided and when, and notes.
- **`returnEvents`**: an add-only history of every action. Nothing is updated or deleted.

**Stock:** the same pattern as the manual inbound.
- One transaction locks the product row, raises the quantity and writes a `Logs` line (type `return`, on the SKU), so it shows in the Audit Log for that SKU ("RETURNED TO STOCK", "RETURN UNDONE", "RETURN REMOVED").
- The average cost does not change: a return is not a purchase.

**Backend:**
- The rules live in `backend/modules/returns` (service, constants, tracking-number matching); the routes are `backend/routes/Returns.js`, mounted at `/returns` like the other older screens.
- Every change carries a request id, so a double click or a retry happens once.
- Each route gets a rule in the new access system; the tests already fail if any route lacks one.
- It uses the schema guard, like Purchasing and Operating Expenses.

**Frontend:**
- Pages (`frontend/inventory-helper/src/returns`): one Returns page with the tabs Receive (scan station), Waiting to open, Hold shelf and Search; and a page for each return with its history. Reports come in the second release.
- Plain MUI with the product photo card, so it works on a warehouse tablet.

**Tests:**
- Backend: stock goes up only on "back into stock"; two returns of the same SKU at once both count; undo; duplicate tracking warning; permissions.
- Browser: receive a package, open it, put one item back and hold one, decide it, see the stock change and the History line.

## 12. Releases

1. **First release: receive and decide.**
   - Receive by scan, waiting to open, items and conditions, back into stock (same or lower-condition SKU), hold shelf, decisions, undo.
   - Search by tracking, return number, order number or SKU; History lines; permissions.
2. **Second release: reports and links.**
   - Reports and CSV, the product-page Returns panel, auto-fill from TikTok/Whatnot shipments, eBay/Walmart order look-up, and photos if you want them.
3. **Later:** the Customer Service link and RET labels.

**Every release, as usual:**
- built on its own branch from production, with backend and browser tests;
- a deploy guide with read-only checks before and after;
- you do every commit, push, deploy and SQL run.

It starts recording from go-live, with no back-fill of past returns. Boxes already waiting in the warehouse on go-live day are scanned in like new ones.

## 13. Decisions needed (I'll ask these one at a time)

| # | Question | My recommendation |
| --- | --- | --- |
| RT-1 | Who may put an item back into stock? | **Decided Dec 14:** the person opening the box, but only for sealed/new items; everything else waits on the hold shelf for a lead |
| RT-2 | Are the six conditions in section 4 right? | **Decided Dec 14:** yes, the six as listed |
| RT-3 | What can happen to an item that isn't put back? | **Decided Dec 14:** back into stock (same SKU), back into stock (lower-condition SKU), throw away, send to market. Return to vendor and live-show giveaway dropped. Send to market = sold as-is elsewhere; only recorded as leaving (date, who, return number) |
| RT-4 | Is the channel required, and the order number optional? | **Decided Dec 14:** channel required (or "Unknown"), order number optional |
| RT-5 | Photos in the first release? | **Decided Dec 14:** second release. Until then staff keep phone photos named with the return number |
| RT-6 | Record refund amounts? | **Decided Dec 14:** not now; the module tracks items |
| RT-7 | Allow returns with no tracking number? | **Decided Dec 14:** yes, with a reason (dropped off in person / label missing or damaged / other with a note); a report lists them |
| RT-8 | Who sees reports and dollar values? | **Decided Dec 14:** reports for whoever has "See returns"; the value thrown away only for people with "See vendor prices" |
| RT-9 | Allow "scan now, open later"? | **Decided Dec 14:** yes; a "Waiting to open" list, oldest first, and a count on the Home tile |
| RT-10 | Start from go-live with no back-fill? | **Decided Dec 14:** yes; boxes already in the warehouse on go-live day are scanned in like new returns |
