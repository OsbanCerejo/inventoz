"use strict";

// Returns, release 1 (docs/returns/RETURNS-PLAN.md): the stock rules, the hold shelf, undo, search and who may do what.

require("../support/env");
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, reset, loadModels } = require("../support/db");
const { startApp } = require("../support/http");
const { createUser, createProduct } = require("../support/fixtures");
const { grant, call } = require("../security/helpers");
const tracking = require("../../modules/returns/tracking");
const schemaGuard = require("../../core/schema/schemaGuard");

let db;
let app;
let rid = 0;
const requestId = () => `test-request-${Date.now()}-${(rid += 1)}`;

before(async () => {
  await prepareDatabase();
  db = loadModels();
  await schemaGuard.check(db.sequelize, { models: db });
  app = await startApp((a) => {
    a.use("/returns", require("../../routes/Returns"));
  });
});
after(async () => {
  if (app) await app.close();
  await db.sequelize.close();
});
beforeEach(async () => {
  await reset();
});

const stockOf = async (sku) => Number.parseInt((await db.Products.unscoped().findByPk(sku)).quantity, 10);
const logsFor = (sku) => db.Logs.findAll({ where: { entityId: sku, type: "return" }, order: [["id", "ASC"]], raw: true });

const person = async (ticks, name) => {
  const p = await createUser(db, { role: "listing", name });
  await grant(db, p.user, ticks);
  return p;
};

