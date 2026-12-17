"use strict";

// Dec 16 (docs/purchasing/build/SHIPPING-PAYMENTS.md): shipping done by someone other than the invoice's vendor: a
// driver paid by Zelle or cash, or a company such as FedEx. "Add shipping" on an invoice, or "New shipping invoice" in
// the Shipping tab (Dec 17), records who shipped it, how much, and whether it is paid already. One save makes, all or
// nothing:
// - the shipper as a vendor, when the name is new (its category: Service provider);
// - an invoice of its own under that shipper, with no items, kept apart from the vendors' invoices
//   (invoiceShippingBills). Its number is the one the shipper gave, or made: SHIP-<invoice number>, or SHIP-<today>
//   when it isn't linked to an invoice. What is owed to the shipper, its due date and its payments work like
//   everywhere in Purchasing;
// - how much of it is for which invoice, when it is linked (one truck can bring the goods of several invoices);
// - the payment, when it is paid already.
// The goods invoices themselves don't change: what is owed to their vendors, and their credit limits, stay as they are.
//
// "Link invoices" says afterwards which invoices it shipped, or that it shipped none of them (setLinks).
//
// "Remove" undoes it: the payment made for it is cancelled (it stays in the history, like any cancelled payment) and
// the bill is archived. There is no edit: an amount that was wrong is removed and added again.

const { runCommand, httpError, recordEvent } = require("../shared/db");
const { isDate, todayNY } = require("../ledger/dates");
const reads = require("../shared/shipping");
const { vendorCodeFor, createVendorQueries } = require("../vendors/public");

const MAX_CENTS = 100000000; // $1,000,000, the Invoice Tracker's limit
const MAX_SHARES = 50;
const MAX_NUMBER = 255;
const NOTE_MAX = 500;
const PREFIX = "SHIP-";
const CATEGORY = "service_provider";
const PIN = "Shipping paid to the shipper";

const bad = (message, code, field) => Object.assign(httpError(400, message, code), { field });
const money = (cents) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const dollars = (cents) => (cents / 100).toFixed(2);
const textOf = (value) => (value === undefined || value === null ? "" : String(value).trim().replace(/\s+/g, " "));
const idOf = (value) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** Which invoices it is for, checked: [{ invoiceId, amountCents }], adding up to the whole amount; [] when not linked. */
const parseShares = (list, totalCents) => {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list) || list.length > MAX_SHARES) throw bad("Say which invoices the shipping is for.", "bad_shares", "shares");
  if (!list.length) return [];
  const shares = list.map((s) => ({ invoiceId: idOf(s?.invoiceId), amountCents: Number(s?.amountCents) }));
  if (shares.some((s) => !s.invoiceId)) throw bad("Say which invoices the shipping is for.", "bad_shares", "shares");
  if (new Set(shares.map((s) => s.invoiceId)).size !== shares.length) throw bad("The same invoice is listed twice.", "share_twice", "shares");
  if (shares.some((s) => !Number.isSafeInteger(s.amountCents) || s.amountCents <= 0)) throw bad("Each invoice needs its part of the amount.", "bad_share", "shares");
  const total = shares.reduce((sum, s) => sum + s.amountCents, 0);
  if (total !== totalCents) throw bad(`The parts add up to ${money(total)}, not ${money(totalCents)}.`, "shares_total", "shares");
  return shares;
};

/** The request, checked: { vendorId | newVendorName, invoiceNumber, amountCents, shares, paid, dueDate, note }. */
const parse = (body, today) => {
  const amountCents = Number(body.amountCents);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > MAX_CENTS) throw bad("Enter what the shipping costs.", "bad_amount", "amountCents");
  const vendorId = body.vendorId === undefined || body.vendorId === null ? null : idOf(body.vendorId);
  const newVendorName = textOf(body.newVendorName);
  if (!vendorId && !newVendorName) throw bad("Choose who shipped it.", "shipper_required", "vendorId");
  if (vendorId && newVendorName) throw bad("Send either vendorId or newVendorName, not both.", "shipper_required", "vendorId");

  const invoiceNumber = textOf(body.invoiceNumber);
  if (invoiceNumber.length > MAX_NUMBER) throw bad(`The invoice number is too long (${MAX_NUMBER} characters at most).`, "too_long", "invoiceNumber");
  const shares = parseShares(body.shares, amountCents);

  let paid = null;
  if (body.paid) {
    const date = body.paid.date === undefined || body.paid.date === null || body.paid.date === "" ? today : String(body.paid.date);
    if (!isDate(date)) throw bad("Enter the day it was paid.", "bad_date", "paid.date");
    if (date > today) throw bad("A payment can't be dated after today.", "future_date", "paid.date");
    paid = { date, method: body.paid.method || null, reference: textOf(body.paid.reference) || null };
  }
  const dueDate = paid || !body.dueDate ? null : String(body.dueDate);
  if (dueDate && !isDate(dueDate)) throw bad("Enter a full date to pay it by, or leave it empty.", "bad_date", "dueDate");
  const note = body.note === undefined || body.note === null ? "" : String(body.note).trim();
  if (note.length > NOTE_MAX) throw bad(`The note is too long (${NOTE_MAX} characters at most).`, "too_long", "note");
  return { vendorId, newVendorName, confirmNewVendor: body.confirmNewVendor === true, invoiceNumber: invoiceNumber || null, amountCents, shares, paid, dueDate, note: note || null };
};

