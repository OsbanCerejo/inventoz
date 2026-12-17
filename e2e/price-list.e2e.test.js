"use strict";

// End-to-end: the Price List screen after step 1 (Dec 9, 2026), in headless Chrome against the real backend.
// A near-miss vendor name offers the listed vendor; a vendor's first list asks for the columns once (every tab is
// read); search compares a product's vendors cheapest first; a vendor's new list goes straight in, updates only its own cart
// lines ("was $", "Not on latest list") and never locks the cart.
// Step 2: each offer shows our product (stock, sales, last price paid); an unmatched item is linked to our
// product by hand; the Reorder tab lists what to buy with the cheapest offer, minus what the cart holds.
// Layout (Dec 17): three tabs (Find and compare first, Reorder's count worked out quietly; Vendor lists first while there
// are no lists) with the team cart always on the right (its own tab under 1200 px); tabs, search bar and cart stay in view
// while scrolling. Search lists products A to Z, 30 cards at a time, to the very end; one search card per product, ticked Reorder rows added in one go, and
// lists over 30 days old marked. Dec 10: every UPC opens Google Images, a card that isn't matched has one link button
// under its tag (for every vendor's item on it), our photo opens on click, and old prices are tagged on the card.
// Vendor price history (Dec 10): a vendor line whose new list changed the price says "↓ $0.60 since <date>", and a
// card's "Price history" shows each vendor's prices over time (graph and table) with what we paid. The graph opens on
// the shortest time range with something in it ("3 months"; an older purchase is under "All"), a name in its legend
// hides or shows that line, and the hover card lists vendors cheapest first. Each vendor has the same colour on every
// card, by the order vendors first sent a list (Northwind first, so blue; Alder second, so orange).
// Every vendor, product and item here is invented.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const xlsx = require(path.join(__dirname, "..", "backend", "node_modules", "xlsx"));
const { start, login } = require("./support/stack");
const { launch } = require("./support/browser");

let stack;
let page;
let tmpDir;
const ADMIN = { email: "e2e-admin@example.test", password: "e2e-Admin-password-1" };

const workbookFile = (name, tabs) => {
  const wb = xlsx.utils.book_new();
  Object.entries(tabs).forEach(([tab, rows]) => xlsx.utils.book_append_sheet(wb, xlsx.utils.aoa_to_sheet(rows), tab));
  const file = path.join(tmpDir, name);
  xlsx.writeFile(wb, file);
  return file;
};

const HEADINGS = ["UPC", "Description", "Brand", "MSRP", "Cost", "Avail"];

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pricelist-e2e-"));
  stack = await start({
    seed: async (db) => {
      await db.User.create({ name: "E2E Admin", username: "e2e_admin", email: ADMIN.email, password: ADMIN.password, role: "admin", isActive: true });
      await db.InvoiceTrackerVendor.create({ name: "Northwind Fragrance Supply", normalizedName: "northwind fragrance supply" });
    },
  });
  page = await launch({ width: 1440, height: 1000 });
  await login(page, stack.appUrl, ADMIN);
});

