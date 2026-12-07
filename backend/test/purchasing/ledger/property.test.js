"use strict";

// Property test: random command sequences applied to both the reference engine (the approved Finance
// Prototype) and the database services. After every step the two must agree on success or refusal, and on
// every balance (dashboard, vendors, invoices, lines, transactions, applications, statements, aging), and
// all control checks must pass. At the end, aging as of past dates (a replay of dated records) must equal what
// the engine reported on those dates.
//
// LEDGER_PROPERTY_STEPS (default 300) and LEDGER_PROPERTY_SEED (default: random, printed) control the run.
// Totals of installment invoices are multiples of the installment count: the engine puts the rounding cent
// on the last installment, the database (splitCents, largest remainder) on the first; both are valid and
// tested elsewhere, so the property test avoids that one known, deliberate difference.

require("../../support/env");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { prepareDatabase, loadModels } = require("../../support/db");
const E = require("./reference/engine");
const { makeLedger } = require("./support/fixtures");
const { createMirror } = require("./support/mirror");

const STEPS = Number(process.env.LEDGER_PROPERTY_STEPS || 300);
const SEED = Number(process.env.LEDGER_PROPERTY_SEED || Math.floor(Math.random() * 2 ** 31));

let sequelize;
before(async () => {
  await prepareDatabase();
  sequelize = loadModels().sequelize;
});
after(() => sequelize.close());

const mulberry32 = (a) => () => {
  /* eslint-disable no-bitwise, no-param-reassign */
  a |= 0;
  a = (a + 0x6d2b79f5) | 0;
  let t = Math.imul(a ^ (a >>> 15), 1 | a);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  /* eslint-enable no-bitwise, no-param-reassign */
};

const VENDORS = [
  { id: "V1", name: "Property Net Supply", terms: { type: "net", days: 30, basis: "invoiceDate" }, limit: 5000000, basis: "net" },
  { id: "V2", name: "Property Received Wholesale", terms: { type: "net", days: 15, basis: "receivedDate" }, limit: 2000000, basis: "gross" },
  { id: "V3", name: "Property Installment Imports", terms: { type: "installments", count: 3, interval: 30, basis: "invoiceDate" }, limit: null, basis: "net" },
  { id: "V4", name: "Property Receipt Traders", terms: { type: "receipt", basis: "invoiceDate" }, limit: 1000000, basis: "net" },
];

