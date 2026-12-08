"use strict";

// SQL for "Show old data" (Release 5.1, docs/purchasing/build/RELEASE-5.1.md). Every read that hides old data uses
// these, so the screens, totals, reports and exports agree on what is old. Each needs the :oldBefore replacement
// (scope.beforeSql, the cut-off instant in the app's stored time).
//
//   An invoice is old when it was entered (created) before the cut-off (OD-1).
//   A payment, credit, refund or legacy settlement shows when it touches a new invoice, or when it was recorded from
//   the cut-off on and either touches no old invoice or still has money left to use (OD-3). Anything else of it
//   belongs to old invoices only, so it hides with them.

const { SHOW_ALL } = require("../flags/oldDataSetting");

/** A new invoice (alias of invoiceTrackerInvoices). */
const newInvoice = (alias) => `${alias}.createdAt >= :oldBefore`;

/** Rows whose invoiceId is a new invoice (for obligations, applications, holds, receiving rows). */
const onNewInvoice = (alias) => `${alias}.invoiceId IN (SELECT odn.id FROM invoiceTrackerInvoices odn WHERE odn.createdAt >= :oldBefore)`;

/** A transaction (alias of vendorTransactions) that shows while old data is hidden. */
const visibleTransaction = (t) =>
  `(EXISTS (SELECT 1 FROM vendorApplications oda JOIN invoiceTrackerInvoices odi ON odi.id = oda.invoiceId
             WHERE oda.transactionId = ${t}.id AND odi.createdAt >= :oldBefore)
    OR (${t}.postedAt >= :oldBefore
        AND (NOT EXISTS (SELECT 1 FROM vendorApplications odb JOIN invoiceTrackerInvoices odj ON odj.id = odb.invoiceId
                          WHERE odb.transactionId = ${t}.id AND odj.createdAt < :oldBefore)
             OR (${t}.status = 'posted' AND ${t}.type IN ('payment', 'credit_memo')
                 AND ${t}.amount > COALESCE((SELECT SUM(odc.amount) FROM vendorApplications odc WHERE odc.transactionId = ${t}.id AND odc.status = 'active'), 0)
                                 + COALESCE((SELECT SUM(odr.amount) FROM vendorTransactions odr
                                              WHERE odr.refundOfId = ${t}.id AND odr.type = 'refund' AND odr.status = 'posted'), 0)))))`;

/** " AND <fragment>" when old data is hidden, "" otherwise. */
const andIf = (scope, fragment) => (scope && scope.hideOld ? ` AND ${fragment}` : "");

/** The replacement the fragments need (harmless when unused). */
const params = (scope) => ({ oldBefore: (scope && scope.beforeSql) || null });

/** A 0/1 column saying whether the row is old, for the "Before Dec 8" tag; 0 when no cut-off is known. */
const oldInvoiceColumn = (alias, scope) => (scope && scope.beforeSql ? `(${alias}.createdAt < :oldBefore)` : "0");
const oldTransactionColumn = (t, scope) => (scope && scope.beforeSql ? `(NOT ${visibleTransaction(t)})` : "0");

module.exports = { SHOW_ALL, newInvoice, onNewInvoice, visibleTransaction, andIf, params, oldInvoiceColumn, oldTransactionColumn };