after(async () => {
  if (stack) {
    const kept = await stack.db.PriceListUpload.findAll({ attributes: ["filePath"], raw: true }).catch(() => []);
    kept.forEach(({ filePath }) => {
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    });
  }
  if (page) await page.close();
  if (stack) await stack.stop();
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

/** Puts the file in the page's file input as a person choosing it would (the input's change event). */
const chooseFile = async (file) => {
  const data = fs.readFileSync(file).toString("base64");
  const ok = await page.evaluate(`(() => {
    const input = document.querySelector('input[type=file]');
    if (!input) return false;
    const bytes = Uint8Array.from(atob(${JSON.stringify(data)}), (c) => c.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], ${JSON.stringify(path.basename(file))}));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true; })()`);
  if (!ok) throw new Error("No file input on the page");
  // The button shows the file name in capitals (button style), so compare the text as written.
  await page.waitFor(`document.body.textContent.includes(${JSON.stringify(path.basename(file))})`, { label: `file ${path.basename(file)} chosen` });
};

/** The rows a person can see: the open tab's and an open dialog's (hidden tabs stay on the page). */
const VISIBLE_ROWS = "[...document.querySelectorAll('[role=tabpanel]:not([hidden]) tr, [role=dialog] tr')]";

/** Clicks the button labelled `button` in the visible table row that contains all of `texts`. */
const clickInRow = async (texts, button) => {
  const ok = await page.evaluate(`(() => {
    const texts = ${JSON.stringify(texts)};
    const row = ${VISIBLE_ROWS}.find((tr) => texts.every((t) => tr.innerText.includes(t)));
    const b = row && [...row.querySelectorAll('button')].find((el) => el.textContent.trim() === ${JSON.stringify(button)});
    if (!b || b.disabled) return false;
    b.click();
    return true; })()`);
  if (!ok) throw new Error(`No enabled "${button}" in the row with ${texts.join(", ")}`);
};

/** Clicks `button` on the vendor's line in the search card for `item` (the item's name is the card's heading). */
const clickOffer = async (vendor, item, button = "Add") => {
  const ok = await page.evaluate(`(() => {
    const panel = document.querySelector('[role=tabpanel]:not([hidden])');
    const cards = [...panel.querySelectorAll('[data-price-card]')].filter((c) => c.innerText.includes(${JSON.stringify(item)}));
    const row = cards.flatMap((c) => [...c.querySelectorAll('tr')]).find((tr) => tr.innerText.includes(${JSON.stringify(vendor)}));
    const b = row && [...row.querySelectorAll('button')].find((el) => el.textContent.trim() === ${JSON.stringify(button)});
    if (!b || b.disabled) return false;
    b.click();
    return true; })()`);
  if (!ok) throw new Error(`No enabled "${button}" for ${vendor} in the card for ${item}`);
};

/** Waits until the search card for our SKU shows these stock boxes, e.g. ["On hand: 4", "Lasts about: 1 week"]. */
const waitForStockBoxes = async (sku, boxes) =>
  page.waitFor(
    `(() => {
      const panel = document.querySelector('[role=tabpanel]:not([hidden])');
      const card = [...panel.querySelectorAll('[data-price-card]')].find((c) => c.innerText.includes(${JSON.stringify("SKU " + sku)}));
      if (!card) return false;
      const shown = [...card.querySelectorAll('[aria-label]')].map((el) => el.getAttribute('aria-label'));
      return ${JSON.stringify(boxes)}.every((box) => shown.includes(box));
    })()`,
    { label: `stock boxes for ${sku}: ${boxes.join(", ")}` }
  );

/** Opens a tab by its name (its label may end with a count). */
const openTab = async (name) => {
  const ok = await page.evaluate(`(() => {
    const tab = [...document.querySelectorAll('[role=tab]')].find((t) => t.textContent.trim().startsWith(${JSON.stringify(name)}));
    if (!tab) return false;
    tab.click();
    return true; })()`);
  if (!ok) throw new Error(`No tab "${name}"`);
  await page.waitFor(`[...document.querySelectorAll('[role=tab][aria-selected=true]')].some((t) => t.textContent.trim().startsWith(${JSON.stringify(name)}))`, {
    label: `tab ${name} open`,
  });
};

/** Waits until the cart on the right says this: e.g. "3 lines · 3 units · 2 vendors", "$59.50". */
const waitForCart = (count, total) =>
  page.waitFor(
    `document.querySelector('aside[aria-label=Cart] [data-cart-count]').textContent === ${JSON.stringify(count)} && document.querySelector('aside[aria-label=Cart] [data-cart-total]').textContent === ${JSON.stringify(total)}`,
    { label: `cart: ${count}, ${total}` }
  );

/** The names at the top of the search cards drawn so far. */
const cardNames = () => page.evaluate("[...document.querySelectorAll('[role=tabpanel]:not([hidden]) [data-price-card]')].map((c) => c.innerText.split('\\n')[0])");

/** Waits for a button with this text (buttons show in capitals, so its own text is compared, not the screen's). */
const waitForButton = (text) =>
  page.waitFor(`[...document.querySelectorAll('button')].some((b) => b.textContent.replace(/\\s+/g, ' ').trim() === ${JSON.stringify(text)})`, {
    label: `button "${text}"`,
  });

const selectedTab = () => page.evaluate("document.querySelector('[role=tab][aria-selected=true]').textContent.trim()");

const dialogSelects = () => page.evaluate("[...document.querySelectorAll('[role=dialog] [role=combobox]')].map((e) => e.textContent.trim())");

test("a near-miss vendor name offers the listed vendor, and its first list asks for the columns once", async () => {
  await page.goto(`${stack.appUrl}/price-list`);
  await page.waitForText("Upload Price List");
  await page.waitForText("No active vendor price lists uploaded yet.");
  await page.waitForText("The cart is empty.");
  assert.equal(await selectedTab(), "Vendor lists", "no list yet: the page opens where lists are uploaded");
  await page.fill("Vendor", "Northwind Fragance Supply");
  await page.waitForText("isn't listed. Did you mean:");
  await page.clickText("Northwind Fragrance Supply", { exact: true });
  await page.waitForText("You'll check the columns once");

  const file = workbookFile("northwind-dec.xlsx", {
    Fragrance: [
      ["Northwind price list"],
      HEADINGS,
      ["012345678905", "Rose Oud 100ml", "Test House", 95, 18.5, 40],
      ["012345678912", "Amber Night 50ml", "Test House", 70, 22, 12],
    ],
    Skincare: [HEADINGS, ["012345678929", "Cedar Balm", "Test Skin", 30, 9.25, 100]],
    Notes: [["Terms: net 30"]],
  });
  await chooseFile(file);
  await page.clickText("Upload Latest Price List");
  await page.waitForText("Check the columns for Northwind Fragrance Supply");
  await page.waitForText("First list from this vendor");
  await page.waitForText("Tabs in this file: Fragrance, Skincare."); // "Notes" has nothing under a heading row
  assert.deepEqual(await dialogSelects(), ["Cost", "Description", "UPC", "Avail", "Brand"], "Cost suggested, not MSRP");
  await page.clickText("Save columns and upload");
  await page.waitForText("Uploaded 3 items for Northwind Fragrance Supply from 2 tabs.");
  await page.waitFor(`${VISIBLE_ROWS}.some((tr) => tr.innerText.includes('northwind-dec.xlsx') && tr.innerText.includes('Saved') && tr.innerText.includes('today'))`, {
    label: "the list row with saved columns",
  });
});

test("search compares a product's vendors cheapest first and marks the best price", async () => {
  await page.fill("Vendor", "Alder Supply");
  await page.waitForText("New vendor: its first list asks you to check the columns once.");
  await chooseFile(workbookFile("alder.xlsx", { List: [HEADINGS, ["012345678905", "Rose Oud 100ml", "Test House", 95, 19, 8]] }));
  await page.clickText("Upload Latest Price List");
  await page.waitForText("Check the columns for Alder Supply");
  await page.clickText("Save columns and upload");
  await page.waitForText("Uploaded 1 item for Alder Supply.");

  await openTab("Find and compare");
  await page.waitForText("Type a name, UPC or brand");
  await page.fill("Search by name, UPC, brand or vendor", "rose");
  await page.waitForText("2 matches in 1 product, A to Z.");
  // One card: the item once at the top, then each vendor's line, cheapest first.
  const cards = await page.evaluate(
    "[...document.querySelector('[role=tabpanel]:not([hidden])').querySelectorAll('[data-price-card]')].map((c) => ({ text: c.innerText, rows: [...c.querySelectorAll('tr')].map((tr) => tr.innerText.replace(/\\s+/g, ' ').trim()) }))"
  );
  assert.equal(cards.length, 1, JSON.stringify(cards));
  assert.ok(cards[0].text.includes("Rose Oud 100ml") && cards[0].text.includes("Not matched to our products"), cards[0].text);
  assert.ok(!/\d vendors?\b/.test(cards[0].text), "no vendor count on the card");
  const offerRows = cards[0].rows;
  assert.ok(offerRows[0].startsWith("Northwind Fragrance Supply") && offerRows[0].includes("Best price"), offerRows[0]);
  assert.ok(offerRows[1].startsWith("Alder Supply") && !offerRows[1].includes("Best price"), offerRows[1]);
  // The heading uses the first vendor's item name, and that vendor's line still shows its own name too. The UPC is only
  // in the heading: both vendors have the same one.
  assert.ok(offerRows.every((row) => row.includes("“Rose Oud 100ml”") && !row.includes("UPC")), JSON.stringify(offerRows));
  // The UPC on the card opens Google Images for the full 12-digit code, in a new tab.
  const upcLinks = await page.evaluate(
    "[...document.querySelector('[role=tabpanel]:not([hidden]) [data-price-card]').querySelectorAll('a[data-upc-link]')].map((a) => [a.href, a.target, a.rel])"
  );
  assert.equal(upcLinks.length, 1, "once, in the heading");
  upcLinks.forEach((link) =>
    assert.deepEqual(link, ["https://www.google.com/search?tbm=isch&q=012345678905", "_blank", "noopener noreferrer"])
  );
  // Linking is one button under the "Not matched" tag, for both vendors' items; no link button on the lines.
  assert.ok(offerRows.every((row) => !row.includes("Link to our product")), JSON.stringify(offerRows));
  await page.screenshot(path.join(__dirname, ".build", "price-list-search.png"));
  await page.evaluate("document.querySelector('[aria-label=\"Link Rose Oud 100ml to our product\"]').click()");
  await page.waitForText("2 vendors' items: Northwind Fragrance Supply, Alder Supply");
  await page.waitForText("It's remembered for each of these vendors' items (Northwind Fragrance Supply, Alder Supply)");
  await page.clickText("Cancel");
  await page.waitFor("!document.querySelector('[role=dialog]')", { label: "link dialog closed" });
});

test("a vendor's new list goes straight in, updates only its cart lines, and the cart stays open", async () => {
  await clickOffer("Northwind Fragrance Supply", "Rose Oud 100ml");
  await page.waitForText("Item added to cart.");
  await waitForCart("1 line · 1 unit · 1 vendor", "$18.50");
  await page.fill("Search by name, UPC, brand or vendor", "amber");
  await page.waitForText("1 match in 1 product, A to Z.");
  await clickOffer("Northwind Fragrance Supply", "Amber Night 50ml");
  await waitForCart("2 lines · 2 units · 1 vendor", "$40.50");
  await page.fill("Search by name, UPC, brand or vendor", "rose");
  await page.waitForText("2 matches in 1 product, A to Z.");
  await clickOffer("Alder Supply", "Rose Oud 100ml");
  await waitForCart("3 lines · 3 units · 2 vendors", "$59.50");
  await page.waitForText("2 lines · 2 units · $40.50"); // Northwind
  await page.waitForText("1 line · 1 unit · $19.00"); // Alder
  await waitForButton("Download 2 order files");

  // Northwind's new list: Rose Oud cheaper, Amber Night gone. Saved columns: no question.
  await openTab("Vendor lists");
  await waitForCart("3 lines · 3 units · 2 vendors", "$59.50"); // the cart is there on every tab
  await page.fill("Vendor", "Northwind Fragrance Supply");
  await page.waitForText("Columns are saved");
  await chooseFile(workbookFile("northwind-dec-2.xlsx", { Fragrance: [HEADINGS, ["012345678905", "Rose Oud 100ml", "Test House", 95, 17.9, 40]] }));
  await page.clickText("Upload Latest Price List");
  await page.waitForText("1 cart line changed price. 1 cart line is not on the new list.");
  assert.equal(await page.evaluate("!!document.querySelector('[role=dialog]')"), false, "no column check");

  await page.waitForText("was $18.50");
  await page.waitForText("Not on latest list");
  await page.waitForText("1 line changed price since added; 1 line is not on the vendor's latest list.");
  const alderLine = await page.evaluate(
    "[...document.querySelectorAll('[data-cart-vendor=\"Alder Supply\"] [data-cart-line]')].map((line) => line.innerText)"
  );
  assert.equal(alderLine.length, 1);
  assert.ok(alderLine[0].includes("Rose Oud") && alderLine[0].includes("$19.00") && !alderLine[0].includes("was"), "Alder's line is untouched");

  // Still open: add again right after the upload.
  await openTab("Find and compare");
  await page.waitForText("2 matches in 1 product, A to Z.");
  await clickOffer("Alder Supply", "Rose Oud 100ml");
  await page.waitForText("Item added to cart.");

  const serverErrors = page.responses.filter((r) => r.url.startsWith(stack.apiUrl) && r.status >= 500);
  assert.deepEqual(serverErrors, []);
  assert.deepEqual(page.errors.filter((e) => !/Download the React DevTools/.test(e)), []);
  await page.screenshot(path.join(__dirname, ".build", "price-list.png"));
});

test("offers show our stock, an item is linked by hand, and Reorder suggests what to buy", async () => {
  const db = stack.db;
  const product = (sku, fields) =>
    db.Products.create({ sku, brand: "Test House", sizeOz: "3.4", sizeMl: "100", category: "Fragrance", isActive: true, ...fields });
  // Our Rose Oud is stored without the UPC's leading zero; it still matches.
  await product("RO-100", { itemName: "Rose Oud", upc: "12345678905", quantity: 4, averagePrice: 19.1 });
  await product("CB-1", { itemName: "Cedar Balm 2oz", upc: "777777777777", quantity: 0 });
  await product("LONELY-1", { itemName: "Vetiver Soap", upc: "888888888888", quantity: 1 });
  const now = new Date();
  const monthsAgo = (n) => {
    const d = new Date(now.getFullYear(), now.getMonth() - n, 1);
    return { year: d.getFullYear(), month: d.getMonth() + 1 };
  };
  // Monthly sales: Rose Oud 13, Cedar Balm 5, Vetiver Soap 3.
  for (const [sku, qty] of [["RO-100", 13], ["CB-1", 5], ["LONELY-1", 3]]) {
    await db.SkuSalesSummary.bulkCreate([1, 2, 3].map((n) => ({ sku, platform: "tiktok", ...monthsAgo(n), qty, updatedAt: now })));
  }
  // An older purchase (200 days ago), then the latest one.
  await db.sequelize.query(
    "INSERT INTO ProductVendorPrices (sku, vendorInvoiceNumber, vendorName, price, quantity, isActive, createdAt, updatedAt) VALUES ('RO-100', 'E2E-INV-0', 'Alder Supply', 18.4, 1, 1, NOW() - INTERVAL 200 DAY, NOW() - INTERVAL 200 DAY)"
  );
  await db.sequelize.query(
    "INSERT INTO ProductVendorPrices (sku, vendorInvoiceNumber, vendorName, price, quantity, isActive, createdAt, updatedAt) VALUES ('RO-100', 'E2E-INV-1', 'Alder Supply', 19.7, 1, 1, NOW(), NOW())"
  );

  // Alder's new list adds an item without a UPC (from the list's own "Upload new list").
  await openTab("Vendor lists");
  await clickInRow(["Alder Supply", "alder.xlsx"], "New list");
  await page.waitForText("Columns are saved");
  assert.equal(await page.evaluate("document.querySelector('[role=tabpanel]:not([hidden]) input[aria-autocomplete]').value"), "Alder Supply");
  await chooseFile(
    workbookFile("alder-2.xlsx", {
      List: [HEADINGS, ["012345678905", "Rose Oud 100ml", "Test House", 95, 19, 8], ["", "Cedar Balm Jar", "Test House", 20, 8.75, 3]],
    })
  );
  await page.clickText("Upload Latest Price List");
  await page.waitForText("Uploaded 2 items for Alder Supply.");

  // Search: our product beside each vendor's offer, and the price against what we last paid (admin sees cost).
  await openTab("Find and compare");
  await page.fill("Search by name, UPC, brand or vendor", "rose");
  await page.waitForText("2 matches in 1 product, A to Z.");
  await page.waitForText("Test House Rose Oud 100 ml");
  // Big numbers on the card: 4 on hand; 13 a month is ~3 a week, so it lasts about 1 week.
  await waitForStockBoxes("RO-100", ["On hand: 4", "Sells per month: ~13", "Lasts about: 1 week"]);
  // Every vendor line shows that vendor's own item name; the UPC is the heading's (ours, saved without its leading zero).
  const roseRows = await page.evaluate(
    "[...document.querySelector('[role=tabpanel]:not([hidden])').querySelectorAll('[data-price-card] tr')].map((tr) => tr.innerText.replace(/\\s+/g, ' ').trim())"
  );
  assert.ok(roseRows.length === 2 && roseRows.every((r) => r.includes("“Rose Oud 100ml”") && !r.includes("UPC")), JSON.stringify(roseRows));
  await page.waitForText("Last paid $19.70 · $1.80 less"); // Northwind $17.90
  await page.waitForText("Last paid $19.70 · $0.70 less"); // Alder $19.00
  // Northwind's second list took Rose Oud from $18.50 to $17.90; Alder's price never changed.
  const changeTags = await page.evaluate(
    "[...document.querySelector('[role=tabpanel]:not([hidden])').querySelectorAll('[data-price-card] tr')].map((tr) => [tr.innerText.split('\\n')[0], (tr.querySelector('[data-price-change]') || {}).textContent || null])"
  );
  assert.equal(changeTags.length, 2, JSON.stringify(changeTags));
  assert.match(changeTags.find(([vendor]) => vendor.startsWith("Northwind"))[1], /^↓ \$0\.60 since [A-Z][a-z]{2} \d{1,2}$/);
  assert.equal(changeTags.find(([vendor]) => vendor.startsWith("Alder"))[1], null);
  await page.screenshot(path.join(__dirname, ".build", "price-list-ours.png"));

  // The card's price history: each vendor's prices over time, and what we paid (admin may see cost).
  await page.evaluate("document.querySelector('[aria-label=\"Price history of Test House Rose Oud 100 ml\"]').click()");
  await page.waitForText("Each vendor's price from the lists they sent since");
  const vendorLines = "[...document.querySelectorAll('[data-price-history-chart] .recharts-line-curve')].filter((p) => p.getAttribute('stroke') !== 'transparent').length";
  const paidDots = "document.querySelectorAll('[data-price-history-chart] [data-paid-dot]').length";
  await page.waitFor(`${vendorLines} === 2`, { label: "a line per vendor" });
  const historyRows = await page.evaluate(
    "[...document.querySelectorAll('[role=dialog] [data-history-vendor]')].map((tr) => [tr.getAttribute('data-history-vendor'), [...tr.querySelectorAll('[data-history-segment]')].map((s) => s.textContent.replace(/[A-Z][a-z]{2} \\d{1,2}(, \\d{4})?/g, 'DATE'))])"
  );
  assert.deepEqual(historyRows, [
    ["Alder Supply", ["$19.00 · since DATE (current list)"]],
    ["Northwind Fragrance Supply", ["$17.90 · since DATE (current list)", "$18.50 · on DATE"]],
    ["What we paid", ["$19.70 · DATE · Alder Supply · invoice E2E-INV-1", "$18.40 · DATE · Alder Supply · invoice E2E-INV-0"]],
  ]);
  await page.waitForText("Black diamonds are what we paid on invoices.");
  // Time ranges: "1 year" would show the same as "All", so it isn't offered; "3 months" is chosen and shows only
  // today's purchase.
  const rangeButtons = () =>
    page.evaluate("[...document.querySelectorAll('[role=dialog] [aria-label=\"Time range\"] button')].map((b) => [b.textContent, b.getAttribute('aria-pressed')])");
  assert.deepEqual(await rangeButtons(), [
    ["3 months", "true"],
    ["All", "false"],
  ]);
  assert.equal(await page.evaluate(paidDots), 1);
  // The legend: every line shown; a click hides Northwind's line, another brings it back.
  const legend = () =>
    page.evaluate("[...document.querySelectorAll('[role=dialog] [data-history-legend]')].map((b) => [b.getAttribute('data-history-legend'), b.getAttribute('aria-pressed')])");
  assert.deepEqual(await legend(), [
    ["Alder Supply", "true"],
    ["Northwind Fragrance Supply", "true"],
    ["What we paid", "true"],
  ]);
  assert.deepEqual(
    await page.evaluate("[...document.querySelectorAll('[role=dialog] [data-history-legend] line')].map((l) => [l.getAttribute('stroke'), l.getAttribute('stroke-dasharray')])"),
    [
      ["#f47230", "8 5"],
      ["#257de0", null],
    ],
    "Alder orange with dashes, Northwind blue and solid"
  );
  // Hovering at today: each vendor's price now, cheapest first and marked.
  const plot = await page.evaluate(
    "(() => { const r = document.querySelector('[data-price-history-chart] .recharts-cartesian-grid').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()"
  );
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: Math.round(plot.x), y: Math.round(plot.y) });
  await page.waitFor("!!document.querySelector('[data-history-tip]')", { label: "hover card" });
  const tip = await page.evaluate("[...document.querySelectorAll('[data-history-tip-line]')].map((l) => l.textContent)");
  assert.deepEqual(tip.slice(0, 2), ["Northwind Fragrance Supply: $17.90 · cheapest", "Alder Supply: $19.00"], JSON.stringify(tip));
  await page.screenshot(path.join(__dirname, ".build", "price-list-history.png"));
  await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 });
  await page.evaluate("document.querySelector('[data-history-legend=\"Northwind Fragrance Supply\"]').click()");
  await page.waitFor(`${vendorLines} === 1`, { label: "Northwind's line hidden" });
  assert.equal((await legend())[1][1], "false");
  await page.evaluate("document.querySelector('[data-history-legend=\"Northwind Fragrance Supply\"]').click()");
  await page.waitFor(`${vendorLines} === 2`, { label: "Northwind's line back" });
  // "All" shows the older purchase too.
  await page.evaluate("[...document.querySelectorAll('[role=dialog] [aria-label=\"Time range\"] button')].find((b) => b.textContent === 'All').click()");
  await page.waitFor(`${paidDots} === 2`, { label: "both purchases under All" });
  assert.deepEqual(await rangeButtons(), [
    ["3 months", "false"],
    ["All", "true"],
  ]);
  await page.screenshot(path.join(__dirname, ".build", "price-list-history-all.png"));
  await page.clickText("Close");
  await page.waitFor("!document.querySelector('[role=dialog]')", { label: "history closed" });

  // Link the unmatched item by hand.
  await page.fill("Search by name, UPC, brand or vendor", "cedar balm jar");
  await page.waitForText("Not matched to our products");
  const cedarCard = () => page.evaluate("document.querySelector('[role=tabpanel]:not([hidden]) [data-price-card]').innerText");
  assert.equal((await cedarCard()).match(/no upc/gi).length, 1, "said once, in the heading");
  await page.evaluate("document.querySelector('[aria-label=\"Link Cedar Balm Jar to our product\"]').click()");
  await page.waitForText("Alder Supply's item");
  await page.fill("Search our products by SKU, UPC, brand or name", "cedar balm");
  await page.waitFor("[...document.querySelectorAll('[role=dialog] tr')].some((tr) => tr.innerText.includes('CB-1'))", { label: "CB-1 in the picker" });
  await clickInRow(["CB-1 · Test House Cedar Balm 2oz"], "Link");
  await page.waitForText(`Linked Alder Supply's "Cedar Balm Jar" to CB-1.`);
  await page.waitForText("Linked by hand");
  await waitForStockBoxes("CB-1", ["On hand: 0", "Sells per month: ~5", "Lasts about: Sold out"]);
  // Our product has a UPC and the vendor's item has none: the line still says so.
  assert.match(await cedarCard(), /UPC 777777777777[\s\S]*“Cedar Balm Jar” · no UPC/);

  // Reorder: most urgent first; the cart's 3 Rose Oud already count.
  await openTab("Reorder");
  await page.waitForText("Most urgent first.");
  const reorderRows = async () =>
    page.evaluate(
      `${VISIBLE_ROWS}.filter((tr) => tr.querySelector('input[aria-label^="How many"]')).map((tr) => ({ text: tr.innerText.replace(/\\s+/g, ' ').trim(), qty: tr.querySelector('input[aria-label^="How many"]').value, ticked: tr.querySelector('input[type=checkbox]').checked }))`
    );
  await page.waitFor("document.body.innerText.includes('Runs out in ~1.2 weeks')", { label: "Rose Oud runs out" });
  let rows = await reorderRows();
  assert.deepEqual(rows.map((r) => r.text.split(" · ")[0]), ["CB-1", "RO-100", "LONELY-1"], JSON.stringify(rows));
  // Sold out first, then by how soon each runs out (Rose Oud ~1.2 weeks, Vetiver Soap ~1.3 weeks).
  const [cedar, rose, lonely] = rows;
  assert.ok(rows.every((r) => !r.text.includes("Below minimum")), JSON.stringify(rows));
  assert.ok(cedar.text.includes("Sold out") && cedar.text.includes("Alder Supply $8.75 · 3 avail."), cedar.text);
  assert.equal(cedar.qty, "5");
  assert.ok(cedar.text.includes("only 3 available"), cedar.text);
  assert.ok(lonely.text.includes("Not on any price list") && lonely.text.includes("Runs out in ~1.3 weeks"), lonely.text);
  assert.ok(rose.text.includes("In cart: 3"), rose.text);
  assert.equal(rose.qty, "6", "9 suggested, 3 already in the cart");
  assert.ok(rose.text.includes("Northwind Fragrance Supply") && rose.text.includes("$17.90 · 40 avail. · cheapest"), rose.text);
  assert.ok(rose.text.includes("2 vendors have it"), rose.text);
  // Rows a vendor has start ticked; one no vendor has can't be ticked.
  assert.deepEqual(rows.map((r) => r.ticked), [true, true, false]);
  assert.equal(await page.evaluate("document.querySelector('input[aria-label=\"Tick LONELY-1\"]').disabled"), true, "nothing to add when no vendor has it");
  await page.waitForText("2 of 2 rows ticked");
  await page.waitForText("$151.15 from 2 vendors"); // 5 x $8.75 at Alder + 6 x $17.90 at Northwind
  await waitForButton("Add 2 selected");

  // Untick Cedar Balm and add the rest: Rose Oud's 6 from Northwind, in one go. The cart covers it now.
  await page.evaluate("document.querySelector('input[aria-label=\"Tick CB-1\"]').click()");
  await page.waitForText("1 of 2 rows ticked");
  await page.clickText("Add 1 selected", { exact: true });
  await page.waitForText("Added 1 line from 1 vendor to the cart.");
  await page.waitFor("document.body.innerText.includes('In cart: 9 · enough')", { label: "Rose Oud in cart: 9" });
  rows = await reorderRows();
  const roseNow = rows.find((r) => r.text.startsWith("RO-100"));
  assert.equal(roseNow.qty, "");
  assert.equal(roseNow.ticked, false, "covered by the cart: unticked");
  await page.waitForText("0 of 2 rows ticked");

  // Tick all, and Add: Rose Oud's Buy box is empty so it is named, not added; Cedar Balm is capped at Alder's 3.
  await page.evaluate("document.querySelector('input[aria-label=\"Tick all rows\"]').click()");
  await page.waitForText("2 of 2 rows ticked");
  await page.clickText("Add 2 selected", { exact: true });
  await page.waitForText("Not added: RO-100. Enter how many to buy.");
  await page.waitForText("Added 1 line from 1 vendor to the cart.");
  await page.waitForText("Capped to what the vendor has: Cedar Balm Jar (Alder Supply has 3).");
  await page.waitFor("document.body.innerText.includes('In cart: 3')", { label: "Cedar Balm in cart: 3" });

  // Cover 8 weeks: 26 needed, 4 on hand and 9 in the cart -> 13 more.
  await page.fill("Cover", "8");
  await page.waitFor("[...document.querySelectorAll('input[aria-label=\"How many RO-100 to buy\"]')].some((i) => i.value === '13')", {
    label: "8 weeks of Rose Oud",
  });

  const serverErrors = page.responses.filter((r) => r.url.startsWith(stack.apiUrl) && r.status >= 500);
  assert.deepEqual(serverErrors, []);
  assert.deepEqual(page.errors.filter((e) => !/Download the React DevTools/.test(e)), []);
  await page.screenshot(path.join(__dirname, ".build", "price-list-reorder.png"));
});