test(`random command sequences: database equals the reference engine after every step (${STEPS} steps, seed ${SEED})`, {
    // Every figure is recomputed after every step, so a step costs more as history grows (measured Dec 4: 1, 3, 6, 12, 18
    // minutes for the first five blocks of 1,000). The limit grows with the square of the length; checks are unchanged.
    timeout: Math.max(30, Math.ceil(STEPS / 50 + 4 * (STEPS / 1000) ** 2)) * 60 * 1000,
  }, async (t) => {
  const rnd = mulberry32(SEED);
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const pick = (list) => (list.length ? list[Math.floor(rnd() * list.length)] : null);
  const chance = (p) => rnd() < p;

  const ledger = makeLedger(sequelize, { today: "2026-01-05" });
  const mirror = createMirror({ sequelize, ledger });
  let S = E.create("2026-01-05");
  let date = "2026-01-05";
  const agingByDate = new Map();
  let n = { inv: 0, txn: 0 };
  const stats = { ok: 0, refused: 0, byCommand: {} };

  for (const v of VENDORS) {
    // eslint-disable-next-line no-await-in-loop
    await mirror.apply(S, "addVendor", v);
    S = E.run(S, "addVendor", v).state;
  }

  const openOf = (invId) => E.invoiceSummary(S, invId).open;
  const vendorInvoices = (vId) => S.invoiceOrder.filter((id) => S.invoices[id].vendorId === vId);
  const activeRows = (vId) => S.obls.filter((o) => o.status === "active" && o.vendorId === vId && E.oblOpen(S, o) > 0);
  const amountUpTo = (max) => (max <= 0 ? int(1, 5000) : chance(0.08) ? max + int(1, 5000) : int(1, max));

  const allocationsFor = (vId, budget) => {
    const list = [];
    const count = int(0, 3);
    let left = budget;
    for (let i = 0; i < count && left > 0; i += 1) {
      const crossVendor = chance(0.04);
      const vendor = crossVendor ? pick(VENDORS.filter((x) => x.id !== vId)).id : vId;
      if (chance(0.35)) {
        const row = pick(activeRows(vendor));
        if (!row) continue;
        const amount = Math.min(left, amountUpTo(E.oblOpen(S, row)));
        list.push({ oblId: row.id, amount });
        left -= amount;
      } else {
        const invId = pick(vendorInvoices(vendor).filter((id) => openOf(id) > 0 || chance(0.05)));
        if (!invId) continue;
        const amount = Math.min(left, amountUpTo(openOf(invId)));
        if (amount <= 0) continue;
        list.push({ invoiceId: invId, amount });
        left -= amount;
      }
    }
    return list;
  };

  const generate = () => {
    const weights = [
      ["createInvoice", S.invoiceOrder.length < 70 ? 3 : 0.4],
      ["payment", 3],
      ["credit", 1.4],
      ["allocate", 2],
      ["unapply", 1],
      ["refund", 0.8],
      ["reverse", 0.9],
      ["placeHold", 1],
      ["releaseHold", 0.7],
      ["reschedule", 0.7],
      ["setDate", 0.6],
      ["legacy", 0.3],
    ];
    let r = rnd() * weights.reduce((s, w) => s + w[1], 0);
    const kind = weights.find((w) => {
      r -= w[1];
      return r < 0;
    })[0];
    const v = pick(VENDORS);
    switch (kind) {
      case "createInvoice": {
        n.inv += 1;
        let total = int(1000, 600000);
        if (v.terms.type === "installments") total -= total % 3;
        const x = { id: `I${n.inv}`, vendorId: v.id, number: `P-${n.inv}`, invoiceDate: date, total };
        if (v.id === "V2" && chance(0.5)) x.receivedDate = date;
        return ["createInvoice", x];
      }
      case "payment":
      case "credit": {
        n.txn += 1;
        const amount = int(500, 400000);
        const type = kind === "payment" ? "payment" : "credit_memo";
        const x = { id: `T${n.txn}`, type, vendorId: v.id, date, amount, allocations: allocationsFor(v.id, amount + (chance(0.05) ? 10000 : 0)) };
        if (type === "credit_memo") x.category = pick(["Volume rebate", "Damaged goods", "Pricing error", "Other"]);
        return ["postTxn", x];
      }
      case "allocate": {
        const txn = pick(S.txnOrder.map((id) => S.txns[id]).filter((x) => x.type !== "refund" || chance(0.1)));
        if (!txn) return null;
        const free = E.txnUnapplied(S, txn);
        const allocations = allocationsFor(txn.vendorId, free > 0 ? free : int(1, 3000));
        if (!allocations.length) return null;
        return ["allocate", { txnId: txn.id, date, allocations }];
      }
      case "unapply": {
        const app = pick(S.apps.filter((a) => a.status === "active"));
        if (!app) return null;
        // The engine lets a legacy settlement be unapplied, which breaks its own statement control (the value is
        // then counted nowhere). The database keeps legacy settlements fully applied and refuses.
        if (S.txns[app.txnId].type === "legacy_settlement") return ["unapplyLegacy", { appId: app.id, date, reason: "property test unapply" }];
        return ["unapply", { appId: app.id, date, reason: "property test unapply" }];
      }
      case "refund": {
        const src = pick(S.txnOrder.map((id) => S.txns[id]).filter((x) => E.txnUnapplied(S, x) > 0 || chance(0.1)));
        if (!src) return null;
        n.txn += 1;
        return ["postTxn", { id: `T${n.txn}`, type: "refund", vendorId: src.vendorId, refundOf: src.id, date, amount: amountUpTo(E.txnUnapplied(S, src)) }];
      }
      case "reverse": {
        // Earlier Invoice Tracker payments (legacy settlements) can be cancelled too after the payment move (FB-014);
        // they are only ever "reversed".
        const txn = pick(S.txnOrder.map((id) => S.txns[id]).filter((x) => x.type === "payment" || x.type === "credit_memo" || x.type === "legacy_settlement" || x.type === "refund"));
        if (!txn) return null;
        // A refund (R3-5) is only ever "reversed" too.
        const kindOf = txn.type === "payment" ? pick(["failed", "reversed"]) : txn.type === "legacy_settlement" || txn.type === "refund" ? "reversed" : chance(0.1) ? "failed" : "reversed";
        return ["reverseTxn", { txnId: txn.id, kind: kindOf, date, reason: "property test reversal" }];
      }
      case "placeHold": {
        const invId = pick(S.invoiceOrder.filter((id) => openOf(id) > 0 || chance(0.05)));
        if (!invId) return null;
        const x = { invoiceId: invId, date, reason: pick(["Missing goods", "Price dispute", "Pending credit", "Other"]), note: "property" };
        if (chance(0.4)) {
          const row = pick(S.obls.filter((o) => o.invoiceId === invId && (o.status === "active" || chance(0.1))));
          if (row) x.oblId = row.id;
        }
        if (!chance(0.3)) x.amount = int(100, Math.max(200, openOf(invId)));
        return ["placeHold", x];
      }
      case "releaseHold": {
        const h = pick(S.holds.filter((x) => x.status === "active"));
        return h ? ["releaseHold", { holdId: h.id, date, reason: "property release" }] : null;
      }
      case "reschedule": {
        const invId = pick(S.invoiceOrder.filter((id) => openOf(id) > 0));
        if (!invId) return null;
        const open = openOf(invId);
        const parts = Math.min(open, int(1, 3));
        const rows = [];
        let left = open;
        for (let i = 0; i < parts; i += 1) {
          const amount = i === parts - 1 ? left : int(1, left - (parts - 1 - i));
          rows.push({ amount, dueDate: E.addDays(date, int(0, 90)) });
          left -= amount;
        }
        if (chance(0.1)) rows[0].amount += 1;
        return ["reschedule", { invoiceId: invId, date, reason: "property reschedule", rows }];
      }
      case "setDate": {
        // When the received date arrives the engine supersedes a waiting line and its installment hold silently
        // stops holding anything; the database moves the hold to the dated line instead (tested separately).
        const lineHeld = (id) => S.holds.some((h) => h.status === "active" && h.oblId && S.obls.some((o) => o.id === h.oblId && o.invoiceId === id && o.status === "active" && !o.dueDate));
        const invId = pick(S.invoiceOrder.filter((id) => S.invoices[id].vendorId === "V2" && !S.invoices[id].receivedDate && !lineHeld(id)));
        return invId ? ["setDate", { invoiceId: invId, field: "receivedDate", date }] : null;
      }
      case "legacy": {
        const invId = pick(S.invoiceOrder.filter((id) => openOf(id) > 0));
        if (!invId) return null;
        n.txn += 1;
        const amount = int(1, openOf(invId));
        return ["postTxn", { id: `T${n.txn}`, type: "legacy_settlement", vendorId: S.invoices[invId].vendorId, date, amount, allocations: [{ invoiceId: invId, amount }] }];
      }
      default:
        return null;
    }
  };

  for (let i = 0; i < STEPS; i += 1) {
    // Long runs report progress to a file named by LEDGER_PROPERTY_PROGRESS, so a stop shows how far it got.
    if (process.env.LEDGER_PROPERTY_PROGRESS && i % 1000 === 0) {
      require("fs").appendFileSync(process.env.LEDGER_PROPERTY_PROGRESS, `${new Date().toISOString()} seed ${SEED}: step ${i} of ${STEPS}, all checks passed so far\n`);
    }
    if (chance(0.3)) {
      agingByDate.set(date, JSON.parse(JSON.stringify(E.aging({ ...S, today: date }))));
      date = E.addDays(date, int(1, 4));
    }
    S.today = date;
    ledger.clock.today = date;
    const cmd = generate();
    if (!cmd) continue;
    const [name, args] = cmd;
    let next = null;
    let engineError = null;
    if (name === "unapplyLegacy") engineError = new Error("legacy settlements stay fully applied");
    else {
      try {
        next = E.run(S, name, args).state;
      } catch (error) {
        if (!error.userError) throw error;
        engineError = error;
      }
    }
    let dbError = null;
    try {
      // eslint-disable-next-line no-await-in-loop
      await mirror.apply(S, name === "unapplyLegacy" ? "unapply" : name, args);
    } catch (error) {
      dbError = error;
      if (name === "unapplyLegacy") assert.equal(error.code, "legacy_settlement_fixed");
      if (name === "setDate") {
        // The Invoice Tracker wrote the received date; the engine models it with the schedule change as one step.
        // eslint-disable-next-line no-await-in-loop
        await sequelize.query("UPDATE invoiceTrackerInvoices SET receivedDate = NULL WHERE id = :id", { replacements: { id: mirror.ids.invoice.get(args.invoiceId) } });
      }
    }
    const label = `step ${i} (seed ${SEED}) ${name} ${JSON.stringify(args)}`;
    if (dbError && !(dbError.status >= 400 && dbError.status < 500)) {
      assert.fail(`${label}: database error ${dbError.stack}`);
    }
    assert.equal(Boolean(dbError), Boolean(engineError), `${label}: engine ${engineError ? engineError.message : "ok"}, database ${dbError ? `${dbError.code} ${dbError.message}` : "ok"}`);
    stats.byCommand[name] = (stats.byCommand[name] || 0) + 1;
    if (engineError) stats.refused += 1;
    else {
      stats.ok += 1;
      S = next;
      S.today = date;
      // eslint-disable-next-line no-await-in-loop
      await mirror.syncNew(S);
    }
    // eslint-disable-next-line no-await-in-loop
    const diffs = await mirror.compare(S);
    assert.deepEqual(diffs, [], label);
  }
  agingByDate.set(date, JSON.parse(JSON.stringify(E.aging({ ...S, today: date }))));

  // As-of replay: aging on each past date equals what the engine reported on that date.
  let checked = 0;
  for (const [day, ag] of agingByDate) {
    // eslint-disable-next-line no-await-in-loop
    const dag = await ledger.query.aging({ asOf: day });
    assert.equal(dag.totalCents, ag.total, `aging total as of ${day} (seed ${SEED})`);
    ag.keys.forEach((k) => assert.equal(dag.totals[k], ag.totals[k], `aging ${k} as of ${day} (seed ${SEED})`));
    VENDORS.forEach((v) =>
      ag.keys.forEach((k) => {
        const row = dag.vendors.find((x) => x.vendorId === mirror.ids.vendor.get(v.id));
        assert.equal(row ? row.buckets[k] : 0, ag.byVendor[v.id][k], `${v.id} aging ${k} as of ${day} (seed ${SEED})`);
      })
    );
    checked += 1;
  }
  t.diagnostic(`seed ${SEED}: ${stats.ok} commands applied, ${stats.refused} refused by both; ${JSON.stringify(stats.byCommand)}; ${checked} as-of dates replayed`);
  assert.ok(stats.ok > STEPS / 3, "most commands should succeed");
  assert.ok(stats.refused > 0 || STEPS < 50, "some commands should be refused");
});
