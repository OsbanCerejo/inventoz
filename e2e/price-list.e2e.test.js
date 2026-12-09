"use strict";

// End-to-end: the Price List screen after step 1 (Dec 9, 2026), in headless Chrome against the real backend.
// A near-miss vendor name offers the listed vendor; a vendor's first list asks for the columns once (every tab is
// read); search compares vendors cheapest first; a vendor's new list goes straight in, updates only its own cart
// lines ("was $", "Not on latest list") and never locks the cart.
// Step 2: each offer shows our product (stock, minimum, sales, last price paid); an unmatched item is linked to our
// product by hand; the Reorder tab lists what to buy with the cheapest offer, minus what the cart holds.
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

/** Clicks the button labelled `button` in the table row that contains all of `texts`. */
const clickInRow = async (texts, button) => {
  const ok = await page.evaluate(`(() => {
    const texts = ${JSON.stringify(texts)};
    const row = [...document.querySelectorAll('tr')].find((tr) => texts.every((t) => tr.innerText.includes(t)));
    const b = row && [...row.querySelectorAll('button')].find((el) => el.textContent.trim() === ${JSON.stringify(button)});
    if (!b || b.disabled) return false;
    b.click();
    return true; })()`);
  if (!ok) throw new Error(`No enabled "${button}" in the row with ${texts.join(", ")}`);
};

const dialogSelects = () => page.evaluate("[...document.querySelectorAll('[role=dialog] [role=combobox]')].map((e) => e.textContent.trim())");

test("a near-miss vendor name offers the listed vendor, and its first list asks for the columns once", async () => {
  await page.goto(`${stack.appUrl}/price-list`);
  await page.waitForText("Upload Price List");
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
  await page.waitFor("[...document.querySelectorAll('tr')].some((tr) => tr.innerText.includes('northwind-dec.xlsx') && tr.innerText.includes('Saved'))", {
    label: "the list row with saved columns",
  });
});

test("search compares vendors cheapest first and marks the best price", async () => {
  await page.fill("Vendor", "Alder Supply");
  await page.waitForText("New vendor: its first list asks you to check the columns once.");
  await chooseFile(workbookFile("alder.xlsx", { List: [HEADINGS, ["012345678905", "Rose Oud 100ml", "Test House", 95, 19, 8]] }));
  await page.clickText("Upload Latest Price List");
  await page.waitForText("Check the columns for Alder Supply");
  await page.clickText("Save columns and upload");
  await page.waitForText("Uploaded 1 item for Alder Supply.");

  await page.fill("Search by UPC, brand, or product name", "rose");
  await page.waitForText("2 vendors");
  await page.waitForText("2 matches, cheapest first.");
  const rows = await page.evaluate(
    "[...document.querySelectorAll('tbody tr')].filter((tr) => tr.querySelector('button')).map((tr) => tr.innerText.replace(/\\s+/g, ' ').trim())"
  );
  const offerRows = rows.filter((r) => r.includes("Rose Oud"));
  assert.ok(offerRows[0].startsWith("Northwind Fragrance Supply") && offerRows[0].includes("Best price"), offerRows[0]);
  assert.ok(offerRows[1].startsWith("Alder Supply") && !offerRows[1].includes("Best price"), offerRows[1]);
});

test("a vendor's new list goes straight in, updates only its cart lines, and the cart stays open", async () => {
  await clickInRow(["Northwind Fragrance Supply", "Rose Oud 100ml"], "Add");
  await page.waitForText("Item added to cart.");
  await page.fill("Search by UPC, brand, or product name", "amber");
  await page.waitForText("1 match, cheapest first.");
  await clickInRow(["Northwind Fragrance Supply", "Amber Night 50ml"], "Add");
  await page.waitFor("document.body.innerText.includes('Northwind Fragrance Supply: 2 lines')", { label: "2 Northwind cart lines" });
  await page.fill("Search by UPC, brand, or product name", "rose");
  await page.waitForText("2 vendors");
  await clickInRow(["Alder Supply", "Rose Oud 100ml"], "Add");
  await page.waitFor("document.body.innerText.includes('Alder Supply: 1 line |')", { label: "1 Alder cart line" });

  // Northwind's new list: Rose Oud cheaper, Amber Night gone. Saved columns: no question.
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
    "[...document.querySelectorAll('tr')].filter((tr) => tr.innerText.includes('Rose Oud') && tr.innerText.includes('$19.00') && !tr.innerText.includes('Alder')).map((tr) => tr.innerText)"
  );
  assert.ok(alderLine.length > 0 && !alderLine.some((t) => t.includes("was")), "Alder's line is untouched");

  // Still open: add again right after the upload.
  await clickInRow(["Alder Supply", "Rose Oud 100ml"], "Add");
  await page.waitForText("Item added to cart.");

  const serverErrors = page.responses.filter((r) => r.url.startsWith(stack.apiUrl) && r.status >= 500);
  assert.deepEqual(serverErrors, []);
  assert.deepEqual(page.errors.filter((e) => !/Download the React DevTools/.test(e)), []);
  await page.screenshot(path.join(__dirname, ".build", "price-list.png"));
  await page.evaluate("window.scrollTo(0, document.body.scrollHeight)");
  await page.screenshot(path.join(__dirname, ".build", "price-list-cart.png"));
});

