"use strict";

// Change a SKU everywhere: a page that was still open while the SKU changed can't bring the old one back. Saving the
// details or listings of a SKU that no product has is refused; for a real product nothing is different.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser, createProduct } = require("../support/fixtures");
const { call } = require("../security/helpers");

const SKU = "DIO-FR-SE-00077";
const GONE = "DIO-FR-US-00012";
let db;
let app;
let token;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  app = await startApp((a) => {
    a.use("/listings", require("../../routes/Listings"));
    a.use("/productDetails", require("../../routes/ProductDetails"));
  });
});
after(async () => {
  await app.close();
  await db.sequelize.close();
});
beforeEach(async () => {
  await reset();
  ({ token } = await createUser(db, { role: "admin" }));
  await createProduct(db, { sku: SKU });
});

const WRITES = [
  ["POST", "/listings", { ebayBuy4LessToday: 3 }],
  ["PUT", "/listings", { ebayBuy4LessToday: 4 }],
  ["POST", "/productDetails/addProductDetails", { description: "new" }],
  ["PUT", "/productDetails", { description: "changed" }],
];
const stored = async () => ({ listings: await db.Listings.findAll({ raw: true }), details: await db.ProductDetails.findAll({ raw: true }) });

test("details and listings of a SKU that no product has are refused, and nothing is stored", async () => {
  for (const [method, path, body] of WRITES) {
    for (const sku of [GONE, "", undefined, null, 5]) {
      const res = await call(app, method, path, { token, body: { ...body, sku } });
      assert.deepEqual([res.status, res.body.code], [409, "unknown_sku"], `${method} ${path} ${sku}`);
    }
  }
  assert.deepEqual(await stored(), { listings: [], details: [] });
});

test("for a real product they are saved as before, also when it is switched off", async () => {
  for (const isActive of [true, false]) {
    await db.Products.unscoped().update({ isActive }, { where: { sku: SKU } });
    const answers = [];
    for (const [method, path, body] of WRITES) {
      const res = await call(app, method, path, { token, body: { ...body, sku: SKU } });
      assert.equal(res.status, 200, `${method} ${path}`);
      answers.push(res.body);
    }
    assert.equal(answers[0], isActive ? "Created New" : "Already Exists");
    assert.equal(answers[2], isActive ? "Created New" : "Already Exists");
  }
  const { listings, details } = await stored();
  assert.deepEqual(listings.map((l) => [l.sku, l.ebayBuy4LessToday]), [[SKU, 4]]);
  assert.deepEqual(details.map((d) => [d.sku, d.description]), [[SKU, "changed"]]);
});

test("the website's cart drops products that left the catalog, and only those", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const source = fs.readFileSync(path.join(__dirname, "..", "..", "public", "hba-site", "app.js"), "utf8");
  const body = /function dropMissingCartLines\(\) \{[\s\S]*?\r?\n\}/.exec(source)[0];
  const run = (cart, products, withNote = true) => {
    const note = { textContent: "", hidden: true, classList: { remove: () => (note.hidden = false) } };
    const state = { cart, products };
    let saved = 0;
    // eslint-disable-next-line no-new-func
    new Function("state", "elements", "persistCart", `${body}; dropMissingCartLines();`)(state, { cartRemovedMessage: withNote ? note : null }, () => (saved += 1));
    return { skus: Object.keys(state.cart), note, saved };
  };
  const cart = () => ({ [GONE]: { sku: GONE, brand: "Dior", itemName: "Sauvage" }, [SKU]: { sku: SKU, brand: "Dior", itemName: "Homme" } });
  const dropped = run(cart(), [{ sku: SKU }]);
  assert.deepEqual([dropped.skus, dropped.saved, dropped.note.hidden], [[SKU], 1, false]);
  assert.match(dropped.note.textContent, /Dior Sauvage/);
  assert.equal(dropped.note.textContent.includes(GONE), false, "a customer never sees a SKU");
  assert.deepEqual(run(cart(), [{ sku: SKU }], false).skus, [SKU], "an older page without the note");
  const same = run(cart(), [{ sku: SKU }, { sku: GONE }]);
  assert.deepEqual([same.skus.length, same.saved, same.note.hidden], [2, 0, true]);
  assert.equal(run(cart(), []).skus.length, 2, "an empty catalog means it didn't load");
});
