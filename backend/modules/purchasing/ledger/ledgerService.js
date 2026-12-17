"use strict";

// LedgerService: the one write path for money and schedules (addendum §4, ADR 003/004/006/012).
//
// Every command:
//   1. runs through runCommand (idempotent by request id, READ COMMITTED, deadlock retry);
//   2. locks the vendor row first, then invoices (id ascending), obligations, transactions;
//   3. validates against sums of rows (open = amount − Σ active applications), never stored counters;
//   4. writes rows; nothing financial is updated in place except statuses and recalculated counters;
//   5. recalculates every touched counter with SUM over its rows (CHECK constraints guard each row);
//   6. writes an audit event in the same transaction.
// It writes the Invoice Tracker's legacy payment columns only through projection.js, and only after the payment
// move (Release 2); before it, never.

const { QueryTypes } = require("sequelize");
const { toDecimal } = require("../shared/money");
const { runCommand, recordEvent, httpError } = require("../shared/db");
const { todayNY, businessDate, isDate, addDays, daysBetween } = require("./dates");
const { projectTouched } = require("./projection");
const terms = require("./terms");
const vendorTerms = require("./vendorTerms");
const {
  cents,
  json,
  sum,
  select,
  exec,
  byDue,
  holdAllocation,
  invoiceTotals,
  keptTotals,
  lockVendor: lockVendorRow,
  lockInvoices: lockInvoicesRow,
  loadObligations,
  loadActiveHolds,
  loadTransactions,
  unappliedOf,
  recalcObligations,
  recalcTransactions,
  HOLD_COLUMNS,
  INVOICE_COLUMNS,
  shapeHold,
} = require("./core");
const { planVendor } = require("./creditBucket");
const { loadCreditLimitData, countedInvoiceIds } = require("./creditLimitData");
const { planFollow, LEFT_ALONE } = require("./followTerms");
const shippingReads = require("../shared/shipping");

// The credit limit decides what is due (docs/purchasing/build/CREDIT-BUCKET-PLAN.md, Part B). Every command remembers
// the vendors it locked; before it commits, the rule runs for each of them (settleCreditLimit), so dates and oldest-first
// money always follow the last change. Keyed by transaction: commands sharing one (within) share the list.
const vendorsTouched = new WeakMap();
const markVendor = (transaction, vendorId) => {
  if (!transaction) return;
  if (!vendorsTouched.has(transaction)) vendorsTouched.set(transaction, new Set());
  vendorsTouched.get(transaction).add(Number(vendorId));
};
const drainVendors = (transaction) => {
  const set = vendorsTouched.get(transaction);
  vendorsTouched.delete(transaction);
  return set ? [...set].sort((a, b) => a - b) : [];
};
/** Locks the vendor row (core's lock protocol) and remembers it for the credit-limit rule. */
const lockVendor = async (sequelize, transaction, vendorId) => {
  const vendor = await lockVendorRow(sequelize, transaction, vendorId);
  markVendor(transaction, vendor.id);
  return vendor;
};
/** Locks invoices (core's lock protocol) and remembers their vendors: a new invoice, a schedule, hold or total change moves the bucket too. */
const lockInvoices = async (sequelize, transaction, ids) => {
  const invoices = await lockInvoicesRow(sequelize, transaction, ids);
  invoices.forEach((inv) => markVendor(transaction, inv.vendorId));
  return invoices;
};
const RULE_KEY = "credit_limit_rule";
const PIN_MARKED_PAID = "Marked paid";
const PIN_SHIPPING = "Shipping on this invoice";

// bank_transfer: added Dec 10 (migration 140 widens the vt_method check to match).
const METHODS = ["ach", "wire", "check", "card", "zelle", "cash", "other", "bank_transfer"];
const HOLD_REASONS = ["missing", "damaged", "price", "disputed_total", "pending_credit", "pending_approval", "other"];
const NUMBER_PREFIX = { payment: "PAY", credit_memo: "CR", refund: "RF", legacy_settlement: "LS" };

