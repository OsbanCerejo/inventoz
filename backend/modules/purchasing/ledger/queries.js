"use strict";

// Reads (BalanceService / PurchasingQuery): invoice summaries, vendor balances, the dashboard, aging, statements
// and the control checks. Every money figure is a sum over obligation and application rows; nothing here
// writes. The legacy status projection (addendum §24.5) is shown here; projection.js writes it after the move.
//
// Archived invoices (decision R2-3): an invoice archived in the Invoice Tracker (its "Delete") keeps its records but
// is left out of everything shown as owed: the dashboard, vendor balances, aging (for any date), statements, the
// open-obligations export, the control checks and the "total changed, waiting" list. Restoring it brings it back.
//
// "Show old data" (Release 5.1): the reads behind the screens, reports and exports take a scope; switched off, they
// leave out invoices entered before the cut-off date and what belongs only to them (shared/oldData.js). The control
// checks never take one: they always cover everything.

const { toDecimal } = require("../shared/money");
const od = require("../shared/oldData");
const bt = require("../shared/billTotal");
const shippingReads = require("../shared/shipping");
const { httpError } = require("../shared/db");
const { todayNY, addDays, daysBetween, isDate } = require("./dates");
const termsLib = require("./terms");
const vendorTerms = require("./vendorTerms");
const { duePartsOf, dueSummary, DUE_VIEWS, payWeeksOf } = require("./dueParts");
const { snapshotOpenLines } = require("./openLines");
const {
  cents,
  json,
  sum,
  select,
  byDue,
  holdAllocation,
  bucketOf,
  BUCKETS,
  agingOf,
  AGING,
  emptyBuckets,
  invoiceTotals,
  keptTotals,
  OBLIGATION_COLUMNS,
  shapeObligation,
  HOLD_COLUMNS,
  shapeHold,
  txnColumns,
  shapeTransaction,
} = require("./core");

const WARN_PERCENT = 80;
const vendorCode = (v) => v.vendorCode || `V${String(v.id).padStart(5, "0")}`;
const groupBy = (list, key) => {
  const m = new Map();
  list.forEach((x) => {
    const k = x[key];
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  });
  return m;
};

// The legacy status projection (addendum §24.5) lives in projection.js, which also writes it after the move.
const { projectLegacy } = require("./projection");

const compareLegacy = (projection, inv) => {
  const legacy = {
    paymentStatus: inv.paymentStatus,
    paymentDate: inv.paymentDate || null,
    paymentDueBy: inv.paymentDueBy || null,
    partialPaymentAmountCents: inv.partialPaymentAmount === null || inv.partialPaymentAmount === undefined ? null : cents(inv.partialPaymentAmount),
  };
  const differences = Object.keys(legacy).filter((k) => (projection[k] ?? null) !== (legacy[k] ?? null));
  return { invoiceTracker: legacy, differences };
};

