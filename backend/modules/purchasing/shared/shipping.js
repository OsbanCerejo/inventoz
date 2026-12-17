"use strict";

// Shipping on an invoice (Dec 16, docs/purchasing/build/SHIPPING-PAYMENTS.md). Two separate things:
// - shipping on the vendor's own bill: part of the invoice's total. splitOf says how much of the total is goods and how
//   much is shipping, and what is paid of each ("Pay shipping" marks its payments in invoiceShippingPayments);
// - shipping by someone else (a driver, FedEx): an invoice of its own under that shipper, with no items. It is in
//   invoiceShippingBills (Dec 17), which keeps it out of the vendors' invoices, and can be linked to the invoices it
//   shipped by invoiceShippingShares (none, one or several).
// Reads only. Before migrations 160 and 170 the tables are missing: nothing is shipping then, so the Invoice Tracker and
// the nightly checks keep working while a deploy waits for its migration.

const cents = (v) => Math.round(Number(v || 0) * 100);
const missingTable = (error) => (error?.parent?.code || error?.original?.code) === "ER_NO_SUCH_TABLE";

const read = async (sequelize, sql, replacements, transaction) => {
  try {
    return (await sequelize.query(sql, { replacements, transaction }))[0];
  } catch (error) {
    if (missingTable(error)) return [];
    throw error;
  }
};

/** SQL: the invoice `alias` is itself a shipper's bill. Only where migration 170 has run (the Purchasing screens). */
const isShippingBillSql = (alias) => `EXISTS (SELECT 1 FROM invoiceShippingBills shb WHERE shb.invoiceId = ${alias}.id)`;

/** Every shipper's bill there is, removed ones too (a Set of invoice ids): what the other lists leave out. */
const allBillIds = async (sequelize, { transaction = null } = {}) =>
  new Set((await read(sequelize, "SELECT invoiceId FROM invoiceShippingBills", {}, transaction)).map((r) => Number(r.invoiceId)));

/** Vendors that only ship: every invoice they have is a shipper's bill (a Set of vendor ids). */
const shipperOnlyVendorIds = async (sequelize, { transaction = null } = {}) =>
  new Set(
    (
      await read(
        sequelize,
        `SELECT DISTINCT b.vendorId FROM invoiceShippingBills shb JOIN invoiceTrackerInvoices b ON b.id = shb.invoiceId
          WHERE b.vendorId IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM invoiceTrackerInvoices g LEFT JOIN invoiceShippingBills x ON x.invoiceId = g.id WHERE g.vendorId = b.vendorId AND x.invoiceId IS NULL)`,
        {},
        transaction
      )
    ).map((r) => Number(r.vendorId))
  );

/**
 * Which of these invoices are a shipper's bill, with the invoices each is for (an empty list when it isn't linked):
 * Map(billId → [{ invoiceId, invoiceNumber, vendorName, amountCents }]).
 */
const shippingForOf = async (sequelize, billIds, { transaction = null } = {}) => {
  const out = new Map();
  if (!billIds.length) return out;
  const bills = await read(sequelize, "SELECT invoiceId FROM invoiceShippingBills WHERE invoiceId IN (:ids)", { ids: billIds }, transaction);
  if (!bills.length) return out;
  bills.forEach((b) => out.set(Number(b.invoiceId), []));
  const rows = await read(
    sequelize,
    `SELECT s.shippingInvoiceId, s.invoiceId, s.amount, i.invoiceNumber, COALESCE(v.name, i.vendorName) AS vendorName
       FROM invoiceShippingShares s JOIN invoiceTrackerInvoices i ON i.id = s.invoiceId
       LEFT JOIN invoiceTrackerVendors v ON v.id = i.vendorId
      WHERE s.shippingInvoiceId IN (:ids) ORDER BY s.id`,
    { ids: [...out.keys()] },
    transaction
  );
  rows.forEach((r) => {
    out.get(Number(r.shippingInvoiceId)).push({ invoiceId: Number(r.invoiceId), invoiceNumber: r.invoiceNumber, vendorName: r.vendorName, amountCents: cents(r.amount) });
  });
  return out;
};

const isShippingBill = async (sequelize, invoiceId, { transaction = null } = {}) =>
  (await shippingForOf(sequelize, [Number(invoiceId)], { transaction })).size > 0;

/** The shippers' bills for one invoice, oldest first (removed ones are archived, so they are left out): [{ billId, shareCents }]. */
const billsFor = async (sequelize, invoiceId, { transaction = null } = {}) =>
  (
    await read(
      sequelize,
      `SELECT s.shippingInvoiceId, s.amount FROM invoiceShippingShares s JOIN invoiceTrackerInvoices b ON b.id = s.shippingInvoiceId
        WHERE s.invoiceId = :id AND b.isArchived = 0 ORDER BY s.id`,
      { id: Number(invoiceId) },
      transaction
    )
  ).map((r) => ({ billId: Number(r.shippingInvoiceId), shareCents: cents(r.amount) }));

/** The payments marked as paying the shipping on this invoice's own bill, newest last (undone ones left out). */
const shippingPaymentsOf = async (sequelize, invoiceId, { transaction = null } = {}) =>
  (
    await read(
      sequelize,
      `SELECT a.id, a.transactionId, a.amount, DATE_FORMAT(a.appliedOn, '%Y-%m-%d') AS appliedOn, t.number, t.method
         FROM invoiceShippingPayments m JOIN vendorApplications a ON a.id = m.applicationId JOIN vendorTransactions t ON t.id = a.transactionId
        WHERE a.invoiceId = :id AND a.status = 'active' ORDER BY a.id`,
      { id: Number(invoiceId) },
      transaction
    )
  ).map((r) => ({ applicationId: Number(r.id), transactionId: Number(r.transactionId), number: r.number, method: r.method || null, date: r.appliedOn, amountCents: cents(r.amount) }));

/** Which of these applications are marked as shipping (a Set of ids). */
const markedOf = async (sequelize, applicationIds, { transaction = null } = {}) => {
  if (!applicationIds.length) return new Set();
  const rows = await read(sequelize, "SELECT applicationId FROM invoiceShippingPayments WHERE applicationId IN (:ids)", { ids: applicationIds }, transaction);
  return new Set(rows.map((r) => Number(r.applicationId)));
};

/**
 * Goods and shipping of one invoice: what is owed, paid and open of each. A payment marked as shipping pays the shipping;
 * anything else pays the goods first and reaches the shipping only once the goods are paid, so paying the whole invoice
 * pays both. The two parts always add up to the invoice. Null without shipping, or when the bill's total is less than it.
 */
const splitOf = ({ totalCents, shippingCents, appliedCents, markedCents }) => {
  if (!(shippingCents > 0) || totalCents < shippingCents) return null;
  const goodsCents = totalCents - shippingCents;
  const direct = Math.min(markedCents, shippingCents, appliedCents);
  const spill = Math.max(0, appliedCents - direct - goodsCents);
  const shippingPaidCents = direct + Math.min(spill, shippingCents - direct);
  const goodsPaidCents = appliedCents - shippingPaidCents;
  return {
    goodsCents,
    goodsPaidCents,
    goodsOpenCents: goodsCents - goodsPaidCents,
    shippingCents,
    shippingPaidCents,
    shippingOpenCents: shippingCents - shippingPaidCents,
  };
};

module.exports = { isShippingBillSql, allBillIds, shipperOnlyVendorIds, shippingForOf, isShippingBill, billsFor, shippingPaymentsOf, markedOf, splitOf };
