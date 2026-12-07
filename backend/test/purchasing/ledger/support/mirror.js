"use strict";

// Applies reference-engine commands (reference/engine.js, the approved Finance Prototype) to the database
// services and compares every balance afterwards. The engine is the oracle; this file only translates ids,
// field names and vocabulary between the two.

const E = require("../reference/engine");
const { rid, ADMIN, createVendor, addTermsAgreement, addFacility, addCreditConfirmation, createInvoice, rowsOf } = require("./fixtures");

const BASIS = { invoiceDate: "invoice_date", receivedDate: "received_date", shipDate: "ship_date" };

/** Engine terms → termsJson. */
const termsJsonOf = (t) => {
  const basis = BASIS[t.basis || "invoiceDate"];
  if (t.type === "net") return { schemaVersion: 1, type: "net", netDays: t.days, basis };
  if (t.type === "prepaid") return { schemaVersion: 1, type: "prepaid" };
  if (t.type === "receipt") return { schemaVersion: 1, type: "due_on_receipt", basis };
  if (t.type === "installments") {
    return { schemaVersion: 1, type: "installments", basis, installments: { count: t.count, intervalDays: t.interval, firstDueDays: t.interval } };
  }
  throw new Error(`unsupported engine terms ${t.type}`);
};

const categoryOf = (text) => {
  const s = String(text || "").toLowerCase();
  if (s.includes("rebate")) return "rebate";
  if (s.includes("damag")) return "damaged_goods";
  if (s.includes("price")) return "pricing_error";
  return "other";
};
const holdReasonOf = (text) => {
  const s = String(text || "").toLowerCase();
  if (s.includes("credit")) return "pending_credit";
  if (s.includes("price")) return "price";
  if (s.includes("missing")) return "missing";
  if (s.includes("damag")) return "damaged";
  return "other";
};
const STATUS = { "No balance": "no_balance", Unpaid: "unpaid", Paid: "paid", "Partially paid": "partially_paid" };

