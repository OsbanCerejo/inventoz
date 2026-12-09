"use strict";

// Demo data for the guide's clips: one admin, a handful of vendors, products and invoices, set up the way
// production is after Release 5.1 (payments, invoice entry and receiving all in Purchasing). Every name, number
// and amount here is invented. It only ever runs on the throw-away *_test database the browser tests use.

const path = require("path");
const P = require("../support/purchasing");

const BACKEND = path.join(__dirname, "..", "..", "backend");
const ADMIN = { name: "Sam Rivera", email: "demo-admin@example.test", password: "demo-Admin-password-1" };

const PRODUCTS = [
  { sku: "MA-ROSE-100", brand: "Maison Aurelle", itemName: "Rose Velours", sizeOz: "3.4", sizeMl: "100", quantity: 6 },
  { sku: "MA-OUD-50", brand: "Maison Aurelle", itemName: "Oud Lumière", sizeOz: "1.7", sizeMl: "50", quantity: 2 },
  { sku: "VS-CITRUS-100", brand: "Verde & Sol", itemName: "Citrus Grove", sizeOz: "3.4", sizeMl: "100", quantity: 11 },
  { sku: "VS-FIG-50", brand: "Verde & Sol", itemName: "Wild Fig", sizeOz: "1.7", sizeMl: "50", quantity: 0 },
  { sku: "LA-AMBER-90", brand: "Lumen Atelier", itemName: "Amber Night", sizeOz: "3", sizeMl: "90", quantity: 4 },
  { sku: "LA-MUSK-30", brand: "Lumen Atelier", itemName: "White Musk", sizeOz: "1", sizeMl: "30", quantity: 9 },
  { sku: "LA-CEDAR-100", brand: "Lumen Atelier", itemName: "Cedar Mist", sizeOz: "3.4", sizeMl: "100", quantity: 3 },
];

const addDays = (days) => {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
};

/** Runs on the fresh database before the backend starts. */
const seedDatabase = async (db) => {
  await P.createUser(db, { name: ADMIN.name, email: ADMIN.email, password: ADMIN.password, role: "admin" });
  for (const p of PRODUCTS) {
    // eslint-disable-next-line no-await-in-loop
    await db.Products.create({ ...p, category: "Fragrance" });
  }
  await P.setFlags(db, ["overview", "invoices", "receiving", "payments", "reports", "vendors"], "write", "permitted");
  // Receiving opened to admins only, as in production; the access clip opens it to everyone with the permission.
  await P.setFlags(db, ["receiving"], "write", "admins");
  // A new warehouse receiver, for the access clip.
  await P.createUser(db, { name: "Jordan Lee", email: "jordan.lee@example.test", password: "demo-Jordan-password-1", role: "listing" });
};

