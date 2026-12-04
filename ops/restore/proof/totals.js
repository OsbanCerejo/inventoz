"use strict";

// Business totals used as recovery proof (addendum §14, step 2). The same SQL runs on the source copy and on
// the restored database; the two results must be identical. Read-only.

const QUERIES = {
  openPayables: `
    SELECT COUNT(*) AS invoices, ROUND(SUM(t.total - t.paid), 2) AS openAmount FROM (
      SELECT i.id,
        (SELECT COALESCE(SUM(it.unitPrice * it.quantity), 0) FROM invoiceTrackerInvoiceItems it WHERE it.invoiceId = i.id)
          + i.shippingAmount + i.miscellaneousAmount AS total,
        (SELECT COALESCE(SUM(p.amount), 0) FROM invoiceTrackerPartialPayments p WHERE p.invoiceId = i.id AND p.deletedAt IS NULL) AS paid
      FROM invoiceTrackerInvoices i
      WHERE i.paymentStatus IN ('unpaid', 'credit', 'partial')
    ) t`,
  invoices: `SELECT COUNT(*) AS invoices, SUM(isArchived) AS archived, SUM(paymentStatus = 'paid') AS paid FROM invoiceTrackerInvoices`,
  stock: `SELECT COUNT(*) AS products, SUM(quantity) AS unitsOnHand FROM Products`,
  inbound: `SELECT COUNT(*) AS receipts, SUM(CAST(quantity AS SIGNED)) AS units, SUM(compositeSku LIKE 'INVTRACK-%') AS fromInvoiceTracker FROM Inbounds`,
  vendorPrices: `SELECT COUNT(*) AS costRecords, ROUND(SUM(price * COALESCE(quantity, 0)), 2) AS costValue FROM ProductVendorPrices`,
  averages: `SELECT COUNT(averagePrice) AS productsWithAverage, ROUND(SUM(averagePrice), 2) AS sumOfAverages FROM Products`,
  migrations: `SELECT COUNT(*) AS applied, MAX(name) AS latest FROM SequelizeMeta`,
};

const normalize = (row) => {
  const out = {};
  Object.entries(row).forEach(([k, v]) => {
    out[k] = v === null ? null : typeof v === "number" ? v : /^-?\d+(\.\d+)?$/.test(String(v)) ? Number(v) : String(v);
  });
  return out;
};

/** `query(sql)` returns an array of row objects. */
const collectTotals = async (query) => {
  const result = {};
  for (const [name, sql] of Object.entries(QUERIES)) {
    // eslint-disable-next-line no-await-in-loop
    const rows = await query(sql);
    result[name] = normalize(rows[0]);
  }
  return result;
};

const compareTotals = (expected, actual) => {
  const differences = [];
  Object.keys(QUERIES).forEach((name) => {
    const a = JSON.stringify(expected[name]);
    const b = JSON.stringify(actual[name]);
    if (a !== b) differences.push({ name, expected: expected[name], actual: actual[name] });
  });
  return differences;
};

module.exports = { QUERIES, collectTotals, compareTotals };
