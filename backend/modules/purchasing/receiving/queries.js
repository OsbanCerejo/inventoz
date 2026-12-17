"use strict";

// Release 5: what Purchasing's receiving screens read. Owned by the receiving work package; read only (every write
// goes through ReceivingService). The Invoice Tracker's tables are read as they are:
//   invoiceTrackerInvoices     one invoice; inboundStatus pending | partial | done, skipQuantityOnInbound (record only)
//   invoiceTrackerInboundRows  its receiving lines: one per SKU and unit price, plus one per item added later
//   invoiceTrackerInboundBatches  one per "Receive" press
//
// Lists:
//   ready        nothing received yet and the invoice can be received (shipment received with a date, items
//                checked as verified, at least one item)
//   waiting      nothing received yet and something above is missing (the page says what)
//   in_progress  partly received
//   done         every line received
// Archived invoices are never listed. While old data is hidden (Release 5.1), invoices entered before the cut-off are
// not listed either (lists, counts and Differences); a search that matches only those says how many it hid. An old
// invoice still opens by its link, marked old, and can still be received: the switch hides, it never blocks.
//
// Unit prices and values only with `includeUnitPrices` (the costs.view permission, decision R5-3). Without them two
// lines of one SKU are told apart by their label, "line 1 of 2".

const { QueryTypes } = require("sequelize");
const { httpError } = require("../shared/db");
const { isDate, addDays } = require("../ledger/dates");
const R = require("../invoices/rules");
const od = require("../shared/oldData");
const { isShippingBillSql } = require("../shared/shipping");

const STATUSES = ["ready", "waiting", "in_progress", "done"];
const REASONS = ["short_shipped", "damaged", "backordered", "not_in_carton", "counting_error", "overage"];

// The eligibility rule of ReceivingService.assertEligible, as SQL on the invoice `i`.
const HAS_ITEMS = "EXISTS (SELECT 1 FROM invoiceTrackerInvoiceItems x WHERE x.invoiceId = i.id)";
const ELIGIBLE = `(i.shipmentStatus = 'received' AND i.receivedDate IS NOT NULL AND i.itemCheckStatus = 'verified' AND ${HAS_ITEMS})`;
const STATUS_SQL = {
  ready: `i.inboundStatus = 'pending' AND ${ELIGIBLE}`,
  // A shipper's bill (Dec 16) has no goods to receive, so it is never waiting for them.
  waiting: `i.inboundStatus = 'pending' AND NOT ${ELIGIBLE} AND NOT ${isShippingBillSql("i")}`,
  in_progress: "i.inboundStatus = 'partial'",
  done: "i.inboundStatus = 'done'",
};
const ORDER_SQL = {
  ready: "i.receivedDate ASC, i.id ASC",
  waiting: "COALESCE(i.orderDate, DATE(i.createdAt)) ASC, i.id ASC",
  in_progress: "i.receivedDate ASC, i.id ASC",
  done: "i.inboundCompletedAt DESC, i.id DESC",
};