/** A new return, opened, as the scan station saves it. */
const receive = async (who, extra = {}) => {
  const res = await call(app, "POST", "/returns", {
    token: who.token,
    body: { requestId: requestId(), return: { trackingNumber: `9400111899223344${String(rid).padStart(6, "0")}`, channel: "tiktok", openNow: true, ...extra } },
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
const addItem = (who, pkgId, item, id = requestId()) =>
  call(app, "POST", `/returns/${pkgId}/items`, { token: who.token, body: { requestId: id, item } });
const decide = (who, itemId, decision) =>
  call(app, "POST", `/returns/items/${itemId}/decide`, { token: who.token, body: { requestId: requestId(), decision } });

test("tracking numbers: two scans of one label have the same key", () => {
  assert.equal(tracking.keyOf(" 9400 1118 9922 3344 5566 77 "), "9400111899223344556677");
  assert.equal(tracking.keyOf("420331019400111899223344556677"), "9400111899223344556677", "USPS adds 420 and the ZIP code in front");
  assert.equal(tracking.keyOf("1z999-aa1 0123456784"), "1Z999AA10123456784");
  assert.equal(tracking.carrierOf("1Z999AA10123456784"), "UPS");
  assert.equal(tracking.carrierOf("9400111899223344556677"), "USPS");
  assert.equal(tracking.keyOf("   "), null);
});

test("a sealed item goes straight back into stock with a History line; anything else waits on the hold shelf", async () => {
  const receiver = await person(["returns.create"], "Maria Receiver");
  await createProduct(db, { sku: "RT-SEALED", quantity: 4 });
  await createProduct(db, { sku: "RT-OPENED", quantity: 2 });
  const before = await db.Products.unscoped().findByPk("RT-SEALED", { raw: true });
  const pkg = await receive(receiver);
  assert.match(pkg.returnNumber, /^RET-\d{5}$/);
  assert.equal(pkg.status, "open");

  let res = await addItem(receiver, pkg.id, { sku: "RT-SEALED", quantity: 2, condition: "sealed" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  res = await addItem(receiver, pkg.id, { sku: "RT-OPENED", quantity: 1, condition: "opened" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  res = await addItem(receiver, pkg.id, { description: "Box had one item fewer than the order", quantity: 1, condition: "missing" });
  assert.equal(res.status, 200, JSON.stringify(res.body));

  assert.equal(await stockOf("RT-SEALED"), 6, "sealed: +2");
  assert.equal(await stockOf("RT-OPENED"), 2, "opened: unchanged, it waits for a lead");
  const items = res.body.items;
  assert.deepEqual(items.map((i) => i.outcome), ["restocked", "held", "missing"]);
  assert.equal(items[0].stockSku, "RT-SEALED");

  const [line] = await logsFor("RT-SEALED");
  assert.ok(line, "the product's History has the return");
  assert.equal(line.action, "restock");
  assert.deepEqual(line.previousState, { quantity: 4 });
  assert.equal(line.newState.quantity, 6);
  assert.equal(line.newState.return, pkg.returnNumber);
  assert.equal(String(line.userId), String(receiver.user.id));
  assert.equal((await logsFor("RT-OPENED")).length, 0);

  const after = await db.Products.unscoped().findByPk("RT-SEALED", { raw: true });
  for (const k of ["averagePrice", "retailPrice", "hbaPrice", "lastPriceUpdate"]) assert.deepEqual(after[k], before[k], `${k} is never changed by a return`);

  const shelf = await call(app, "GET", "/returns/hold-shelf", { token: receiver.token });
  assert.equal(shelf.status, 200);
  assert.deepEqual(shelf.body.map((i) => i.sku), ["RT-OPENED"]);
  assert.equal(shelf.body[0].returnNumber, pkg.returnNumber);
});

test("the same label can't be received twice, however it is scanned", async () => {
  const receiver = await person(["returns.create"]);
  const first = await call(app, "POST", "/returns", { token: receiver.token, body: { requestId: requestId(), return: { trackingNumber: "9400 1118 9922 3344 5566 77", channel: "ebay_buy4lesstoday" } } });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.status, "waiting", "scan now, open later");

  const again = await call(app, "POST", "/returns", { token: receiver.token, body: { requestId: requestId(), return: { trackingNumber: "420331019400111899223344556677", channel: "tiktok" } } });
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "already_received");
  assert.equal(again.body.details.matches[0].returnNumber, first.body.returnNumber);

  const scan = await call(app, "POST", "/returns/scan", { token: receiver.token, body: { trackingNumber: "9400111899223344556677" } });
  assert.equal(scan.status, 200);
  assert.equal(scan.body.carrier, "USPS");
  assert.deepEqual(scan.body.matches.map((m) => m.id), [first.body.id]);

  const fresh = await call(app, "POST", "/returns/scan", { token: receiver.token, body: { trackingNumber: "1Z999AA10123456784" } });
  assert.deepEqual(fresh.body.matches, []);
});

test("a return with no tracking number needs a reason, and 'other' needs a note", async () => {
  const receiver = await person(["returns.create"]);
  const post = (body) => call(app, "POST", "/returns", { token: receiver.token, body: { requestId: requestId(), return: body } });
  let res = await post({ channel: "wholesale" });
  assert.equal(res.status, 400);
  assert.equal(res.body.field, "trackingNumber");
  res = await post({ channel: "wholesale", noTrackingReason: "other" });
  assert.equal(res.status, 400);
  assert.equal(res.body.field, "notes");
  res = await post({ noTrackingReason: "dropped_off" });
  assert.equal(res.status, 400, "the channel is required (RT-4)");
  assert.equal(res.body.field, "channel");
  res = await post({ channel: "wholesale", noTrackingReason: "dropped_off" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.trackingNumber, null);
  assert.equal(res.body.noTrackingLabel, "Dropped off in person");
});

test("a double click or a retried request does the work once", async () => {
  const receiver = await person(["returns.create"]);
  await createProduct(db, { sku: "RT-TWICE", quantity: 1 });
  const pkg = await receive(receiver);
  const id = requestId();
  const [a, b] = await Promise.all([
    addItem(receiver, pkg.id, { sku: "RT-TWICE", quantity: 1, condition: "sealed" }, id),
    addItem(receiver, pkg.id, { sku: "RT-TWICE", quantity: 1, condition: "sealed" }, id),
  ]);
  assert.equal(a.status, 200, JSON.stringify(a.body));
  assert.equal(b.status, 200, JSON.stringify(b.body));
  const c = await addItem(receiver, pkg.id, { sku: "RT-TWICE", quantity: 1, condition: "sealed" }, id);
  assert.equal(c.status, 200);
  assert.equal(c.body.items.length, 1, "one line");
  assert.equal(await stockOf("RT-TWICE"), 2, "+1 once");
});

test("two returns of the same product at the same moment both count", async () => {
  const receiver = await person(["returns.create"]);
  await createProduct(db, { sku: "RT-BUSY", quantity: 10 });
  const one = await receive(receiver);
  const two = await receive(receiver);
  const results = await Promise.all([
    addItem(receiver, one.id, { sku: "RT-BUSY", quantity: 3, condition: "sealed" }),
    addItem(receiver, two.id, { sku: "RT-BUSY", quantity: 2, condition: "sealed" }),
  ]);
  for (const r of results) assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await stockOf("RT-BUSY"), 15);
  assert.equal((await logsFor("RT-BUSY")).length, 2);
});

test("a lead decides held items: another SKU, part of a line, thrown away, sent to market", async () => {
  const receiver = await person(["returns.create"], "Maria Receiver");
  const lead = await person(["returns.edit"], "Luis Lead");
  await createProduct(db, { sku: "RT-SE-1", quantity: 5, itemName: "Bleu Parfum" });
  await createProduct(db, { sku: "RT-US-1", quantity: 0, itemName: "Bleu Parfum" });
  await db.Products.unscoped().update({ averagePrice: 21.5 }, { where: { sku: "RT-SE-1" } });
  const pkg = await receive(receiver);
  const added = await addItem(receiver, pkg.id, { sku: "RT-SE-1", quantity: 4, condition: "opened" });
  const item = added.body.items[0];

  // The other versions of the product, for putting an opened one back as Unsealed.
  const related = await call(app, "GET", "/returns/products?relatedTo=RT-SE-1", { token: lead.token });
  assert.equal(related.status, 200, JSON.stringify(related.body));
  assert.deepEqual(related.body.related.map((p) => p.sku), ["RT-US-1"]);
  assert.equal("averagePrice" in related.body.matches[0], false, "no money columns");

  let res = await decide(lead, item.id, { outcome: "restocked", sku: "RT-US-1", quantity: 2, note: "Opened, sell as Unsealed" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(await stockOf("RT-US-1"), 2, "+2 on the SKU the lead chose");
  assert.equal(await stockOf("RT-SE-1"), 5, "the sealed SKU is unchanged");
  const lines = res.body.items;
  assert.equal(lines.length, 2, "the line was split");
  const rest = lines.find((i) => i.id === item.id);
  const decided = lines.find((i) => i.id !== item.id);
  assert.equal(rest.outcome, "held");
  assert.equal(rest.quantity, 2);
  assert.equal(decided.outcome, "restocked");
  assert.equal(decided.stockSku, "RT-US-1");
  assert.equal(decided.decidedByName, "Luis Lead");
  assert.equal(decided.createdAt, rest.createdAt, "the split line keeps when it came back");

  res = await decide(lead, rest.id, { outcome: "thrown_away", quantity: 1 });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const thrown = res.body.items.find((i) => i.outcome === "thrown_away");
  const [row] = await db.sequelize.query("SELECT unitCost FROM returnItems WHERE id = :id", { replacements: { id: thrown.id }, type: require("sequelize").QueryTypes.SELECT });
  assert.equal(Number(row.unitCost), 21.5, "the cost at the time, for the value thrown away");
  res = await decide(lead, rest.id, { outcome: "sent_to_market" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(await stockOf("RT-SE-1"), 5, "throwing away and sending to market never touch stock");

  const again = await decide(lead, rest.id, { outcome: "restocked" });
  assert.equal(again.status, 409, "already decided");
  const shelf = await call(app, "GET", "/returns/hold-shelf", { token: lead.token });
  assert.deepEqual(shelf.body, []);
});

test("undo puts an item back on the hold shelf and takes its stock back out", async () => {
  const receiver = await person(["returns.create"]);
  const lead = await person(["returns.edit"]);
  await createProduct(db, { sku: "RT-UNDO", quantity: 0 });
  const pkg = await receive(receiver);
  const added = await addItem(receiver, pkg.id, { sku: "RT-UNDO", quantity: 2, condition: "sealed" });
  const item = added.body.items[0];
  assert.equal(await stockOf("RT-UNDO"), 2);

  let res = await call(app, "POST", `/returns/items/${item.id}/undo`, { token: lead.token, body: { requestId: requestId() } });
  assert.equal(res.status, 400, "a reason is required");
  // One of the two was sold in the meantime: taking 2 back out would go below zero.
  await db.Products.unscoped().update({ quantity: "1" }, { where: { sku: "RT-UNDO" } });
  res = await call(app, "POST", `/returns/items/${item.id}/undo`, { token: lead.token, body: { requestId: requestId(), reason: "Wrong SKU scanned" } });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "not_enough_stock");
  assert.equal(await stockOf("RT-UNDO"), 1, "nothing changed");

  await db.Products.unscoped().update({ quantity: "2" }, { where: { sku: "RT-UNDO" } });
  res = await call(app, "POST", `/returns/items/${item.id}/undo`, { token: lead.token, body: { requestId: requestId(), reason: "Wrong SKU scanned" } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(await stockOf("RT-UNDO"), 0);
  assert.equal(res.body.items[0].outcome, "held");
  const logs = await logsFor("RT-UNDO");
  assert.deepEqual(logs.map((l) => l.action), ["restock", "restock_undone"]);
  assert.equal(res.body.events.at(-1).action, "undone");
  assert.equal(res.body.events.at(-1).details.reason, "Wrong SKU scanned");
});

test("an item scanned by mistake can be removed while the box is being checked", async () => {
  const receiver = await person(["returns.create"]);
  const lead = await person(["returns.edit"]);
  await createProduct(db, { sku: "RT-OOPS", quantity: 3 });
  await createProduct(db, { sku: "RT-KEEP", quantity: 0 });
  const pkg = await receive(receiver);
  const added = await addItem(receiver, pkg.id, { sku: "RT-OOPS", quantity: 1, condition: "sealed" });
  assert.equal(await stockOf("RT-OOPS"), 4);
  let res = await call(app, "DELETE", `/returns/${pkg.id}/items/${added.body.items[0].id}`, { token: receiver.token, body: { requestId: requestId() } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(await stockOf("RT-OOPS"), 3, "its stock is taken back out");
  assert.deepEqual(res.body.items, []);
  assert.ok(res.body.events.some((e) => e.action === "item_removed" && e.details.sku === "RT-OOPS"), "the history keeps what was removed");

  res = await addItem(receiver, pkg.id, { sku: "RT-KEEP", quantity: 1, condition: "damaged" });
  const held = res.body.items[0];
  res = await decide(lead, held.id, { outcome: "thrown_away" });
  assert.equal(res.status, 200);
  res = await call(app, "DELETE", `/returns/${pkg.id}/items/${held.id}`, { token: receiver.token, body: { requestId: requestId() } });
  assert.equal(res.status, 409, "a decided item is undone by a lead, not removed");

  res = await call(app, "POST", `/returns/${pkg.id}/finish`, { token: receiver.token, body: { requestId: requestId() } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, "done");
  res = await addItem(receiver, pkg.id, { sku: "RT-KEEP", quantity: 1, condition: "sealed" });
  assert.equal(res.status, 409, "a finished return takes no more items");
  res = await call(app, "POST", `/returns/${pkg.id}/reopen`, { token: receiver.token, body: { requestId: requestId() } });
  assert.equal(res.status, 403, "only a lead reopens");
  res = await call(app, "POST", `/returns/${pkg.id}/reopen`, { token: lead.token, body: { requestId: requestId() } });
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "open");
});

test("an empty box can't be finished; a waiting box opens when the first item is added", async () => {
  const receiver = await person(["returns.create"]);
  await createProduct(db, { sku: "RT-LATER", quantity: 0 });
  const later = await call(app, "POST", "/returns", { token: receiver.token, body: { requestId: requestId(), return: { trackingNumber: "1Z999AA10123456784", channel: "walmart" } } });
  assert.equal(later.body.status, "waiting");
  let res = await call(app, "POST", `/returns/${later.body.id}/finish`, { token: receiver.token, body: { requestId: requestId() } });
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "no_items");
  res = await addItem(receiver, later.body.id, { sku: "RT-LATER", quantity: 1, condition: "used" });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.status, "open");
  assert.ok(res.body.openedByName);
  const summary = await call(app, "GET", "/returns/summary", { token: receiver.token });
  assert.equal(summary.status, 200);
  assert.equal(summary.body.waiting, 0);
  assert.equal(summary.body.heldUnits, 1);
});

test("search by return number, tracking number, order number, buyer or SKU", async () => {
  const receiver = await person(["returns.create"]);
  await createProduct(db, { sku: "RT-FIND", quantity: 0, itemName: "Findable Mist" });
  const a = await receive(receiver, { trackingNumber: "9631091350207286700400381902107408", orderNumber: "TT-5551234", buyer: "jane_buyer" });
  const b = await receive(receiver, { trackingNumber: "1Z999AA10123456784", channel: "whatnot" });
  await addItem(receiver, b.id, { sku: "RT-FIND", quantity: 1, condition: "used" });
  const find = async (q) => (await call(app, "GET", `/returns?q=${encodeURIComponent(q)}`, { token: receiver.token })).body.rows.map((r) => r.id);
  assert.deepEqual(await find(a.returnNumber), [a.id]);
  assert.deepEqual(await find(a.returnNumber.replace("RET-0000", "ret")), [a.id], "RET-00001 can be typed ret1");
  assert.deepEqual(await find("381902107408"), [a.id], "the 12-digit FedEx number typed by hand");
  assert.deepEqual(await find("TT-5551234"), [a.id]);
  assert.deepEqual(await find("jane"), [a.id]);
  assert.deepEqual(await find("RT-FIND"), [b.id]);
  assert.deepEqual(await find("Findable"), [b.id]);
  const waiting = await call(app, "GET", "/returns?status=open&channel=whatnot", { token: receiver.token });
  assert.deepEqual(waiting.body.rows.map((r) => r.id), [b.id]);
  assert.equal(waiting.body.rows[0].units, 1);
  assert.equal(waiting.body.rows[0].heldUnits, 1);
});

test("who may do what (today's ticks)", async () => {
  await createProduct(db, { sku: "RT-WHO", quantity: 0 });
  const admin = await createUser(db, { role: "admin" });
  const nobody = await person([], "No Ticks");
  const viewer = await person(["returns.view"], "Vera Viewer");
  const receiver = await person(["returns.create"], "Rae Receiver");
  const lead = await person(["returns.edit"], "Lee Lead");

  const pkg = await receive(admin);
  const added = await addItem(admin, pkg.id, { sku: "RT-WHO", quantity: 1, condition: "damaged" });
  const itemId = added.body.items[0].id;

  for (const path of ["/returns/meta", "/returns/summary", "/returns/hold-shelf", "/returns", `/returns/${pkg.id}`]) {
    assert.equal((await call(app, "GET", path, { token: nobody.token })).status, 403, `nobody: ${path}`);
    for (const who of [viewer, receiver, lead]) assert.equal((await call(app, "GET", path, { token: who.token })).status, 200, `${who.user.name}: ${path}`);
  }
  assert.equal((await call(app, "GET", "/returns/products?q=RT-WHO", { token: viewer.token })).status, 403, "the viewer doesn't scan");
  assert.equal((await call(app, "GET", "/returns/products?q=RT-WHO", { token: receiver.token })).status, 200);

  assert.equal((await addItem(viewer, pkg.id, { sku: "RT-WHO", quantity: 1, condition: "sealed" })).status, 403);
  assert.equal((await addItem(lead, pkg.id, { sku: "RT-WHO", quantity: 1, condition: "sealed" })).status, 403);
  assert.equal((await decide(receiver, itemId, { outcome: "thrown_away" })).status, 403, "the receiver doesn't decide (RT-1)");
  assert.equal((await decide(viewer, itemId, { outcome: "thrown_away" })).status, 403);
  assert.equal((await decide(lead, itemId, { outcome: "thrown_away" })).status, 200);

  const meta = await call(app, "GET", "/returns/meta", { token: receiver.token });
  assert.deepEqual(meta.body.can, { view: true, receive: true, decide: false });
  assert.equal(meta.body.conditions.length, 6, "RT-2: six conditions");
  assert.deepEqual(meta.body.decisions, ["restocked", "thrown_away", "sent_to_market"], "RT-3");
  assert.equal(await stockOf("RT-WHO"), 0, "no refused request changed stock");
});