/** Runs once the backend is up: vendors and history through the API, then the openings production has had. */
const seedThroughApi = async (stack) => {
  const admin = await P.apiClient(stack.apiUrl, ADMIN);
  const ids = {};
  const vendor = async (key, body, termsDays) => {
    ids[key] = (await admin.post("/vendors", body)).vendor.id;
    if (termsDays) {
      await admin.post(`/vendors/${ids[key]}/agreements`, {
        kind: "terms",
        effectiveFrom: addDays(-200),
        termsJson: { schemaVersion: 1, type: "net", netDays: termsDays, basis: "invoice_date" },
      });
    }
  };
  await vendor("northwind", { name: "Northwind Fragrance Supply", categoryCode: "distributor", vendorCode: "NWF01", invoiceEmail: "ap@northwind.example" }, 30);
  await vendor("harbor", { name: "Blue Harbor Cosmetics", categoryCode: "wholesaler", vendorCode: "BHC01", invoiceEmail: "billing@blueharbor.example" }, 15);
  await vendor("golden", { name: "Golden Mile Distributors", categoryCode: "distributor", vendorCode: "GMD01" }, 30);
  await vendor("silverleaf", { name: "Silverleaf Beauty Wholesale", categoryCode: "wholesaler", vendorCode: "SBW01" }, null);
  await vendor("cedar", { name: "Cedar Lane Labs", categoryCode: "manufacturer", vendorCode: "CLL01", status: "prospective" }, null);
  await admin.post(`/vendors/${ids.northwind}/contacts`, { name: "Dana Whitfield", email: "dana@northwind.example" });

  // History typed in the Invoice Tracker before Purchasing took over.
  const it = (method, p, body) => admin.app(method, `/invoice-tracker${p}`, body);
  const invoice = async (vendorKey, invoiceNumber, days, items, extra = {}) =>
    (
      await it("POST", "", {
        vendorId: ids[vendorKey],
        invoiceNumber,
        orderDate: addDays(days),
        items: items.map(([sku, quantity, unitPrice]) => ({ sku, quantity, unitPrice })),
        shippingAmount: 0,
        miscellaneousAmount: 0,
        ...extra,
      })
    ).id;
  const received = (days) => ({ shipmentStatus: "received", receivedDate: addDays(days), itemCheckStatus: "verified" });
  ids.nw1 = await invoice("northwind", "NWF-1041", -48, [["MA-ROSE-100", 6, 42], ["MA-OUD-50", 4, 55]], received(-44));
  ids.nw2 = await invoice("northwind", "NWF-1057", -26, [["MA-ROSE-100", 10, 42]], received(-22));
  ids.bh1 = await invoice("harbor", "BHC-2210", -20, [["VS-CITRUS-100", 12, 18.5], ["VS-FIG-50", 8, 14]], received(-16));
  ids.gm1 = await invoice("golden", "GMD-330", -12, [["LA-AMBER-90", 6, 31], ["LA-MUSK-30", 12, 12]], received(-9));
  ids.sb1 = await invoice("silverleaf", "SBW-0915", -35, [["LA-CEDAR-100", 5, 27]], received(-31));
  await it("POST", `/${ids.nw1}/partial-payments`, { amount: 472, paymentDate: addDays(-20), notes: "check 2087" });
  await it("POST", `/${ids.sb1}/partial-payments`, { amount: 135, paymentDate: addDays(-5), notes: "ACH" });

  // The payment move, the invoice entry opening and the receiving opening, with their real modules.
  const { sequelize } = stack.db;
  const { createPaymentMove } = require(path.join(BACKEND, "modules", "purchasing", "ledger", "public"));
  const { createInvoiceEntryOpening } = require(path.join(BACKEND, "modules", "purchasing", "invoices", "public"));
  const { createReceivingOpening } = require(path.join(BACKEND, "modules", "purchasing", "receiving", "public"));
  const reason = "demo clips for the staff guide";
  for (const [name, step] of [
    ["payment move", createPaymentMove],
    ["invoice entry opening", createInvoiceEntryOpening],
    ["receiving opening", createReceivingOpening],
  ]) {
    // eslint-disable-next-line no-await-in-loop
    const r = await step({ sequelize }).apply({ approvalRef: `DEMO-${name.replace(/\s+/g, "-").toUpperCase()}`, reason });
    if (!r.applied) throw new Error(`${name} did not apply: ${JSON.stringify(r)}`);
  }
  // Credits, refunds and holds are open in Purchasing in production (Dec 8); here the switch is set directly.
  await P.setAuthority(stack.db, "service", ["credits.refunds_holds"]);

  // The history invoices were received at the time: receive them now so they sit in "Received".
  const key = () => ({ "Idempotency-Key": P.requestKey() });
  const receiveAll = async (invoiceId) => {
    await admin.post(`/receiving/invoices/${invoiceId}/start`, { recordOnly: false });
    await admin.post(`/receiving/invoices/${invoiceId}/verify-all`, {});
    const view = await admin.get(`/receiving/invoices/${invoiceId}`);
    const rowIds = view.lines.filter((l) => l.rowId && l.status !== "received").map((l) => l.rowId);
    await admin.post(`/receiving/invoices/${invoiceId}/receive`, { rowIds }, key());
  };
  for (const id of [ids.nw1, ids.nw2, ids.bh1, ids.gm1, ids.sb1]) {
    // eslint-disable-next-line no-await-in-loop
    await receiveAll(id);
  }

  // Invoices entered in Purchasing since, one or more for each clip.
  const SHIPPED = { shipmentStatus: "shipped", itemCheckStatus: "not_checked" };
  const ARRIVED = (days) => ({ shipmentStatus: "received", receivedDate: addDays(days), itemCheckStatus: "verified" });
  const entered = async (name, vendorKey, invoiceNumber, days, lines, extra = {}) => {
    const r = await admin.post("/invoices", {
      vendorId: ids[vendorKey],
      invoiceNumber,
      orderDate: addDays(days),
      shipmentStatus: "order_placed",
      itemCheckStatus: "not_checked",
      shippingCents: 0,
      miscellaneousCents: 0,
      lines: lines.map(([sku, quantity, price]) => ({ sku, quantity, unitPriceCents: Math.round(price * 100) })),
      // Release 5.2: the bill's total is required; here it is what the lines add up to.
      billTotalCents: lines.reduce((sum, [, quantity, price]) => sum + quantity * Math.round(price * 100), 0),
      ...extra,
    });
    ids[name] = r.invoice.id;
    return ids[name];
  };
  await entered("attachFile", "golden", "GMD-341", -8, [["LA-AMBER-90", 4, 31], ["LA-CEDAR-100", 6, 26]], SHIPPED);
  await entered("shipment", "golden", "GMD-352", -6, [["LA-MUSK-30", 24, 12]], { ...SHIPPED, trackingInfo: "UPS 1Z 999 0417 2201" });
  await entered("receiveFull", "golden", "GMD-360", -5, [["LA-AMBER-90", 6, 31], ["LA-MUSK-30", 9, 12]], ARRIVED(-1));
  await entered("reverse", "golden", "GMD-371", -15, [["LA-CEDAR-100", 10, 25]], ARRIVED(-10));
  await entered("schedule", "harbor", "BHC-2231", -7, [["VS-CITRUS-100", 24, 18.5], ["VS-FIG-50", 12, 14]], SHIPPED);
  await entered("countShort", "harbor", "BHC-2240", -4, [["VS-CITRUS-100", 12, 18.5], ["VS-FIG-50", 10, 14]], ARRIVED(0));
  await entered("credit", "harbor", "BHC-2252", -11, [["VS-FIG-50", 12, 14]], ARRIVED(-6));
  await entered("hold", "harbor", "BHC-2263", -9, [["VS-CITRUS-100", 10, 19.5]], ARRIVED(-3));
  await entered("payOne", "northwind", "NWF-1110", -18, [["MA-ROSE-100", 12, 42]], ARRIVED(-13));
  await entered("payA", "northwind", "NWF-1117", -14, [["MA-OUD-50", 6, 55]], ARRIVED(-9));
  await entered("payB", "northwind", "NWF-1124", -10, [["MA-ROSE-100", 5, 42]], ARRIVED(-6));
  await entered("moveFrom", "golden", "GMD-384", -13, [["LA-CEDAR-100", 8, 27]], ARRIVED(-9));
  await entered("moveTo", "golden", "GMD-389", -9, [["LA-MUSK-30", 20, 11.5]], ARRIVED(-5));
  await entered("later", "silverleaf", "SBW-0951", -7, [["LA-CEDAR-100", 6, 27], ["LA-MUSK-30", 12, 11.5]], ARRIVED(-2));
  await entered("archive", "northwind", "NWF-1131", -3, [["MA-OUD-50", 6, 55]], SHIPPED);
  // Release 5.2: billed for 13 bottles, 12 arrived and were typed, so the items come to $18.50 less than the bill.
  await entered("totals", "harbor", "BHC-2279", -8, [["VS-CITRUS-100", 12, 18.5]], { ...ARRIVED(-2), billTotalCents: 24050 });
  for (const id of [ids.reverse, ids.credit, ids.hold, ids.payOne, ids.payA, ids.payB, ids.moveFrom, ids.moveTo, ids.later, ids.totals]) {
    // eslint-disable-next-line no-await-in-loop
    await receiveAll(id);
  }

  // Payments already recorded: one to reverse, and one put on the wrong invoice (it belongs on GMD-389).
  ids.reversePayment = (await admin.post("/payments", { vendorId: ids.golden, amountCents: 25000, date: addDays(-2), method: "check", reference: "3310", allocations: [{ invoiceId: ids.reverse, amountCents: 25000 }] }, key())).transaction.id;
  await admin.post("/payments", { vendorId: ids.golden, amountCents: 21600, date: addDays(-1), method: "ach", reference: "ACH 55102", allocations: [{ invoiceId: ids.moveFrom, amountCents: 21600 }] }, key());
  return { admin, ids };
};

module.exports = { ADMIN, PRODUCTS, addDays, seedDatabase, seedThroughApi };
