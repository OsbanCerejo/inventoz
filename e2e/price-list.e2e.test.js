"use strict";

// End-to-end: the Price List screen after step 1 (Dec 9, 2026), in headless Chrome against the real backend.
// A near-miss vendor name offers the listed vendor; a vendor's first list asks for the columns once (every tab is
// read); search compares vendors cheapest first; a vendor's new list goes straight in, updates only its own cart
// lines ("was $", "Not on latest list") and never locks the cart. Every vendor and item here is invented.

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