const money = (c) => {
  const neg = c < 0;
  const s = (Math.abs(c) / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${neg ? "-" : ""}$${s}`;
};

// ---------- input validation ----------

const idOf = (value, label) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, `${label} is required.`, "bad_id");
  return n;
};
const optionalId = (value, label) => (value === undefined || value === null || value === "" ? null : idOf(value, label));

const positiveCents = (value, label = "amountCents") => {
  const n = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw httpError(400, `${label} must be a whole number of cents greater than zero.`, "bad_amount");
  }
  return n;
};

const textOf = (value, max, label, { required = false, min = 0 } = {}) => {
  const s = value === undefined || value === null ? "" : String(value).trim();
  if (required && s.length < Math.max(1, min)) {
    throw httpError(400, `${label} is required${min > 1 ? ` (at least ${min} characters)` : ""}.`, `${label.toLowerCase().replace(/\s+/g, "_")}_required`);
  }
  if (s.length > max) throw httpError(400, `${label} is too long (${max} characters at most).`, "too_long");
  return s || null;
};

const methodOf = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const m = String(value).trim().toLowerCase();
  if (!METHODS.includes(m)) throw httpError(400, `Method must be one of: ${METHODS.join(", ")}.`, "bad_method");
  return m;
};

const allocationList = (allocations) => {
  if (allocations === undefined || allocations === null) return [];
  if (!Array.isArray(allocations)) throw httpError(400, "allocations must be a list.", "bad_allocations");
  if (allocations.length > 500) throw httpError(400, "At most 500 allocations per command.", "bad_allocations");
  return allocations.map((a, i) => {
    if (!a || typeof a !== "object") throw httpError(400, `Allocation ${i + 1} is invalid.`, "bad_allocations");
    const obligationId = optionalId(a.obligationId, "obligationId");
    const invoiceId = optionalId(a.invoiceId, "invoiceId");
    if (Boolean(obligationId) === Boolean(invoiceId)) {
      throw httpError(400, `Allocation ${i + 1} needs either an obligationId or an invoiceId.`, "bad_allocations");
    }
    return { obligationId, invoiceId, amountCents: positiveCents(a.amountCents, `Allocation ${i + 1} amountCents`) };
  });
};

// ---------- the service ----------

/**
 * createLedgerService({ sequelize, authority?, today?, faults? })
 * - authority: the write-authority registry; when given, the first record of each kind is noted (ADR 016).
 * - today: () => 'YYYY-MM-DD' business date (New York); injectable for tests.
 * - faults: test-only hooks, { '<command>.<stage>': async () => { throw ... } }, to prove rollback.
 */
const createLedgerService = (options) => {
  const { sequelize, authority = null, today = () => todayNY(), faults = null, clock = () => new Date(), transaction: bound = null } = options;
  const q = (sql, replacements, transaction) => select(sequelize, sql, replacements, transaction);
  const run = (sql, replacements, transaction) => exec(sequelize, sql, replacements, transaction);
  const insert = async (sql, replacements, transaction) => {
    const [id] = await sequelize.query(sql, { replacements, transaction, type: QueryTypes.INSERT });
    return id;
  };
  const fault = async (stage) => {
    if (faults && typeof faults[stage] === "function") await faults[stage]();
  };

  const command = (name, input, actor, fn) => {
    const { requestId, ...payload } = input || {};
    const userId = actor?.id || null;
    return runCommand(sequelize, { requestId, command: `ledger.${name}`, payload, userId, transaction: bound }, async (transaction) => {
      const ctx = { requestId, userId, actor: actor || null, settled: new Set() };
      const result = await fn(transaction, ctx);
      // The credit limit decides what is due: worked out again for every vendor this command touched (Part B).
      for (const vendorId of drainVendors(transaction)) {
        // eslint-disable-next-line no-await-in-loop
        if (!ctx.settled.has(vendorId)) await settleCreditLimit(transaction, ctx, vendorId);
      }
      // After the payment move the Invoice Tracker's payment fields follow the ledger, in the same transaction.
      // Before it, nothing is written (projection.js).
      const projected = await projectTouched(sequelize, transaction, { now: clock });
      for (const p of projected) {
        // eslint-disable-next-line no-await-in-loop
        await event(transaction, ctx, {
          action: "invoice.payment_fields_projected",
          entityType: "invoice",
          entityId: p.invoiceId,
          vendorId: p.vendorId,
          invoiceId: p.invoiceId,
          before: p.before,
          after: p.after,
        });
      }
      return result;
    });
  };

  const event = (transaction, ctx, e) => recordEvent(sequelize, transaction, { ...e, userId: ctx.userId, requestId: ctx.requestId });

  const markFirstRecord = async (writeType, transaction) => {
    if (!authority) return;
    const [row] = await q("SELECT firstNewRecordAt FROM purchasingAuthority WHERE writeType = :writeType", { writeType }, transaction);
    if (row && !row.firstNewRecordAt) await authority.recordFirstNewRecord(writeType, transaction);
  };

  const assertNotBackdated = (date, ctx, what) => {
    if (date < today() && ctx.actor?.role !== "admin") {
      throw httpError(403, `${what} dated before today needs the owner's approval (an admin).`, "backdating_requires_owner");
    }
  };

  // New payments and credits need a usable vendor (Package V: 404, 409 vendor_inactive or vendor_merged).
  // Refunds, allocations and reversals of existing money stay possible for inactive vendors.

  /** Non-locking lookup of an invoice's vendor, used only to know which vendor row to lock first. */
  const vendorOfInvoice = async (invoiceId, transaction) => {
    const [row] = await q("SELECT id, vendorId FROM invoiceTrackerInvoices WHERE id = :id", { id: invoiceId }, transaction);
    if (!row) throw httpError(404, "Invoice not found.", "invoice_not_found");
    if (!row.vendorId) throw httpError(409, "This invoice has no vendor.", "no_vendor");
    return row.vendorId;
  };

  /** Locks vendor then invoice; refuses if the invoice moved to another vendor in between. */
  const lockInvoiceForCommand = async (invoiceId, transaction) => {
    const vendorId = await vendorOfInvoice(invoiceId, transaction);
    const vendor = await lockVendor(sequelize, transaction, vendorId);
    const invoice = (await lockInvoices(sequelize, transaction, [invoiceId])).get(invoiceId);
    if (!invoice || invoice.vendorId !== vendorId) {
      throw httpError(409, "The invoice changed vendor while this ran. Try again.", "invoice_changed");
    }
    return { vendor, invoice };
  };

  const loadTerms = async (invoiceId, transaction, { lock = false } = {}) => {
    const [row] = await q(
      `SELECT invoiceId, vendorId, agreementId, termsJson, DATE_FORMAT(basisDate, '%Y-%m-%d') AS basisDate, source, capturedAt, capturedBy
         FROM invoiceTerms WHERE invoiceId = :invoiceId ${lock ? "FOR UPDATE" : ""}`,
      { invoiceId },
      transaction
    );
    return row ? { ...row, terms: json(row.termsJson) } : null;
  };

  const requireTerms = async (invoiceId, transaction) => {
    const t = await loadTerms(invoiceId, transaction, { lock: true });
    if (!t) throw httpError(409, "This invoice has no payment schedule yet. Capture its terms first.", "not_scheduled");
    return t;
  };

  /** Business date of the latest schedule change of the invoice (or its order date). */
  const lastScheduleDate = async (invoice, transaction) => {
    const [row] = await q(
      "SELECT afterJson FROM purchasingEvents WHERE invoiceId = :id AND action = 'schedule.changed' ORDER BY id DESC LIMIT 1",
      { id: invoice.id },
      transaction
    );
    const after = row ? json(row.afterJson) : null;
    if (!after || after.cause === "capture" || after.cause === "override") return invoice.orderDate;
    return after.effectiveOn > invoice.orderDate ? after.effectiveOn : invoice.orderDate;
  };

  /**
   * Decision R2-3: an invoice archived in the Invoice Tracker is out of what is owed, so Purchasing puts no new payment,
   * credit, hold or schedule on it (the money would vanish from every balance). Money already on it can still be moved
   * off or reversed. Restoring it in the Invoice Tracker lifts this.
   */
  const refuseArchived = (invoice) => {
    if (invoice && invoice.isArchived) {
      throw httpError(
        409,
        `Invoice ${invoice.invoiceNumber} is archived in the Invoice Tracker. Restore it there to pay, credit, hold or reschedule it.`,
        "invoice_archived"
      );
    }
  };

  // ---------- allocations (shared by payments, credits, allocate, legacy settlements) ----------

  /**
   * Locks the invoices the allocations touch (after the vendor), then their active lines; refuses other vendors and
   * archived invoices (except those in archivedOk: the invoice money is moved off).
   */
  const prepareAllocations = async (transaction, vendorId, list, { archivedOk = [] } = {}) => {
    const oblIds = list.filter((a) => a.obligationId).map((a) => a.obligationId);
    const oblInfo = oblIds.length
      ? await q("SELECT id, invoiceId, vendorId FROM invoiceObligations WHERE id IN (:ids)", { ids: oblIds }, transaction)
      : [];
    const known = new Map(oblInfo.map((o) => [o.id, o]));
    oblIds.forEach((id) => {
      if (!known.has(id)) throw httpError(404, `Schedule line ${id} not found.`, "obligation_not_found");
    });
    const invoiceIds = [...new Set([...list.filter((a) => a.invoiceId).map((a) => a.invoiceId), ...oblInfo.map((o) => o.invoiceId)])];
    const invoices = await lockInvoices(sequelize, transaction, invoiceIds);
    invoiceIds.forEach((id) => {
      const inv = invoices.get(id);
      if (!inv) throw httpError(404, `Invoice ${id} not found.`, "invoice_not_found");
      if (inv.vendorId !== vendorId) {
        throw httpError(409, `Invoice ${inv.invoiceNumber} belongs to another vendor. Allocations can't cross vendors.`, "cross_vendor");
      }
      if (!archivedOk.includes(id)) refuseArchived(inv);
    });
    const rows = await loadObligations(sequelize, transaction, invoiceIds, { lock: true });
    const holds = await loadActiveHolds(sequelize, transaction, invoiceIds);
    return { invoices, rows, holds };
  };

  /**
   * By invoice: spread over its open lines, earliest due first, amounts not on hold before held ones.
   * By obligation: as given. Mirrors the reference engine's expandAlloc exactly.
   */
  const expandAllocations = (list, { invoices, rows, holds }) => {
    const out = [];
    list.forEach((a) => {
      if (a.obligationId) {
        out.push({ obligationId: a.obligationId, amountCents: a.amountCents });
        return;
      }
      const invRows = rows.filter((r) => r.invoiceId === a.invoiceId).sort(byDue);
      const ha = holdAllocation(invRows, holds.filter((h) => h.invoiceId === a.invoiceId));
      let left = a.amountCents;
      [false, true].forEach((useHeld) => {
        invRows.forEach((o) => {
          if (left <= 0) return;
          const pending = sum(out.filter((x) => x.obligationId === o.id), (x) => x.amountCents);
          const room = o.openCents - pending - (useHeld ? 0 : ha.byObligation.get(o.id) || 0);
          const take = Math.min(left, Math.max(0, room));
          if (take > 0) {
            out.push({ obligationId: o.id, amountCents: take });
            left -= take;
          }
        });
      });
      if (left > 0) {
        const inv = invoices.get(a.invoiceId);
        throw httpError(
          409,
          `Invoice ${inv.invoiceNumber} has only ${money(a.amountCents - left)} open; ${money(a.amountCents)} was entered.`,
          "exceeds_open"
        );
      }
    });
    return out;
  };

  const applyAllocations = async (transaction, ctx, txn, expanded, rows, date, { replacesId = null, pinReason = null, shipping = false } = {}) => {
    if (!expanded.length) return [];
    if (txn.status !== "posted") throw httpError(409, `${txn.number} is ${txn.status} and can't be applied.`, "not_posted");
    if (txn.type === "refund") throw httpError(409, "A refund can't be applied to invoices.", "refund_not_applicable");
    const avail = txn.type === "legacy_settlement" ? txn.amountCents - txn.appliedCents : unappliedOf(txn);
    const total = sum(expanded, (x) => x.amountCents);
    if (total > avail) {
      throw httpError(409, `${txn.number} has ${money(avail)} available; the allocations total ${money(total)}.`, "exceeds_unapplied");
    }
    const open = new Map(rows.map((r) => [r.id, r]));
    const created = [];
    for (const x of expanded) {
      const o = open.get(x.obligationId);
      if (!o || o.status !== "active") throw httpError(409, "That schedule line is no longer active.", "obligation_inactive");
      if (o.vendorId !== txn.vendorId) throw httpError(409, "Allocations can't cross vendors.", "cross_vendor");
      if (x.amountCents > o.openCents) {
        throw httpError(409, `Allocation of ${money(x.amountCents)} exceeds the open ${money(o.openCents)} on that line.`, "exceeds_open");
      }
      // eslint-disable-next-line no-await-in-loop
      // pinReason (CB-7) is only ever given while the credit-limit rule is on, so after migration 150.
      const id = await insert(
        `INSERT INTO vendorApplications (transactionId, obligationId, invoiceId, vendorId, amount, appliedOn, status, replacesId, ${pinReason ? "pinReason, " : ""}requestId, createdBy)
         VALUES (:txn, :obl, :inv, :vendor, :amount, :date, 'active', :replacesId, ${pinReason ? ":pinReason, " : ""}:requestId, :userId)`,
        {
          replacesId,
          pinReason,
          txn: txn.id,
          obl: o.id,
          inv: o.invoiceId,
          vendor: txn.vendorId,
          amount: toDecimal(x.amountCents),
          date,
          requestId: ctx.requestId,
          userId: ctx.userId,
        },
        transaction
      );
      o.openCents -= x.amountCents;
      // "Pay shipping" (migration 160): a mark only; the payment itself counts like any other.
      // eslint-disable-next-line no-await-in-loop
      if (shipping) await run("INSERT INTO invoiceShippingPayments (applicationId) VALUES (:id)", { id }, transaction);
      created.push({
        id,
        transactionId: txn.id,
        obligationId: o.id,
        invoiceId: o.invoiceId,
        amountCents: x.amountCents,
        appliedOn: date,
        ...(replacesId ? { replacesId } : {}),
        ...(pinReason ? { pinReason } : {}),
        ...(shipping ? { shipping: true } : {}),
      });
    }
    return created;
  };

  const insertTransaction = async (transaction, ctx, t) => {
    const id = await insert(
      `INSERT INTO vendorTransactions (vendorId, type, status, amount, transactionDate, method, reference, memoNumber, categoryCode,
                                       reason, refundOfId, sourceInvoiceId, isLegacy, requestId, createdBy)
       VALUES (:vendorId, :type, 'posted', :amount, :date, :method, :reference, :memoNumber, :categoryCode,
               :reason, :refundOfId, :sourceInvoiceId, :isLegacy, :requestId, :userId)`,
      {
        vendorId: t.vendorId,
        type: t.type,
        amount: toDecimal(t.amountCents),
        date: t.date,
        method: t.method || null,
        reference: t.reference || null,
        memoNumber: t.memoNumber || null,
        categoryCode: t.categoryCode || null,
        reason: t.reason || null,
        refundOfId: t.refundOfId || null,
        sourceInvoiceId: t.sourceInvoiceId || null,
        isLegacy: t.isLegacy ? 1 : 0,
        requestId: ctx.requestId,
        userId: ctx.userId,
      },
      transaction
    );
    await run(
      "UPDATE vendorTransactions SET number = CONCAT(:prefix, '-', LPAD(id, 6, '0')) WHERE id = :id",
      { prefix: NUMBER_PREFIX[t.type], id },
      transaction
    );
    return (await loadTransactions(sequelize, transaction, [id], { lock: true })).get(id);
  };

  const reloadTransaction = async (transaction, id) => (await loadTransactions(sequelize, transaction, [id])).get(id);

  // ---------- the credit limit decides what is due (CREDIT-BUCKET-PLAN.md, Part B) ----------

  /** The switch in Purchasing Settings, read inside the transaction (so switching on sees itself). */
  const ruleIsOn = async (transaction) => {
    try {
      const [row] = await q("SELECT valueJson FROM purchasingSettings WHERE settingKey = :key", { key: RULE_KEY }, transaction);
      return Boolean(row && json(row.valueJson) && json(row.valueJson).on === true);
    } catch (error) {
      if ((error?.parent?.code || error?.original?.code) === "ER_NO_SUCH_TABLE") return false;
      throw error;
    }
  };

  /** The vendor's credit limit in force today, or null (none, or expired). */
  const limitFor = async (transaction, vendorId) => {
    const f = await vendorTerms.getCreditFacility(sequelize, vendorId, today(), { transaction });
    return f && f.creditLimitCents !== null && f.creditLimitCents !== undefined ? f.creditLimitCents : null;
  };

  /** CB-2: the rule covers a vendor while the switch is on and it has a credit limit in force. */
  const ruleActiveFor = async (transaction, vendorId) => (await ruleIsOn(transaction)) && (await limitFor(transaction, vendorId)) !== null;

  /**
   * CB-1: for a vendor the rule covers, money goes oldest first, so what staff put on an invoice entered from Dec 1
   * (CB-8) is left free here and settleCreditLimit puts it on the oldest invoices. CB-7: with a reason ("this invoice
   * only", "Marked paid", an Invoice Tracker payment) it stays where it was put. Invoices entered before Dec 1 aren't
   * covered: money put on them stays there, as before. Returns { list, pinReason, oldestFirst }.
   */
  const routeAllocations = async (transaction, vendorId, list, pinReason) => {
    if (!list.length || !(await ruleActiveFor(transaction, vendorId))) return { list, pinReason: null, oldestFirst: false };
    if (pinReason) return { list, pinReason, oldestFirst: false };
    const oblIds = list.filter((a) => a.obligationId).map((a) => a.obligationId);
    const oblInvoice = new Map(
      oblIds.length ? (await q("SELECT id, invoiceId FROM invoiceObligations WHERE id IN (:ids)", { ids: oblIds }, transaction)).map((r) => [r.id, r.invoiceId]) : []
    );
    const invoiceOf = (a) => a.invoiceId || oblInvoice.get(a.obligationId) || null;
    const counted = await countedInvoiceIds(sequelize, transaction, [...new Set(list.map(invoiceOf).filter(Boolean))]);
    const kept = list.filter((a) => !counted.has(invoiceOf(a)));
    return { list: kept, pinReason: null, oldestFirst: kept.length !== list.length };
  };

  /** A reason given for "this invoice only" (CB-7), or null. */
  const pinReasonOf = (input) => {
    if (!input.thisInvoiceOnly) return null;
    return textOf(input.pinReason, 500, "Reason", { required: true, min: 3 });
  };

  const activeApplicationsOf = async (transaction, transactionId) =>
    (
      await q(
        `SELECT id, transactionId, obligationId, invoiceId, amount, DATE_FORMAT(appliedOn, '%Y-%m-%d') AS appliedOn
           FROM vendorApplications WHERE transactionId = :id AND status = 'active' ORDER BY id`,
        { id: transactionId },
        transaction
      )
    ).map((a) => ({ id: a.id, transactionId: a.transactionId, obligationId: a.obligationId, invoiceId: a.invoiceId, amountCents: cents(a.amount), appliedOn: a.appliedOn }));

  /**
   * The rule for one vendor, inside the command's transaction (the vendor is locked first). With the switch off,
   * nothing. With a credit limit in force: money not yet on an invoice goes onto the oldest invoices (CB-3), then each
   * counted invoice whose dates the bucket changes gets a new schedule (cause "credit_limit", reason given, history
   * kept: rule 11). Without one (none, or it expired: rule 10), invoices the rule moved before go back to their terms
   * dates and nothing else changes. Returns { vendorId, limitCents, applied, changed } or null.
   */
  const settleCreditLimit = async (transaction, ctx, vendorId) => {
    if (ctx.settled) ctx.settled.add(Number(vendorId));
    if (!(await ruleIsOn(transaction))) return null;
    const limitCents = await limitFor(transaction, vendorId);
    if (limitCents === null) {
      // No credit limit (none, or it expired): only invoices the rule moved before need anything (back to terms).
      const [moved] = await q(
        "SELECT 1 AS x FROM invoiceObligations WHERE vendorId = :vendorId AND status = 'active' AND dueDateSource = 'credit_limit' LIMIT 1",
        { vendorId: Number(vendorId) },
        transaction
      );
      if (!moved) return null;
    }
    await lockVendorRow(sequelize, transaction, vendorId);
    const data = (await loadCreditLimitData(sequelize, transaction, [Number(vendorId)])).get(Number(vendorId));
    if (limitCents === null && !data.counted.some((i) => i.schedule)) return null;
    const plan = planVendor({ limitCents: limitCents === null ? Infinity : limitCents, invoices: data.counted, free: limitCents === null ? [] : data.free });
    const moneyApps = plan.applications.filter((a) => a.to.length);
    const changed = plan.placed.filter((p) => p.changes && p.openCents > 0 && (p.status === "over" || p.status === "inside"));
    const result = { vendorId: Number(vendorId), limitCents, applied: [], changed: [] };
    if (!moneyApps.length && !changed.length) return result;
    const date = today();
    const invoices = await lockInvoicesRow(sequelize, transaction, [...moneyApps.flatMap((a) => a.to.map((t) => t.invoiceId)), ...changed.map((p) => p.invoiceId)]);

    for (const a of moneyApps) {
      // eslint-disable-next-line no-await-in-loop
      const txn = (await loadTransactions(sequelize, transaction, [a.transactionId], { lock: true })).get(a.transactionId);
      // eslint-disable-next-line no-await-in-loop
      const rows = await loadObligations(sequelize, transaction, a.to.map((t) => t.invoiceId), { lock: true });
      const expanded = a.to.flatMap((t) => t.lines.map((l) => ({ obligationId: l.lineId, amountCents: l.amountCents })));
      // eslint-disable-next-line no-await-in-loop
      const created = await applyAllocations(transaction, ctx, txn, expanded, rows, date);
      // eslint-disable-next-line no-await-in-loop
      await recalcObligations(sequelize, transaction, created.map((c) => c.obligationId));
      // eslint-disable-next-line no-await-in-loop
      await recalcTransactions(sequelize, transaction, [txn.id]);
      // eslint-disable-next-line no-await-in-loop
      const after = await reloadTransaction(transaction, txn.id);
      const to = a.to.map((t) => ({ invoiceId: t.invoiceId, invoiceNumber: t.invoiceNumber, amountCents: t.amountCents }));
      // eslint-disable-next-line no-await-in-loop
      await event(transaction, ctx, {
        action: "transaction.allocated",
        entityType: "vendorTransaction",
        entityId: txn.id,
        vendorId: Number(vendorId),
        after: { cause: "credit_limit", applications: created, to, unappliedCents: after.unappliedCents },
        reason: "Credit limit: money not yet on an invoice goes onto the oldest invoices first",
      });
      result.applied.push({ transactionId: txn.id, number: txn.number, to });
    }

    for (const p of changed) {
      // eslint-disable-next-line no-await-in-loop
      const rows = await loadObligations(sequelize, transaction, [p.invoiceId], { lock: true });
      const open = rows.filter((r) => r.openCents > 0);
      if (sum(open, (r) => r.openCents) !== p.openCents) {
        throw httpError(409, `Invoice ${p.invoiceNumber} changed while the credit limit was worked out. Try again.`, "credit_limit_changed");
      }
      const newRows = p.after
        .filter((l) => l.amountCents > 0)
        .map((l) => ({ kind: l.kind || "single", amountCents: l.amountCents, dueDate: l.dueDate, dueDateSource: l.over ? "credit_limit" : l.source === "credit_limit" ? "terms" : l.source || "terms" }));
      const reason =
        p.overCents > 0
          ? `Credit limit: ${money(p.overCents)} doesn't fit in the ${money(limitCents)} limit, so it is due on the order date`
          : "Credit limit: it fits inside the limit again, so it is due on its terms dates";
      // eslint-disable-next-line no-await-in-loop
      const change = await replaceLines(transaction, ctx, {
        invoice: invoices.get(p.invoiceId),
        affected: open,
        newRows,
        cause: "credit_limit",
        effectiveOn: date,
        reason,
        totalCents: sum(rows, (r) => r.amountCents),
        extra: { limitCents, overCents: p.overCents },
      });
      result.changed.push({ invoiceId: p.invoiceId, invoiceNumber: p.invoiceNumber, overCents: p.overCents, version: change.version });
    }
    return result;
  };

  /**
   * Where a new payment or credit of amountCents would go, oldest first (the "Where this money goes" list). Read only.
   * { active: false } when the rule doesn't cover the vendor. countedInvoiceIds: the open invoices the rule covers
   * (entered from Dec 1, CB-8); money put on any other invoice stays where it is put, as before.
   */
  const whereMoneyGoes = async ({ vendorId, amountCents }) => {
    const id = idOf(vendorId, "vendorId");
    const amount = amountCents === undefined || amountCents === null || String(amountCents).trim() === "" || Number(amountCents) === 0 ? 0 : positiveCents(amountCents);
    const limitCents = (await ruleIsOn(null)) ? await limitFor(null, id) : null;
    if (limitCents === null) return { active: false };
    const data = (await loadCreditLimitData(sequelize, null, [id])).get(id);
    const NEW = Number.MAX_SAFE_INTEGER;
    const free = amount > 0 ? [...data.free, { transactionId: NEW, number: "new", type: "payment", date: "9999-12-31", freeCents: amount }] : data.free;
    const plan = planVendor({ limitCents, invoices: data.counted, free });
    const mine = plan.applications.find((a) => a.transactionId === NEW) || { to: [], leftCents: 0 };
    const left = new Map(plan.placed.map((p) => [p.invoiceId, p.openCents]));
    return {
      active: true,
      limitCents,
      countedInvoiceIds: data.counted.map((i) => i.invoiceId),
      to: mine.to.map((t) => ({ invoiceId: t.invoiceId, invoiceNumber: t.invoiceNumber, amountCents: t.amountCents, paidInFull: (left.get(t.invoiceId) || 0) === 0 })),
      leftCents: mine.leftCents,
    };
  };

  /** Runs the rule for one vendor now (switching on, a credit limit added or changed, the nightly run). off: the switch is off. */
  const applyCreditRule = (input, actor) =>
    command("applyCreditRule", input, actor, async (transaction, ctx) => {
      const vendorId = idOf(input.vendorId, "vendorId");
      await lockVendorRow(sequelize, transaction, vendorId);
      return (await settleCreditLimit(transaction, ctx, vendorId)) || { vendorId, limitCents: null, applied: [], changed: [], off: !(await ruleIsOn(transaction)) };
    });

  // ---------- money commands ----------

  /** Posts a payment and its allocations inside a command (recordPayment, markInvoicePaid). */
  const postPayment = async (transaction, ctx, { vendorId, amountCents, date, method, reference, note, list, markedPaid = false, pinReason = null, shipping = false }) => {
    const vendor = await lockVendor(sequelize, transaction, vendorId);
    await vendorTerms.assertVendorUsable(sequelize, vendor.id, { transaction });
    const route = await routeAllocations(transaction, vendor.id, list, pinReason);
    const prep = await prepareAllocations(transaction, vendor.id, route.list);
    const expanded = expandAllocations(route.list, prep);
    const txn = await insertTransaction(transaction, ctx, { vendorId, type: "payment", amountCents, date, method, reference, reason: note });
    await fault("recordPayment.afterTransaction");
    const applications = await applyAllocations(transaction, ctx, txn, expanded, prep.rows, date, { pinReason: route.pinReason, shipping });
    await fault("recordPayment.afterApplications");
    await recalcObligations(sequelize, transaction, applications.map((a) => a.obligationId));
    await recalcTransactions(sequelize, transaction, [txn.id]);
    await fault("recordPayment.afterRecalc");
    const after = await reloadTransaction(transaction, txn.id);
    await event(transaction, ctx, {
      action: "payment.recorded",
      entityType: "vendorTransaction",
      entityId: txn.id,
      vendorId,
      after: {
        number: after.number,
        amountCents,
        date,
        method,
        reference,
        applications,
        unappliedCents: after.unappliedCents,
        ...(markedPaid ? { markedPaid: true } : {}),
        ...(shipping ? { shipping: true } : {}),
        ...(route.oldestFirst ? { oldestFirst: true } : {}),
        ...(route.pinReason ? { pinReason: route.pinReason } : {}),
      },
    });
    await markFirstRecord("payments.record", transaction);
    // CB-1, CB-3: what was left free goes onto the oldest invoices now, and the dates follow.
    const creditLimit = await settleCreditLimit(transaction, ctx, vendor.id);
    await fault("recordPayment.beforeCommit");
    if (!creditLimit) return { transaction: after, applications };
    return { transaction: await reloadTransaction(transaction, txn.id), applications: await activeApplicationsOf(transaction, txn.id), creditLimit };
  };

  /** Payment with optional allocations; any remainder stays unapplied as an advance. */
  const recordPayment = (input, actor) =>
    command("recordPayment", input, actor, async (transaction, ctx) =>
      postPayment(transaction, ctx, {
        vendorId: idOf(input.vendorId, "vendorId"),
        amountCents: positiveCents(input.amountCents),
        date: businessDate(input.date, "date", today()),
        method: methodOf(input.method),
        reference: textOf(input.reference, 120, "Reference"),
        note: textOf(input.note, 500, "Note"),
        list: allocationList(input.allocations),
        pinReason: pinReasonOf(input),
      })
    );

  /**
   * "Mark paid" (FB-012): one payment, dated today, for everything open on the invoice. Refused while part of it is on
   * hold (a hold is there to stop that amount being paid) and while its total changed and nobody has decided whether
   * the difference is owed (decision R2-5), so "paid" never hides either question.
   */
  const markInvoicePaid = (input, actor) =>
    command("markInvoicePaid", input, actor, async (transaction, ctx) => {
      const invoiceId = idOf(input.invoiceId, "invoiceId");
      const method = methodOf(input.method);
      const reference = textOf(input.reference, 120, "Reference");
      const { invoice } = await lockInvoiceForCommand(invoiceId, transaction);
      refuseArchived(invoice);
      await requireTerms(invoiceId, transaction);
      const rows = await loadObligations(sequelize, transaction, [invoiceId], { lock: true });
      const scheduled = sum(rows, (r) => r.amountCents);
      const keptCents = (await keptTotals(sequelize, [invoiceId], transaction)).get(invoiceId) || 0;
      const totalCents = (await invoiceTotals(sequelize, [invoiceId], transaction)).get(invoiceId) || 0;
      if (totalCents - keptCents !== scheduled) {
        throw httpError(
          409,
          `The invoice total changed (${money(totalCents - keptCents - scheduled)}) and nobody has decided yet whether that is owed. Decide on the invoice first, then mark it paid.`,
          "total_changed_undecided"
        );
      }
      const holds = holdAllocation(rows, await loadActiveHolds(sequelize, transaction, [invoiceId]));
      if (holds.total > 0) {
        throw httpError(409, `${money(holds.total)} of this invoice is on hold. Release the hold first, or pay what is payable now.`, "on_hold");
      }
      const openCents = sum(rows, (r) => r.openCents);
      if (openCents <= 0) throw httpError(409, "Nothing is open on this invoice.", "nothing_open");
      return postPayment(transaction, ctx, {
        vendorId: invoice.vendorId,
        amountCents: openCents,
        date: today(),
        method,
        reference,
        note: "Marked paid in Purchasing",
        list: [{ invoiceId, amountCents: openCents }],
        markedPaid: true,
        // Plan rule 3: "Mark paid" means this invoice is paid, so it is "this invoice only".
        pinReason: PIN_MARKED_PAID,
      });
    });

  /**
   * "Pay shipping" (Dec 16): one payment for the shipping on this invoice's own bill, or part of it. It is marked as
   * shipping, so the invoice shows its goods and shipping apart, and it always stays on this invoice (CB-7), also for a
   * vendor whose money otherwise goes oldest first. Refused past what is open of the shipping.
   */
  const payInvoiceShipping = (input, actor) =>
    command("payInvoiceShipping", input, actor, async (transaction, ctx) => {
      const invoiceId = idOf(input.invoiceId, "invoiceId");
      const amountCents = positiveCents(input.amountCents);
      const date = businessDate(input.date, "date", today());
      if (date > today()) throw httpError(400, "A payment can't be dated after today.", "future_date");
      const method = methodOf(input.method);
      const reference = textOf(input.reference, 120, "Reference");
      const note = textOf(input.note, 500, "Note");
      const { invoice } = await lockInvoiceForCommand(invoiceId, transaction);
      refuseArchived(invoice);
      await requireTerms(invoiceId, transaction);
      if (await shippingReads.isShippingBill(sequelize, invoiceId, { transaction })) {
        throw httpError(409, "This is a shipper's bill: pay it like any other invoice.", "shipping_bill");
      }
      const rows = await loadObligations(sequelize, transaction, [invoiceId], { lock: true });
      const [row] = await q("SELECT shippingAmount FROM invoiceTrackerInvoices WHERE id = :id", { id: invoiceId }, transaction);
      const marks = await shippingReads.shippingPaymentsOf(sequelize, invoiceId, { transaction });
      const split = shippingReads.splitOf({
        totalCents: sum(rows, (r) => r.amountCents),
        shippingCents: cents(row.shippingAmount),
        appliedCents: sum(rows, (r) => r.appliedCents),
        markedCents: sum(marks, (m) => m.amountCents),
      });
      if (!split) throw httpError(409, "This invoice has no shipping on its bill.", "no_shipping");
      if (split.shippingOpenCents <= 0) throw httpError(409, "The shipping on this invoice is already paid.", "shipping_paid");
      if (amountCents > split.shippingOpenCents) {
        throw httpError(409, `Only ${money(split.shippingOpenCents)} of the shipping is open; ${money(amountCents)} was entered.`, "exceeds_shipping");
      }
      return postPayment(transaction, ctx, {
        vendorId: invoice.vendorId,
        amountCents,
        date,
        method,
        reference,
        note: note || `Shipping on invoice ${invoice.invoiceNumber}`.slice(0, 500),
        list: [{ invoiceId, amountCents }],
        pinReason: PIN_SHIPPING,
        shipping: true,
      });
    });

  /** Credit memo: category, memo number unique per vendor, links (why), optional allocations (where). */
  const recordCredit = (input, actor) =>
    command("recordCredit", input, actor, async (transaction, ctx) => {
      const vendorId = idOf(input.vendorId, "vendorId");
      const amountCents = positiveCents(input.amountCents);
      const date = businessDate(input.date, "date", today());
      const categoryCode = textOf(input.categoryCode, 40, "Category", { required: true });
      const memoNumber = textOf(input.memoNumber, 64, "Memo number");
      const reference = textOf(input.reference, 120, "Reference");
      const note = textOf(input.note, 500, "Note");
      const list = allocationList(input.allocations);
      const links = Array.isArray(input.links) ? input.links : [];
      if (links.length > 50) throw httpError(400, "At most 50 links.", "bad_links");
      const cleanLinks = links.map((l, i) => ({
        targetType: textOf(l?.targetType, 32, `Link ${i + 1} type`, { required: true }),
        targetId: textOf(l?.targetId, 64, `Link ${i + 1} id`, { required: true }),
        amountCents: l?.amountCents === undefined || l?.amountCents === null ? null : positiveCents(l.amountCents, `Link ${i + 1} amountCents`),
        note: textOf(l?.note, 500, `Link ${i + 1} note`),
      }));

      const vendor = await lockVendor(sequelize, transaction, vendorId);
      await vendorTerms.assertVendorUsable(sequelize, vendor.id, { transaction });
      const [category] = await q("SELECT code, isActive FROM creditCategories WHERE code = :code", { code: categoryCode }, transaction);
      if (!category || !category.isActive) throw httpError(400, `Unknown credit category ${categoryCode}.`, "bad_category");
      if (memoNumber) {
        const [dup] = await q(
          "SELECT id, number FROM vendorTransactions WHERE vendorId = :vendorId AND type = 'credit_memo' AND memoNumber = :memoNumber",
          { vendorId, memoNumber },
          transaction
        );
        if (dup) throw httpError(409, `Credit memo ${memoNumber} is already recorded for this vendor (${dup.number}).`, "duplicate_memo");
      }
      const route = await routeAllocations(transaction, vendor.id, list, pinReasonOf(input));
      const prep = await prepareAllocations(transaction, vendor.id, route.list);
      const expanded = expandAllocations(route.list, prep);
      const txn = await insertTransaction(transaction, ctx, {
        vendorId,
        type: "credit_memo",
        amountCents,
        date,
        memoNumber,
        categoryCode,
        reference,
        reason: note,
      });
      await fault("recordCredit.afterTransaction");
      for (const l of cleanLinks) {
        // eslint-disable-next-line no-await-in-loop
        await run(
          "INSERT INTO vendorTransactionLinks (transactionId, targetType, targetId, amount, note) VALUES (:txn, :type, :target, :amount, :note)",
          { txn: txn.id, type: l.targetType, target: l.targetId, amount: l.amountCents === null ? null : toDecimal(l.amountCents), note: l.note },
          transaction
        );
      }
      const applications = await applyAllocations(transaction, ctx, txn, expanded, prep.rows, date, { pinReason: route.pinReason });
      await recalcObligations(sequelize, transaction, applications.map((a) => a.obligationId));
      await recalcTransactions(sequelize, transaction, [txn.id]);
      const after = await reloadTransaction(transaction, txn.id);
      await event(transaction, ctx, {
        action: "credit.recorded",
        entityType: "vendorTransaction",
        entityId: txn.id,
        vendorId,
        after: {
          number: after.number,
          amountCents,
          date,
          categoryCode,
          memoNumber,
          links: cleanLinks,
          applications,
          unappliedCents: after.unappliedCents,
          ...(route.oldestFirst ? { oldestFirst: true } : {}),
          ...(route.pinReason ? { pinReason: route.pinReason } : {}),
        },
      });
      await markFirstRecord("credits.refunds_holds", transaction);
      // CB-3: a credit goes onto the oldest invoices, unless it is for this invoice only (CB-7).
      const creditLimit = await settleCreditLimit(transaction, ctx, vendor.id);
      if (!creditLimit) return { transaction: after, applications, links: cleanLinks };
      return { transaction: await reloadTransaction(transaction, txn.id), applications: await activeApplicationsOf(transaction, txn.id), links: cleanLinks, creditLimit };
    });

  /** Applies an existing payment, credit or legacy settlement's free amount. */
  const allocate = (input, actor) =>
    command("allocate", input, actor, async (transaction, ctx) => {
      const transactionId = idOf(input.transactionId, "transactionId");
      const date = businessDate(input.date, "date", today());
      const list = allocationList(input.allocations);
      const [head] = await q("SELECT id, vendorId FROM vendorTransactions WHERE id = :id", { id: transactionId }, transaction);
      if (!head) throw httpError(404, "Transaction not found.", "transaction_not_found");
      const vendor = await lockVendor(sequelize, transaction, head.vendorId);
      const route = await routeAllocations(transaction, vendor.id, list, pinReasonOf(input));
      if (route.oldestFirst && !route.list.length) {
        // CB-1: for this vendor the money goes onto the oldest invoices, not the one chosen; the rule does it now.
        const creditLimit = await settleCreditLimit(transaction, ctx, vendor.id);
        return { transaction: await reloadTransaction(transaction, transactionId), applications: [], oldestFirst: true, creditLimit };
      }
      const prep = await prepareAllocations(transaction, vendor.id, route.list);
      const expanded = expandAllocations(route.list, prep);
      const txn = (await loadTransactions(sequelize, transaction, [transactionId], { lock: true })).get(transactionId);
      if (!expanded.length) throw httpError(400, "Nothing to allocate.", "nothing_to_allocate");
      const applications = await applyAllocations(transaction, ctx, txn, expanded, prep.rows, date, { pinReason: route.pinReason });
      await fault("allocate.afterApplications");
      await recalcObligations(sequelize, transaction, applications.map((a) => a.obligationId));
      await recalcTransactions(sequelize, transaction, [txn.id]);
      const after = await reloadTransaction(transaction, txn.id);
      await event(transaction, ctx, {
        action: "transaction.allocated",
        entityType: "vendorTransaction",
        entityId: txn.id,
        vendorId: vendor.id,
        after: { applications, unappliedCents: after.unappliedCents, ...(route.pinReason ? { pinReason: route.pinReason } : {}) },
        reason: textOf(input.note, 500, "Note"),
      });
      const creditLimit = await settleCreditLimit(transaction, ctx, vendor.id);
      if (!creditLimit) return { transaction: after, applications };
      return { transaction: await reloadTransaction(transaction, transactionId), applications, creditLimit };
    });

  /**
   * Unallocates one application (it is marked reversed, never deleted). Mode 'effective_today' (default)
   * counts the reversal from its date; 'correct_history' (owner only) treats the application as never
   * having counted, so as-of reports change too.
   */
  const unallocate = (input, actor) =>
    command("unallocate", input, actor, async (transaction, ctx) => {
      const applicationId = idOf(input.applicationId, "applicationId");
      const mode = input.mode || "effective_today";
      if (!["effective_today", "correct_history"].includes(mode)) throw httpError(400, "mode must be effective_today or correct_history.", "bad_mode");
      const reason = textOf(input.reason, 500, "Reason", { required: true, min: 3 });
      const [head] = await q("SELECT id, vendorId, invoiceId, obligationId, transactionId FROM vendorApplications WHERE id = :id", { id: applicationId }, transaction);
      if (!head) throw httpError(404, "Application not found.", "application_not_found");
      const vendor = await lockVendor(sequelize, transaction, head.vendorId);
      await lockInvoices(sequelize, transaction, [head.invoiceId]);
      await q("SELECT id FROM invoiceObligations WHERE id = :id FOR UPDATE", { id: head.obligationId }, transaction);
      const owner = (await loadTransactions(sequelize, transaction, [head.transactionId], { lock: true })).get(head.transactionId);
      if (owner.type === "legacy_settlement") {
        // A legacy settlement records what the Invoice Tracker said was paid; its value isn't money we could
        // re-apply or get back, so it stays fully applied (unapplying it would leave value counted nowhere).
        throw httpError(409, "A legacy settlement stays fully applied to its invoice.", "legacy_settlement_fixed");
      }
      const [app] = await q(
        "SELECT id, amount, status, DATE_FORMAT(appliedOn, '%Y-%m-%d') AS appliedOn FROM vendorApplications WHERE id = :id FOR UPDATE",
        { id: applicationId },
        transaction
      );
      if (app.status !== "active") throw httpError(409, "That application is not active.", "application_not_active");
      let reversedOn;
      if (mode === "correct_history") {
        if (ctx.actor?.role !== "admin") throw httpError(403, "Correcting history needs the owner's approval (an admin).", "backdating_requires_owner");
        reversedOn = app.appliedOn;
      } else {
        reversedOn = businessDate(input.date, "date", today());
        assertNotBackdated(reversedOn, ctx, "An unallocation");
        if (reversedOn < app.appliedOn) throw httpError(400, "The unallocation can't be dated before the allocation.", "bad_date");
      }
      await run(
        `UPDATE vendorApplications SET status = 'reversed', reversedOn = :reversedOn, reversalMode = :mode, reversalReason = :reason,
                updatedAt = CURRENT_TIMESTAMP(3) WHERE id = :id`,
        { id: applicationId, reversedOn, mode, reason },
        transaction
      );
      await recalcObligations(sequelize, transaction, [head.obligationId]);
      await recalcTransactions(sequelize, transaction, [head.transactionId]);
      await event(transaction, ctx, {
        action: "application.reversed",
        entityType: "vendorApplication",
        entityId: applicationId,
        vendorId: vendor.id,
        invoiceId: head.invoiceId,
        before: { status: "active", amountCents: cents(app.amount), appliedOn: app.appliedOn },
        after: { status: "reversed", reversedOn, mode },
        reason,
      });
      // Plan rule 8: for a vendor the rule covers, money taken off an invoice goes straight back onto the oldest one.
      const creditLimit = await settleCreditLimit(transaction, ctx, vendor.id);
      return {
        application: { id: applicationId, transactionId: head.transactionId, obligationId: head.obligationId, invoiceId: head.invoiceId, amountCents: cents(app.amount), status: "reversed", reversedOn, mode },
        transaction: await reloadTransaction(transaction, head.transactionId),
        ...(creditLimit ? { creditLimit } : {}),
      };
    });

  /**
   * Moves what a payment or credit has on one invoice to another invoice of the same vendor, in one step (FB-013):
   * all of it, or an amount. Its applications on the first invoice are undone from the date given (latest-due lines
   * first, so the earliest lines stay paid), the part not moved goes back on the same line, and the moved amount is
   * applied to the other invoice (earliest due first). Each new application points to the one it replaces
   * (replacesId); nothing is deleted. An old Invoice Tracker payment (legacy settlement) isn't moved: it records
   * what was paid on that invoice; cancel it there and record the payment on the right invoice.
   */
  const moveToInvoice = (input, actor) =>
    command("moveToInvoice", input, actor, async (transaction, ctx) => {
      const transactionId = idOf(input.transactionId, "transactionId");
      const fromInvoiceId = idOf(input.fromInvoiceId, "fromInvoiceId");
      const toInvoiceId = idOf(input.toInvoiceId, "toInvoiceId");
      if (fromInvoiceId === toInvoiceId) throw httpError(400, "Choose a different invoice to move it to.", "same_invoice");
      const reason = textOf(input.reason, 400, "Reason", { required: true, min: 3 });
      const wanted = input.amountCents === undefined || input.amountCents === null ? null : positiveCents(input.amountCents);
      const [head] = await q("SELECT id, vendorId, type FROM vendorTransactions WHERE id = :id", { id: transactionId }, transaction);
      if (!head) throw httpError(404, "Transaction not found.", "transaction_not_found");
      if (head.type === "legacy_settlement") {
        throw httpError(
          409,
          "An earlier Invoice Tracker payment isn't moved: it records what was paid on that invoice. Reverse it, then record the payment on the right invoice.",
          "legacy_settlement_fixed"
        );
      }
      if (head.type === "refund") throw httpError(409, "A refund isn't applied to invoices.", "refund_not_applicable");
      const vendor = await lockVendor(sequelize, transaction, head.vendorId);
      const prep = await prepareAllocations(transaction, vendor.id, [{ invoiceId: fromInvoiceId }, { invoiceId: toInvoiceId }], { archivedOk: [fromInvoiceId] });
      const from = prep.invoices.get(fromInvoiceId);
      const to = prep.invoices.get(toInvoiceId);
      const txn = (await loadTransactions(sequelize, transaction, [transactionId], { lock: true })).get(transactionId);
      if (txn.status !== "posted") throw httpError(409, `${txn.number} is ${txn.status} and can't be moved.`, "not_posted");

      const lineOf = new Map(prep.rows.map((r) => [r.id, r]));
      const apps = (
        await q(
          `SELECT id, obligationId, amount, DATE_FORMAT(appliedOn, '%Y-%m-%d') AS appliedOn FROM vendorApplications
            WHERE transactionId = :txn AND invoiceId = :inv AND status = 'active' ORDER BY id FOR UPDATE`,
          { txn: transactionId, inv: fromInvoiceId },
          transaction
        )
      )
        .map((a) => ({ ...a, amountCents: cents(a.amount), line: lineOf.get(a.obligationId) }))
        // Latest-due line first, so the earliest lines stay paid; the newest application first on the same line.
        .sort((a, b) => (a.line && b.line ? byDue(b.line, a.line) : 0) || b.id - a.id);
      const onFrom = sum(apps, (a) => a.amountCents);
      if (onFrom === 0) throw httpError(409, `${txn.number} isn't applied to invoice ${from.invoiceNumber}.`, "not_applied");
      const amountCents = wanted === null ? onFrom : wanted;
      if (amountCents > onFrom) {
        throw httpError(409, `${txn.number} has ${money(onFrom)} on invoice ${from.invoiceNumber}; ${money(amountCents)} was entered.`, "exceeds_applied");
      }
      const date = businessDate(input.date, "date", today());
      assertNotBackdated(date, ctx, "A move");

      // Undo what is moved, latest-due first; a line only partly moved gets the rest back.
      let left = amountCents;
      const portions = [];
      for (const a of apps) {
        if (left <= 0) break;
        const take = Math.min(left, a.amountCents);
        left -= take;
        if (date < a.appliedOn) throw httpError(400, "The move can't be dated before the payment was applied.", "bad_date");
        portions.push({ app: a, take, rest: a.amountCents - take });
      }
      for (const p of portions) {
        // eslint-disable-next-line no-await-in-loop
        await run(
          `UPDATE vendorApplications SET status = 'reversed', reversedOn = :date, reversalMode = 'effective_today', reversalReason = :why,
                  updatedAt = CURRENT_TIMESTAMP(3) WHERE id = :id`,
          { id: p.app.id, date, why: `Moved to invoice ${to.invoiceNumber}: ${reason}` },
          transaction
        );
      }
      await fault("moveToInvoice.afterUndo");
      const touched = portions.map((p) => p.app.obligationId);
      await recalcObligations(sequelize, transaction, touched);
      await recalcTransactions(sequelize, transaction, [transactionId]);
      const rows = await loadObligations(sequelize, transaction, [fromInvoiceId, toInvoiceId], { lock: true });
      const fresh = (await loadTransactions(sequelize, transaction, [transactionId], { lock: true })).get(transactionId);
      // Plan rule 8 and CB-7: for a vendor the credit-limit rule covers, moved money stays on the invoice it was moved
      // to (the move's reason is its "this invoice only" reason); what stays behind keeps the reason it had.
      const ruleOn = await ruleActiveFor(transaction, vendor.id);
      const pinOf = new Map(
        ruleOn ? (await q("SELECT id, pinReason FROM vendorApplications WHERE id IN (:ids)", { ids: portions.map((p) => p.app.id) }, transaction)).map((a) => [a.id, a.pinReason]) : []
      );
      // What stays behind of a "Pay shipping" payment still pays the shipping; what moves away pays the other invoice.
      const marked = await shippingReads.markedOf(sequelize, portions.map((p) => p.app.id), { transaction });
      const created = [];
      for (const p of portions) {
        if (p.rest > 0) {
          created.push(
            // eslint-disable-next-line no-await-in-loop
            ...(await applyAllocations(transaction, ctx, fresh, [{ obligationId: p.app.obligationId, amountCents: p.rest }], rows, date, {
              replacesId: p.app.id,
              pinReason: pinOf.get(p.app.id) || null,
              shipping: marked.has(Number(p.app.id)),
            }))
          );
        }
      }
      const toApps = [];
      for (const p of portions) {
        const expanded = expandAllocations([{ invoiceId: toInvoiceId, amountCents: p.take }], { invoices: prep.invoices, rows, holds: prep.holds });
        // eslint-disable-next-line no-await-in-loop
        toApps.push(...(await applyAllocations(transaction, ctx, fresh, expanded, rows, date, { replacesId: p.app.id, pinReason: ruleOn ? reason : null })));
      }
      await fault("moveToInvoice.afterApply");
      await recalcObligations(sequelize, transaction, [...touched, ...created.map((a) => a.obligationId), ...toApps.map((a) => a.obligationId)]);
      await recalcTransactions(sequelize, transaction, [transactionId]);
      const after = await reloadTransaction(transaction, transactionId);
      if (after.unappliedCents !== unappliedOf(txn)) throw httpError(500, "The move didn't balance. Nothing was saved.", "move_unbalanced");
      await event(transaction, ctx, {
        action: "application.moved",
        entityType: "vendorTransaction",
        entityId: transactionId,
        vendorId: vendor.id,
        invoiceId: fromInvoiceId,
        before: { invoiceId: fromInvoiceId, invoiceNumber: from.invoiceNumber, applications: portions.map((p) => ({ id: p.app.id, obligationId: p.app.obligationId, amountCents: p.app.amountCents })) },
        after: { invoiceId: toInvoiceId, invoiceNumber: to.invoiceNumber, amountCents, date, applications: toApps, keptOnFrom: created },
        reason,
      });
      return {
        transaction: after,
        moved: { fromInvoiceId, fromInvoiceNumber: from.invoiceNumber, toInvoiceId, toInvoiceNumber: to.invoiceNumber, amountCents, date },
        reversed: portions.map((p) => p.app.id),
        applications: [...created, ...toApps],
      };
    });

  /** Refund received from the vendor, of a posted payment (advance) or credit, up to its free amount. */
  const recordRefund = (input, actor) =>
    command("recordRefund", input, actor, async (transaction, ctx) => {
      const refundOfId = idOf(input.refundOfId, "refundOfId");
      const amountCents = positiveCents(input.amountCents);
      const date = businessDate(input.date, "date", today());
      const method = methodOf(input.method);
      const reference = textOf(input.reference, 120, "Reference");
      const note = textOf(input.note, 500, "Note");
      const [head] = await q("SELECT id, vendorId FROM vendorTransactions WHERE id = :id", { id: refundOfId }, transaction);
      if (!head) throw httpError(404, "The transaction being refunded was not found.", "transaction_not_found");
      if (input.vendorId !== undefined && input.vendorId !== null && Number(input.vendorId) !== head.vendorId) {
        throw httpError(409, "A refund must come from the same vendor.", "cross_vendor");
      }
      const vendor = await lockVendor(sequelize, transaction, head.vendorId);
      const src = (await loadTransactions(sequelize, transaction, [refundOfId], { lock: true })).get(refundOfId);
      if (src.status !== "posted" || (src.type !== "payment" && src.type !== "credit_memo")) {
        throw httpError(409, "Only a posted payment or credit can be refunded.", "not_refundable");
      }
      const free = unappliedOf(src);
      if (amountCents > free) {
        throw httpError(409, `Only ${money(free)} of ${src.number} is unapplied; unallocate first to refund more.`, "exceeds_unapplied");
      }
      const refund = await insertTransaction(transaction, ctx, {
        vendorId: vendor.id,
        type: "refund",
        amountCents,
        date,
        method,
        reference,
        reason: note,
        refundOfId,
      });
      await recalcTransactions(sequelize, transaction, [refundOfId, refund.id]);
      const source = await reloadTransaction(transaction, refundOfId);
      await event(transaction, ctx, {
        action: "refund.recorded",
        entityType: "vendorTransaction",
        entityId: refund.id,
        vendorId: vendor.id,
        after: { number: refund.number, amountCents, date, refundOf: src.number, sourceUnappliedCents: source.unappliedCents },
      });
      await markFirstRecord("credits.refunds_holds", transaction);
      return { transaction: await reloadTransaction(transaction, refund.id), source };
    });

  const reverseTransaction = (name, expectType, input, actor) =>
    command(name, input, actor, async (transaction, ctx) => {
      const transactionId = idOf(input.transactionId, "transactionId");
      const mode = input.mode || "reversed";
      if (!["failed", "reversed"].includes(mode)) throw httpError(400, "mode must be failed or reversed.", "bad_mode");
      if (mode === "failed" && expectType !== "payment") throw httpError(400, "Only payments can fail.", "bad_mode");
      const reason = textOf(input.reason, 500, "Reason", { required: true, min: 3 });
      const date = businessDate(input.date, "date", today());
      assertNotBackdated(date, ctx, "A reversal");
      const [head] = await q("SELECT id, vendorId FROM vendorTransactions WHERE id = :id", { id: transactionId }, transaction);
      if (!head) throw httpError(404, "Transaction not found.", "transaction_not_found");
      const vendor = await lockVendor(sequelize, transaction, head.vendorId);
      const apps = await q(
        "SELECT id, obligationId, invoiceId, amount FROM vendorApplications WHERE transactionId = :id AND status = 'active' ORDER BY id",
        { id: transactionId },
        transaction
      );
      await lockInvoices(sequelize, transaction, apps.map((a) => a.invoiceId));
      if (apps.length) {
        await q("SELECT id FROM invoiceObligations WHERE id IN (:ids) ORDER BY id FOR UPDATE", { ids: apps.map((a) => a.obligationId) }, transaction);
      }
      const txn = (await loadTransactions(sequelize, transaction, [transactionId], { lock: true })).get(transactionId);
      if (txn.type !== expectType) throw httpError(409, `${txn.number} is not a ${expectType.replace("_", " ")}.`, "wrong_type");
      if (txn.status !== "posted") throw httpError(409, `${txn.number} is already ${txn.status}.`, "not_posted");
      if (txn.refundedCents > 0) throw httpError(409, `${txn.number} has refunds recorded; it can't be reversed.`, "has_refunds");
      if (date < txn.date) throw httpError(400, "A reversal can't be dated before the transaction.", "bad_date");
      // Re-read the active applications under the locks (a concurrent allocation may have committed).
      const live = await q(
        "SELECT id, obligationId, invoiceId, amount FROM vendorApplications WHERE transactionId = :id AND status = 'active' ORDER BY id FOR UPDATE",
        { id: transactionId },
        transaction
      );
      if (live.some((a) => !apps.find((b) => b.id === a.id))) {
        throw httpError(409, "The transaction changed while this ran. Try again.", "transaction_changed");
      }
      await run(
        `UPDATE vendorApplications SET status = 'reversed', reversedOn = :date, reversalMode = 'effective_today', reversalReason = :reason,
                updatedAt = CURRENT_TIMESTAMP(3) WHERE transactionId = :id AND status = 'active'`,
        { id: transactionId, date, reason },
        transaction
      );
      await fault(`${name}.afterApplications`);
      await recalcObligations(sequelize, transaction, live.map((a) => a.obligationId));
      await recalcTransactions(sequelize, transaction, [transactionId]);
      await run(
        `UPDATE vendorTransactions SET status = :status, ${mode === "failed" ? "failedOn" : "reversedOn"} = :date, statusReason = :reason,
                updatedAt = CURRENT_TIMESTAMP(3) WHERE id = :id`,
        { id: transactionId, status: mode, date, reason },
        transaction
      );
      // A refund undone (R3-5): its amount is free again on the payment or credit it came from. Only posted refunds
      // count, so recalculating the source after the status change gives it back.
      let source = null;
      if (txn.refundOfId) {
        await recalcTransactions(sequelize, transaction, [txn.refundOfId]);
        source = await reloadTransaction(transaction, txn.refundOfId);
      }
      await event(transaction, ctx, {
        action: mode === "failed" ? `${expectType}.failed` : `${expectType}.reversed`,
        entityType: "vendorTransaction",
        entityId: transactionId,
        vendorId: vendor.id,
        before: { status: "posted", appliedCents: txn.appliedCents },
        after: {
          status: mode,
          date,
          reversedApplications: live.map((a) => ({ id: a.id, invoiceId: a.invoiceId, amountCents: cents(a.amount) })),
          ...(source ? { refundOf: source.number, sourceUnappliedCents: source.unappliedCents } : {}),
        },
        reason,
      });
      return {
        transaction: await reloadTransaction(transaction, transactionId),
        reversedApplications: live.map((a) => a.id),
        ...(source ? { source } : {}),
      };
    });

  /** Payment failed (bank return) or reversed (recorded in error): its applications are reversed. */
  const reversePayment = (input, actor) => reverseTransaction("reversePayment", "payment", input, actor);
  /** Credit reversed: like a payment reversal; refused once refunded. */
  const reverseCredit = (input, actor) => reverseTransaction("reverseCredit", "credit_memo", { ...input, mode: input.mode || "reversed" }, actor);
  /**
   * A payment brought over from the Invoice Tracker by the payment move turned out to be wrong (FB-014; decision
   * R2-1). Reversed like a payment, with a reason, and kept in the history. It can't "fail": it was never a
   * bank movement recorded here.
   */
  const reverseLegacySettlement = (input, actor) =>
    reverseTransaction("reverseLegacySettlement", "legacy_settlement", { ...input, mode: input.mode === "failed" ? "failed" : "reversed" }, actor);
  /**
   * A refund recorded in error, or one that never arrived (a bounced check): undone with a reason (decision R3-5,
   * FB-014). Its amount goes back to the payment or credit it came from, free to apply or refund again; the refund
   * stays in the history as reversed. Only ever "reversed": "failed" is for payments returned by the bank.
   */
  const reverseRefund = (input, actor) => reverseTransaction("reverseRefund", "refund", { ...input, mode: input.mode || "reversed" }, actor);

  /** Holds withhold from what is payable; they never change what is owed (ADR 012). */
  const placeHold = (input, actor) =>
    command("placeHold", input, actor, async (transaction, ctx) => {
      const invoiceId = idOf(input.invoiceId, "invoiceId");
      const obligationId = optionalId(input.obligationId, "obligationId");
      const amountCents = input.amountCents === undefined || input.amountCents === null ? null : positiveCents(input.amountCents);
      const reason = String(input.reason || "");
      if (!HOLD_REASONS.includes(reason)) throw httpError(400, `Hold reason must be one of: ${HOLD_REASONS.join(", ")}.`, "bad_reason");
      const notes = textOf(input.notes, 500, "Notes");
      const date = businessDate(input.date, "date", today());
      const { vendor, invoice } = await lockInvoiceForCommand(invoiceId, transaction);
      refuseArchived(invoice);
      await requireTerms(invoiceId, transaction);
      const rows = await loadObligations(sequelize, transaction, [invoiceId], { lock: true });
      if (obligationId && !rows.find((r) => r.id === obligationId)) {
        throw httpError(409, "Pick an active schedule line of this invoice.", "obligation_inactive");
      }
      if (sum(rows, (r) => r.openCents) <= 0) throw httpError(409, `Nothing is open on ${invoice.invoiceNumber}.`, "nothing_open");
      const id = await insert(
        `INSERT INTO paymentHolds (invoiceId, vendorId, obligationId, amount, reason, notes, status, placedOn, placedBy)
         VALUES (:invoiceId, :vendorId, :obligationId, :amount, :reason, :notes, 'active', :date, :userId)`,
        { invoiceId, vendorId: vendor.id, obligationId, amount: amountCents === null ? null : toDecimal(amountCents), reason, notes, date, userId: ctx.userId },
        transaction
      );
      await event(transaction, ctx, {
        action: "hold.placed",
        entityType: "paymentHold",
        entityId: id,
        vendorId: vendor.id,
        invoiceId,
        after: { obligationId, amountCents, reason, notes, placedOn: date },
      });
      await markFirstRecord("credits.refunds_holds", transaction);
      const [hold] = await q(`SELECT ${HOLD_COLUMNS} FROM paymentHolds WHERE id = :id`, { id }, transaction);
      return { hold: shapeHold(hold) };
    });

  const releaseHold = (input, actor) =>
    command("releaseHold", input, actor, async (transaction, ctx) => {
      const holdId = idOf(input.holdId, "holdId");
      const reason = textOf(input.reason, 500, "Reason", { required: true, min: 3 });
      const date = businessDate(input.date, "date", today());
      const [head] = await q("SELECT id, invoiceId, vendorId FROM paymentHolds WHERE id = :id", { id: holdId }, transaction);
      if (!head) throw httpError(404, "Hold not found.", "hold_not_found");
      const vendor = await lockVendor(sequelize, transaction, head.vendorId);
      await lockInvoices(sequelize, transaction, [head.invoiceId]);
      const [hold] = await q(`SELECT ${HOLD_COLUMNS} FROM paymentHolds WHERE id = :id FOR UPDATE`, { id: holdId }, transaction);
      if (hold.status !== "active") throw httpError(409, "That hold is not active.", "hold_not_active");
      await run(
        "UPDATE paymentHolds SET status = 'released', releasedOn = :date, releasedBy = :userId, releaseReason = :reason WHERE id = :id",
        { id: holdId, date, userId: ctx.userId, reason },
        transaction
      );
      await event(transaction, ctx, {
        action: "hold.released",
        entityType: "paymentHold",
        entityId: holdId,
        vendorId: vendor.id,
        invoiceId: head.invoiceId,
        before: { status: "active" },
        after: { status: "released", releasedOn: date },
        reason,
      });
      const [after] = await q(`SELECT ${HOLD_COLUMNS} FROM paymentHolds WHERE id = :id`, { id: holdId }, transaction);
      return { hold: shapeHold(after) };
    });

  /**
   * Migration use (ADR 006): an invoice marked paid (or partly paid) in the Invoice Tracker becomes a legacy
   * settlement, fully applied to the invoice, never a fabricated payment. Amount defaults to the open amount.
   */
  const recordLegacySettlement = (input, actor) =>
    command("recordLegacySettlement", input, actor, async (transaction, ctx) => {
      const invoiceId = idOf(input.invoiceId, "invoiceId");
      const date = businessDate(input.date, "date", today());
      const originalStatus = textOf(input.originalStatus, 20, "Original status");
      const note = textOf(input.note, 400, "Note");
      const { vendor, invoice } = await lockInvoiceForCommand(invoiceId, transaction);
      await requireTerms(invoiceId, transaction);
      const rows = await loadObligations(sequelize, transaction, [invoiceId], { lock: true });
      const holds = await loadActiveHolds(sequelize, transaction, [invoiceId]);
      const open = sum(rows, (r) => r.openCents);
      const amountCents = input.amountCents === undefined || input.amountCents === null ? open : positiveCents(input.amountCents);
      if (open <= 0) throw httpError(409, `Nothing is open on ${invoice.invoiceNumber}.`, "nothing_open");
      if (amountCents > open) throw httpError(409, `Only ${money(open)} is open on ${invoice.invoiceNumber}.`, "exceeds_open");
      const list = [{ invoiceId, obligationId: null, amountCents }];
      const expanded = expandAllocations(list, { invoices: new Map([[invoiceId, invoice]]), rows, holds });
      const reason = `Migrated from the Invoice Tracker${originalStatus ? ` (status ${originalStatus})` : ""}${note ? `: ${note}` : ""}`;
      const txn = await insertTransaction(transaction, ctx, {
        vendorId: vendor.id,
        type: "legacy_settlement",
        amountCents,
        date,
        reason,
        sourceInvoiceId: invoiceId,
        isLegacy: true,
      });
      const applications = await applyAllocations(transaction, ctx, txn, expanded, rows, date);
      await recalcObligations(sequelize, transaction, applications.map((a) => a.obligationId));
      await recalcTransactions(sequelize, transaction, [txn.id]);
      await event(transaction, ctx, {
        action: "legacy_settlement.recorded",
        entityType: "vendorTransaction",
        entityId: txn.id,
        vendorId: vendor.id,
        invoiceId,
        after: { number: txn.number, amountCents, date, originalStatus, applications },
        reason,
      });
      return { transaction: await reloadTransaction(transaction, txn.id), applications };
    });

  // ---------- schedule commands ----------

  const nextVersion = async (invoiceId, transaction) => {
    const [row] = await q("SELECT COALESCE(MAX(scheduleVersion), 0) AS v FROM invoiceObligations WHERE invoiceId = :id", { id: invoiceId }, transaction);
    return Number(row.v) + 1;
  };

  const insertRows = async (transaction, invoice, version, rows) => {
    const ids = [];
    for (let i = 0; i < rows.length; i += 1) {
      const r = rows[i];
      // eslint-disable-next-line no-await-in-loop
      const id = await insert(
        `INSERT INTO invoiceObligations (invoiceId, vendorId, scheduleVersion, seq, kind, dueDate, dueDateSource, amount, originalAmount)
         VALUES (:invoiceId, :vendorId, :version, :seq, :kind, :dueDate, :source, :amount, :amount)`,
        {
          invoiceId: invoice.id,
          vendorId: invoice.vendorId,
          version,
          seq: i + 1,
          kind: r.kind,
          dueDate: r.dueDate || null,
          source: r.dueDateSource || "terms",
          amount: toDecimal(r.amountCents),
        },
        transaction
      );
      ids.push(id);
    }
    return ids;
  };

  /**
   * Replaces affected open lines (addendum §4 schedule change): paid lines untouched; a partly paid line is
   * split (its amount becomes what was paid); an unpaid line is superseded; the new version carries exactly
   * the new open amounts. Applications are never moved. Writes the schedule event used by as-of replays.
   */
  const replaceLines = async (transaction, ctx, { invoice, affected, newRows, cause, effectiveOn, reason, totalCents, oneToOne = false, extra = {} }) => {
    const holds = await loadActiveHolds(sequelize, transaction, [invoice.id]);
    const affectedIds = new Set(affected.map((r) => r.id));
    const lineHolds = holds.filter((h) => h.obligationId && affectedIds.has(h.obligationId));
    // A hold on one line can follow that line only when each affected line has exactly one replacement.
    if (lineHolds.length && !oneToOne) {
      throw httpError(409, "Release or move the holds on the affected installments first.", "hold_on_line");
    }
    await recalcObligations(sequelize, transaction, [...affectedIds]);
    const version = await nextVersion(invoice.id, transaction);
    const superseded = [];
    const split = [];
    for (const r of affected) {
      if (r.appliedCents > 0) {
        // eslint-disable-next-line no-await-in-loop
        await run(
          `UPDATE invoiceObligations SET amount = :paid, splitOn = :date, splitReason = :reason, updatedAt = CURRENT_TIMESTAMP(3) WHERE id = :id`,
          {
            id: r.id,
            paid: toDecimal(r.appliedCents),
            date: effectiveOn,
            reason: `${reason}`.slice(0, 200) + `; unpaid ${money(r.amountCents - r.appliedCents)} moved to version ${version}`,
          },
          transaction
        );
        split.push({ id: r.id, fromCents: r.amountCents, toCents: r.appliedCents });
      } else {
        // eslint-disable-next-line no-await-in-loop
        await run(
          `UPDATE invoiceObligations SET status = 'superseded', supersededAt = CURRENT_TIMESTAMP(3), supersededBy = :userId,
                  supersededReason = :reason, updatedAt = CURRENT_TIMESTAMP(3) WHERE id = :id`,
          { id: r.id, userId: ctx.userId, reason: String(reason).slice(0, 255) },
          transaction
        );
        superseded.push(r.id);
      }
    }
    const created = await insertRows(transaction, invoice, version, newRows);
    const movedHolds = [];
    for (const h of lineHolds) {
      const to = created[affected.findIndex((r) => r.id === h.obligationId)];
      // eslint-disable-next-line no-await-in-loop
      await run("UPDATE paymentHolds SET obligationId = :to WHERE id = :id", { id: h.id, to }, transaction);
      movedHolds.push({ holdId: h.id, from: h.obligationId, to });
    }
    await event(transaction, ctx, {
      action: "schedule.changed",
      entityType: "invoice",
      entityId: invoice.id,
      vendorId: invoice.vendorId,
      invoiceId: invoice.id,
      after: { cause, version, effectiveOn, totalCents, created, superseded, split, ...(movedHolds.length ? { movedHolds } : {}), ...extra },
      reason,
    });
    return { version, created, superseded, split };
  };

  const scheduleResult = async (transaction, invoiceId, extra = {}) => ({
    invoiceId,
    obligations: await loadObligations(sequelize, transaction, [invoiceId], { all: true }),
    ...extra,
  });

  /**
   * "Use the vendor's terms" (Dec 11): an invoice whose schedule came from a due date typed on it (or a one-off override,
   * or no terms) goes onto the vendor's payment terms in force on its order date, so its due dates follow the dates the
   * terms count from. Only while nothing was ever paid or credited on it (the same rule as any re-capture). Returns
   * what to capture, or refuses with the reason.
   */
  const vendorTermsInstead = async (invoice, existing, transaction) => {
    if (!existing) throw httpError(409, "This invoice has no payment schedule yet. Set it up first.", "not_scheduled");
    if (existing.source === "vendor_default") throw httpError(409, "This invoice already uses the vendor's terms.", "already_vendor_terms");
    const [apps] = await q("SELECT COUNT(*) AS n FROM vendorApplications WHERE invoiceId = :id", { id: invoice.id }, transaction);
    if (Number(apps.n) > 0) {
      throw httpError(409, "This invoice has had payments or credits, so its terms can't change. Use Change schedule instead.", "has_applications");
    }
    const vt = await vendorTerms.getEffectiveTerms(sequelize, invoice.vendorId, invoice.orderDate, { transaction });
    if (!vt) {
      throw httpError(
        409,
        `This vendor has no payment terms in force on the order date (${invoice.orderDate}). Add them on the vendor's Terms and credit tab first.`,
        "no_vendor_terms"
      );
    }
    try {
      return { terms: terms.validateTerms(vt.terms), source: "vendor_default", agreementId: vt.agreementId };
    } catch (error) {
      throw httpError(409, `The vendor's terms agreement ${vt.agreementId} is invalid: ${error.message}`, "bad_vendor_terms");
    }
  };

  /** What "Use the vendor's terms" would give this invoice, without changing anything: the terms and the due dates. */
  const vendorTermsPreview = async (input) => {
    const invoiceId = idOf(input.invoiceId, "invoiceId");
    const [invoice] = await q(`SELECT ${INVOICE_COLUMNS} FROM invoiceTrackerInvoices WHERE id = :id`, { id: invoiceId }, bound);
    if (!invoice) throw httpError(404, "Invoice not found.", "invoice_not_found");
    const existing = await loadTerms(invoiceId, bound);
    try {
      const chosen = await vendorTermsInstead(invoice, existing, bound);
      const keptCents = (await keptTotals(sequelize, [invoiceId], bound)).get(invoiceId) || 0;
      const totalCents = ((await invoiceTotals(sequelize, [invoiceId], bound)).get(invoiceId) || 0) - keptCents;
      const rows = terms.generateRows(invoice, chosen.terms, totalCents).map((r) => ({ ...r, dueNote: terms.dueNote(chosen.terms, r) }));
      return { invoiceId, termsLabel: terms.describeTerms(chosen.terms), terms: chosen.terms, rows, problem: null };
    } catch (error) {
      if (!error.status || error.status >= 500) throw error;
      return { invoiceId, termsLabel: null, terms: null, rows: [], problem: { code: error.code, message: error.message } };
    }
  };

  /**
   * Captures the terms an invoice was bought on, once, and creates its schedule. The vendor's effective
   * terms on the invoice's order date apply unless `override` (termsJson) is given. With neither, the
   * Invoice Tracker's typed due date is used (legacy_due_date), else one line with no due date.
   * When the invoice has a typed due date and the vendor's terms give something else, nobody wins (decision R2-4):
   * `dueDateChoice` ("typed" or "terms") says which a person chose; without it the command is refused with
   * due_date_choice_needed and both dates in its details, and nothing is written.
   * Re-capturing needs `override` and is refused once the invoice has any application.
   */
  const captureTerms = (input, actor) =>
    command("captureTerms", input, actor, async (transaction, ctx) => {
      const invoiceId = idOf(input.invoiceId, "invoiceId");
      const hasOverride = input.override !== undefined && input.override !== null;
      const override = hasOverride ? terms.validateTerms(vendorTerms.validateAgreementTerms(input.override)) : null;
      const choice = input.dueDateChoice === undefined || input.dueDateChoice === null || input.dueDateChoice === "" ? null : String(input.dueDateChoice);
      if (choice !== null && !terms.DUE_DATE_CHOICES.includes(choice)) {
        throw httpError(400, "dueDateChoice must be typed or terms.", "bad_due_date_choice");
      }
      const useVendorTerms = input.useVendorTerms === true;
      if (useVendorTerms && hasOverride) throw httpError(400, "Send either override or useVendorTerms, not both.", "bad_terms_input");
      const switchReason = useVendorTerms ? textOf(input.reason, 255, "Reason", { required: true, min: 3 }) : null;
      const { invoice } = await lockInvoiceForCommand(invoiceId, transaction);
      const existing = await loadTerms(invoiceId, transaction, { lock: true });
      const switched = useVendorTerms ? await vendorTermsInstead(invoice, existing, transaction) : null;
      if (existing && !override && !switched) throw httpError(409, "Terms are already captured for this invoice.", "already_captured");
      if (existing && !switched) {
        const [apps] = await q("SELECT COUNT(*) AS n FROM vendorApplications WHERE invoiceId = :id", { id: invoiceId }, transaction);
        if (Number(apps.n) > 0) throw httpError(409, "This invoice already has payments or credits. Change its schedule instead.", "has_applications");
      }
      let chosen;
      let conflict = null;
      if (override) chosen = { terms: override, source: "invoice_override", agreementId: null };
      else if (switched) chosen = switched;
      else {
        const vt = await vendorTerms.getEffectiveTerms(sequelize, invoice.vendorId, invoice.orderDate, { transaction });
        let valid = null;
        if (vt) {
          try {
            valid = terms.validateTerms(vt.terms);
          } catch (error) {
            throw httpError(409, `The vendor's terms agreement ${vt.agreementId} is invalid: ${error.message}`, "bad_vendor_terms");
          }
        }
        conflict = valid ? terms.dueDateConflictOf(invoice, valid) : null;
        if (conflict && !choice) {
          throw httpError(
            409,
            `Choose the due date of invoice ${invoice.invoiceNumber}: ${terms.describeConflict(conflict)}.`,
            "due_date_choice_needed",
            { invoiceId, invoiceNumber: invoice.invoiceNumber, ...conflict }
          );
        }
        if (conflict && choice === "typed") chosen = { terms: terms.legacyTerms(invoice.paymentDueBy), source: "legacy_due_date", agreementId: null };
        else if (valid) chosen = { terms: valid, source: "vendor_default", agreementId: vt.agreementId };
        else if (invoice.paymentDueBy) chosen = { terms: terms.legacyTerms(invoice.paymentDueBy), source: "legacy_due_date", agreementId: null };
        else chosen = { terms: terms.NO_TERMS, source: "none", agreementId: null };
      }
      // A re-capture keeps the differences someone decided to keep out of what is owed (R2-5) out of the new schedule.
      const keptCents = existing ? (await keptTotals(sequelize, [invoiceId], transaction)).get(invoiceId) || 0 : 0;
      const totalCents = ((await invoiceTotals(sequelize, [invoiceId], transaction)).get(invoiceId) || 0) - keptCents;
      const rows = terms.generateRows(invoice, chosen.terms, totalCents).map((r) => ({
        ...r,
        dueDateSource: chosen.source === "legacy_due_date" ? "legacy" : "terms",
      }));
      const basisDate = terms.basisDateFor(invoice, chosen.terms).date;
      if (existing) {
        await run(
          `UPDATE invoiceTerms SET agreementId = :agreementId, termsJson = :termsJson, basisDate = :basisDate, source = :source,
                  capturedAt = CURRENT_TIMESTAMP(3), capturedBy = :userId, updatedAt = CURRENT_TIMESTAMP(3) WHERE invoiceId = :invoiceId`,
          { invoiceId, agreementId: chosen.agreementId, termsJson: JSON.stringify(chosen.terms), basisDate, source: chosen.source, userId: ctx.userId },
          transaction
        );
      } else {
        await run(
          `INSERT INTO invoiceTerms (invoiceId, vendorId, agreementId, termsJson, basisDate, source, capturedBy)
           VALUES (:invoiceId, :vendorId, :agreementId, :termsJson, :basisDate, :source, :userId)`,
          {
            invoiceId,
            vendorId: invoice.vendorId,
            agreementId: chosen.agreementId,
            termsJson: JSON.stringify(chosen.terms),
            basisDate,
            source: chosen.source,
            userId: ctx.userId,
          },
          transaction
        );
      }
      await fault("captureTerms.afterTerms");
      const active = existing ? await loadObligations(sequelize, transaction, [invoiceId], { lock: true }) : [];
      const change = await replaceLines(transaction, ctx, {
        invoice,
        affected: active,
        newRows: rows,
        cause: existing ? "override" : "capture",
        effectiveOn: invoice.orderDate,
        reason: switched
          ? `Now on the vendor's terms (${terms.describeTerms(chosen.terms)}) instead of ${{ legacy_due_date: "the due date typed on the invoice", invoice_override: "terms set for this invoice", none: "no terms" }[existing.source] || existing.source}: ${switchReason}`
          : existing
            ? "Terms re-captured with an invoice override"
            : "Terms captured",
        totalCents,
        extra: {
          source: chosen.source,
          agreementId: chosen.agreementId,
          terms: chosen.terms,
          ...(switched ? { previousSource: existing.source, previousTerms: existing.terms } : {}),
          // Who chose and when is the event itself (R2-4).
          ...(conflict ? { dueDateChoice: { choice, typedDueDate: conflict.typedDueDate, termsLabel: conflict.termsLabel, termsDueDates: conflict.termsDueDates } } : {}),
        },
      });
      return scheduleResult(transaction, invoiceId, {
        source: chosen.source,
        agreementId: chosen.agreementId,
        terms: chosen.terms,
        termsLabel: terms.describeTerms(chosen.terms),
        totalCents,
        version: change.version,
      });
    });

  /** New schedule for the open remainder (extension, installment agreement). New lines must add up exactly. */
  const reschedule = (input, actor) =>
    command("reschedule", input, actor, async (transaction, ctx) => {
      const invoiceId = idOf(input.invoiceId, "invoiceId");
      const reason = textOf(input.reason, 255, "Reason", { required: true, min: 3 });
      if (!Array.isArray(input.rows) || !input.rows.length || input.rows.length > 120) {
        throw httpError(400, "rows must list 1 to 120 new schedule lines.", "bad_rows");
      }
      const newRows = input.rows.map((r, i) => {
        if (!isDate(r?.dueDate)) throw httpError(400, `Line ${i + 1} needs a due date.`, "bad_date");
        return { kind: "installment", amountCents: positiveCents(r.amountCents, `Line ${i + 1} amountCents`), dueDate: r.dueDate, dueDateSource: "extension" };
      });
      const { invoice } = await lockInvoiceForCommand(invoiceId, transaction);
      refuseArchived(invoice);
      await requireTerms(invoiceId, transaction);
      const date = businessDate(input.date, "date", today());
      if (date < (await lastScheduleDate(invoice, transaction))) {
        throw httpError(400, "A schedule change can't be dated before the invoice or its previous schedule change.", "bad_date");
      }
      const rows = await loadObligations(sequelize, transaction, [invoiceId], { lock: true });
      const open = rows.filter((r) => r.openCents > 0);
      const remainder = sum(open, (r) => r.openCents);
      if (!open.length) throw httpError(409, `Nothing is open on ${invoice.invoiceNumber}.`, "nothing_open");
      const newSum = sum(newRows, (r) => r.amountCents);
      if (newSum !== remainder) {
        throw httpError(409, `The new schedule totals ${money(newSum)} but ${money(remainder)} is open.`, "schedule_mismatch");
      }
      const totalCents = sum(rows, (r) => r.amountCents);
      const change = await replaceLines(transaction, ctx, { invoice, affected: open, newRows, cause: "reschedule", effectiveOn: date, reason, totalCents });
      return scheduleResult(transaction, invoiceId, { version: change.version, split: change.split, superseded: change.superseded });
    });

  /**
   * Brings the schedule in line with the invoice's current total (the Invoice Tracker owns invoice lines
   * today), less any difference kept out of what is owed (keepTotalDifference). Decreases come off the latest-due
   * open lines; increases go on the last open line (or follow the terms when nothing is open). Refused with 409
   * below_applied when the new total is below what is applied.
   */
  const syncInvoiceTotal = (input, actor) =>
    command("syncInvoiceTotal", input, actor, async (transaction, ctx) => {
      const invoiceId = idOf(input.invoiceId, "invoiceId");
      const { invoice } = await lockInvoiceForCommand(invoiceId, transaction);
      const captured = await loadTerms(invoiceId, transaction, { lock: true });
      if (!captured) return { invoiceId, changed: false, reason: "not_scheduled" };
      const keptCents = (await keptTotals(sequelize, [invoiceId], transaction)).get(invoiceId) || 0;
      const newTotal = ((await invoiceTotals(sequelize, [invoiceId], transaction)).get(invoiceId) || 0) - keptCents;
      const rows = await loadObligations(sequelize, transaction, [invoiceId], { lock: true });
      const scheduled = sum(rows, (r) => r.amountCents);
      const applied = sum(rows, (r) => r.appliedCents);
      if (newTotal === scheduled) return { invoiceId, changed: false, totalCents: newTotal };
      if (newTotal < applied) {
        const e = httpError(
          409,
          `The invoice total ${money(newTotal)} is below the ${money(applied)} already applied. Unallocate the excess first.`,
          "below_applied"
        );
        e.details = { totalCents: newTotal, appliedCents: applied, scheduledCents: scheduled };
        throw e;
      }
      let date = businessDate(input.date, "date", today());
      const last = await lastScheduleDate(invoice, transaction);
      if (date < last) date = last;
      const open = rows.filter((r) => r.openCents > 0).sort(byDue);
      const target = new Map();
      let extraRows = [];
      const delta = newTotal - scheduled;
      if (delta < 0) {
        let cut = -delta;
        [...open].reverse().forEach((r) => {
          const take = Math.min(r.openCents, cut);
          if (take > 0) {
            target.set(r.id, r.openCents - take);
            cut -= take;
          }
        });
      } else if (open.length) {
        const lastRow = open[open.length - 1];
        target.set(lastRow.id, lastRow.openCents + delta);
      } else {
        extraRows = terms.generateRows(invoice, captured.terms, delta).map((r) => ({ ...r, dueDateSource: "terms" }));
      }
      const affected = open.filter((r) => target.has(r.id));
      const newRows = [
        ...affected
          .filter((r) => target.get(r.id) > 0)
          .map((r) => ({ kind: r.kind, amountCents: target.get(r.id), dueDate: r.dueDate, dueDateSource: r.dueDateSource })),
        ...extraRows,
      ];
      const change = await replaceLines(transaction, ctx, {
        invoice,
        affected,
        newRows,
        cause: "total_sync",
        effectiveOn: date,
        reason: `Invoice total changed from ${money(scheduled)} to ${money(newTotal)}`,
        totalCents: newTotal,
        extra: { fromCents: scheduled },
      });
      return scheduleResult(transaction, invoiceId, { changed: true, fromCents: scheduled, totalCents: newTotal, version: change.version });
    });

  /**
   * Decision R2-5: the invoice total changed (for example items added later with the Invoice Tracker's retroactive
   * button) and someone decided the difference is not owed: the invoice stays as it is ("keep it as paid"). The
   * difference is recorded with the reason, and the schedule follows total − kept from then on, so the question
   * comes back only if the total changes again. `expectedTotalCents` is the total the person saw: if it changed
   * since, nothing is saved (409 total_changed). Nothing financial changes: no line, payment or field moves.
   */
  const keepTotalDifference = (input, actor) =>
    command("keepTotalDifference", input, actor, async (transaction, ctx) => {
      const invoiceId = idOf(input.invoiceId, "invoiceId");
      const reason = textOf(input.reason, 500, "Reason", { required: true, min: 3 });
      const expected = input.expectedTotalCents;
      if (!Number.isSafeInteger(expected)) throw httpError(400, "expectedTotalCents (the total you saw) is required.", "bad_amount");
      const { invoice } = await lockInvoiceForCommand(invoiceId, transaction);
      await requireTerms(invoiceId, transaction);
      const totalCents = (await invoiceTotals(sequelize, [invoiceId], transaction)).get(invoiceId) || 0;
      if (totalCents !== expected) {
        const e = httpError(409, `The invoice total changed to ${money(totalCents)} since you looked. Nothing was saved; reload and decide again.`, "total_changed");
        e.details = { totalCents, expectedTotalCents: expected };
        throw e;
      }
      const keptCents = (await keptTotals(sequelize, [invoiceId], transaction)).get(invoiceId) || 0;
      const rows = await loadObligations(sequelize, transaction, [invoiceId], { lock: true });
      const scheduled = sum(rows, (r) => r.amountCents);
      const difference = totalCents - keptCents - scheduled;
      if (difference === 0) throw httpError(409, "The schedule already matches the invoice total. Nothing to decide.", "nothing_to_keep");
      const keptId = await insert(
        `INSERT INTO invoiceKeptDifferences (invoiceId, amount, invoiceTotal, scheduledTotal, reason, createdBy)
         VALUES (:invoiceId, :amount, :invoiceTotal, :scheduledTotal, :reason, :userId)`,
        { invoiceId, amount: toDecimal(difference), invoiceTotal: toDecimal(totalCents), scheduledTotal: toDecimal(scheduled), reason, userId: ctx.userId },
        transaction
      );
      await event(transaction, ctx, {
        action: "invoice.total_difference_kept",
        entityType: "invoice",
        entityId: invoiceId,
        vendorId: invoice.vendorId,
        invoiceId,
        after: { keptId, differenceCents: difference, totalCents, scheduledCents: scheduled, keptCents: keptCents + difference },
        reason,
      });
      return { invoiceId, keptId, differenceCents: difference, totalCents, scheduledCents: scheduled, keptCents: keptCents + difference };
    });

  /**
   * Undoes a "keep it as it is" decision (with a reason): the difference counts again, so the invoice shows as
   * "total changed" and asks again. The decision stays in the history as cancelled.
   */
  const cancelKeptDifference = (input, actor) =>
    command("cancelKeptDifference", input, actor, async (transaction, ctx) => {
      const invoiceId = idOf(input.invoiceId, "invoiceId");
      const keptId = idOf(input.keptId, "keptId");
      const reason = textOf(input.reason, 500, "Reason", { required: true, min: 3 });
      const { invoice } = await lockInvoiceForCommand(invoiceId, transaction);
      const [kept] = await q("SELECT id, invoiceId, amount, status FROM invoiceKeptDifferences WHERE id = :keptId FOR UPDATE", { keptId }, transaction);
      if (!kept || kept.invoiceId !== invoiceId) throw httpError(404, "That decision was not found on this invoice.", "not_found");
      if (kept.status !== "active") throw httpError(409, "That decision was already undone.", "not_active");
      await run(
        `UPDATE invoiceKeptDifferences SET status = 'cancelled', cancelledAt = CURRENT_TIMESTAMP(3), cancelledBy = :userId, cancelReason = :reason
          WHERE id = :keptId`,
        { keptId, userId: ctx.userId, reason },
        transaction
      );
      await event(transaction, ctx, {
        action: "invoice.total_difference_kept_cancelled",
        entityType: "invoice",
        entityId: invoiceId,
        vendorId: invoice.vendorId,
        invoiceId,
        after: { keptId, differenceCents: cents(kept.amount) },
        reason,
      });
      return { invoiceId, keptId, cancelled: true };
    });

  /**
   * Keeps the due dates that came from the terms in step with the invoice's dates (the Invoice Tracker records them):
   * - lines waiting for their date (a received date not known yet) get it once it is known (refused if those lines
   *   already have payments);
   * - Dec 11: when the date the terms count from changes, the lines counted from it move by as many days (Net 15 from
   *   the received date: received Dec 5 → Dec 8 moves the due date from Dec 20 to Dec 23; Net 30 from the order date:
   *   ordered Dec 1 → Dec 3 moves it from Dec 31 to Jan 2);
   * - a deposit, and a prepaid invoice, are due on the order date: they follow it.
   * Only open lines whose date came from the terms move. A fixed date, a typed due date, a schedule changed by hand, a
   * part over the credit limit (the credit-limit rule, run after every command, moves it to the new order date) and
   * anything paid keep their dates; a partly paid line keeps its paid part on the old date (replaceLines splits it). The
   * terms themselves are never changed: those captured when the invoice was entered stay.
   */
  const syncBasisDate = (input, actor) =>
    command("syncBasisDate", input, actor, async (transaction, ctx) => {
      const invoiceId = idOf(input.invoiceId, "invoiceId");
      const { invoice } = await lockInvoiceForCommand(invoiceId, transaction);
      const captured = await requireTerms(invoiceId, transaction);
      const t = captured.terms;
      // Which date each line is counted from (terms.generateRows). "Invoice date" and "order date" terms both count from
      // the order date: the Invoice Tracker has one date for both. The ship date is never known.
      const counted = ["net", "due_on_receipt", "installments", "deposit_balance"].includes(t.type);
      if (!counted && t.type !== "prepaid") return { invoiceId, changed: false, reason: "no_basis" };
      const onOrderDate = (r) => r.kind === "deposit" || t.type === "prepaid";
      const basis = counted ? terms.basisDateFor(invoice, t).date : null;
      const rows = await loadObligations(sequelize, transaction, [invoiceId], { lock: true });
      const bySeq = (a, b) => a.seq - b.seq || a.id - b.id;
      const openFromTerms = (r) => r.dueDate && r.dueDateSource === "terms" && r.amountCents - r.appliedCents > 0;
      // A basis date taken away again (a received date removed) leaves the dates as they are: none is invented or dropped.
      const waiting = basis ? rows.filter((r) => !r.dueDate).sort(bySeq) : [];
      if (waiting.some((r) => r.appliedCents > 0)) {
        throw httpError(409, "Lines waiting for a due date already have payments. Change the schedule instead.", "rows_have_payments");
      }
      // The date the terms give each line now, from the invoice's dates as they are: lines already on it don't move, so
      // running this again changes nothing, and a line written from the new date (a total change, the credit-limit rule)
      // is never moved twice. Installments are moved by as many days as their basis date changed (which one a line is
      // can't be told once lines are split).
      const previous = captured.basisDate || null;
      const shiftDays = basis && previous && previous !== basis ? daysBetween(previous, basis) : 0;
      const termsDate = (r) => {
        if (onOrderDate(r)) return invoice.orderDate;
        if (!basis) return r.dueDate;
        if (r.kind === "installment") return shiftDays ? addDays(r.dueDate, shiftDays) : r.dueDate;
        if (t.type === "net" || t.type === "deposit_balance") return addDays(basis, t.netDays || 0);
        if (t.type === "due_on_receipt") return basis;
        return r.dueDate;
      };
      const moved = rows.filter((r) => openFromTerms(r) && termsDate(r) !== r.dueDate);
      const shifted = moved.filter((r) => !onOrderDate(r)).sort(bySeq);
      const toOrderDate = moved.filter(onOrderDate).sort(bySeq);
      if (basis && previous !== basis) {
        await run("UPDATE invoiceTerms SET basisDate = :basis, updatedAt = CURRENT_TIMESTAMP(3) WHERE invoiceId = :invoiceId", { basis, invoiceId }, transaction);
      }
      if (!waiting.length && !shifted.length && !toOrderDate.length) {
        return { invoiceId, changed: false, reason: counted && !basis ? "waiting" : "nothing_waiting", basisDate: basis };
      }
      let index = 0;
      // Each affected line with its replacement, in the schedule's order (a deposit stays before its balance).
      const pairs = [
        ...waiting.map((r) => [r, { kind: r.kind, amountCents: r.amountCents, dueDate: terms.dueDateOnceKnown(invoice, t, r, r.kind === "installment" ? index++ : 0) }]),
        ...shifted.map((r) => [r, { kind: r.kind, amountCents: r.amountCents - r.appliedCents, dueDate: termsDate(r) }]),
        ...toOrderDate.map((r) => [r, { kind: r.kind, amountCents: r.amountCents - r.appliedCents, dueDate: invoice.orderDate }]),
      ].sort((a, b) => bySeq(a[0], b[0]));
      const label = t.basis === "received_date" ? "received date" : t.basis === "ship_date" ? "ship date" : "order date";
      // How far the lines counted from the basis date move (the first one; they all move alike).
      const step = shifted.length ? daysBetween(shifted[0].dueDate, termsDate(shifted[0])) : 0;
      const days = Math.abs(step);
      const reasons = [
        waiting.length ? `Due date set from the ${label} ${basis}` : null,
        shifted.length
          ? `The ${label} ${previous && previous !== basis ? `changed from ${previous} to ${basis}` : `is ${basis}`}, so due dates from the terms move ${days} day${days === 1 ? "" : "s"} ${step > 0 ? "later" : "earlier"}`
          : null,
        toOrderDate.length ? `The order date is now ${invoice.orderDate}, so ${t.type === "prepaid" ? "what is due on it" : "the deposit"} moves to it` : null,
      ].filter(Boolean);
      const from = basis || invoice.orderDate;
      const last = await lastScheduleDate(invoice, transaction);
      const change = await replaceLines(transaction, ctx, {
        invoice,
        affected: pairs.map(([r]) => r),
        newRows: pairs.map(([, n]) => ({ ...n, dueDateSource: "terms" })),
        cause: "basis_date",
        effectiveOn: from > last ? from : last,
        oneToOne: true,
        reason: reasons.join("; "),
        totalCents: sum(rows, (r) => r.amountCents),
        extra: {
          ...(shifted.length ? { basisFrom: previous, basisTo: basis, shiftDays: step } : {}),
          ...(toOrderDate.length ? { orderDate: invoice.orderDate } : {}),
        },
      });
      return scheduleResult(transaction, invoiceId, {
        changed: true,
        version: change.version,
        basisDate: basis,
        ...(shifted.length ? { shiftDays: step } : {}),
        ...(toOrderDate.length ? { orderDate: invoice.orderDate } : {}),
      });
    });

  /**
   * A vendor's terms agreement edited (Dec 14, the owner's choice) or deleted (Dec 15: `deleted`): every invoice still
   * owing that uses the vendor's terms, and whose terms come from one of `agreementIds` (before or after), follows the
   * terms now in force on its order date (followTerms.js plans each one). Paid parts keep their dates; a schedule changed by hand and a
   * hold on one line keep theirs too, and are listed with why. Archived invoices are left out. The credit-limit rule
   * runs after it (every command does). Returns { moved, termsOnly, leftAlone }: [{ invoiceId, invoiceNumber, ... }].
   */
  const followVendorTerms = (input, actor) =>
    command("followVendorTerms", input, actor, async (transaction, ctx) => {
      const vendorId = idOf(input.vendorId, "vendorId");
      if (!Array.isArray(input.agreementIds) || !input.agreementIds.length) throw httpError(400, "agreementIds must list the agreements that changed.", "bad_agreements");
      const agreementIds = new Set(input.agreementIds.map((x) => idOf(x, "agreementIds")));
      const reason = textOf(input.reason, 500, "Reason", { required: true, min: 3 });
      const what = input.deleted ? "The vendor's agreement was deleted" : "The vendor's terms were edited";
      await lockVendor(sequelize, transaction, vendorId);
      const ids = (
        await q(
          `SELECT i.id FROM invoiceTrackerInvoices i JOIN invoiceTerms it ON it.invoiceId = i.id
            WHERE i.vendorId = :vendorId AND i.isArchived = 0 AND it.source = 'vendor_default' ORDER BY i.id`,
          { vendorId },
          transaction
        )
      ).map((r) => r.id);
      const out = { moved: [], termsOnly: [], leftAlone: [] };
      if (!ids.length) return out;
      const invoices = await lockInvoices(sequelize, transaction, ids);
      const lines = await loadObligations(sequelize, transaction, ids, { lock: true });
      const lineHoldIds = new Set((await loadActiveHolds(sequelize, transaction, ids)).filter((h) => h.obligationId).map((h) => h.obligationId));
      const linesBy = new Map();
      lines.forEach((l) => {
        if (!linesBy.has(l.invoiceId)) linesBy.set(l.invoiceId, []);
        linesBy.get(l.invoiceId).push(l);
      });
      const date = today();
      for (const invoiceId of ids) {
        const invoice = invoices.get(invoiceId);
        // eslint-disable-next-line no-await-in-loop
        const captured = await loadTerms(invoiceId, transaction, { lock: true });
        // eslint-disable-next-line no-await-in-loop
        const vt = invoice.orderDate ? await vendorTerms.getEffectiveTerms(sequelize, vendorId, invoice.orderDate, { transaction }) : null;
        if (!agreementIds.has(captured.agreementId) && !(vt && agreementIds.has(vt.agreementId))) continue;
        let newTerms = null;
        let termsProblem = null;
        if (vt) {
          try {
            newTerms = terms.validateTerms(vt.terms);
          } catch (error) {
            termsProblem = "bad_terms";
          }
        }
        const plan = planFollow({ invoice, captured, lines: linesBy.get(invoiceId) || [], lineHoldIds, newTerms, newAgreementId: vt ? vt.agreementId : null, termsProblem });
        const head = { invoiceId, invoiceNumber: invoice.invoiceNumber };
        if (plan.status === "paid" || plan.status === "same") continue;
        if (plan.status === "left") {
          out.leftAlone.push({ ...head, why: plan.why, whyText: LEFT_ALONE[plan.why] });
          continue;
        }
        const label = `${terms.describeTerms(captured.terms)} → ${terms.describeTerms(newTerms)}`;
        const basisDate = terms.basisDateFor(invoice, newTerms).date;
        // eslint-disable-next-line no-await-in-loop
        await run(
          `UPDATE invoiceTerms SET agreementId = :agreementId, termsJson = :termsJson, basisDate = :basisDate, updatedAt = CURRENT_TIMESTAMP(3)
            WHERE invoiceId = :invoiceId`,
          { invoiceId, agreementId: vt.agreementId, termsJson: JSON.stringify(newTerms), basisDate },
          transaction
        );
        const detail = { previousAgreementId: captured.agreementId, agreementId: vt.agreementId, previousTerms: captured.terms, terms: newTerms };
        if (plan.status === "terms_only") {
          // eslint-disable-next-line no-await-in-loop
          await event(transaction, ctx, {
            action: "invoice.terms_followed",
            entityType: "invoice",
            entityId: invoiceId,
            vendorId,
            invoiceId,
            before: { agreementId: captured.agreementId, terms: captured.terms },
            after: { agreementId: vt.agreementId, terms: newTerms, datesChanged: false },
            reason: `${what} (${label}); its due dates stay the same: ${reason}`.slice(0, 500),
          });
          out.termsOnly.push(head);
          continue;
        }
        const open = (linesBy.get(invoiceId) || []).filter((l) => l.openCents > 0);
        // eslint-disable-next-line no-await-in-loop
        const last = await lastScheduleDate(invoice, transaction);
        // eslint-disable-next-line no-await-in-loop
        const change = await replaceLines(transaction, ctx, {
          invoice,
          affected: open,
          newRows: plan.rows,
          cause: input.deleted ? "agreement_deleted" : "agreement_edited",
          effectiveOn: date > last ? date : last,
          reason: `${what} (${label}): ${reason}`.slice(0, 500),
          totalCents: plan.scheduledCents,
          extra: detail,
        });
        out.moved.push({ ...head, version: change.version });
      }
      return out;
    });

  return {
    recordPayment,
    applyCreditRule,
    followVendorTerms,
    whereMoneyGoes,
    recordCredit,
    allocate,
    unallocate,
    recordRefund,
    reversePayment,
    reverseCredit,
    reverseLegacySettlement,
    reverseRefund,
    keepTotalDifference,
    cancelKeptDifference,
    markInvoicePaid,
    payInvoiceShipping,
    moveToInvoice,
    placeHold,
    releaseHold,
    recordLegacySettlement,
    captureTerms,
    reschedule,
    syncInvoiceTotal,
    syncBasisDate,
    vendorTermsPreview,
    today,
    /** The same service with every command inside the caller's transaction (committed or rolled back together). */
    within: (transaction) => createLedgerService({ ...options, transaction }),
  };
};

module.exports = { createLedgerService, METHODS, HOLD_REASONS, money, RULE_KEY };