/**
 * createShippingBills({ sequelize, invoices, ledger, vendorService, adapter, today? })
 * invoices: the InvoiceService; ledger: a LedgerService (its `within` joins this save's transaction).
 */
const createShippingBills = ({ sequelize, invoices, ledger, vendorService, adapter, today = () => todayNY() }) => {
  const q = async (sql, replacements, transaction) => (await sequelize.query(sql, { replacements, transaction }))[0];
  const vendorQueries = createVendorQueries({ sequelize });

  const assertOpen = async (transaction) => {
    if (!(await invoices.isOpen(transaction)) || !(await adapter.paymentsMoved(transaction))) {
      throw httpError(409, "Invoices and payments are still in the Invoice Tracker. Shipping is added once Purchasing has taken over.", "invoice_entry_not_open");
    }
  };

  /** The shipper: the vendor chosen, the one a typed name (or alias) already belongs to, or a new one. Its row is locked. */
  const shipperOf = async (input, actor, { canCreateVendor }, transaction) => {
    let id = input.vendorId;
    let created = false;
    if (!id) {
      const found = await vendorService.findDuplicates(input.newVendorName, { transaction });
      if (found.exact) id = Number(found.exact.id);
      else {
        if (!canCreateVendor) throw httpError(403, "You don't have permission to add a vendor. Choose one from the list.", "forbidden", { permission: "vendors.create" });
        const { vendor } = await vendorService.createWithin(
          { name: input.newVendorName, confirmNotDuplicate: input.confirmNewVendor, categoryCode: CATEGORY },
          actor,
          transaction
        );
        id = Number(vendor.id);
        created = true;
      }
    }
    const [row] = await q("SELECT id, name FROM invoiceTrackerVendors WHERE id = :id FOR UPDATE", { id }, transaction);
    if (!row) throw bad("That vendor could not be found.", "vendor_not_found", "vendorId");
    await vendorService.assertVendorUsable(id, { transaction });
    return { id, name: row.name, created };
  };

  /**
   * The invoices the shipping is for, in the order given: live, and not a shipper's bill themselves. `linked`: the ones
   * it was linked to already, which may have been archived since.
   */
  const goodsInvoices = async (shares, transaction, linked = new Set()) => {
    if (!shares.length) return [];
    const rows = await q("SELECT id, invoiceNumber, vendorId, isArchived FROM invoiceTrackerInvoices WHERE id IN (:ids)", { ids: shares.map((s) => s.invoiceId) }, transaction);
    const byId = new Map(rows.map((r) => [Number(r.id), r]));
    const shipping = await reads.shippingForOf(sequelize, [...byId.keys()], { transaction });
    return shares.map((s) => {
      const inv = byId.get(s.invoiceId);
      if (!inv) throw bad("An invoice in the list could not be found.", "invoice_not_found", "shares");
      if (Number(inv.isArchived) && !linked.has(s.invoiceId)) throw httpError(409, `Invoice ${inv.invoiceNumber} is archived. Restore it first.`, "invoice_archived");
      if (shipping.has(s.invoiceId)) throw httpError(409, `${inv.invoiceNumber} is itself a shipping invoice.`, "shipping_bill");
      return { ...s, invoiceNumber: inv.invoiceNumber, vendorId: inv.vendorId };
    });
  };

  /**
   * The number when the shipper gave none: SHIP-123 for the invoice 123 (or SHIP-2026-12-17 for the day, when it isn't
   * linked), then SHIP-123-2, -3… for this shipper's next ones. The shipper's row is locked, so no two saves get the same.
   */
  const numberFor = async (vendorId, what, transaction) => {
    const base = `${PREFIX}${what}`.slice(0, MAX_NUMBER - 6);
    const rows = await q(
      "SELECT invoiceNumber FROM invoiceTrackerInvoices WHERE vendorId = :vendorId AND (invoiceNumber = :base OR invoiceNumber LIKE :like)",
      { vendorId, base, like: `${base.replace(/[\\%_]/g, (c) => `\\${c}`)}-%` },
      transaction
    );
    const taken = new Set(rows.map((r) => String(r.invoiceNumber).trim().toUpperCase()));
    let n = 1;
    let number = base;
    while (taken.has(number.toUpperCase())) {
      n += 1;
      number = `${base}-${n}`;
    }
    return number;
  };

  /**
   * When "Pay later" was left without a day: the shipper's own terms decide (FedEx, net 15 from the invoice date).
   * Without such terms it is due at once, so it shows as money to pay and isn't forgotten.
   */
  const dueDateFor = async (vendorId, date, transaction) => {
    const agreement = await vendorQueries.getEffectiveTerms(vendorId, date, { transaction });
    const basis = agreement ? agreement.terms.basis || "invoice_date" : null;
    return basis === "invoice_date" || basis === "order_date" ? null : date;
  };

  const insertShare = (transaction, actor, billId, g) =>
    q(
      "INSERT INTO invoiceShippingShares (shippingInvoiceId, invoiceId, amount, createdBy) VALUES (:billId, :invoiceId, :amount, :by)",
      { billId, invoiceId: g.invoiceId, amount: dollars(g.amountCents), by: actor?.id || null },
      transaction
    );

  /** What happened to the shipping of one goods invoice, in its history. */
  const goodsEvent = (transaction, actor, requestId, action, g, bill, values) =>
    recordEvent(sequelize, transaction, {
      userId: actor?.id,
      action,
      entityType: "invoice",
      entityId: g.invoiceId,
      vendorId: g.vendorId,
      invoiceId: g.invoiceId,
      ...values({ billId: bill.id, billNumber: bill.number, shipper: bill.shipper, billTotal: dollars(bill.totalCents) }),
      requestId,
    });

  /**
   * "Add shipping", "New shipping invoice". allow: { payments, createVendor } (what this person may do; the route asks).
   * Idempotent by requestId. Returns { billId, billNumber, vendorId, vendorName, newVendor, paymentId, paymentNumber }.
   */
  const add = async (body, actor, { requestId, allow = {} } = {}) => {
    const input = parse(body, today());
    if (input.paid && !allow.payments) throw httpError(403, "You don't have permission to record a payment. Choose \"Pay later\".", "forbidden", { permission: "payments.record" });
    return runCommand(sequelize, { requestId, command: "invoice.add_shipping", payload: body, userId: actor?.id }, async (transaction) => {
      await assertOpen(transaction);
      const shipper = await shipperOf(input, actor, { canCreateVendor: allow.createVendor === true }, transaction);
      const goods = await goodsInvoices(input.shares, transaction);
      const billDate = input.paid ? input.paid.date : today();
      const number = input.invoiceNumber || (await numberFor(shipper.id, goods.length ? goods[0].invoiceNumber : billDate, transaction));
      const dueDate = input.dueDate || (await dueDateFor(shipper.id, billDate, transaction));
      const { invoiceId: billId } = await invoices.createIn(
        transaction,
        true,
        {
          vendorId: shipper.id,
          invoiceNumber: number,
          orderDate: billDate,
          shippingAmount: input.amountCents / 100,
          miscellaneousAmount: 0,
          items: [],
          notes: input.note || "",
          billTotalCents: input.amountCents,
          paymentDueBy: dueDate || "",
          dueDateChoice: dueDate ? "typed" : "",
        },
        actor,
        { source: "purchasing" }
      );
      await q("INSERT INTO invoiceShippingBills (invoiceId, createdBy) VALUES (:billId, :by)", { billId, by: actor?.id || null }, transaction);
      const bill = { id: billId, number, shipper: shipper.name, totalCents: input.amountCents };
      for (const g of goods) {
        // eslint-disable-next-line no-await-in-loop
        await insertShare(transaction, actor, billId, g);
        // eslint-disable-next-line no-await-in-loop
        await goodsEvent(transaction, actor, requestId, "invoice.shipping_added", g, bill, (b) => ({ after: { ...b, amount: dollars(g.amountCents) } }));
      }
      let payment = null;
      if (input.paid) {
        const out = await ledger.within(transaction).recordPayment(
          {
            requestId: `ship-${billId}-paid`,
            vendorId: shipper.id,
            amountCents: input.amountCents,
            date: input.paid.date,
            method: input.paid.method,
            reference: input.paid.reference,
            note: input.note || (goods.length ? `Shipping for invoice ${goods.map((g) => g.invoiceNumber).join(", ")}` : `Shipping invoice ${number}`).slice(0, NOTE_MAX),
            allocations: [{ invoiceId: billId, amountCents: input.amountCents }],
            // For a shipper with a credit limit: the money is for this trip, not for its oldest bill (CB-7).
            thisInvoiceOnly: true,
            pinReason: PIN,
          },
          actor
        );
        payment = out.transaction;
      }
      return {
        billId,
        billNumber: number,
        vendorId: shipper.id,
        vendorName: shipper.name,
        newVendor: shipper.created,
        paymentId: payment ? payment.id : null,
        paymentNumber: payment ? payment.number : null,
      };
    });
  };

  /**
   * "Link invoices" (Dec 17): which invoices this shipping invoice is for, all of them at once; an empty list when it is
   * for none. The parts add up to the whole amount. `was`, when sent, is what the person saw: a change made meanwhile
   * is refused (409 links_changed). What is owed and paid doesn't change.
   */
  const setLinks = async (billId, body, actor, { requestId } = {}) => {
    const id = idOf(billId);
    if (!id) throw httpError(400, "Invalid id.", "bad_id");
    if (!Array.isArray(body.shares)) throw bad("Say which invoices the shipping is for.", "bad_shares", "shares");
    return runCommand(sequelize, { requestId, command: "invoice.link_shipping", payload: { billId: id, shares: body.shares, was: body.was }, userId: actor?.id }, async (transaction) => {
      await assertOpen(transaction);
      await adapter.lockForEdit({ invoiceId: id }, transaction);
      const before = (await reads.shippingForOf(sequelize, [id], { transaction })).get(id);
      const [row] = await q("SELECT id, invoiceNumber, vendorName, isArchived, shippingAmount FROM invoiceTrackerInvoices WHERE id = :id", { id }, transaction);
      if (!row || !before) throw httpError(404, "Shipping invoice not found.", "shipping_not_found");
      if (Number(row.isArchived)) throw httpError(409, "This shipping is removed. Restore it first.", "already_removed");
      const key = (list) => list.map((s) => `${Number(s?.invoiceId)}:${Number(s?.amountCents)}`).sort().join(",");
      if (Array.isArray(body.was) && key(body.was) !== key(before)) {
        throw httpError(409, "Someone else changed which invoices this is for. Close this and open it again.", "links_changed");
      }
      const totalCents = Math.round(Number(row.shippingAmount) * 100);
      const shares = parseShares(body.shares, totalCents);
      const goods = await goodsInvoices(shares, transaction, new Set(before.map((b) => b.invoiceId)));
      const bill = { id, number: row.invoiceNumber, shipper: row.vendorName, totalCents };
      const had = new Map(before.map((b) => [b.invoiceId, b]));
      const has = new Set(goods.map((g) => g.invoiceId));
      await q("DELETE FROM invoiceShippingShares WHERE shippingInvoiceId = :id", { id }, transaction);
      for (const g of goods) {
        const old = had.get(g.invoiceId);
        const amount = dollars(g.amountCents);
        // eslint-disable-next-line no-await-in-loop
        await insertShare(transaction, actor, id, g);
        // eslint-disable-next-line no-await-in-loop
        if (!old) await goodsEvent(transaction, actor, requestId, "invoice.shipping_added", g, bill, (b) => ({ after: { ...b, amount } }));
        else if (old.amountCents !== g.amountCents) {
          // eslint-disable-next-line no-await-in-loop
          await goodsEvent(transaction, actor, requestId, "invoice.shipping_changed", g, bill, (b) => ({ before: { ...b, amount: dollars(old.amountCents) }, after: { ...b, amount } }));
        }
      }
      for (const old of before.filter((b) => !has.has(b.invoiceId))) {
        // eslint-disable-next-line no-await-in-loop
        await goodsEvent(transaction, actor, requestId, "invoice.shipping_unlinked", old, bill, (b) => ({ before: { ...b, amount: dollars(old.amountCents) } }));
      }
      return { billId: id, billNumber: row.invoiceNumber, shares: goods.map((g) => ({ invoiceId: g.invoiceId, invoiceNumber: g.invoiceNumber, amountCents: g.amountCents })) };
    });
  };

  /**
   * "Remove" a shipper's bill added by mistake, with a reason: the payments made only for it are cancelled, then it is
   * archived. Refused while a payment on it also pays something else, or while a credit or a hold is on it.
   */
  const remove = async (billId, { reason }, actor, { requestId, allow = {} } = {}) => {
    const id = idOf(billId);
    if (!id) throw httpError(400, "Invalid id.", "bad_id");
    const why = textOf(reason);
    if (why.length < 3 || why.length > 400) throw bad("Say why it is removed (3 to 400 characters).", "reason_required", "reason");
    return runCommand(sequelize, { requestId, command: "invoice.remove_shipping", payload: { billId: id, reason: why }, userId: actor?.id }, async (transaction) => {
      await assertOpen(transaction);
      await adapter.lockForEdit({ invoiceId: id }, transaction);
      const [bill] = await q("SELECT id, invoiceNumber, vendorId, vendorName, isArchived FROM invoiceTrackerInvoices WHERE id = :id", { id }, transaction);
      const goods = (await reads.shippingForOf(sequelize, [id], { transaction })).get(id);
      if (!bill || !goods) throw httpError(404, "Shipping invoice not found.", "shipping_not_found");
      if (Number(bill.isArchived)) throw httpError(409, "This shipping is already removed.", "already_removed");
      const payments = await q(
        `SELECT t.id, t.number, t.amount,
                (SELECT COALESCE(SUM(x.amount), 0) FROM vendorApplications x WHERE x.transactionId = t.id AND x.status = 'active' AND x.invoiceId = :id) AS here
           FROM vendorTransactions t
          WHERE t.type = 'payment' AND EXISTS (SELECT 1 FROM vendorApplications a WHERE a.transactionId = t.id AND a.status = 'active' AND a.invoiceId = :id)
          ORDER BY t.id`,
        { id },
        transaction
      );
      if (payments.length && !allow.reverse) {
        throw httpError(403, "You don't have permission to cancel its payment.", "forbidden", { permission: "payments.reverse" });
      }
      const shared = payments.find((p) => dollars(Number(p.here) * 100) !== dollars(Number(p.amount) * 100));
      if (shared) {
        throw httpError(409, `${shared.number} isn't only for this shipping. Undo it on the bill ${bill.invoiceNumber} first, then remove the shipping.`, "payment_shared");
      }
      const l = ledger.within(transaction);
      for (const p of payments) {
        // eslint-disable-next-line no-await-in-loop
        await l.reversePayment({ requestId: `ship-${id}-undo-${p.id}`, transactionId: Number(p.id), mode: "reversed", reason: `Shipping removed: ${why}` }, actor);
      }
      await invoices.archiveIn(transaction, true, id, { reason: `Shipping removed: ${why}` }, actor, { source: "purchasing", fresh: false });
      for (const g of goods) {
        // eslint-disable-next-line no-await-in-loop
        await recordEvent(sequelize, transaction, {
          userId: actor?.id,
          action: "invoice.shipping_removed",
          entityType: "invoice",
          entityId: g.invoiceId,
          invoiceId: g.invoiceId,
          before: { billId: id, billNumber: bill.invoiceNumber, shipper: bill.vendorName, amount: dollars(g.amountCents) },
          reason: why,
          requestId,
        });
      }
      return { billId: id, cancelledPayments: payments.map((p) => p.number) };
    });
  };

  /** Who shipped before, the latest first, with how they were last paid: what "Who shipped it" offers first. */
  const shippers = async ({ limit = 20 } = {}) => {
    const rows = await q(
      `SELECT v.id, v.name, v.vendorCode, MAX(b.id) AS lastBillId,
              (SELECT t.method FROM vendorTransactions t WHERE t.vendorId = v.id AND t.type = 'payment' AND t.status = 'posted' AND t.method IS NOT NULL ORDER BY t.id DESC LIMIT 1) AS lastMethod
         FROM invoiceTrackerInvoices b JOIN invoiceTrackerVendors v ON v.id = b.vendorId
        WHERE b.isArchived = 0 AND ${reads.isShippingBillSql("b")} AND v.status NOT IN ('inactive', 'merged')
        GROUP BY v.id, v.name, v.vendorCode ORDER BY lastBillId DESC LIMIT :limit`,
      { limit }
    );
    return { items: rows.map((r) => ({ id: Number(r.id), name: r.name, vendorCode: vendorCodeFor(r), lastMethod: r.lastMethod || null })) };
  };

  return { add, setLinks, remove, shippers };
};

module.exports = { createShippingBills };