const createMirror = ({ sequelize, ledger }) => {
  const ids = { vendor: new Map(), invoice: new Map(), txn: new Map(), obl: new Map(), app: new Map(), hold: new Map() };
  const vendorOfDb = new Map();
  let lastApp = 0;
  let lastHold = 0;

  const syncObligations = async (S) => {
    const rows = await rowsOf(sequelize, "SELECT id, invoiceId, scheduleVersion, seq FROM invoiceObligations");
    const key = new Map(rows.map((r) => [`${r.invoiceId}:${r.scheduleVersion}:${r.seq}`, r.id]));
    S.obls.forEach((o) => {
      const dbId = key.get(`${ids.invoice.get(o.invoiceId)}:${o.version}:${o.seq}`);
      if (dbId) ids.obl.set(o.id, dbId);
    });
  };

  /** Maps the engine's new application and hold ids to the database's, in creation order. */
  const syncNew = async (S) => {
    const apps = await rowsOf(sequelize, "SELECT id FROM vendorApplications WHERE id > :lastApp ORDER BY id", { lastApp });
    const newApps = S.apps.filter((a) => !ids.app.has(a.id));
    if (apps.length !== newApps.length) throw new Error(`application count differs: engine ${newApps.length}, database ${apps.length}`);
    newApps.forEach((a, i) => ids.app.set(a.id, apps[i].id));
    if (apps.length) lastApp = apps[apps.length - 1].id;
    const holds = await rowsOf(sequelize, "SELECT id FROM paymentHolds WHERE id > :lastHold ORDER BY id", { lastHold });
    const newHolds = S.holds.filter((h) => !ids.hold.has(h.id));
    if (holds.length !== newHolds.length) throw new Error(`hold count differs: engine ${newHolds.length}, database ${holds.length}`);
    newHolds.forEach((h, i) => ids.hold.set(h.id, holds[i].id));
    if (holds.length) lastHold = holds[holds.length - 1].id;
    await syncObligations(S);
  };

  const allocs = (list) =>
    (list || []).map((a) => (a.oblId ? { obligationId: ids.obl.get(a.oblId), amountCents: a.amount } : { invoiceId: ids.invoice.get(a.invoiceId), amountCents: a.amount }));

  /** Runs one engine command against the database. `S` is the engine state before the command. */
  const apply = async (S, name, x) => {
    const actor = ADMIN;
    switch (name) {
      case "addVendor": {
        const id = await createVendor(sequelize, { name: `${x.name} ${rid("v")}` });
        ids.vendor.set(x.id, id);
        vendorOfDb.set(id, x.id);
        await addTermsAgreement(sequelize, id, termsJsonOf(x.terms));
        if (x.limit) await addFacility(sequelize, id, { limitCents: x.limit, basis: x.basis || "net" });
        else if (x.basis === "gross") await addFacility(sequelize, id, { limitCents: null, basis: "gross" });
        if (x.confirmed) await addCreditConfirmation(sequelize, id, { amountCents: x.confirmed.amount, on: x.confirmed.on, source: x.confirmed.by });
        return;
      }
      case "createInvoice": {
        const v = S.vendors[x.vendorId];
        const id = await createInvoice(sequelize, {
          vendorId: ids.vendor.get(x.vendorId),
          number: x.number,
          orderDate: x.invoiceDate,
          receivedDate: x.receivedDate || null,
          totalCents: x.total,
          isArchived: Boolean(x.archived),
        });
        ids.invoice.set(x.id, id);
        const terms = x.terms || v.terms;
        // The Invoice Tracker has no ship date: an engine ship date is carried as a fixed-date override.
        let override;
        if ((terms.basis || "invoiceDate") === "shipDate" && x.shipDate) {
          override = { schemaVersion: 1, type: "fixed_date", fixedDate: E.addDays(x.shipDate, terms.type === "net" ? terms.days : 0) };
        } else if (x.terms) override = termsJsonOf(x.terms);
        await ledger.captureTerms({ requestId: rid("cap"), invoiceId: id, ...(override ? { override } : {}) }, actor);
        return;
      }
      case "postTxn": {
        const vendorId = ids.vendor.get(x.vendorId);
        let r;
        if (x.type === "payment") {
          r = await ledger.recordPayment(
            { requestId: rid("pay"), vendorId, amountCents: x.amount, date: x.date, method: "ach", reference: x.ref || null, allocations: allocs(x.allocations) },
            actor
          );
        } else if (x.type === "credit_memo") {
          r = await ledger.recordCredit(
            {
              requestId: rid("cr"),
              vendorId,
              amountCents: x.amount,
              date: x.date,
              categoryCode: categoryOf(x.category),
              memoNumber: x.ref || null,
              links: (x.links || []).map((l) => ({ targetType: l.type, targetId: String(l.ref).slice(0, 64) })),
              allocations: allocs(x.allocations),
            },
            actor
          );
        } else if (x.type === "refund") {
          r = await ledger.recordRefund(
            { requestId: rid("rf"), vendorId, refundOfId: ids.txn.get(x.refundOf), amountCents: x.amount, date: x.date, method: "ach" },
            actor
          );
        } else if (x.type === "legacy_settlement") {
          const target = (x.allocations || [])[0];
          if (!target || x.allocations.length !== 1 || !target.invoiceId || target.amount !== x.amount) {
            throw new Error("legacy settlements in the database are fully applied to one invoice");
          }
          r = await ledger.recordLegacySettlement(
            { requestId: rid("ls"), invoiceId: ids.invoice.get(target.invoiceId), amountCents: x.amount, date: x.date, originalStatus: "paid", note: x.note || null },
            actor
          );
        } else throw new Error(`unsupported transaction type ${x.type}`);
        ids.txn.set(x.id, r.transaction.id);
        return;
      }
      case "allocate":
        await ledger.allocate({ requestId: rid("al"), transactionId: ids.txn.get(x.txnId), date: x.date, allocations: allocs(x.allocations), note: x.note || null }, actor);
        return;
      case "unapply":
        await ledger.unallocate({ requestId: rid("un"), applicationId: ids.app.get(x.appId), reason: x.reason || "test unapply", date: x.date }, actor);
        return;
      case "reverseTxn": {
        const t = S.txns[x.txnId];
        const input = { requestId: rid("rv"), transactionId: ids.txn.get(x.txnId), mode: x.kind, reason: x.reason || "reversed", date: x.date };
        if (t && t.type === "credit_memo") await ledger.reverseCredit(input, actor);
        else if (t && t.type === "legacy_settlement") await ledger.reverseLegacySettlement(input, actor);
        else if (t && t.type === "refund") await ledger.reverseRefund(input, actor);
        else await ledger.reversePayment(input, actor);
        return;
      }
      case "placeHold":
        await ledger.placeHold(
          {
            requestId: rid("hd"),
            invoiceId: ids.invoice.get(x.invoiceId),
            obligationId: x.oblId ? ids.obl.get(x.oblId) : null,
            amountCents: x.amount === undefined ? null : x.amount,
            reason: holdReasonOf(x.reason),
            notes: x.note || null,
            date: x.date,
          },
          actor
        );
        return;
      case "releaseHold":
        await ledger.releaseHold({ requestId: rid("rl"), holdId: ids.hold.get(x.holdId), reason: x.reason || "released", date: x.date }, actor);
        return;
      case "reschedule":
        await ledger.reschedule(
          {
            requestId: rid("rs"),
            invoiceId: ids.invoice.get(x.invoiceId),
            reason: x.reason || "rescheduled",
            date: x.date,
            rows: x.rows.map((r) => ({ amountCents: r.amount, dueDate: r.dueDate })),
          },
          actor
        );
        return;
      case "setDate": {
        if (x.field !== "receivedDate") throw new Error("only the received date exists in the Invoice Tracker");
        const id = ids.invoice.get(x.invoiceId);
        // The Invoice Tracker records the received date; Purchasing then dates the waiting lines.
        await sequelize.query("UPDATE invoiceTrackerInvoices SET receivedDate = :d, shipmentStatus = 'received', updatedAt = NOW() WHERE id = :id", {
          replacements: { d: x.date, id },
        });
        await ledger.syncBasisDate({ requestId: rid("bd"), invoiceId: id }, actor);
        return;
      }
      default:
        throw new Error(`unsupported command ${name}`);
    }
  };

  /**
   * Compares the database with engine state S on S.today. Returns a list of differences (empty when equal).
   */
  const compare = async (S, { full = true } = {}) => {
    const diffs = [];
    const eq = (label, a, b) => {
      if (a !== b) diffs.push(`${label}: engine ${JSON.stringify(a)} database ${JSON.stringify(b)}`);
    };
    const today = S.today;
    const d = E.dashboard(S, 30);
    const db = await ledger.query.dashboard({ today, paidDays: 30 });
    eq("outstanding", d.outstanding, db.outstandingCents);
    ["overdue", "today", "d7", "d30", "later", "nodate"].forEach((k) => eq(`bucket ${k}`, d.buckets[k], db.buckets[k]));
    eq("held", d.held, db.heldCents);
    eq("overdueHeld", d.overdueHeld, db.overdueHeldCents);
    eq("credits", d.credits, db.creditsCents);
    eq("advances", d.advances, db.advancesCents);
    eq("net", d.net, db.netCents);
    eq("paid", d.paid, db.paidCents);
    eq("paidCount", d.paidCount, db.paidCount);

    const dbVendors = new Map(db.vendors.map((v) => [v.vendorId, v]));
    S.vendorOrder.forEach((vId) => {
      const ev = E.vendorSummary(S, vId);
      const dv = dbVendors.get(ids.vendor.get(vId));
      const z = (k) => (dv ? dv[k] : 0);
      eq(`${vId} outstanding`, ev.outstanding, z("outstandingCents"));
      eq(`${vId} overdue`, ev.overdue, z("overdueCents"));
      ["overdue", "today", "d7", "d30", "later", "nodate"].forEach((k) => eq(`${vId} bucket ${k}`, ev.buckets[k], dv ? dv.buckets[k] : 0));
      eq(`${vId} held`, ev.held, z("heldCents"));
      eq(`${vId} credits`, ev.credits, z("creditsCents"));
      eq(`${vId} advances`, ev.advances, z("advancesCents"));
      eq(`${vId} net`, ev.net, z("netCents"));
      if (dv) {
        eq(`${vId} exposure`, ev.exposure, dv.exposureCents);
        eq(`${vId} util`, ev.util, dv.utilizationPct);
        eq(`${vId} available`, ev.available, dv.availableCents);
        eq(`${vId} warn`, ev.warn, dv.warn);
        eq(`${vId} over`, ev.over, dv.over);
        eq(`${vId} openInvoices`, ev.openInvoices, dv.openInvoices);
      }
    });
    if (!full) return diffs;

    const sums = new Map((await ledger.query.invoiceSummaries({ asOf: today })).map((s) => [s.invoiceId, s]));
    S.invoiceOrder.forEach((invId) => {
      const es = E.invoiceSummary(S, invId);
      const ds = sums.get(ids.invoice.get(invId));
      if (!ds) {
        diffs.push(`${invId}: not scheduled in the database`);
        return;
      }
      eq(`${invId} obligation`, es.obligation, ds.scheduledCents);
      eq(`${invId} total`, es.total, ds.totalCents);
      eq(`${invId} paid`, es.paid, ds.appliedByType.paymentCents);
      eq(`${invId} credits`, es.credits, ds.appliedByType.creditCents);
      eq(`${invId} legacy`, es.legacy, ds.appliedByType.legacySettlementCents);
      eq(`${invId} applied`, es.applied, ds.appliedCents);
      eq(`${invId} open`, es.open, ds.openCents);
      eq(`${invId} held`, es.held, ds.heldCents);
      eq(`${invId} eligible`, es.eligible, ds.payableNowCents);
      eq(`${invId} overdue`, es.overdue, ds.overdueCents);
      eq(`${invId} status`, STATUS[es.status], ds.status);
      eq(`${invId} next due`, es.next ? es.next.dueDate : null, ds.nextDue ? ds.nextDue.dueDate : null);
    });

    const obls = new Map(
      (await rowsOf(sequelize, "SELECT id, status, amount, appliedAmount, DATE_FORMAT(dueDate, '%Y-%m-%d') AS dueDate FROM invoiceObligations")).map((o) => [o.id, o])
    );
    S.obls.forEach((o) => {
      const r = obls.get(ids.obl.get(o.id));
      if (!r) {
        diffs.push(`obligation ${o.id} missing in the database`);
        return;
      }
      eq(`obligation ${o.id} status`, o.status, r.status);
      eq(`obligation ${o.id} amount`, o.amount, Math.round(Number(r.amount) * 100));
      eq(`obligation ${o.id} applied`, o.appliedAmount, Math.round(Number(r.appliedAmount) * 100));
      eq(`obligation ${o.id} due`, o.dueDate || null, r.dueDate);
    });
    const txns = new Map((await rowsOf(sequelize, "SELECT id, status, amount, appliedAmount, refundedAmount FROM vendorTransactions")).map((t) => [t.id, t]));
    S.txnOrder.forEach((tId) => {
      const t = S.txns[tId];
      const r = txns.get(ids.txn.get(tId));
      if (!r) {
        diffs.push(`transaction ${tId} missing`);
        return;
      }
      eq(`${tId} status`, t.status, r.status);
      eq(`${tId} applied`, t.appliedAmount, Math.round(Number(r.appliedAmount) * 100));
      eq(`${tId} refunded`, t.refundedAmount, Math.round(Number(r.refundedAmount) * 100));
    });
    const appRows = new Map((await rowsOf(sequelize, "SELECT id, status, amount, obligationId FROM vendorApplications")).map((a) => [a.id, a]));
    S.apps.forEach((a) => {
      const r = appRows.get(ids.app.get(a.id));
      if (!r) {
        diffs.push(`application ${a.id} missing`);
        return;
      }
      eq(`application ${a.id} status`, a.status, r.status);
      eq(`application ${a.id} amount`, a.amount, Math.round(Number(r.amount) * 100));
      eq(`application ${a.id} line`, ids.obl.get(a.oblId), r.obligationId);
    });

    for (const vId of S.vendorOrder) {
      // eslint-disable-next-line no-await-in-loop
      const st = await ledger.query.statement(ids.vendor.get(vId));
      eq(`${vId} statement ending`, E.statement(S, vId).ending, st.closingBalanceCents);
    }
    const ag = E.aging(S);
    const dag = await ledger.query.aging({ asOf: today });
    eq("aging total", ag.total, dag.totalCents);
    ag.keys.forEach((k) => eq(`aging ${k}`, ag.totals[k], dag.totals[k]));
    const dagBy = new Map(dag.vendors.map((v) => [v.vendorId, v]));
    S.vendorOrder.forEach((vId) =>
      ag.keys.forEach((k) => eq(`${vId} aging ${k}`, ag.byVendor[vId][k], dagBy.get(ids.vendor.get(vId))?.buckets[k] || 0))
    );

    const engineControls = E.controls(S).filter((c) => !c.ok);
    engineControls.forEach((c) => diffs.push(`engine control failed: ${c.name} (${c.detail})`));
    const ctl = await ledger.query.controls({ today });
    ctl.checks.filter((c) => !c.ok).forEach((c) => diffs.push(`database control ${c.key} failed: ${c.name} (${c.detail})`));
    if (ctl.needsResync.length) diffs.push(`needsResync not empty: ${JSON.stringify(ctl.needsResync)}`);
    return diffs;
  };

  return { ids, apply, syncNew, syncObligations, compare, termsJsonOf };
};

/** The seed's command list, with "installment n" already resolved to line ids by the seed itself. */
const recordSeed = (Seed) => {
  const commands = [];
  const recorder = {
    ...E,
    run: (S, name, args) => {
      commands.push([name, JSON.parse(JSON.stringify(args || {}))]);
      return E.run(S, name, args);
    },
  };
  const S = Seed.build(recorder);
  return { commands, finalState: S };
};

/** Business date of an engine command (the date the database command runs on). */
const dateOf = (name, x, S) => {
  if (name === "addVendor") return S.today;
  if (name === "createInvoice") return x.invoiceDate;
  return x.date;
};

module.exports = { createMirror, recordSeed, dateOf, termsJsonOf, STATUS };