test("offers show our stock, an item is linked by hand, and Reorder suggests what to buy", async () => {
  const db = stack.db;
  const product = (sku, fields) =>
    db.Products.create({ sku, brand: "Test House", sizeOz: "3.4", sizeMl: "100", category: "Fragrance", isActive: true, ...fields });
  // Our Rose Oud is stored without the UPC's leading zero; it still matches.
  await product("RO-100", { itemName: "Rose Oud", upc: "12345678905", quantity: 4, trackQuantity: true, minimumQuantity: 10, averagePrice: 19.1 });
  await product("CB-1", { itemName: "Cedar Balm 2oz", upc: "777777777777", quantity: 0, trackQuantity: true, minimumQuantity: 5 });
  await product("LONELY-1", { itemName: "Vetiver Soap", upc: "888888888888", quantity: 1, trackQuantity: true, minimumQuantity: 3 });
  const now = new Date();
  const monthsAgo = (n) => {
    const d = new Date(now.getFullYear(), now.getMonth() - n, 1);
    return { year: d.getFullYear(), month: d.getMonth() + 1 };
  };
  await db.SkuSalesSummary.bulkCreate([1, 2, 3].map((n) => ({ sku: "RO-100", platform: "tiktok", ...monthsAgo(n), qty: 13, updatedAt: now })));
  await db.sequelize.query(
    "INSERT INTO ProductVendorPrices (sku, vendorInvoiceNumber, vendorName, price, quantity, isActive, createdAt, updatedAt) VALUES ('RO-100', 'E2E-INV-1', 'Alder Supply', 19.7, 1, 1, NOW(), NOW())"
  );

  // Alder's new list adds an item without a UPC.
  await page.fill("Vendor", "Alder Supply");
  await page.waitForText("Columns are saved");
  await chooseFile(
    workbookFile("alder-2.xlsx", {
      List: [HEADINGS, ["012345678905", "Rose Oud 100ml", "Test House", 95, 19, 8], ["", "Cedar Balm Jar", "Test House", 20, 8.75, 3]],
    })
  );
  await page.clickText("Upload Latest Price List");
  await page.waitForText("Uploaded 2 items for Alder Supply.");

  // Search: our product beside each vendor's offer, and the price against what we last paid (admin sees cost).
  await page.fill("Search by UPC, brand, or product name", "rose");
  await page.waitForText("2 vendors");
  await page.waitForText("RO-100 · Test House Rose Oud · 100 ml");
  await page.waitForText("4 on hand · min 10 · sells ~13/mo");
  await page.waitForText("Last paid $19.70 · $1.80 less"); // Northwind $17.90
  await page.waitForText("Last paid $19.70 · $0.70 less"); // Alder $19.00
  await page.screenshot(path.join(__dirname, ".build", "price-list-ours.png"));

  // Link the unmatched item by hand.
  await page.fill("Search by UPC, brand, or product name", "cedar balm jar");
  await page.waitForText("Not matched to our products");
  await clickInRow(["Alder Supply", "Cedar Balm Jar"], "Link to our product");
  await page.waitForText("Alder Supply's item");
  await page.fill("Search our products by SKU, UPC, brand or name", "cedar balm");
  await page.waitFor("[...document.querySelectorAll('[role=dialog] tr')].some((tr) => tr.innerText.includes('CB-1'))", { label: "CB-1 in the picker" });
  await clickInRow(["CB-1 · Test House Cedar Balm 2oz"], "Link");
  await page.waitForText(`Linked Alder Supply's "Cedar Balm Jar" to CB-1.`);
  await page.waitForText("Linked by hand");
  await page.waitForText("0 on hand · min 5 · no recent sales");

  // Reorder: most urgent first; the cart's 3 Rose Oud already count.
  await page.clickText("Reorder", { exact: true });
  await page.waitForText("Most urgent first.");
  const reorderRows = async () =>
    page.evaluate(
      "[...document.querySelectorAll('tbody tr')].filter((tr) => tr.querySelector('input[aria-label^=\"How many\"]')).map((tr) => ({ text: tr.innerText.replace(/\\s+/g, ' ').trim(), qty: tr.querySelector('input[aria-label^=\"How many\"]').value }))"
    );
  await page.waitFor("document.body.innerText.includes('Runs out in ~1.2 weeks')", { label: "Rose Oud runs out" });
  let rows = await reorderRows();
  assert.deepEqual(rows.map((r) => r.text.split(" · ")[0]), ["CB-1", "RO-100", "LONELY-1"], JSON.stringify(rows));
  // Sold out first, then the selling item that runs out soonest, then one only below its minimum.
  const [cedar, rose, lonely] = rows;
  assert.ok(cedar.text.includes("Below minimum") && cedar.text.includes("Alder Supply $8.75 · 3 avail."), cedar.text);
  assert.equal(cedar.qty, "5");
  assert.ok(cedar.text.includes("only 3 available"), cedar.text);
  assert.ok(lonely.text.includes("Not on any price list"), lonely.text);
  assert.ok(rose.text.includes("In cart: 3") && rose.text.includes("Below minimum"), rose.text);
  assert.equal(rose.qty, "6", "9 suggested, 3 already in the cart");
  assert.ok(rose.text.includes("Northwind Fragrance Supply") && rose.text.includes("$17.90 · 40 avail. · cheapest"), rose.text);
  assert.ok(rose.text.includes("2 vendors have it"), rose.text);
  assert.equal(
    await page.evaluate("[...document.querySelectorAll('tbody tr')].find((tr) => tr.innerText.includes('LONELY-1')).querySelector('button').disabled"),
    true,
    "nothing to add when no vendor has it"
  );

  // Add Rose Oud's 6 from Northwind: the cart covers it now.
  await clickInRow(["RO-100"], "Add");
  await page.waitForText("Item added to cart.");
  await page.waitFor("document.body.innerText.includes('In cart: 9')", { label: "Rose Oud in cart: 9" });
  rows = await reorderRows();
  assert.equal(rows.find((r) => r.text.startsWith("RO-100")).qty, "");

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