test("on a fresh visit Find and compare opens first, old prices are marked, and our photo opens on click", async () => {
  await stack.db.sequelize.query("UPDATE priceListUploads SET createdAt = NOW() - INTERVAL 41 DAY WHERE vendorName = 'Northwind Fragrance Supply' AND isActive = 1");
  // A tiny picture held in the address itself, so nothing is fetched from the internet.
  await stack.db.sequelize.query(
    "UPDATE Products SET image = :image WHERE sku = 'RO-100'",
    { replacements: { image: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='40' height='40'%3E%3Crect width='40' height='40' fill='%23c2410c'/%3E%3C/svg%3E" } }
  );
  await page.goto(`${stack.appUrl}/price-list`);
  await page.waitForText("Type a name, UPC or brand");
  assert.equal(await selectedTab(), "Find and compare", "Find and compare opens first");
  assert.equal(
    await page.evaluate("[...document.querySelectorAll('[role=tab]')].map((t) => t.textContent.trim().replace(/\\d.*$/, '')).join(' | ')"),
    "Find and compare | Reorder | Vendor lists"
  );
  // Reorder's count shows without opening it (worked out quietly after the page opens).
  await page.waitFor("[...document.querySelectorAll('[role=tab]')].some((t) => /^Reorder\\d+$/.test(t.textContent.trim()))", { label: "Reorder count" });
  // Only the count is fetched for it; the list itself waits until the tab is opened.
  const reorderRequests = () =>
    page.evaluate(
      "performance.getEntriesByType('resource').map((e) => new URL(e.name).pathname).filter((p) => p.startsWith('/api/price-list/reorder'))"
    );
  assert.deepEqual(await reorderRequests(), ["/api/price-list/reorder/count"]);
  // The cursor is already in the search box.
  assert.equal(
    await page.evaluate("(() => { const el = document.activeElement; const label = el && el.id && document.querySelector('label[for=\"' + el.id + '\"]'); return label ? label.textContent.replace(/\\W+$/, '') : null; })()"),
    "Search by name, UPC, brand or vendor"
  );

  // Prices from Northwind's 41-day-old list are tagged on the card; Alder's list is from today.
  await page.fill("Search by name, UPC, brand or vendor", "rose");
  await page.waitForText("list 41 days old");
  const roseRows = await page.evaluate(
    "[...document.querySelector('[role=tabpanel]:not([hidden])').querySelectorAll('[data-price-card] tr')].map((tr) => tr.innerText.replace(/\\s+/g, ' ').trim())"
  );
  assert.ok(roseRows.find((r) => r.startsWith("Northwind")).includes("list 41 days old"), JSON.stringify(roseRows));
  assert.ok(!roseRows.find((r) => r.startsWith("Alder")).includes("days old"), JSON.stringify(roseRows));

  // Our photo: nothing is loaded until the photo button is clicked.
  assert.equal(await page.evaluate("document.querySelectorAll('img').length"), 0, "no pictures in the results");
  await page.evaluate("document.querySelector('[aria-label=\"See our photo of RO-100\"]').click()");
  await page.waitFor("[...document.querySelectorAll('.MuiPopover-paper img')].some((img) => img.complete && img.naturalWidth > 0)", { label: "our photo shown" });
  await page.waitFor("getComputedStyle(document.querySelector('.MuiPopover-paper')).opacity === '1'", { label: "photo faded in" });
  await page.screenshot(path.join(__dirname, ".build", "price-list-photo.png"));
  await page.evaluate("document.querySelector('.MuiPopover-root .MuiBackdrop-root').click()");
  await page.waitFor("!document.querySelector('.MuiPopover-paper')", { label: "photo closed" });

  await openTab("Reorder");
  await page.waitForText("Most urgent first.");
  assert.deepEqual(await reorderRequests(), ["/api/price-list/reorder/count", "/api/price-list/reorder"], "opening Reorder loads the list");
  await page.waitFor("[...document.querySelectorAll('[role=tab]')].some((t) => t.textContent.trim() === 'Vendor lists1 old')", { label: "Vendor lists tab: 1 old" });
  await openTab("Vendor lists");
  await page.waitForText("41 days ago · ask for a fresh list");
  const alderRow = await page.evaluate(`${VISIBLE_ROWS}.find((tr) => tr.innerText.includes('Alder Supply')).innerText`);
  assert.ok(alderRow.includes("today") && !alderRow.includes("fresh list"), alderRow);
  assert.deepEqual(page.errors.filter((e) => !/Download the React DevTools/.test(e)), []);
  await page.screenshot(path.join(__dirname, ".build", "price-list-lists.png"));
});

test("a broad search draws the first 30 products, then more on request or on scrolling, and Add still works", async () => {
  // 70 items on one more vendor's list, put in directly: Bulk Sample 00 is the dearest, Bulk Sample 69 the cheapest.
  const [uploadId] = await stack.db.sequelize.query(
    "INSERT INTO priceListUploads (vendorName, fileName, originalName, filePath, status, productCount, isActive, createdAt, updatedAt) VALUES ('Bulk Test Wholesale', 'bulk.xlsx', 'bulk.xlsx', '', 'completed', 70, 1, NOW(), NOW())"
  );
  const rows = [...Array(70)].map((_, i) => {
    const n = String(i).padStart(2, "0");
    const upc = `9900000000${n}`;
    return [uploadId, "Bulk Test Wholesale", upc, "Bulk House", `Bulk Sample ${n}`, (50 - i / 2).toFixed(2), 50, `bulk test wholesale::upc::${upc}`, `${upc} bulk house bulk sample ${n} bulk test wholesale`];
  });
  await stack.db.sequelize.query(
    `INSERT INTO priceListOffers (priceListUploadId, vendorName, upc, brand, productName, price, availableQty, identityKey, searchText, createdAt, updatedAt) VALUES ${rows.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())").join(", ")}`,
    { replacements: rows.flat() }
  );

  const CARDS = "document.querySelectorAll('[role=tabpanel]:not([hidden]) [data-price-card]').length";
  await page.goto(`${stack.appUrl}/price-list`);
  await page.waitForText("Type a name, UPC or brand");
  await page.fill("Search by name, UPC, brand or vendor", "bulk sample");
  await page.waitForText("Showing 30 of 70 products.");
  await page.waitForText("70 matches in 70 products, A to Z.");
  assert.equal(await page.evaluate(CARDS), 30, "the first 30 cards only");
  assert.deepEqual((await cardNames()).slice(0, 3), ["Bulk House · Bulk Sample 00", "Bulk House · Bulk Sample 01", "Bulk House · Bulk Sample 02"], "A to Z, not cheapest first");

  // The button draws 30 more without moving the page (clicked where it is).
  const clicked = await page.evaluate(
    "(() => { const b = [...document.querySelectorAll('[data-more-cards] button')].find((el) => el.textContent.trim() === 'Show 30 more'); if (!b) return false; b.click(); return true; })()"
  );
  assert.ok(clicked, "a Show 30 more button");
  await page.waitForText("Showing 60 of 70 products.");
  assert.equal(await page.evaluate(CARDS), 60);
  assert.ok(await page.evaluate("[...document.querySelectorAll('[data-more-cards] button')].some((el) => el.textContent.trim() === 'Show 10 more')"));

  // Scrolling to the bottom draws the rest; then there is nothing more to show.
  await page.evaluate("window.scrollTo(0, document.documentElement.scrollHeight); 1");
  await page.waitFor(`${CARDS} === 70`, { label: "all 70 cards after scrolling" });
  await page.waitFor("!document.querySelector('[data-more-cards]')", { label: "no more line" });

  // A quantity typed in one row goes into the cart with Add, and the box empties.
  const cartLines = async () => Number((await page.evaluate("document.querySelector('[data-cart-count]').textContent")).match(/^(\d+) line/)[1]);
  const before = await cartLines();
  await page.fill("Quantity of Bulk Sample 05 from Bulk Test Wholesale", "3");
  await clickOffer("Bulk Test Wholesale", "Bulk Sample 05");
  await page.waitFor(`document.querySelector('[data-cart-count]').textContent.startsWith('${before + 1} line')`, { label: "one more cart line" });
  await page.waitFor("document.querySelector('[aria-label=\"Quantity of Bulk Sample 05 from Bulk Test Wholesale\"]').value === ''", { label: "quantity box emptied" });
  const line = await stack.db.sequelize.query("SELECT quantity FROM priceListCartItems WHERE productName = 'Bulk Sample 05'", { type: stack.db.Sequelize.QueryTypes.SELECT });
  assert.deepEqual(line.map((l) => Number(l.quantity)), [3]);

  // A new search starts again at 30 cards.
  await page.fill("Search by name, UPC, brand or vendor", "bulk sample 6");
  // Items 06, 16, 26, 36, 46, 56 and 60 to 69.
  await page.waitFor(`${CARDS} === 16`, { label: "16 cards for bulk sample 6" });
  assert.equal(await page.evaluate("!!document.querySelector('[data-more-cards]')"), false);
  await page.fill("Search by name, UPC, brand or vendor", "bulk");
  await page.waitForText("Showing 30 of 70 products.");
  assert.equal(await page.evaluate(CARDS), 30);
  assert.deepEqual(page.errors.filter((e) => !/Download the React DevTools/.test(e)), []);
  await page.screenshot(path.join(__dirname, ".build", "price-list-more-cards.png"));
});

/** Where these parts are in the window now (null when not on the page). */
const positions = () =>
  page.evaluate(`(() => {
    const at = (selector) => { const el = document.querySelector(selector); if (!el || !el.getClientRects().length) return null; const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) }; };
    return { tabs: at('[data-price-tabs]'), bar: at('[role=tabpanel]:not([hidden]) [data-search-bar]'), cart: at('aside[aria-label=Cart]'), card: at('[data-price-card]'), scroll: Math.round(window.scrollY), height: window.innerHeight };
  })()`);

/** The colours of the tabs and of the open tab's search bar, and the size of the first card's name. */
const headerLook = () =>
  page.evaluate(`(() => {
    const look = (selector) => getComputedStyle(document.querySelector(selector));
    const bar = look('[role=tabpanel]:not([hidden]) [data-search-bar]');
    return { tabs: look('[data-price-tabs]').backgroundColor, bar: bar.backgroundColor, shadow: bar.boxShadow !== 'none', box: look('[data-search-bar] .MuiOutlinedInput-root').backgroundColor, name: look('[data-card-name]').fontSize };
  })()`);
const WHITE = "rgb(255, 255, 255)";
const SOFT_BLUE = "rgb(217, 230, 245)";

test("a long search goes A to Z to the very end; the tabs, the search bar and the cart stay in view; a new search starts at its top", async () => {
  // 430 more products: "Long Item 1" is the dearest. Every tenth one is also on a second list, so 473 matches.
  const addList = async (vendor, rows) => {
    const [uploadId] = await stack.db.sequelize.query(
      "INSERT INTO priceListUploads (vendorName, fileName, originalName, filePath, status, productCount, isActive, createdAt, updatedAt) VALUES (?, 'long.xlsx', 'long.xlsx', '', 'completed', ?, 1, NOW(), NOW())",
      { replacements: [vendor, rows.length] }
    );
    const values = rows.map(([upc, name, price]) => [uploadId, vendor, upc, "Long House", name, price, 50, `${vendor.toLowerCase()}::upc::${upc}`, `${upc} long house ${name.toLowerCase()} ${vendor.toLowerCase()}`]);
    await stack.db.sequelize.query(
      `INSERT INTO priceListOffers (priceListUploadId, vendorName, upc, brand, productName, price, availableQty, identityKey, searchText, createdAt, updatedAt) VALUES ${values.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), NOW())").join(", ")}`,
      { replacements: values.flat() }
    );
  };
  const items = [...Array(430)].map((_, i) => [String(880000000000 + i), `Long Item ${i + 1}`, (900 - i).toFixed(2)]);
  await addList("Bulk Test Two", [...items].reverse());
  await addList("Bulk Test Three", items.filter((_, i) => i % 10 === 0).map(([upc, name, price]) => [upc, name, (Number(price) - 1).toFixed(2)]));

  await page.goto(`${stack.appUrl}/price-list`);
  await page.waitForText("Type a name, UPC or brand");
  await page.fill("Search by name, UPC, brand or vendor", "long item");
  await page.waitForText("473 matches in 430 products, A to Z.");
  const start = await positions();
  assert.ok(start.cart.left >= start.tabs.right, `the cart is on the right: ${JSON.stringify(start)}`);
  assert.deepEqual(await headerLook(), { tabs: WHITE, bar: WHITE, shadow: false, box: WHITE, name: "20px" }, "at the top: white");
  await page.screenshot(path.join(__dirname, ".build", "price-list-top.png"));

  // Down to the last product, as a person scrolls.
  for (let i = 0; i < 80; i += 1) {
    await page.evaluate("window.scrollTo(0, document.documentElement.scrollHeight); 1");
    if (!(await page.evaluate("!!document.querySelector('[data-more-cards]')"))) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  await page.waitFor("!document.querySelector('[data-more-cards]')", { label: "the end of the list" });
  assert.deepEqual(await cardNames(), items.map(([, name]) => `Long House · ${name}`), "every product once, in order, none missing");
  const firstCard = await page.evaluate("document.querySelector('[data-price-card]').innerText");
  assert.ok(/Bulk Test Three[\s\S]*\$899\.00[\s\S]*Best price[\s\S]*Bulk Test Two[\s\S]*\$900\.00/.test(firstCard), firstCard);

  // The last scroll down is still gliding (Bootstrap animates scrolling): let it end first.
  await page.waitFor("window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 2", { label: "the bottom reached" });
  await page.evaluate("window.scrollTo({ top: 5000, behavior: 'instant' }); 1");
  const seen = [];
  for (let i = 0; i < 6; i += 1) {
    seen.push((await positions()).scroll);
    await new Promise((r) => setTimeout(r, 150));
  }
  const down = await positions();
  assert.deepEqual([...new Set([...seen, down.scroll])], [5000], "the page stays where it was scrolled to");
  assert.deepEqual([down.tabs.top, down.cart.top], [0, 0], JSON.stringify(down));
  assert.ok(Math.abs(down.bar.top - down.tabs.bottom) <= 1, `the search bar is right under the tabs: ${JSON.stringify(down)}`);
  // Nothing covers the search box or the cart's button.
  assert.deepEqual(
    await page.evaluate(`(() => {
      const on = (el) => { const r = el.getBoundingClientRect(); return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)); };
      return [on(document.querySelector('[data-search-bar] input')), on(document.querySelector('aside[aria-label=Cart] button')), on(document.querySelector('[role=tab]'))];
    })()`),
    [true, true, true]
  );
  // Over the cards the tabs and the search bar turn soft blue with a shadow; the search boxes stay white.
  assert.deepEqual(await headerLook(), { tabs: SOFT_BLUE, bar: SOFT_BLUE, shadow: true, box: WHITE, name: "20px" });
  await page.screenshot(path.join(__dirname, ".build", "price-list-scrolled.png"));

  // Searching again from far down: the new results from their first product.
  await page.fill("Search by name, UPC, brand or vendor", "bulk sample");
  await page.waitForText("70 matches in 70 products, A to Z.");
  await page.waitFor("window.scrollY < 1000", { label: "back at the top of the results" });
  const fresh = await positions();
  assert.equal((await cardNames()).length, 30);
  assert.ok(fresh.card.top >= fresh.bar.bottom && fresh.card.top < fresh.bar.bottom + 60, `first card just under the search bar: ${JSON.stringify(fresh)}`);
  assert.deepEqual([(await headerLook()).tabs, (await headerLook()).bar], [WHITE, WHITE], "nothing scrolled under them: white again");

  // Another tab from far down opens at its own top; coming back, the search is where it was.
  await page.evaluate("window.scrollTo({ top: 2000, behavior: 'instant' }); 1");
  await openTab("Vendor lists");
  assert.equal((await positions()).tabs.top >= 0, true);
  assert.ok((await positions()).scroll < 1000);
  await openTab("Find and compare");
  assert.equal((await positions()).scroll, 2000);
  assert.deepEqual(page.errors.filter((e) => !/Download the React DevTools/.test(e)), []);
});

test("the cart beside the results: a changed quantity and an Add right after both count, and Clear cart asks first", async () => {
  await page.evaluate("window.scrollTo({ top: 0, behavior: 'instant' }); 1");
  const offers = await stack.db.sequelize.query("SELECT COUNT(*) AS n, SUM(quantity) AS units FROM priceListCartItems", { type: stack.db.Sequelize.QueryTypes.SELECT });
  const lines = Number(offers[0].n);
  const unitsBefore = Number(offers[0].units);
  // The answer to the quantity change is slow to arrive; the Add comes right behind it. Were both sent at once, the older
  // cart (without the Add) would be the last one shown.
  await page.evaluate(`(() => {
    const { open, send } = XMLHttpRequest.prototype;
    XMLHttpRequest.prototype.open = function (method, ...rest) { this.slow = String(method).toUpperCase() === 'PATCH'; return open.call(this, method, ...rest); };
    XMLHttpRequest.prototype.send = function (...args) { if (this.slow) { const answered = this.onloadend; this.onloadend = () => setTimeout(() => answered.call(this), 900); } send.apply(this, args); };
  })()`);
  const box = "[aria-label=\"Cart quantity of Bulk Sample 05\"]";
  assert.equal(await page.evaluate(`document.querySelector('${box}').value`), "3");
  await page.evaluate(`document.querySelector('${box}').focus()`);
  await page.fill("Cart quantity of Bulk Sample 05", "7");
  await page.pressEnter();
  await clickOffer("Bulk Test Wholesale", "Bulk Sample 06");
  await page.waitFor(`document.querySelector('[data-cart-count]').textContent.startsWith('${lines + 1} lines · ${unitsBefore + 5} units')`, { label: "both changes in the cart" });
  await new Promise((r) => setTimeout(r, 1200));
  assert.ok((await page.evaluate("document.querySelector('[data-cart-count]').textContent")).startsWith(`${lines + 1} lines · ${unitsBefore + 5} units`), "and they stay");
  assert.equal(await page.evaluate(`document.querySelector('${box}').value`), "7");
  // "Item added to cart." doesn't cover the cart.
  const messages = await page.evaluate("[...document.querySelectorAll('.Toastify__toast')].map((m) => Math.round(m.getBoundingClientRect().right))");
  assert.ok(messages.length > 0 && messages.every((right) => right < 800), JSON.stringify(messages));

  await page.evaluate("window.asked = []; window.confirm = (text) => { window.asked.push(text); return false; }; 1");
  await page.clickText("Clear cart", { exact: true });
  const asked = await page.evaluate("window.asked");
  assert.match(asked[0], new RegExp(`^Clear the whole team cart \\(${lines + 1} lines, \\$[\\d.]+\\)\\? This can't be undone\\.$`));
  const count = async () => Number((await stack.db.sequelize.query("SELECT COUNT(*) AS n FROM priceListCartItems", { type: stack.db.Sequelize.QueryTypes.SELECT }))[0].n);
  assert.equal(await count(), lines + 1, "Cancel keeps the cart");
  assert.deepEqual(page.errors.filter((e) => !/Download the React DevTools/.test(e)), []);
});

test("every width: nothing sticks out sideways; under 1200 px the cart is a tab", async () => {
  for (const width of [1920, 1536, 1366, 1200]) {
    await page.resize(width, 900);
    await page.waitFor(`window.innerWidth === ${width} && !!document.querySelector('aside[aria-label=Cart]')`, { label: `cart on the right at ${width}` });
    for (const tab of ["Find and compare", "Reorder", "Vendor lists"]) {
      await openTab(tab);
      await new Promise((r) => setTimeout(r, 400));
      assert.ok((await page.horizontalOverflow()) <= 0, `${tab} at ${width}`);
      const cut = await page.evaluate("Math.max(0, ...[...document.querySelectorAll('[role=tabpanel]:not([hidden]) .MuiTableContainer-root')].map((t) => t.scrollWidth - t.clientWidth))");
      if (width >= 1366) assert.equal(cut, 0, `${tab} at ${width}: every column in view`);
      else console.log(`${tab} at ${width}: ${cut}px of the table behind its own scroll bar`);
      await page.screenshot(path.join(__dirname, ".build", `price-list-${width}-${tab.split(" ")[0].toLowerCase()}.png`));
    }
  }
  await page.resize(1000, 900);
  await page.waitFor("!document.querySelector('aside[aria-label=Cart]')", { label: "no cart column at 1000" });
  await openTab("Cart");
  await page.waitFor("!!document.querySelector('[role=tabpanel]:not([hidden]) [data-cart-line]')", { label: "cart lines on the Cart tab" });
  assert.ok((await page.horizontalOverflow()) <= 0);
  await page.screenshot(path.join(__dirname, ".build", "price-list-1000-cart.png"));
  // Wide again while on the Cart tab: its tab goes, the search opens.
  await page.resize(1440, 1000);
  await page.waitFor("!!document.querySelector('aside[aria-label=Cart]')", { label: "cart column back" });
  assert.equal(await selectedTab(), "Find and compare");
  assert.deepEqual(page.errors.filter((e) => !/Download the React DevTools/.test(e)), []);
});