const likeOf = (text) => `%${String(text).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const num = (v) => (v === null || v === undefined ? null : Number(v));
const centsOf = (dollars) => Math.round(Number(dollars || 0) * 100);
const iso = (v) => (v ? new Date(v).toISOString() : null);

const paging = (filters) => {
  const page = Math.max(1, Number.parseInt(filters.page, 10) || 1);
  const pageSize = Math.min(200, Math.max(1, Number.parseInt(filters.pageSize, 10) || 50));
  return { page, pageSize, offset: (page - 1) * pageSize };
};

const vendorIdOf = (value) => {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, "vendorId must be a vendor id.", "bad_filter");
  return n;
};

/** Why an invoice can't be received yet, in the order an employee fixes them. */
const notReadyReasons = (invoice, itemCount) => {
  const reasons = [];
  if (invoice.shipmentStatus !== "received" || !invoice.receivedDate) reasons.push("shipment_not_received");
  if (invoice.itemCheckStatus !== "verified") reasons.push("items_not_checked");
  if (!(Number(itemCount) > 0)) reasons.push("no_items");
  return reasons;
};

/** "line 1 of 2" for lines that share a SKU (in line order), null for a SKU on one line only. */
const lineLabels = (rows) => {
  const total = new Map();
  rows.forEach((r) => {
    const k = String(r.sku).toLowerCase();
    total.set(k, (total.get(k) || 0) + 1);
  });
  const seen = new Map();
  return rows.map((r) => {
    const k = String(r.sku).toLowerCase();
    const n = total.get(k);
    if (n < 2) return null;
    const i = (seen.get(k) || 0) + 1;
    seen.set(k, i);
    return `line ${i} of ${n}`;
  });
};

const lineStatus = (status) => (status === "inbounded" ? "received" : status === "resolved" ? "counted" : "not_counted");

const createReceivingQueries = ({ sequelize }) => {
  const q = (sql, replacements, transaction = null) => sequelize.query(sql, { replacements, transaction, type: QueryTypes.SELECT });

  /**
   * One page of invoices in one list, with how many invoices each list holds under the same search.
   * Filters: status (ready | waiting | in_progress | done, default ready), q (invoice number, vendor or SKU), vendorId.
   */
  const listInvoices = async (filters = {}, { scope = od.SHOW_ALL } = {}) => {
    const status = filters.status || "ready";
    if (!STATUSES.includes(status)) throw httpError(400, `status must be one of: ${STATUSES.join(", ")}.`, "bad_status");
    const { page, pageSize, offset } = paging(filters);
    const where = ["i.isArchived = 0"];
    const r = { ...od.params(scope) };
    const vendorId = vendorIdOf(filters.vendorId);
    if (vendorId) {
      where.push("i.vendorId = :vendorId");
      r.vendorId = vendorId;
    }
    const text = String(filters.q || "").trim();
    if (text) {
      where.push(
        "(i.invoiceNumber LIKE :q OR i.vendorName LIKE :q OR EXISTS (SELECT 1 FROM invoiceTrackerInvoiceItems s WHERE s.invoiceId = i.id AND s.sku LIKE :q))"
      );
      r.q = likeOf(text);
    }
    let hiddenOld = 0;
    if (scope.hideOld) {
      if (text) {
        const [{ n }] = await q(`SELECT COUNT(*) AS n FROM invoiceTrackerInvoices i WHERE ${where.join(" AND ")} AND NOT (${od.newInvoice("i")})`, r);
        hiddenOld = Number(n);
      }
      where.push(od.newInvoice("i"));
    }
    const base = where.join(" AND ");
    const [counts] = await q(
      `SELECT ${STATUSES.map((s) => `COALESCE(SUM(CASE WHEN ${STATUS_SQL[s]} THEN 1 ELSE 0 END), 0) AS ${s}`).join(", ")}
         FROM invoiceTrackerInvoices i WHERE ${base}`,
      r
    );
    const rows = await q(
      `SELECT i.id, i.vendorId, i.vendorName, i.invoiceNumber, i.shipmentStatus, i.itemCheckStatus, i.inboundStatus,
              i.skipQuantityOnInbound AS recordOnly,
              DATE_FORMAT(i.orderDate, '%Y-%m-%d') AS orderDate, DATE_FORMAT(i.receivedDate, '%Y-%m-%d') AS receivedDate,
              i.inboundCompletedAt, i.reopenedAt, ${od.oldInvoiceColumn("i", scope)} AS isOld,
              (SELECT COUNT(*) FROM invoiceTrackerInvoiceItems x WHERE x.invoiceId = i.id) AS itemCount,
              (SELECT COALESCE(SUM(x.quantity), 0) FROM invoiceTrackerInvoiceItems x WHERE x.invoiceId = i.id) AS unitsOrdered,
              l.lineCount, l.countedLines, l.receivedLines, l.laterLines, l.unitsReceived, l.differenceLines
         FROM invoiceTrackerInvoices i
         LEFT JOIN (SELECT invoiceId, COUNT(*) AS lineCount,
                           SUM(resolutionStatus = 'resolved') AS countedLines,
                           SUM(resolutionStatus = 'inbounded') AS receivedLines,
                           SUM(COALESCE(addedRetroactively, 0) = 1) AS laterLines,
                           COALESCE(SUM(CASE WHEN resolutionStatus = 'inbounded' THEN inboundedQty END), 0) AS unitsReceived,
                           SUM(resolutionStatus <> 'pending' AND COALESCE(actualQty, expectedQty) <> expectedQty) AS differenceLines
                      FROM invoiceTrackerInboundRows GROUP BY invoiceId) l ON l.invoiceId = i.id
        WHERE ${base} AND ${STATUS_SQL[status]}
        ORDER BY ${ORDER_SQL[status]}
        LIMIT :limit OFFSET :offset`,
      { ...r, limit: pageSize, offset }
    );
    return {
      status,
      page,
      pageSize,
      total: Number(counts[status]),
      counts: Object.fromEntries(STATUSES.map((s) => [s, Number(counts[s])])),
      items: rows.map((row) => ({
        invoiceId: row.id,
        vendorId: row.vendorId,
        vendorName: row.vendorName,
        invoiceNumber: row.invoiceNumber,
        orderDate: row.orderDate,
        receivedDate: row.receivedDate,
        inboundStatus: row.inboundStatus,
        recordOnly: Boolean(Number(row.recordOnly)),
        notReadyReasons: row.inboundStatus === "pending" ? notReadyReasons(row, row.itemCount) : [],
        started: Number(row.lineCount || 0) > 0,
        lines: Number(row.lineCount || 0),
        countedLines: Number(row.countedLines || 0),
        receivedLines: Number(row.receivedLines || 0),
        laterLines: Number(row.laterLines || 0),
        differenceLines: Number(row.differenceLines || 0),
        unitsOrdered: Number(row.unitsOrdered || 0),
        unitsReceived: Number(row.unitsReceived || 0),
        completedAt: iso(row.inboundCompletedAt),
        reopenedAt: iso(row.reopenedAt),
        ...(scope.beforeSql ? { old: Number(row.isOld) === 1 } : {}),
      })),
      ...(scope.hideOld ? { hiddenOld } : {}),
    };
  };

  /**
   * One invoice's receiving: its lines (or, before receiving starts, the lines it will have), what is counted and
   * received, the receipts so far, and whether it can be received.
   */
  const invoiceView = async (invoiceId, { includeUnitPrices = false, transaction = null, scope = od.SHOW_ALL } = {}) => {
    const id = Number(invoiceId);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid id.", "bad_id");
    const [invoice] = await q(
      `SELECT i.id, i.vendorId, i.vendorName, i.invoiceNumber, i.shipmentStatus, i.itemCheckStatus, i.inboundStatus,
              i.skipQuantityOnInbound, DATE_FORMAT(i.orderDate, '%Y-%m-%d') AS orderDate,
              DATE_FORMAT(i.receivedDate, '%Y-%m-%d') AS receivedDate, i.reopenedAt, i.inboundCompletedAt, i.updatedAt,
              COALESCE(cu.name, cu.username) AS completedByName, ${od.oldInvoiceColumn("i", scope)} AS isOld
         FROM invoiceTrackerInvoices i LEFT JOIN Users cu ON cu.id = i.inboundCompletedBy
        WHERE i.id = :id AND i.isArchived = 0`,
      { id, ...od.params(scope) },
      transaction
    );
    if (!invoice) throw httpError(404, "Invoice not found", "invoice_not_found");

    const rows = await q(
      `SELECT r.id, r.sku, r.itemName, r.unitPrice, r.expectedQty, r.actualQty, r.resolutionStatus, r.mismatchReason,
              r.inboundedQty, r.inboundedAt, r.resolvedAt, r.batchId, COALESCE(r.addedRetroactively, 0) AS addedLater,
              r.stockOnReceipt, r.stockAddedAt,
              COALESCE(ru.name, ru.username) AS countedByName, COALESCE(iu.name, iu.username) AS receivedByName
         FROM invoiceTrackerInboundRows r
         LEFT JOIN Users ru ON ru.id = r.resolvedBy
         LEFT JOIN Users iu ON iu.id = r.inboundedBy
        WHERE r.invoiceId = :id ORDER BY r.id`,
      { id },
      transaction
    );
    const items = await q(
      "SELECT sku, itemName, unitPrice, quantity FROM invoiceTrackerInvoiceItems WHERE invoiceId = :id ORDER BY createdAt, id",
      { id },
      transaction
    );
    const started = rows.length > 0;
    const labels = lineLabels(rows);
    const price = (dollars, qty) => (includeUnitPrices && qty !== null ? centsOf(dollars) * Number(qty) : undefined);

    let lines;
    if (started) {
      lines = rows.map((row, i) => {
        const expectedQty = Number(row.expectedQty || 0);
        const counted = row.resolutionStatus !== "pending";
        const countedQty = counted ? num(row.actualQty) : null;
        const receivedQty = row.resolutionStatus === "inbounded" ? Number(row.inboundedQty || 0) : null;
        const line = {
          rowId: row.id,
          sku: row.sku,
          itemName: row.itemName,
          label: labels[i],
          status: lineStatus(row.resolutionStatus),
          expectedQty,
          countedQty,
          difference: countedQty === null ? null : countedQty - expectedQty,
          reason: row.mismatchReason || null,
          countedByName: counted ? row.countedByName || null : null,
          countedAt: counted ? iso(row.resolvedAt) : null,
          receivedQty,
          receivedAt: iso(row.inboundedAt),
          receivedByName: row.receivedByName || null,
          batchId: row.batchId || null,
          addedLater: Number(row.addedLater) === 1,
          stockOnReceipt: row.stockOnReceipt === null || row.stockOnReceipt === undefined ? null : Number(row.stockOnReceipt) === 1,
          stockAddedLater: Boolean(row.stockAddedAt),
        };
        if (includeUnitPrices) {
          line.unitPriceCents = centsOf(row.unitPrice);
          line.expectedValueCents = price(row.unitPrice, expectedQty);
          line.receivedValueCents = receivedQty === null ? null : price(row.unitPrice, receivedQty);
        }
        return line;
      });
    } else {
      // Not started: the lines receiving will create (one per SKU and unit price, as ReceivingService does).
      const groups = R.groupInvoiceItems(items.map((it) => ({ ...it, unitPrice: Number(it.unitPrice || 0), quantity: Number(it.quantity || 0) })));
      const previewLabels = lineLabels(groups);
      lines = groups.map((g, i) => {
        const line = {
          rowId: null,
          sku: g.sku,
          itemName: g.itemName,
          label: previewLabels[i],
          status: "not_started",
          expectedQty: Number(g.expectedQty || 0),
          countedQty: null,
          difference: null,
          reason: null,
          countedByName: null,
          countedAt: null,
          receivedQty: null,
          receivedAt: null,
          receivedByName: null,
          batchId: null,
          addedLater: false,
          stockOnReceipt: null,
          stockAddedLater: false,
        };
        if (includeUnitPrices) {
          line.unitPriceCents = centsOf(g.unitPrice);
          line.expectedValueCents = price(g.unitPrice, g.expectedQty);
          line.receivedValueCents = null;
        }
        return line;
      });
    }

    const batches = started
      ? await q(
          `SELECT b.id, b.rowCount, b.submittedAt, COALESCE(u.name, u.username) AS submittedByName
             FROM invoiceTrackerInboundBatches b LEFT JOIN Users u ON u.id = b.submittedBy
            WHERE b.invoiceId = :id ORDER BY b.submittedAt, b.id`,
          { id },
          transaction
        )
      : [];
    const receipts = batches.map((b) => {
      const its = lines.filter((l) => l.batchId === b.id);
      return {
        batchId: b.id,
        receivedAt: iso(b.submittedAt),
        receivedByName: b.submittedByName || null,
        lines: Number(b.rowCount || its.length),
        units: its.reduce((s, l) => s + Number(l.receivedQty || 0), 0),
      };
    });

    const sum = (pick) => lines.reduce((s, l) => s + Number(pick(l) || 0), 0);
    const summary = {
      lines: lines.length,
      notCounted: lines.filter((l) => l.status === "not_counted" || l.status === "not_started").length,
      counted: lines.filter((l) => l.status === "counted").length,
      received: lines.filter((l) => l.status === "received").length,
      withDifference: lines.filter((l) => l.difference !== null && l.difference !== 0).length,
      unitsExpected: sum((l) => l.expectedQty),
      unitsCounted: sum((l) => l.countedQty),
      unitsReceived: sum((l) => l.receivedQty),
    };
    if (includeUnitPrices) {
      summary.valueExpectedCents = sum((l) => l.expectedValueCents);
      summary.valueReceivedCents = sum((l) => l.receivedValueCents);
    }

    const reasons = invoice.inboundStatus === "pending" ? notReadyReasons(invoice, items.length) : [];
    return {
      invoice: {
        invoiceId: invoice.id,
        vendorId: invoice.vendorId,
        vendorName: invoice.vendorName,
        invoiceNumber: invoice.invoiceNumber,
        orderDate: invoice.orderDate,
        receivedDate: invoice.receivedDate,
        shipmentStatus: invoice.shipmentStatus,
        itemCheckStatus: invoice.itemCheckStatus,
        inboundStatus: invoice.inboundStatus,
        recordOnly: Boolean(Number(invoice.skipQuantityOnInbound)),
        // The stock choice can change until the first line is received.
        choiceLocked: invoice.inboundStatus !== "pending",
        reopenedAt: iso(invoice.reopenedAt),
        completedAt: iso(invoice.inboundCompletedAt),
        completedByName: invoice.completedByName || null,
        updatedAt: iso(invoice.updatedAt),
        ...(scope.beforeSql ? { old: Number(invoice.isOld) === 1 } : {}),
      },
      // Whether the receiving lines exist (every edit of the invoice makes them; so does starting). Before, `lines` are
      // the lines receiving will create.
      started,
      ready: invoice.inboundStatus !== "pending" || reasons.length === 0,
      notReadyReasons: reasons,
      lines,
      summary,
      receipts,
    };
  };

  /**
   * Received lines whose received quantity differs from the invoice (decision R5-6), newest first, with how many lines
   * each reason has under the same filters. Read only. Filters: vendorId, reason, from / to (the receipt's stored
   * date, YYYY-MM-DD), page, pageSize. Values (the difference at the line's unit price) only with includeUnitPrices.
   */
  const differences = async (filters = {}, { includeUnitPrices = false, scope = od.SHOW_ALL } = {}) => {
    const { page, pageSize, offset } = paging(filters);
    const where = ["i.isArchived = 0", "r.resolutionStatus = 'inbounded'", "COALESCE(r.inboundedQty, 0) <> r.expectedQty"];
    const r = { ...od.params(scope) };
    if (scope.hideOld) where.push(od.newInvoice("i"));
    const vendorId = vendorIdOf(filters.vendorId);
    if (vendorId) {
      where.push("i.vendorId = :vendorId");
      r.vendorId = vendorId;
    }
    ["from", "to"].forEach((k) => {
      if (filters[k] && !isDate(filters[k])) throw httpError(400, `${k} must be a date (YYYY-MM-DD).`, "bad_date");
    });
    if (filters.from) {
      where.push("r.inboundedAt >= :from");
      r.from = `${filters.from} 00:00:00`;
    }
    if (filters.to) {
      where.push("r.inboundedAt < :toNext");
      r.toNext = `${addDays(filters.to, 1)} 00:00:00`;
    }
    const byReasonWhere = where.join(" AND ");
    if (filters.reason) {
      if (![...REASONS, "none"].includes(filters.reason)) throw httpError(400, `reason must be one of: ${REASONS.join(", ")}, none.`, "bad_filter");
      if (filters.reason === "none") where.push("r.mismatchReason IS NULL");
      else {
        where.push("r.mismatchReason = :reason");
        r.reason = filters.reason;
      }
    }
    const all = where.join(" AND ");
    const from = `FROM invoiceTrackerInboundRows r JOIN invoiceTrackerInvoices i ON i.id = r.invoiceId`;
    const reasonRows = await q(
      `SELECT r.mismatchReason AS reason, COUNT(*) AS n,
              COALESCE(SUM(GREATEST(r.expectedQty - COALESCE(r.inboundedQty, 0), 0)), 0) AS unitsShort,
              COALESCE(SUM(GREATEST(COALESCE(r.inboundedQty, 0) - r.expectedQty, 0)), 0) AS unitsOver
         ${from} WHERE ${byReasonWhere} GROUP BY r.mismatchReason`,
      r
    );
    const [{ n }] = await q(`SELECT COUNT(*) AS n ${from} WHERE ${all}`, r);
    const rows = await q(
      `SELECT r.id, r.invoiceId, i.vendorId, i.vendorName, i.invoiceNumber, r.sku, r.itemName, r.unitPrice, r.expectedQty, r.inboundedQty,
              ${od.oldInvoiceColumn("i", scope)} AS isOld, r.mismatchReason, r.inboundedAt, COALESCE(r.addedRetroactively, 0) AS addedLater, COALESCE(u.name, u.username) AS receivedByName
         ${from} LEFT JOIN Users u ON u.id = r.inboundedBy
        WHERE ${all}
        ORDER BY r.inboundedAt DESC, r.id DESC
        LIMIT :limit OFFSET :offset`,
      { ...r, limit: pageSize, offset }
    );
    return {
      page,
      pageSize,
      total: Number(n),
      byReason: reasonRows
        .map((x) => ({ reason: x.reason || "none", lines: Number(x.n), unitsShort: Number(x.unitsShort), unitsOver: Number(x.unitsOver) }))
        .sort((a, b) => b.lines - a.lines || a.reason.localeCompare(b.reason)),
      items: rows.map((row) => {
        const expectedQty = Number(row.expectedQty || 0);
        const receivedQty = Number(row.inboundedQty || 0);
        const item = {
          rowId: row.id,
          invoiceId: row.invoiceId,
          vendorId: row.vendorId,
          vendorName: row.vendorName,
          invoiceNumber: row.invoiceNumber,
          sku: row.sku,
          itemName: row.itemName,
          expectedQty,
          receivedQty,
          difference: receivedQty - expectedQty,
          reason: row.mismatchReason || null,
          addedLater: Number(row.addedLater) === 1,
          receivedAt: iso(row.inboundedAt),
          receivedByName: row.receivedByName || null,
          ...(scope.beforeSql ? { old: Number(row.isOld) === 1 } : {}),
        };
        if (includeUnitPrices) {
          item.unitPriceCents = centsOf(row.unitPrice);
          item.differenceValueCents = centsOf(row.unitPrice) * (receivedQty - expectedQty);
        }
        return item;
      }),
    };
  };

  return { listInvoices, invoiceView, differences };
};

module.exports = { createReceivingQueries, lineLabels, notReadyReasons, STATUSES, REASONS };