const createLedgerQueries = ({ sequelize, today = () => todayNY() }) => {
  const q = (sql, replacements, transaction) => select(sequelize, sql, replacements, transaction);
  const dateOr = (value, fallback, label) => {
    if (value === undefined || value === null || value === "") return fallback;
    if (!isDate(value)) throw httpError(400, `${label} must be a date like 2026-12-04.`, "bad_date");
    return value;
  };

  // ---------- current state ----------

  /**
   * Scheduled invoices (those with captured terms), their active lines with open amounts from rows, active
   * holds, applied amounts by transaction type and current Invoice Tracker totals.
   */
  const loadState = async ({ vendorId = null, invoiceIds = null, transaction = null, scope = od.SHOW_ALL } = {}) => {
    if (invoiceIds && !invoiceIds.length) return { invoices: [], rows: [], holds: [], byType: new Map(), totals: new Map(), kept: new Map(), moved: false };
    const f = (alias) =>
      [
        vendorId ? `${alias}.vendorId = :vendorId` : null,
        invoiceIds ? `${alias}.invoiceId IN (:invoiceIds)` : null,
        scope.hideOld ? od.onNewInvoice(alias) : null,
      ].filter(Boolean);
    const where = (parts) => (parts.length ? `AND ${parts.join(" AND ")}` : "");
    const r = { vendorId, invoiceIds, ...od.params(scope) };
    const invoices = await q(
      `SELECT i.id, i.vendorId, i.vendorName, i.invoiceNumber, i.isArchived, i.paymentStatus, i.partialPaymentAmount,
              i.isMigrated, i.balanceConfirmedAt IS NOT NULL AS balanceConfirmed,
              DATE_FORMAT(i.orderDate, '%Y-%m-%d') AS orderDate, DATE_FORMAT(i.receivedDate, '%Y-%m-%d') AS receivedDate,
              DATE_FORMAT(i.paymentDueBy, '%Y-%m-%d') AS paymentDueBy, DATE_FORMAT(i.paymentDate, '%Y-%m-%d') AS paymentDate,
              it.termsJson, it.source AS termsSource, it.agreementId
         FROM invoiceTrackerInvoices i JOIN invoiceTerms it ON it.invoiceId = i.id
        WHERE 1 = 1 ${vendorId ? "AND i.vendorId = :vendorId" : ""} ${invoiceIds ? "AND i.id IN (:invoiceIds)" : ""}${od.andIf(scope, od.newInvoice("i"))}
        ORDER BY i.id`,
      r,
      transaction
    );
    const obligations = await q(
      `SELECT ${OBLIGATION_COLUMNS} FROM invoiceObligations o WHERE o.status = 'active' ${where(f("o"))} ORDER BY o.id`,
      r,
      transaction
    );
    const applied = await q(
      `SELECT a.obligationId, SUM(a.amount) AS s FROM vendorApplications a WHERE a.status = 'active' ${where(f("a"))} GROUP BY a.obligationId`,
      r,
      transaction
    );
    const holds = await q(`SELECT ${HOLD_COLUMNS} FROM paymentHolds h WHERE h.status = 'active' ${where(f("h"))} ORDER BY h.id`, r, transaction);
    const types = await q(
      `SELECT a.invoiceId, t.type, SUM(a.amount) AS s, DATE_FORMAT(MAX(a.appliedOn), '%Y-%m-%d') AS lastOn
         FROM vendorApplications a JOIN vendorTransactions t ON t.id = a.transactionId
        WHERE a.status = 'active' ${where(f("a"))} GROUP BY a.invoiceId, t.type`,
      r,
      transaction
    );
    const appliedBy = new Map(applied.map((a) => [a.obligationId, cents(a.s)]));
    const byType = new Map();
    types.forEach((t) => {
      if (!byType.has(t.invoiceId)) byType.set(t.invoiceId, { payment: 0, credit_memo: 0, legacy_settlement: 0, lastOn: null });
      const e = byType.get(t.invoiceId);
      e[t.type] = (e[t.type] || 0) + cents(t.s);
      if (!e.lastOn || t.lastOn > e.lastOn) e.lastOn = t.lastOn;
    });
    const ids = invoices.map((i) => i.id);
    const totals = await invoiceTotals(sequelize, vendorId || invoiceIds ? ids : null, transaction);
    const kept = await keptTotals(sequelize, vendorId || invoiceIds ? ids : null, transaction);
    const [authority] = await q("SELECT owner FROM purchasingAuthority WHERE writeType = 'invoice.payment_status_fields'", {}, transaction);
    return {
      moved: Boolean(authority && authority.owner === "service"),
      invoices: invoices.map((i) => ({ ...i, terms: json(i.termsJson) })),
      rows: obligations.map((o) => shapeObligation(o, appliedBy.get(o.id))),
      holds: holds.map(shapeHold),
      byType,
      totals,
      kept,
    };
  };

  /** Engine-equivalent invoice summary from loaded state. */
  const summarize = (inv, rows, holds, typeSums, totalCents, asOf, moved = false, keptCents = 0) => {
    const sorted = [...rows].sort(byDue);
    const t = typeSums || { payment: 0, credit_memo: 0, legacy_settlement: 0, lastOn: null };
    const obligationCents = sum(sorted, (r) => r.amountCents);
    const appliedCents = t.payment + t.credit_memo + t.legacy_settlement;
    const openCents = obligationCents - appliedCents;
    const ha = holdAllocation(sorted, holds);
    const openRows = sorted.filter((r) => r.openCents > 0);
    const overdueCents = sum(openRows.filter((r) => bucketOf(asOf, r.dueDate) === "overdue"), (r) => r.openCents);
    let status = "partially_paid";
    if (obligationCents === 0) status = "no_balance";
    else if (appliedCents === 0) status = "unpaid";
    else if (openCents === 0) status = "paid";
    const earliestOpenDue = openRows.filter((r) => r.dueDate).map((r) => r.dueDate).sort()[0] || null;
    const projection = projectLegacy({ obligationCents, appliedCents, openCents, earliestOpenDue, lastAppliedOn: t.lastOn });
    const next = openRows[0] || null;
    return {
      invoiceId: inv.id,
      vendorId: inv.vendorId,
      vendorName: inv.vendorName,
      invoiceNumber: inv.invoiceNumber,
      orderDate: inv.orderDate,
      receivedDate: inv.receivedDate,
      isArchived: Boolean(inv.isArchived),
      // Migrated open balances show as unconfirmed until someone confirms them (addendum §16, R2.1).
      migrated: Boolean(inv.isMigrated),
      balanceUnconfirmed: Boolean(inv.isMigrated) && !inv.balanceConfirmed,
      scheduled: true,
      termsSource: inv.termsSource,
      terms: inv.terms,
      termsLabel: termsLib.describeTerms(inv.terms),
      totalCents,
      scheduledCents: obligationCents,
      // Differences someone decided to keep out of what is owed (decision R2-5); the schedule follows total − kept.
      keptCents,
      needsResync: totalCents - keptCents !== obligationCents,
      appliedCents,
      appliedByType: { paymentCents: t.payment, creditCents: t.credit_memo, legacySettlementCents: t.legacy_settlement },
      openCents,
      heldCents: ha.total,
      payableNowCents: openCents - ha.total,
      overdueCents,
      status,
      nextDue: next ? { obligationId: next.id, dueDate: next.dueDate, openCents: next.openCents, dueNote: termsLib.dueNote(inv.terms, next) } : null,
      obligations: sorted.map((r) => ({ ...r, heldCents: ha.byObligation.get(r.id) || 0, bucket: bucketOf(asOf, r.dueDate), dueNote: termsLib.dueNote(inv.terms, r) })),
      holds,
      // No balance: the ledger leaves the Invoice Tracker's fields as they are (projection.js).
      legacyProjection: projection
        ? { ...projection, noBalance: false, ...compareLegacy(projection, inv), writtenToInvoiceTracker: moved }
        : { ...compareLegacy({}, inv).invoiceTracker, invoiceTracker: compareLegacy({}, inv).invoiceTracker, differences: [], noBalance: true, writtenToInvoiceTracker: moved },
    };
  };

  const summaries = (state, asOf) => {
    const rowsBy = groupBy(state.rows, "invoiceId");
    const holdsBy = groupBy(state.holds, "invoiceId");
    return state.invoices.map((inv) =>
      summarize(inv, rowsBy.get(inv.id) || [], holdsBy.get(inv.id) || [], state.byType.get(inv.id), state.totals.get(inv.id) || 0, asOf, state.moved, state.kept.get(inv.id) || 0)
    );
  };

  /** Every open line with its derived facts (the one row set every total is summed from). */
  const openRowsOf = (state, asOf) => {
    const holdsBy = groupBy(state.holds, "invoiceId");
    const rowsBy = groupBy(state.rows, "invoiceId");
    const invBy = new Map(state.invoices.map((i) => [i.id, i]));
    const out = [];
    rowsBy.forEach((rows, invoiceId) => {
      // Archived invoices are out of what is owed (R2-3).
      if (invBy.get(invoiceId)?.isArchived) return;
      const ha = holdAllocation(rows, holdsBy.get(invoiceId) || []);
      rows.forEach((r) => {
        if (r.openCents <= 0) return;
        const held = ha.byObligation.get(r.id) || 0;
        out.push({
          ...r,
          invoice: invBy.get(invoiceId) || { id: invoiceId, vendorId: r.vendorId },
          heldCents: held,
          payableCents: r.openCents - held,
          bucket: bucketOf(asOf, r.dueDate),
          aging: agingOf(asOf, r.dueDate),
          daysLate: r.dueDate ? Math.max(0, daysBetween(r.dueDate, asOf)) : 0,
        });
      });
    });
    return out.sort((a, b) => a.invoiceId - b.invoiceId || byDue(a, b));
  };

  /** Unapplied credits and advances per vendor, from rows (posted payments and credit memos only). */
  const freeAmounts = async ({ vendorId = null, transaction = null, scope = od.SHOW_ALL } = {}) => {
    const rows = await q(
      `SELECT t.vendorId, t.type, SUM(t.amount - COALESCE(a.s, 0) - COALESCE(r.s, 0)) AS free
         FROM vendorTransactions t
         LEFT JOIN (SELECT transactionId, SUM(amount) AS s FROM vendorApplications WHERE status = 'active' GROUP BY transactionId) a ON a.transactionId = t.id
         LEFT JOIN (SELECT refundOfId, SUM(amount) AS s FROM vendorTransactions WHERE type = 'refund' AND status = 'posted' GROUP BY refundOfId) r ON r.refundOfId = t.id
        WHERE t.status = 'posted' AND t.type IN ('payment', 'credit_memo') ${vendorId ? "AND t.vendorId = :vendorId" : ""}${od.andIf(scope, od.visibleTransaction("t"))}
        GROUP BY t.vendorId, t.type`,
      { vendorId, ...od.params(scope) },
      transaction
    );
    const m = new Map();
    rows.forEach((r) => {
      if (!m.has(r.vendorId)) m.set(r.vendorId, { creditsCents: 0, advancesCents: 0 });
      m.get(r.vendorId)[r.type === "credit_memo" ? "creditsCents" : "advancesCents"] += cents(r.free);
    });
    return m;
  };

  const vendorRows = async (vendorIds, transaction) => {
    if (!vendorIds.length) return new Map();
    const rows = await q("SELECT id, vendorCode, name, status FROM invoiceTrackerVendors WHERE id IN (:ids)", { ids: vendorIds }, transaction);
    return new Map(rows.map((v) => [v.id, v]));
  };

  /** Engine-equivalent vendor summary. */
  const vendorSummary = (vendor, openRows, free, facility, confirmation, asOf) => {
    const outstanding = sum(openRows, (r) => r.openCents);
    const buckets = emptyBuckets(BUCKETS);
    openRows.forEach((r) => {
      buckets[r.bucket] += r.openCents;
    });
    const creditsCents = free ? free.creditsCents : 0;
    const advancesCents = free ? free.advancesCents : 0;
    const netCents = outstanding - creditsCents - advancesCents;
    const basis = facility ? facility.exposureBasis : "net";
    const exposureCents = basis === "gross" ? outstanding : Math.max(0, netCents);
    const limit = facility && facility.creditLimitCents ? facility.creditLimitCents : null;
    const dated = openRows.filter((r) => r.dueDate).sort(byDue);
    const pick = (r) => (r ? { invoiceId: r.invoiceId, invoiceNumber: r.invoice.invoiceNumber, obligationId: r.id, dueDate: r.dueDate, openCents: r.openCents } : null);
    return {
      vendorId: vendor.id,
      vendorCode: vendorCode(vendor),
      vendorName: vendor.name,
      asOf,
      outstandingCents: outstanding,
      overdueCents: buckets.overdue,
      buckets,
      heldCents: sum(openRows, (r) => r.heldCents),
      payableNowCents: outstanding - sum(openRows, (r) => r.heldCents),
      creditsCents,
      advancesCents,
      netCents,
      exposureBasis: basis,
      exposureCents,
      creditLimitCents: limit,
      creditLimitAction: facility ? facility.creditLimitAction : null,
      creditReviewDue: facility ? facility.reviewDue : false,
      // Release 5.5 Part B: what the credit-limit rule made due on the order date (it doesn't fit in the limit).
      overLimitCents: sum(openRows.filter((r) => r.dueDateSource === "credit_limit"), (r) => r.openCents),
      utilizationPct: limit ? Math.round((exposureCents / limit) * 1000) / 10 : null,
      availableCents: limit ? limit - exposureCents : null,
      warn: limit ? exposureCents >= (limit * WARN_PERCENT) / 100 : false,
      over: limit ? exposureCents > limit : false,
      lastConfirmedCredit: confirmation || null,
      nextDue: pick(dated.filter((r) => r.bucket !== "overdue")[0]),
      oldestOverdue: pick(dated.filter((r) => r.bucket === "overdue")[0]),
      openInvoices: new Set(openRows.map((r) => r.invoiceId)).size,
    };
  };

  /** What "Set up schedule" would have to ask (decision R2-4), or null: a typed due date the vendor's terms don't give. */
  const dueDateChoiceOf = async (inv, transaction) => {
    if (!inv.paymentDueBy || !inv.vendorId) return null;
    const vt = await vendorTerms.getEffectiveTerms(sequelize, inv.vendorId, inv.orderDate, { transaction });
    if (!vt) return null;
    try {
      return termsLib.dueDateConflictOf(inv, termsLib.validateTerms(vt.terms));
    } catch (error) {
      return null; // invalid terms: setting up the schedule says so
    }
  };

  // ---------- public reads ----------

  const invoiceSummary = async (invoiceId, { asOf, transaction } = {}) => {
    const id = Number(invoiceId);
    const d = dateOr(asOf, today(), "asOf");
    const [inv] = await q(
      `SELECT id, vendorId, vendorName, invoiceNumber, isArchived, DATE_FORMAT(orderDate, '%Y-%m-%d') AS orderDate,
              DATE_FORMAT(receivedDate, '%Y-%m-%d') AS receivedDate, DATE_FORMAT(paymentDueBy, '%Y-%m-%d') AS paymentDueBy, paymentStatus
         FROM invoiceTrackerInvoices WHERE id = :id`,
      { id },
      transaction
    );
    if (!inv) throw httpError(404, "Invoice not found.", "invoice_not_found");
    // The vendor master's code, so a form that preselects this invoice's vendor (Pay this invoice) can show it.
    const master = inv.vendorId ? (await vendorRows([inv.vendorId], transaction)).get(inv.vendorId) : null;
    const code = master ? vendorCode(master) : null;
    const state = await loadState({ invoiceIds: [id], transaction });
    if (!state.invoices.length) {
      const totalCents = (await invoiceTotals(sequelize, [id], transaction)).get(id) || 0;
      return {
        invoiceId: id,
        vendorId: inv.vendorId,
        vendorName: inv.vendorName,
        vendorCode: code,
        invoiceNumber: inv.invoiceNumber,
        orderDate: inv.orderDate,
        isArchived: Boolean(inv.isArchived),
        scheduled: false,
        totalCents,
        status: "not_scheduled",
        legacyProjection: null,
        invoiceTrackerPaymentStatus: inv.paymentStatus,
        // R2-4: when its typed due date and the vendor's terms differ, setting up the schedule asks which to use.
        dueDateChoice: await dueDateChoiceOf(inv, transaction),
      };
    }
    return { ...summaries(state, d)[0], vendorCode: code };
  };

  /** What each of a vendor's invoices still owes, to compare before and after a change (openLines.js). */
  const vendorOpenLines = (vendorId, { transaction = null } = {}) => snapshotOpenLines(sequelize, transaction, Number(vendorId));

  /** Summaries of every scheduled invoice (optionally one vendor's), in invoice id order. */
  const invoiceSummaries = async ({ asOf, vendorId = null, transaction, scope = od.SHOW_ALL } = {}) => {
    const d = dateOr(asOf, today(), "asOf");
    const state = await loadState({ vendorId: vendorId ? Number(vendorId) : null, transaction, scope });
    return summaries(state, d);
  };

  const vendorBalance = async (vendorId, { asOf, transaction, scope = od.SHOW_ALL } = {}) => {
    const id = Number(vendorId);
    const d = dateOr(asOf, today(), "asOf");
    const vendor = (await vendorRows([id], transaction)).get(id);
    if (!vendor) throw httpError(404, "Vendor not found.", "vendor_not_found");
    const state = await loadState({ vendorId: id, transaction, scope });
    const rows = openRowsOf(state, d);
    const free = (await freeAmounts({ vendorId: id, transaction, scope })).get(id);
    const facility = await vendorTerms.getCreditFacility(sequelize, id, d, { transaction });
    const confirmation = await vendorTerms.getLastCreditConfirmation(sequelize, id, d, { transaction });
    const shipsOnly = (await shippingReads.shipperOnlyVendorIds(sequelize, { transaction })).has(id);
    return { ...vendorSummary(vendor, rows, free, facility, confirmation, d), shipsOnly };
  };

  /**
   * What is owed, due and paid, and each vendor's balance. `shippingApart` (Dec 17, the Overview): the figures are for
   * the vendors' invoices only, and what is owed to shippers comes on its own in `shipping`. The control checks don't
   * ask for it: they always cover everything.
   */
  const dashboard = async ({ today: day, paidDays = 30, transaction, scope = od.SHOW_ALL, shippingApart = false } = {}) => {
    const d = dateOr(day, today(), "today");
    const days = Number(paidDays);
    if (!Number.isInteger(days) || days < 1 || days > 3660) throw httpError(400, "paidDays must be 1 to 3660.", "bad_days");
    const state = await loadState({ transaction, scope });
    const allRows = openRowsOf(state, d);
    const shippingIds = shippingApart ? await shippingReads.allBillIds(sequelize, { transaction }) : new Set();
    const shippers = shippingIds.size ? await shippingReads.shipperOnlyVendorIds(sequelize, { transaction }) : new Set();
    const rows = shippingIds.size ? allRows.filter((r) => !shippingIds.has(r.invoiceId)) : allRows;
    const free = await freeAmounts({ transaction, scope });
    shippers.forEach((id) => free.delete(id));
    const since = addDays(d, -days);
    // With shipping apart, what a payment has on shippers' bills isn't counted, nor anything paid to someone who only ships.
    const [paid] = await q(
      `SELECT COALESCE(SUM(t.amount - COALESCE(s.s, 0)), 0) AS s, COALESCE(SUM(t.amount > COALESCE(s.s, 0)), 0) AS n
         FROM vendorTransactions t
         LEFT JOIN (SELECT a.transactionId, SUM(a.amount) AS s FROM vendorApplications a WHERE a.status = 'active' AND a.invoiceId IN (:shippingIds) GROUP BY a.transactionId) s
           ON s.transactionId = t.id
        WHERE t.type = 'payment' AND t.status = 'posted' AND t.transactionDate > :since AND t.transactionDate <= :d
          AND t.vendorId NOT IN (:shippers)${od.andIf(scope, od.visibleTransaction("t"))}`,
      { since, d, shippingIds: shippingIds.size ? [...shippingIds] : [0], shippers: shippers.size ? [...shippers] : [0], ...od.params(scope) },
      transaction
    );
    const vendorIds = [
      ...new Set([...rows.map((r) => r.vendorId), ...free.keys(), ...state.invoices.filter((i) => !i.isArchived && !shippingIds.has(i.id)).map((i) => i.vendorId)]),
    ].sort(
      (a, b) => a - b
    );
    const vendors = await vendorRows(vendorIds, transaction);
    const facilities = await vendorTerms.getCreditFacilities(sequelize, d, { transaction });
    const confirmations = await vendorTerms.latestConfirmations(sequelize, vendorIds, d, { transaction });
    const rowsBy = groupBy(rows, "vendorId");
    const allRowsBy = groupBy(allRows, "vendorId");
    const vs = vendorIds
      .filter((id) => vendors.has(id))
      .map((id) => {
        const of = (list) => vendorSummary(vendors.get(id), list || [], free.get(id), facilities.get(id), confirmations.get(id), d);
        const own = of(rowsBy.get(id));
        if ((allRowsBy.get(id) || []).length === (rowsBy.get(id) || []).length) return own;
        // A vendor that also ships: its credit limit covers everything owed to it, the shipping too.
        const { exposureCents, utilizationPct, availableCents, warn, over } = of(allRowsBy.get(id));
        return { ...own, exposureCents, utilizationPct, availableCents, warn, over };
      });
    const buckets = emptyBuckets(BUCKETS);
    rows.forEach((r) => {
      buckets[r.bucket] += r.openCents;
    });
    const outstandingCents = sum(rows, (r) => r.openCents);
    const heldCents = sum(rows, (r) => r.heldCents);
    const overdueHeldCents = sum(rows.filter((r) => r.bucket === "overdue"), (r) => r.heldCents);
    const creditsCents = sum(vs, (v) => v.creditsCents);
    const advancesCents = sum(vs, (v) => v.advancesCents);
    return {
      today: d,
      outstandingCents,
      buckets,
      heldCents,
      payableNowCents: outstandingCents - heldCents,
      overdueHeldCents,
      overduePayableCents: buckets.overdue - overdueHeldCents,
      next7DaysCents: buckets.overdue + buckets.today + buckets.d7,
      creditsCents,
      advancesCents,
      netCents: outstandingCents - creditsCents - advancesCents,
      paidCents: cents(paid.s),
      paidCount: Number(paid.n),
      paidSince: since,
      paidDays: days,
      openInvoices: new Set(rows.map((r) => r.invoiceId)).size,
      payWeeks: payWeeksOf(rows, d),
      // Release 5.2 (TT-7): invoices whose bill and items differ once received and checked, not checked yet.
      totalsToCheck: await bt.countToCheck(sequelize, {
        transaction,
        extraWhere: od.andIf(scope, od.newInvoice("i")),
        replacements: od.params(scope),
      }),
      vendors: vs,
      ...(shippingApart ? { shipping: shippingOwed(allRows.filter((r) => shippingIds.has(r.invoiceId))) } : {}),
    };
  };

  /** What is owed to shippers, for the Overview's box: open, due now (late ones included) and late. */
  const shippingOwed = (rows) => {
    const overdueCents = sum(rows.filter((r) => r.bucket === "overdue"), (r) => r.openCents);
    return {
      openCents: sum(rows, (r) => r.openCents),
      dueNowCents: overdueCents + sum(rows.filter((r) => r.bucket === "today"), (r) => r.openCents),
      overdueCents,
      openInvoices: new Set(rows.map((r) => r.invoiceId)).size,
    };
  };

  /**
   * Aging as of a date, replayed from dated records: an invoice counts from its order date; schedule lines
   * from the business date of the change that created them until the change that replaced them; a split line
   * owes its original amount until the split date; an application counts from its appliedOn, and a reversal
   * only from the date it happened. Records dated after asOf are ignored.
   */
  const aging = async ({ asOf, vendorId = null, transaction, scope = od.SHOW_ALL } = {}) => {
    const d = dateOr(asOf, today(), "asOf");
    const vid = vendorId ? Number(vendorId) : null;
    const invoices = await q(
      `SELECT i.id, i.vendorId, i.invoiceNumber, DATE_FORMAT(i.orderDate, '%Y-%m-%d') AS orderDate
         FROM invoiceTrackerInvoices i JOIN invoiceTerms it ON it.invoiceId = i.id
        WHERE i.orderDate <= :d AND i.isArchived = 0 ${vid ? "AND i.vendorId = :vid" : ""}${od.andIf(scope, od.newInvoice("i"))}`,
      { d, vid, ...od.params(scope) },
      transaction
    );
    const invBy = new Map(invoices.map((i) => [i.id, i]));
    const lines = await q(
      `SELECT o.id, o.invoiceId, o.vendorId, o.seq, DATE_FORMAT(o.dueDate, '%Y-%m-%d') AS dueDate, o.amount, o.originalAmount, o.status,
              DATE_FORMAT(o.supersededAt, '%Y-%m-%d') AS supersededOn
         FROM invoiceObligations o ${vid ? "WHERE o.vendorId = :vid" : ""}`,
      { vid },
      transaction
    );
    const events = await q(
      `SELECT invoiceId, afterJson FROM purchasingEvents WHERE action = 'schedule.changed' ${vid ? "AND vendorId = :vid" : ""} ORDER BY id`,
      { vid },
      transaction
    );
    const apps = await q(
      `SELECT obligationId, amount, status, DATE_FORMAT(appliedOn, '%Y-%m-%d') AS appliedOn, DATE_FORMAT(reversedOn, '%Y-%m-%d') AS reversedOn
         FROM vendorApplications WHERE appliedOn <= :d ${vid ? "AND vendorId = :vid" : ""}`,
      { d, vid },
      transaction
    );
    // Effective periods of every line, from the schedule events (written in the same transaction as the change).
    const from = new Map();
    const to = new Map();
    const splits = new Map();
    const never = new Set();
    const eventsBy = groupBy(events.map((e) => ({ invoiceId: e.invoiceId, after: json(e.afterJson) })), "invoiceId");
    eventsBy.forEach((list, invoiceId) => {
      const inv = invBy.get(invoiceId);
      if (!inv) return;
      list.forEach(({ after }) => {
        const start = after.cause === "capture" || after.cause === "override" ? inv.orderDate : after.effectiveOn;
        (after.created || []).forEach((id) => from.set(id, start));
        (after.superseded || []).forEach((id) => {
          if (after.cause === "override") never.add(id);
          else to.set(id, start);
        });
        (after.split || []).forEach((s) => {
          if (!splits.has(s.id)) splits.set(s.id, []);
          splits.get(s.id).push({ on: start, toCents: s.toCents });
        });
      });
    });
    const appsBy = groupBy(apps, "obligationId");
    const keys = AGING;
    const byVendor = new Map();
    const totals = emptyBuckets(keys);
    const rows = [];
    lines.forEach((o) => {
      const inv = invBy.get(o.invoiceId);
      if (!inv || never.has(o.id)) return;
      const start = from.has(o.id) ? from.get(o.id) : inv.orderDate;
      const end = to.has(o.id) ? to.get(o.id) : o.status === "superseded" ? o.supersededOn : null;
      if (start > d || (end && end <= d)) return;
      let amount = cents(o.originalAmount === null ? o.amount : o.originalAmount);
      (splits.get(o.id) || []).forEach((s) => {
        if (s.on <= d) amount = s.toCents;
      });
      const applied = sum(
        (appsBy.get(o.id) || []).filter((a) => a.status === "active" || (a.reversedOn && a.reversedOn > d)),
        (a) => cents(a.amount)
      );
      const open = amount - applied;
      if (open <= 0) return;
      const key = agingOf(d, o.dueDate);
      if (!byVendor.has(inv.vendorId)) byVendor.set(inv.vendorId, emptyBuckets(keys));
      byVendor.get(inv.vendorId)[key] += open;
      totals[key] += open;
      rows.push({ obligationId: o.id, invoiceId: o.invoiceId, invoiceNumber: inv.invoiceNumber, vendorId: inv.vendorId, dueDate: o.dueDate, openCents: open, aging: key });
    });
    const vendors = await vendorRows([...byVendor.keys()], transaction);
    return {
      asOf: d,
      keys,
      vendors: [...byVendor.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([id, b]) => ({
          vendorId: id,
          vendorCode: vendors.get(id) ? vendorCode(vendors.get(id)) : null,
          vendorName: vendors.get(id)?.name || null,
          buckets: b,
          totalCents: sum(keys, (k) => b[k]),
        })),
      totals,
      totalCents: sum(keys, (k) => totals[k]),
      rows,
    };
  };

  /** Statement lines for vendors: invoices add (their scheduled amount), money sent and credits subtract,
   *  refunds and failed or reversed payments add back. Ends at net exposure.
   *  Archived invoices (R2-3) aren't on it, nor is a payment or credit that went wholly to archived invoices. One
   *  that went partly to them keeps its full amount (as at the bank), followed by an "applied to archived invoices"
   *  line adding that part back, so the statement still ends at what is owed.
   *  Old data hidden (Release 5.1): the same for old invoices. Their lines and what belongs only to them are left out;
   *  a payment shown that also went to old invoices is followed by an "applied to old invoices" line. */
  const statementLines = async (vendorIds, transaction, scope = od.SHOW_ALL) => {
    if (!vendorIds.length) return new Map();
    const p = od.params(scope);
    const invs = await q(
      `SELECT i.id, i.vendorId, i.invoiceNumber, DATE_FORMAT(i.orderDate, '%Y-%m-%d') AS orderDate, COALESCE(SUM(o.amount), 0) AS scheduled
         FROM invoiceTrackerInvoices i JOIN invoiceTerms it ON it.invoiceId = i.id
         LEFT JOIN invoiceObligations o ON o.invoiceId = i.id AND o.status = 'active'
        WHERE i.vendorId IN (:ids) AND i.isArchived = 0${od.andIf(scope, od.newInvoice("i"))} GROUP BY i.id ORDER BY i.id`,
      { ids: vendorIds, ...p },
      transaction
    );
    const txns = await q(
      `SELECT ${txnColumns("t")} FROM vendorTransactions t WHERE t.vendorId IN (:ids)${od.andIf(scope, od.visibleTransaction("t"))} ORDER BY t.id`,
      { ids: vendorIds, ...p },
      transaction
    );
    // What a shown payment or credit has on old invoices (not archived ones: those have their own line).
    const onOld = scope.hideOld
      ? new Map(
          (
            await q(
              `SELECT a.transactionId, SUM(a.amount) AS s FROM vendorApplications a JOIN invoiceTrackerInvoices i ON i.id = a.invoiceId
                WHERE a.status = 'active' AND i.isArchived = 0 AND i.createdAt < :oldBefore AND a.vendorId IN (:ids) GROUP BY a.transactionId`,
              { ids: vendorIds, ...p },
              transaction
            )
          ).map((r) => [r.transactionId, cents(r.s)])
        )
      : new Map();
    const onArchived = new Map(
      (
        await q(
          `SELECT a.transactionId, SUM(a.amount) AS s FROM vendorApplications a JOIN invoiceTrackerInvoices i ON i.id = a.invoiceId
            WHERE a.status = 'active' AND i.isArchived = 1 AND a.vendorId IN (:ids) GROUP BY a.transactionId`,
          { ids: vendorIds },
          transaction
        )
      ).map((r) => [r.transactionId, cents(r.s)])
    );
    const lines = new Map(vendorIds.map((id) => [id, []]));
    invs.forEach((i) =>
      lines.get(i.vendorId).push({ date: i.orderDate, kind: "invoice", reference: i.invoiceNumber, invoiceId: i.id, amountCents: cents(i.scheduled) })
    );
    const totalsSeen = new Map(txns.map((t) => [t.id, t]));
    txns.forEach((r) => {
      const t = shapeTransaction(r, 0, 0);
      const l = lines.get(t.vendorId);
      const base = { transactionId: t.id, reference: t.number };
      const archivedCents = onArchived.get(t.id) || 0;
      if (archivedCents > 0 && archivedCents === t.amountCents && t.status === "posted") return; // wholly on archived invoices
      if (t.type === "payment") {
        l.push({ ...base, date: t.date, kind: "payment", amountCents: -t.amountCents });
        if (t.status === "failed") l.push({ ...base, date: t.failedOn, kind: "payment_failed", amountCents: t.amountCents });
        if (t.status === "reversed") l.push({ ...base, date: t.reversedOn, kind: "payment_reversed", amountCents: t.amountCents });
      } else if (t.type === "credit_memo") {
        l.push({ ...base, date: t.date, kind: "credit", categoryCode: t.categoryCode, amountCents: -t.amountCents });
        if (t.status !== "posted") l.push({ ...base, date: t.reversedOn || t.date, kind: "credit_reversed", amountCents: t.amountCents });
      } else if (t.type === "refund") {
        l.push({ ...base, date: t.date, kind: "refund_received", refundOf: totalsSeen.get(t.refundOfId)?.number || null, amountCents: t.amountCents });
        // Undone (R3-5): the money didn't come back after all, so it is owed to you again as credit.
        if (t.status !== "posted") l.push({ ...base, date: t.reversedOn || t.date, kind: "refund_reversed", refundOf: totalsSeen.get(t.refundOfId)?.number || null, amountCents: -t.amountCents });
      } else if (t.type === "legacy_settlement") {
        l.push({ ...base, date: t.date, kind: "legacy_settlement", amountCents: -t.amountCents });
        // Cancelled in Purchasing after the payment move (FB-014, decision R2-1 B): the amount is owed again.
        if (t.status !== "posted") l.push({ ...base, date: t.reversedOn || t.failedOn || t.date, kind: "legacy_settlement_reversed", amountCents: t.amountCents });
      }
      if (archivedCents > 0) l.push({ ...base, date: t.date, kind: "applied_to_archived", amountCents: archivedCents });
      const oldCents = onOld.get(t.id) || 0;
      if (oldCents > 0) l.push({ ...base, date: t.date, kind: "applied_to_old", amountCents: oldCents });
    });
    lines.forEach((l) => l.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)));
    return lines;
  };

  const statement = async (vendorId, { from, to, transaction, scope = od.SHOW_ALL } = {}) => {
    const id = Number(vendorId);
    const vendor = (await vendorRows([id], transaction)).get(id);
    if (!vendor) throw httpError(404, "Vendor not found.", "vendor_not_found");
    const f = from ? dateOr(from, null, "from") : null;
    const t = to ? dateOr(to, null, "to") : null;
    const all = (await statementLines([id], transaction, scope)).get(id);
    const opening = sum(all.filter((l) => f && l.date < f), (l) => l.amountCents);
    let balance = opening;
    const lines = all
      .filter((l) => (!f || l.date >= f) && (!t || l.date <= t))
      .map((l) => {
        balance += l.amountCents;
        return { ...l, balanceCents: balance };
      });
    return { vendorId: id, vendorCode: vendorCode(vendor), vendorName: vendor.name, from: f, to: t, openingBalanceCents: opening, lines, closingBalanceCents: balance };
  };

  // ---------- controls ----------

  /**
   * The reference engine's 10 control checks, on the database, plus an as-of replay check. Invoices whose
   * current Invoice Tracker total differs from their schedule (the Invoice Tracker still owns lines) are
   * listed in needsResync; that is not an invariant failure (syncInvoiceTotal fixes it).
   */
  const controls = async ({ today: day, transaction } = {}) => {
    const d = dateOr(day, today(), "today");
    const checks = [];
    const chk = (key, name, ok, detail) => checks.push({ key, name, ok: Boolean(ok), detail });
    const money = (c) => `$${toDecimal(c)}`;
    const dash = await dashboard({ today: d, transaction });
    const state = await loadState({ transaction });
    const rows = openRowsOf(state, d);

    const vOut = sum(dash.vendors, (v) => v.outstandingCents);
    chk(1, "Outstanding by vendor adds up to the dashboard total", vOut === dash.outstandingCents, `${money(vOut)} = ${money(dash.outstandingCents)}`);
    const bsum = sum(BUCKETS, (k) => dash.buckets[k]);
    chk(2, "Due-date buckets do not overlap and add up to the total", bsum === dash.outstandingCents, `${money(bsum)} = ${money(dash.outstandingCents)}`);
    const agingCurrent = emptyBuckets(AGING);
    rows.forEach((r) => {
      agingCurrent[r.aging] += r.openCents;
    });
    const agTotal = sum(AGING, (k) => agingCurrent[k]);
    chk(3, "Aging report total equals the dashboard total", agTotal === dash.outstandingCents, `${money(agTotal)} = ${money(dash.outstandingCents)}`);

    // 4: per-invoice open from a separate aggregate (obligation total minus every active application of the invoice),
    // archived invoices left out (R2-3).
    const inv = await q(
      `SELECT COALESCE(SUM(x.ob), 0) - COALESCE((SELECT SUM(a.amount) FROM vendorApplications a
                JOIN invoiceTerms it2 ON it2.invoiceId = a.invoiceId JOIN invoiceTrackerInvoices i2 ON i2.id = a.invoiceId
                WHERE a.status = 'active' AND i2.isArchived = 0), 0) AS open
         FROM (SELECT o.invoiceId, SUM(o.amount) AS ob FROM invoiceObligations o JOIN invoiceTerms it ON it.invoiceId = o.invoiceId
                JOIN invoiceTrackerInvoices i ON i.id = o.invoiceId
                WHERE o.status = 'active' AND i.isArchived = 0 GROUP BY o.invoiceId) x`,
      {},
      transaction
    );
    const invOpen = cents(inv[0].open);
    chk(4, "Invoice list open total equals the dashboard total", invOpen === dash.outstandingCents, `${money(invOpen)} = ${money(dash.outstandingCents)}`);

    const badObl = await q(
      `SELECT o.id FROM invoiceObligations o
         LEFT JOIN (SELECT obligationId, SUM(amount) AS s FROM vendorApplications WHERE status = 'active' GROUP BY obligationId) a ON a.obligationId = o.id
        WHERE o.appliedAmount <> COALESCE(a.s, 0)`,
      {},
      transaction
    );
    const badTxn = await q(
      `SELECT t.id FROM vendorTransactions t
         LEFT JOIN (SELECT transactionId, SUM(amount) AS s FROM vendorApplications WHERE status = 'active' GROUP BY transactionId) a ON a.transactionId = t.id
         LEFT JOIN (SELECT refundOfId, SUM(amount) AS s FROM vendorTransactions WHERE type = 'refund' AND status = 'posted' GROUP BY refundOfId) r ON r.refundOfId = t.id
        WHERE t.appliedAmount <> COALESCE(a.s, 0) OR t.refundedAmount <> COALESCE(r.s, 0)`,
      {},
      transaction
    );
    const [[counts]] = await sequelize.query(
      "SELECT (SELECT COUNT(*) FROM vendorTransactions) AS t, (SELECT COUNT(*) FROM invoiceObligations) AS o",
      { transaction }
    );
    chk(
      5,
      "Stored applied counters equal the sum of their application rows",
      !badObl.length && !badTxn.length,
      badObl.length || badTxn.length
        ? [...badTxn.map((r) => `transaction ${r.id}`), ...badObl.map((r) => `obligation ${r.id}`)].join(", ")
        : `${counts.t} transactions, ${counts.o} obligation rows`
    );

    const overTxn = await q(
      `SELECT t.id FROM vendorTransactions t
         LEFT JOIN (SELECT transactionId, SUM(amount) AS s FROM vendorApplications WHERE status = 'active' GROUP BY transactionId) a ON a.transactionId = t.id
         LEFT JOIN (SELECT refundOfId, SUM(amount) AS s FROM vendorTransactions WHERE type = 'refund' AND status = 'posted' GROUP BY refundOfId) r ON r.refundOfId = t.id
        WHERE COALESCE(a.s, 0) + COALESCE(r.s, 0) > t.amount`,
      {},
      transaction
    );
    const overObl = await q(
      `SELECT o.id FROM invoiceObligations o
         JOIN (SELECT obligationId, SUM(amount) AS s FROM vendorApplications WHERE status = 'active' GROUP BY obligationId) a ON a.obligationId = o.id
        WHERE a.s > o.amount OR o.status <> 'active'`,
      {},
      transaction
    );
    chk(
      6,
      "No payment or credit is used beyond its amount; no obligation is over-settled",
      !overTxn.length && !overObl.length,
      overTxn.length || overObl.length ? [...overTxn.map((r) => `transaction ${r.id}`), ...overObl.map((r) => `obligation ${r.id}`)].join(", ") : "all within limits"
    );

    const cross = await q(
      `SELECT a.id FROM vendorApplications a
         JOIN vendorTransactions t ON t.id = a.transactionId
         JOIN invoiceObligations o ON o.id = a.obligationId
         JOIN invoiceTrackerInvoices i ON i.id = a.invoiceId
        WHERE t.vendorId <> a.vendorId OR o.vendorId <> a.vendorId OR i.vendorId IS NULL OR i.vendorId <> a.vendorId OR o.invoiceId <> a.invoiceId`,
      {},
      transaction
    );
    chk(7, "No application crosses vendors", !cross.length, `${cross.length} found`);

    // 8: each schedule adds up to the total it was last scheduled for (every schedule change keeps the sum).
    const events = await q("SELECT invoiceId, afterJson FROM purchasingEvents WHERE action = 'schedule.changed' ORDER BY id", {}, transaction);
    const lastTotal = new Map();
    events.forEach((e) => {
      const after = json(e.afterJson);
      if (after && Number.isSafeInteger(after.totalCents)) lastTotal.set(e.invoiceId, after.totalCents);
    });
    const schedSums = await q(
      `SELECT it.invoiceId, i.invoiceNumber, i.vendorId, i.isArchived, COALESCE(SUM(o.amount), 0) AS s
         FROM invoiceTerms it JOIN invoiceTrackerInvoices i ON i.id = it.invoiceId
         LEFT JOIN invoiceObligations o ON o.invoiceId = it.invoiceId AND o.status = 'active'
        GROUP BY it.invoiceId, i.invoiceNumber, i.vendorId, i.isArchived`,
      {},
      transaction
    );
    const badSched = schedSums.filter((s) => cents(s.s) !== lastTotal.get(s.invoiceId));
    chk(
      8,
      "Each invoice's active schedule adds up to the total it was scheduled for",
      !badSched.length,
      badSched.length ? badSched.map((s) => s.invoiceNumber).join(", ") : `${schedSums.length} invoices`
    );
    const totals = await invoiceTotals(sequelize, null, transaction);
    const keptBy = await keptTotals(sequelize, null, transaction);
    // An archived invoice's changed total doesn't wait for a decision (R2-3); restored, it waits again.
    const needsResync = schedSums
      .filter((s) => !s.isArchived)
      .map((s) => ({
        invoiceId: s.invoiceId,
        invoiceNumber: s.invoiceNumber,
        vendorId: s.vendorId,
        totalCents: totals.get(s.invoiceId) || 0,
        keptCents: keptBy.get(s.invoiceId) || 0,
        scheduledCents: cents(s.s),
      }))
      .filter((s) => s.totalCents - s.keptCents !== s.scheduledCents)
      .map((s) => ({ ...s, differenceCents: s.totalCents - s.keptCents - s.scheduledCents }));

    const vendorIds = dash.vendors.map((v) => v.vendorId);
    const stmts = await statementLines(vendorIds, transaction);
    const badStmt = dash.vendors.filter((v) => sum(stmts.get(v.vendorId) || [], (l) => l.amountCents) !== v.netCents);
    chk(
      9,
      "Each vendor statement ends at net exposure",
      !badStmt.length,
      badStmt.length ? badStmt.map((v) => v.vendorCode).join(", ") : `${vendorIds.length} vendors`
    );

    const revActive = await q(
      `SELECT DISTINCT t.id, t.number FROM vendorTransactions t JOIN vendorApplications a ON a.transactionId = t.id AND a.status = 'active'
        WHERE t.status <> 'posted' OR t.type = 'refund'`,
      {},
      transaction
    );
    chk(10, "Failed or reversed transactions hold no active applications", !revActive.length, revActive.map((t) => t.number).join(", ") || "none");

    const replay = await aging({ asOf: d, transaction });
    const [future] = await q(
      `SELECT (SELECT COUNT(*) FROM vendorApplications WHERE appliedOn > :d OR reversedOn > :d)
            + (SELECT COUNT(*) FROM invoiceTrackerInvoices i JOIN invoiceTerms it ON it.invoiceId = i.id WHERE i.orderDate > :d) AS n`,
      { d },
      transaction
    );
    chk(
      11,
      "Aging replayed from dated records equals the current outstanding",
      replay.totalCents === dash.outstandingCents,
      `${money(replay.totalCents)} = ${money(dash.outstandingCents)}${Number(future.n) ? `; ${future.n} records are dated after ${d}` : ""}`
    );

    // 12–13 (Release 2): after the payment move the Invoice Tracker's payment fields follow the ledger, and every
    // invoice with a total has a schedule. Before the move the Invoice Tracker owns them: not applicable.
    if (state.moved) {
      const off = summaries(state, d).filter((s) => s.legacyProjection && s.legacyProjection.differences.length);
      chk(
        12,
        "Invoice Tracker payment fields equal the ledger",
        !off.length,
        off.length ? off.map((s) => `${s.invoiceNumber} (${s.legacyProjection.differences.join(", ")})`).join("; ") : `${state.invoices.length} invoices`
      );
      const unscheduled = (
        await q("SELECT i.id, i.invoiceNumber FROM invoiceTrackerInvoices i LEFT JOIN invoiceTerms t ON t.invoiceId = i.id WHERE t.invoiceId IS NULL", {}, transaction)
      ).filter((i) => (totals.get(i.id) || 0) > 0);
      chk(13, "Every invoice with a total has a payment schedule", !unscheduled.length, unscheduled.map((i) => i.invoiceNumber).join(", ") || "all scheduled");
    } else {
      chk(12, "Invoice Tracker payment fields equal the ledger", true, "not applicable until the payment move");
      chk(13, "Every invoice with a total has a payment schedule", true, "not applicable until the payment move");
    }

    return { today: d, ok: checks.every((c) => c.ok), checks, needsResync };
  };

  // ---------- lists ----------

  const STATUSES = ["not_scheduled", "no_balance", "unpaid", "partially_paid", "paid"];

  // Where an invoice's goods are. Every invoice is in exactly one of these; the list's pills use the same facts
  // (arrivalStatus in the frontend's ledger/format.ts): to_inbound holds the Received and Partly inbound ones.
  // A shipper's bill has no goods, so it is in none of them.
  const GOODS_SQL = {
    not_received: `i.inboundStatus = 'pending' AND i.receivedDate IS NULL AND NOT ${shippingReads.isShippingBillSql("i")}`,
    to_inbound: "(i.inboundStatus = 'partial' OR (i.inboundStatus = 'pending' AND i.receivedDate IS NOT NULL))",
    inbound: "i.inboundStatus = 'done'",
  };

  /** How each of these invoices was last paid: Map(invoiceId → { transactionId, number, method, date }). */
  const lastPaymentsOf = async (ids, transaction) => {
    if (!ids.length) return new Map();
    const rows = await q(
      `SELECT a.invoiceId, t.id, t.number, t.method, DATE_FORMAT(t.transactionDate, '%Y-%m-%d') AS date
         FROM vendorApplications a JOIN vendorTransactions t ON t.id = a.transactionId
        WHERE a.invoiceId IN (:ids) AND a.status = 'active' AND t.type = 'payment' ORDER BY t.transactionDate, t.id`,
      { ids },
      transaction
    );
    return new Map(rows.map((r) => [Number(r.invoiceId), { transactionId: Number(r.id), number: r.number, method: r.method || null, date: r.date }]));
  };

  /**
   * Invoice Tracker invoices with ledger figures. Filters: vendorId, status, q, archived, overdue, goods, due, shipping,
   * linked; paging. shipping: "exclude" (the Invoices tab) leaves out the shippers' bills, "only" (the Shipping tab) shows
   * just them, and then a search also finds the invoices they shipped. linked: "no" shows those linked to no invoice.
   * `summary` (the boxes above the list) covers the vendor, search, goods, shipping and archived filters but not the view
   * (status, overdue, totals, due, linked), so the boxes stay the same while someone moves between views; `totals` covers exactly the
   * invoices listed. Archived invoices are never due (R2-3).
   */
  const listInvoices = async (filters = {}, { transaction, scope = od.SHOW_ALL } = {}) => {
    const d = dateOr(filters.asOf, today(), "asOf");
    const page = Math.max(1, Number(filters.page) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(filters.pageSize) || 50));
    if (filters.status && !STATUSES.includes(filters.status)) throw httpError(400, `status must be one of: ${STATUSES.join(", ")}.`, "bad_status");
    // Archived invoices are hidden unless asked for, as in the Invoice Tracker's own list (R2-3).
    const archived = filters.archived || "exclude";
    if (!["include", "exclude", "only"].includes(archived)) throw httpError(400, "archived must be include, exclude or only.", "bad_filter");
    const shipping = filters.shipping === undefined || filters.shipping === "" ? null : filters.shipping;
    if (shipping !== null && !["exclude", "only"].includes(shipping)) throw httpError(400, "shipping must be exclude or only.", "bad_filter");
    const onlyUnlinked = filters.linked !== undefined && filters.linked !== "";
    if (onlyUnlinked && (filters.linked !== "no" || shipping !== "only")) throw httpError(400, "linked must be no, with shipping=only.", "bad_filter");
    const where = ["1 = 1"];
    const r = { ...od.params(scope) };
    if (filters.vendorId) {
      where.push("i.vendorId = :vendorId");
      r.vendorId = Number(filters.vendorId);
    }
    if (filters.q) {
      const shipped = ` OR EXISTS (SELECT 1 FROM invoiceShippingShares sq JOIN invoiceTrackerInvoices gq ON gq.id = sq.invoiceId
                                  WHERE sq.shippingInvoiceId = i.id AND gq.invoiceNumber LIKE :q)`;
      where.push(`(i.invoiceNumber LIKE :q OR i.vendorName LIKE :q${shipping === "only" ? shipped : ""})`);
      r.q = `%${String(filters.q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    }
    if (archived === "exclude") where.push("i.isArchived = 0");
    if (archived === "only") where.push("i.isArchived = 1");
    // Release 5.2 (TT-7): only the invoices whose bill and items differ and that nobody has checked yet.
    const onlyToCheck = filters.totals !== undefined && filters.totals !== "";
    if (onlyToCheck && filters.totals !== "to_check") throw httpError(400, "totals must be to_check.", "bad_filter");
    const dueView = filters.due !== undefined && filters.due !== "" ? filters.due : null;
    if (dueView !== null && !Object.hasOwn(DUE_VIEWS, dueView)) throw httpError(400, `due must be one of: ${Object.keys(DUE_VIEWS).join(", ")}.`, "bad_filter");
    if (filters.goods !== undefined && filters.goods !== "") {
      if (!Object.hasOwn(GOODS_SQL, filters.goods)) throw httpError(400, `goods must be one of: ${Object.keys(GOODS_SQL).join(", ")}.`, "bad_filter");
      where.push(GOODS_SQL[filters.goods]);
    }
    if (shipping) where.push(`${shipping === "exclude" ? "NOT " : ""}${shippingReads.isShippingBillSql("i")}`);
    // Old data hidden (OD-9): a search still says how many old invoices it matched.
    let hiddenOld = 0;
    if (scope.hideOld && filters.q) {
      const [h] = await q(`SELECT COUNT(*) AS n FROM invoiceTrackerInvoices i WHERE ${[...where, ...(onlyToCheck ? [bt.toCheckSql("i")] : [])].join(" AND ")} AND NOT (${od.newInvoice("i")})`, r, transaction);
      hiddenOld = Number(h.n);
    }
    if (scope.hideOld) where.push(od.newInvoice("i"));
    const base = await q(
      `SELECT i.id, i.vendorId, i.vendorName, i.invoiceNumber, i.isArchived, i.paymentStatus, i.shipmentStatus, i.inboundStatus,
              DATE_FORMAT(i.orderDate, '%Y-%m-%d') AS orderDate, DATE_FORMAT(i.receivedDate, '%Y-%m-%d') AS receivedDate,
              DATE_FORMAT(i.paymentDueBy, '%Y-%m-%d') AS paymentDueBy, it.invoiceId IS NOT NULL AS scheduled,
              ${od.oldInvoiceColumn("i", scope)} AS isOld
         FROM invoiceTrackerInvoices i LEFT JOIN invoiceTerms it ON it.invoiceId = i.id
        WHERE ${where.join(" AND ")}`,
      r,
      transaction
    );
    const ids = base.map((b) => b.id);
    const state = await loadState({ invoiceIds: ids.length ? ids : [], transaction });
    const sums = new Map(summaries(state, d).map((s) => [s.invoiceId, s]));
    const totals = await invoiceTotals(sequelize, ids, transaction);
    const toCheck = await totalsToCheckOf(ids, transaction);
    const shippingFor = await shippingReads.shippingForOf(sequelize, ids, { transaction });
    const lastPayments = shipping === "only" ? await lastPaymentsOf(ids, transaction) : null;
    let items = base.map((b) => {
      const s = sums.get(b.id);
      return {
        invoiceId: b.id,
        vendorId: b.vendorId,
        vendorName: b.vendorName,
        invoiceNumber: b.invoiceNumber,
        orderDate: b.orderDate,
        receivedDate: b.receivedDate,
        isArchived: Boolean(b.isArchived),
        shipmentStatus: b.shipmentStatus,
        inboundStatus: b.inboundStatus,
        invoiceTrackerPaymentStatus: b.paymentStatus,
        invoiceTrackerDueBy: b.paymentDueBy,
        scheduled: Boolean(s),
        totalCents: totals.get(b.id) || 0,
        scheduledCents: s ? s.scheduledCents : null,
        needsResync: s ? s.needsResync : false,
        appliedCents: s ? s.appliedCents : 0,
        // What was applied, apart: credits, and payments (with earlier ones from the Invoice Tracker).
        creditedCents: s ? s.appliedByType.creditCents : 0,
        openCents: s ? s.openCents : null,
        heldCents: s ? s.heldCents : 0,
        payableNowCents: s ? s.payableNowCents : null,
        overdueCents: s ? s.overdueCents : 0,
        nextDueDate: s && s.nextDue ? s.nextDue.dueDate : null,
        // Why what is open has no due date yet ("Waiting for received date"); null when it has one or nothing is open.
        nextDueNote: s && s.nextDue ? s.nextDue.dueNote : null,
        // What is due now and what comes up, by amount and date (dueParts.js). Null when nothing can be due.
        due: s && !b.isArchived ? duePartsOf(s.obligations, d) : null,
        status: s ? s.status : "not_scheduled",
        projectedPaymentStatus: s ? s.legacyProjection.paymentStatus : null,
        balanceUnconfirmed: s ? s.balanceUnconfirmed : false,
        // Release 5.2: the bill and the items differ and nobody has checked it yet (the list's "Totals to check" tag).
        totalsToCheck: toCheck.has(b.id),
        // Dec 16: a shipper's bill says which invoices it is for (none: an empty list); null on every other invoice.
        shippingFor: shippingFor.get(Number(b.id)) || null,
        ...(lastPayments ? { lastPayment: lastPayments.get(Number(b.id)) || null } : {}),
        ...(scope.beforeSql ? { old: Boolean(Number(b.isOld)) } : {}),
      };
    });
    const summary = dueSummary(items);
    if (onlyUnlinked) items = items.filter((i) => !i.shippingFor.length);
    if (onlyToCheck) items = items.filter((i) => i.totalsToCheck);
    if (dueView) items = items.filter((i) => i.due && DUE_VIEWS[dueView](i));
    if (filters.status) items = items.filter((i) => i.status === filters.status);
    if (String(filters.overdue) === "true") items = items.filter((i) => i.overdueCents > 0);
    const sort = filters.sort || "orderDate";
    const dir = filters.direction === "asc" ? 1 : -1;
    const keyOf = {
      orderDate: (i) => i.orderDate,
      dueDate: (i) => i.nextDueDate || "9999-12-31",
      open: (i) => i.openCents || 0,
      invoiceNumber: (i) => i.invoiceNumber,
      vendor: (i) => i.vendorName,
    }[sort];
    if (!keyOf) throw httpError(400, "sort must be orderDate, dueDate, open, invoiceNumber or vendor.", "bad_sort");
    items.sort((a, b) => {
      const x = keyOf(a);
      const y = keyOf(b);
      if (x === y) return (a.invoiceId - b.invoiceId) * dir;
      return (x < y ? -1 : 1) * dir;
    });
    return {
      asOf: d,
      page,
      pageSize,
      total: items.length,
      totals: { openCents: sum(items, (i) => i.openCents || 0), heldCents: sum(items, (i) => i.heldCents), overdueCents: sum(items, (i) => i.overdueCents) },
      summary,
      items: items.slice((page - 1) * pageSize, page * pageSize),
      ...(scope.hideOld ? { hiddenOld } : {}),
    };
  };

  /** Release 5.2: which of these invoices have an open totals alert (a Set of ids). Empty before migration 120. */
  const totalsToCheckOf = async (ids, transaction) => {
    if (!ids.length) return new Set();
    try {
      const rows = await q(`SELECT i.id FROM invoiceTrackerInvoices i WHERE i.id IN (:ids) AND ${bt.toCheckSql("i")}`, { ids }, transaction);
      return new Set(rows.map((r) => Number(r.id)));
    } catch (error) {
      if ((error?.parent?.code || error?.original?.code) === "ER_NO_SUCH_TABLE") return new Set();
      throw error;
    }
  };

  /** Where a moved application went (movedTo) or came from (movedFrom), FB-013; nothing for any other application. */
  const movedOf = (a) => ({
    ...(a.movedToInvoiceId ? { movedTo: { invoiceId: a.movedToInvoiceId, invoiceNumber: a.movedToInvoiceNumber } } : {}),
    ...(a.movedFromInvoiceId ? { movedFrom: { invoiceId: a.movedFromInvoiceId, invoiceNumber: a.movedFromInvoiceNumber } } : {}),
  });

  /** One invoice: summary, every schedule version, applications, holds, terms, items. */
  /** Whether one invoice is old (entered before the cut-off), when a cut-off is known; else undefined. */
  const isOldInvoice = async (id, scope, transaction) => {
    if (!scope.beforeSql) return undefined;
    const [row] = await q(`SELECT ${od.oldInvoiceColumn("i", scope)} AS isOld FROM invoiceTrackerInvoices i WHERE i.id = :id`, { id, ...od.params(scope) }, transaction);
    return row ? Boolean(Number(row.isOld)) : undefined;
  };

  /**
   * Dec 16: the shipping of one invoice (shared/shipping.js).
   * - forInvoices: on a shipper's bill, the invoices it is for, none being an empty list (then the rest is empty); null
   *   on every other invoice;
   * - onBill: shipping on the vendor's own bill, goods and shipping apart, with the payments made for the shipping;
   * - others: shipping by someone else: each shipper's bill with this invoice's share, what is paid of that share, the
   *   bill's own figures and payments, and the other invoices it covers.
   */
  const shippingOf = async (id, summary, { asOf, transaction }) => {
    const forInvoices = (await shippingReads.shippingForOf(sequelize, [id], { transaction })).get(id) || null;
    if (forInvoices) return { forInvoices, onBill: null, others: [] };
    let onBill = null;
    if (summary.scheduled) {
      const [row] = await q("SELECT shippingAmount FROM invoiceTrackerInvoices WHERE id = :id", { id }, transaction);
      const payments = await shippingReads.shippingPaymentsOf(sequelize, id, { transaction });
      const split = shippingReads.splitOf({
        totalCents: summary.scheduledCents,
        shippingCents: cents(row.shippingAmount),
        appliedCents: summary.appliedCents,
        markedCents: sum(payments, (p) => p.amountCents),
      });
      if (split) onBill = { ...split, payments };
    }
    const links = await shippingReads.billsFor(sequelize, id, { transaction });
    const billIds = links.map((l) => l.billId);
    if (!billIds.length) return { forInvoices: null, onBill, others: [] };
    const bills = new Map(summaries(await loadState({ invoiceIds: billIds, transaction }), dateOr(asOf, today(), "asOf")).map((s) => [s.invoiceId, s]));
    const covers = await shippingReads.shippingForOf(sequelize, billIds, { transaction });
    const paid = await q(
      `SELECT a.invoiceId, t.id, t.number, t.method, SUM(a.amount) AS amount, DATE_FORMAT(MAX(t.transactionDate), '%Y-%m-%d') AS date
         FROM vendorApplications a JOIN vendorTransactions t ON t.id = a.transactionId
        WHERE a.invoiceId IN (:ids) AND a.status = 'active' GROUP BY a.invoiceId, t.id, t.number, t.method ORDER BY t.id`,
      { ids: billIds },
      transaction
    );
    const notes = new Map((await q("SELECT id, notes FROM invoiceTrackerInvoices WHERE id IN (:ids)", { ids: billIds }, transaction)).map((n) => [Number(n.id), n.notes || null]));
    const vendorsBy = await vendorRows([...new Set([...bills.values()].map((b) => b.vendorId))], transaction);
    const others = links
      .filter((l) => bills.has(l.billId))
      .map((l) => {
        const b = bills.get(l.billId);
        const vendor = vendorsBy.get(b.vendorId);
        return {
          billId: l.billId,
          billNumber: b.invoiceNumber,
          vendorId: b.vendorId,
          vendorName: vendor ? vendor.name : b.vendorName,
          vendorCode: vendor ? vendorCode(vendor) : null,
          shareCents: l.shareCents,
          // A bill paid in part counts the same part of each share as paid.
          sharePaidCents: b.scheduledCents > 0 ? Math.round((l.shareCents * b.appliedCents) / b.scheduledCents) : 0,
          totalCents: b.scheduledCents,
          openCents: b.openCents,
          payableNowCents: b.payableNowCents,
          status: b.status,
          overdue: b.overdueCents > 0,
          dueDate: b.nextDue ? b.nextDue.dueDate : null,
          note: notes.get(l.billId) || null,
          payments: paid.filter((p) => Number(p.invoiceId) === l.billId).map((p) => ({ transactionId: Number(p.id), number: p.number, method: p.method || null, date: p.date, amountCents: cents(p.amount) })),
          otherInvoices: (covers.get(l.billId) || []).filter((c) => c.invoiceId !== id),
        };
      });
    return { forInvoices: null, onBill, others };
  };

  // Opened by link it always shows, old or not (OD-10); `old` lets the page say so.
  const invoiceDetail = async (invoiceId, { asOf, includeUnitPrices = false, transaction, scope = od.SHOW_ALL } = {}) => {
    const id = Number(invoiceId);
    const summary = await invoiceSummary(id, { asOf, transaction });
    const old = await isOldInvoice(id, scope, transaction);
    const all = await q(`SELECT ${OBLIGATION_COLUMNS} FROM invoiceObligations o WHERE o.invoiceId = :id ORDER BY o.scheduleVersion, o.seq`, { id }, transaction);
    const apps = await q(
      `SELECT a.id, a.transactionId, t.number, t.type, a.obligationId, a.amount, a.status, DATE_FORMAT(a.appliedOn, '%Y-%m-%d') AS appliedOn,
              DATE_FORMAT(a.reversedOn, '%Y-%m-%d') AS reversedOn, a.reversalMode, a.reversalReason,
              (SELECT r.invoiceId FROM vendorApplications r WHERE r.replacesId = a.id AND r.invoiceId <> a.invoiceId ORDER BY r.id LIMIT 1) AS movedToInvoiceId,
              (SELECT ri.invoiceNumber FROM vendorApplications r JOIN invoiceTrackerInvoices ri ON ri.id = r.invoiceId
                WHERE r.replacesId = a.id AND r.invoiceId <> a.invoiceId ORDER BY r.id LIMIT 1) AS movedToInvoiceNumber,
              p.invoiceId AS movedFromInvoiceId, pi.invoiceNumber AS movedFromInvoiceNumber
         FROM vendorApplications a JOIN vendorTransactions t ON t.id = a.transactionId LEFT JOIN vendorApplications p ON p.id = a.replacesId AND p.invoiceId <> a.invoiceId
         LEFT JOIN invoiceTrackerInvoices pi ON pi.id = p.invoiceId
        WHERE a.invoiceId = :id ORDER BY a.id`,
      { id },
      transaction
    );
    const holds = await q(`SELECT ${HOLD_COLUMNS} FROM paymentHolds WHERE invoiceId = :id ORDER BY id`, { id }, transaction);
    const items = await q(
      `SELECT sku, itemName, quantity, unitPrice, addedRetroactively, retroactivelyAddedAt FROM invoiceTrackerInvoiceItems
        WHERE invoiceId = :id ORDER BY id`,
      { id },
      transaction
    );
    let kept = [];
    if (summary.scheduled) {
      kept = await q(
        `SELECT k.id, k.amount, k.invoiceTotal, k.scheduledTotal, k.reason, k.status, k.createdAt, k.cancelledAt, k.cancelReason,
                COALESCE(c.name, c.username) AS createdByName, COALESCE(x.name, x.username) AS cancelledByName
           FROM invoiceKeptDifferences k LEFT JOIN Users c ON c.id = k.createdBy LEFT JOIN Users x ON x.id = k.cancelledBy
          WHERE k.invoiceId = :id ORDER BY k.id`,
        { id },
        transaction
      );
    }
    // Release 5.2: the bill's total against the items, its checks and changes (null before migration 120).
    const billTotal = await bt.billTotalView(sequelize, id, { transaction });
    const shipping = await shippingOf(id, summary, { asOf, transaction });
    const marked = new Set(shipping.onBill ? shipping.onBill.payments.map((p) => p.applicationId) : []);
    return {
      ...summary,
      ...(old === undefined ? {} : { old }),
      billTotal,
      shipping,
      scheduleHistory: all.map((o) => shapeObligation(o, 0)).map(({ appliedCents, openCents, ...o }) => o),
      applications: apps.map((a) => ({
        id: a.id,
        transactionId: a.transactionId,
        transactionNumber: a.number,
        transactionType: a.type,
        obligationId: a.obligationId,
        amountCents: cents(a.amount),
        status: a.status,
        appliedOn: a.appliedOn,
        reversedOn: a.reversedOn,
        reversalMode: a.reversalMode,
        reversalReason: a.reversalReason,
        ...(marked.has(Number(a.id)) ? { shipping: true } : {}),
        ...movedOf(a),
      })),
      allHolds: holds.map(shapeHold),
      // Decisions on a changed total (R2-5): differences kept out of what is owed, active and cancelled.
      keptDifferences: kept.map((k) => ({
        id: k.id,
        amountCents: cents(k.amount),
        invoiceTotalCents: cents(k.invoiceTotal),
        scheduledCents: cents(k.scheduledTotal),
        reason: k.reason,
        status: k.status,
        createdAt: k.createdAt,
        createdByName: k.createdByName || null,
        cancelledAt: k.cancelledAt,
        cancelReason: k.cancelReason,
        cancelledByName: k.cancelledByName || null,
      })),
      items: items.map((i) => ({
        sku: i.sku,
        itemName: i.itemName,
        quantity: i.quantity,
        // Added later with the Invoice Tracker's retroactive items button (after the invoice was received).
        addedLater: Boolean(i.addedRetroactively),
        addedLaterAt: i.addedRetroactively ? i.retroactivelyAddedAt : null,
        ...(includeUnitPrices ? { unitPriceCents: cents(i.unitPrice), lineTotalCents: cents(i.unitPrice) * i.quantity } : {}),
      })),
    };
  };

  /** Payments, credits, refunds and legacy settlements with figures from rows. */
  const listTransactions = async (filters = {}, { transaction, scope = od.SHOW_ALL } = {}) => {
    const page = Math.max(1, Number(filters.page) || 1);
    const pageSize = Math.min(500, Math.max(1, Number(filters.pageSize) || 50));
    const where = ["1 = 1"];
    const r = { ...od.params(scope) };
    if (scope.hideOld) where.push(od.visibleTransaction("t"));
    if (filters.vendorId) {
      where.push("t.vendorId = :vendorId");
      r.vendorId = Number(filters.vendorId);
    }
    if (filters.type) {
      const types = String(filters.type).split(",");
      if (types.some((t) => !["payment", "credit_memo", "refund", "legacy_settlement"].includes(t))) throw httpError(400, "Unknown type.", "bad_type");
      where.push("t.type IN (:types)");
      r.types = types;
    }
    if (filters.status) {
      where.push("t.status = :status");
      r.status = String(filters.status);
    }
    if (filters.from) {
      where.push("t.transactionDate >= :from");
      r.from = dateOr(filters.from, null, "from");
    }
    if (filters.to) {
      where.push("t.transactionDate <= :to");
      r.to = dateOr(filters.to, null, "to");
    }
    const [{ n }] = await q(`SELECT COUNT(*) AS n FROM vendorTransactions t WHERE ${where.join(" AND ")}`, r, transaction);
    const rows = await q(
      `SELECT ${txnColumns("t")},
              v.name AS vendorName, COALESCE(a.s, 0) AS appliedSum, COALESCE(rf.s, 0) AS refundedSum,
              ${od.oldTransactionColumn("t", scope)} AS isOld
         FROM vendorTransactions t JOIN invoiceTrackerVendors v ON v.id = t.vendorId
         LEFT JOIN (SELECT transactionId, SUM(amount) AS s FROM vendorApplications WHERE status = 'active' GROUP BY transactionId) a ON a.transactionId = t.id
         LEFT JOIN (SELECT refundOfId, SUM(amount) AS s FROM vendorTransactions WHERE type = 'refund' AND status = 'posted' GROUP BY refundOfId) rf ON rf.refundOfId = t.id
        WHERE ${where.join(" AND ")}
        ORDER BY t.transactionDate DESC, t.id DESC
        LIMIT :limit OFFSET :offset`,
      { ...r, limit: pageSize, offset: (page - 1) * pageSize },
      transaction
    );
    return {
      page,
      pageSize,
      total: Number(n),
      items: rows.map((row) => ({
        ...shapeTransaction(row, cents(row.appliedSum), cents(row.refundedSum)),
        vendorName: row.vendorName,
        ...(scope.beforeSql ? { old: Boolean(Number(row.isOld)) } : {}),
      })),
    };
  };

  /** One transaction with its applications and links. Opened by link it always shows (OD-10); `old` says if it is. */
  const transactionDetail = async (transactionId, { transaction, scope = od.SHOW_ALL } = {}) => {
    const id = Number(transactionId);
    const [row] = await q(
      `SELECT ${txnColumns("t")}, ${od.oldTransactionColumn("t", scope)} AS isOld FROM vendorTransactions t WHERE t.id = :id`,
      { id, ...od.params(scope) },
      transaction
    );
    if (!row) throw httpError(404, "Transaction not found.", "transaction_not_found");
    const apps = await q(
      `SELECT a.id, a.obligationId, a.invoiceId, i.invoiceNumber, a.amount, a.status, DATE_FORMAT(a.appliedOn, '%Y-%m-%d') AS appliedOn,
              DATE_FORMAT(a.reversedOn, '%Y-%m-%d') AS reversedOn, a.reversalMode, a.reversalReason,
              (SELECT r.invoiceId FROM vendorApplications r WHERE r.replacesId = a.id AND r.invoiceId <> a.invoiceId ORDER BY r.id LIMIT 1) AS movedToInvoiceId,
              (SELECT ri.invoiceNumber FROM vendorApplications r JOIN invoiceTrackerInvoices ri ON ri.id = r.invoiceId
                WHERE r.replacesId = a.id AND r.invoiceId <> a.invoiceId ORDER BY r.id LIMIT 1) AS movedToInvoiceNumber,
              p.invoiceId AS movedFromInvoiceId, pi.invoiceNumber AS movedFromInvoiceNumber
         FROM vendorApplications a JOIN invoiceTrackerInvoices i ON i.id = a.invoiceId LEFT JOIN vendorApplications p ON p.id = a.replacesId AND p.invoiceId <> a.invoiceId
         LEFT JOIN invoiceTrackerInvoices pi ON pi.id = p.invoiceId
        WHERE a.transactionId = :id ORDER BY a.id`,
      { id },
      transaction
    );
    // Its refunds, undone ones too (R3-5: the page lists them so one recorded in error can be found and undone).
    const refundRows = await q(
      `SELECT id, number, amount, status, DATE_FORMAT(transactionDate, '%Y-%m-%d') AS date, DATE_FORMAT(reversedOn, '%Y-%m-%d') AS reversedOn
         FROM vendorTransactions WHERE refundOfId = :id AND type = 'refund' ORDER BY id`,
      { id },
      transaction
    );
    const refundedCents = sum(refundRows.filter((r) => r.status === "posted"), (r) => cents(r.amount));
    const [source] = row.refundOfId ? await q("SELECT number FROM vendorTransactions WHERE id = :id", { id: row.refundOfId }, transaction) : [];
    const links = await q("SELECT targetType, targetId, amount, note FROM vendorTransactionLinks WHERE transactionId = :id ORDER BY id", { id }, transaction);
    const [vendor] = await q("SELECT name FROM invoiceTrackerVendors WHERE id = :vendorId", { vendorId: row.vendorId }, transaction);
    const applied = sum(apps.filter((a) => a.status === "active"), (a) => cents(a.amount));
    return {
      ...shapeTransaction(row, applied, refundedCents),
      ...(scope.beforeSql ? { old: Boolean(Number(row.isOld)) } : {}),
      vendorName: vendor ? vendor.name : null,
      refundOfNumber: source ? source.number : null,
      refunds: refundRows.map((r) => ({ id: r.id, number: r.number, amountCents: cents(r.amount), status: r.status, date: r.date, reversedOn: r.reversedOn })),
      applications: apps.map(({ movedToInvoiceId, movedToInvoiceNumber, movedFromInvoiceId, movedFromInvoiceNumber, ...a }) => ({
        ...a,
        amountCents: cents(a.amount),
        amount: undefined,
        ...movedOf({ movedToInvoiceId, movedToInvoiceNumber, movedFromInvoiceId, movedFromInvoiceNumber }),
      })),
      links: links.map((l) => ({ targetType: l.targetType, targetId: l.targetId, amountCents: l.amount === null ? null : cents(l.amount), note: l.note })),
    };
  };

  return {
    today,
    loadState,
    openRowsOf,
    invoiceSummary,
    invoiceSummaries,
    vendorOpenLines,
    invoiceDetail,
    vendorBalance,
    dashboard,
    aging,
    statement,
    controls,
    listInvoices,
    listTransactions,
    transactionDetail,
  };
};

module.exports = { createLedgerQueries, projectLegacy };
