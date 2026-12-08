"use strict";

// CSV exports (addendum §14 ExportService). Each ends with a control-total row that equals its screen:
// open obligations and aging total the dashboard's outstanding amount. Text cells that a spreadsheet could
// read as a formula are prefixed with an apostrophe.

const { toDecimal } = require("../shared/money");
const { select, txnColumns, shapeTransaction, cents, sum } = require("./core");
const od = require("../shared/oldData");

// Old data hidden (Release 5.1, OD-8): the exports leave it out like the screens, and the control-total row says so.
const totalLabel = (scope, label = "CONTROL TOTAL") => (scope.hideOld ? `${label} excluding old data entered before ${scope.before}` : label);

const text = (v) => {
  if (v === null || v === undefined) return "";
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const amount = (c) => (c === null || c === undefined ? "" : toDecimal(c));

/** columns: [{ header, value(row), money? }]; totals: { header → cents } for the control-total row. */
const toCsv = (columns, rows, totals, label = "CONTROL TOTAL") => {
  const out = [columns.map((c) => text(c.header)).join(",")];
  rows.forEach((r) => out.push(columns.map((c) => (c.money ? amount(c.value(r)) : text(c.value(r)))).join(",")));
  out.push(
    columns
      .map((c, i) => {
        if (i === 0) return text(`${label} (${rows.length} rows)`);
        return c.money && totals[c.header] !== undefined ? amount(totals[c.header]) : "";
      })
      .join(",")
  );
  return `${out.join("\r\n")}\r\n`;
};

const createLedgerExports = ({ sequelize, query }) => {
  const payments = async ({ vendorId, from, to, status } = {}, scope = od.SHOW_ALL) => {
    const where = ["t.type = 'payment'"];
    const r = { ...od.params(scope) };
    if (scope.hideOld) where.push(od.visibleTransaction("t"));
    if (vendorId) {
      where.push("t.vendorId = :vendorId");
      r.vendorId = Number(vendorId);
    }
    if (from) {
      where.push("t.transactionDate >= :from");
      r.from = from;
    }
    if (to) {
      where.push("t.transactionDate <= :to");
      r.to = to;
    }
    if (status) {
      where.push("t.status = :status");
      r.status = status;
    }
    const rows = await select(
      sequelize,
      `SELECT ${txnColumns("t")}, v.name AS vendorName
         FROM vendorTransactions t JOIN invoiceTrackerVendors v ON v.id = t.vendorId
        WHERE ${where.join(" AND ")} ORDER BY t.transactionDate, t.id`,
      r
    );
    const ids = rows.map((x) => x.id);
    const apps = ids.length
      ? await select(
          sequelize,
          `SELECT a.transactionId, a.amount, i.invoiceNumber FROM vendorApplications a JOIN invoiceTrackerInvoices i ON i.id = a.invoiceId
            WHERE a.transactionId IN (:ids) AND a.status = 'active' ORDER BY a.id`,
          { ids }
        )
      : [];
    const refunds = ids.length
      ? await select(sequelize, "SELECT refundOfId, SUM(amount) AS s FROM vendorTransactions WHERE refundOfId IN (:ids) AND type = 'refund' AND status = 'posted' GROUP BY refundOfId", { ids })
      : [];
    const refundBy = new Map(refunds.map((x) => [x.refundOfId, cents(x.s)]));
    const list = rows.map((row) => {
      const mine = apps.filter((a) => a.transactionId === row.id);
      const t = shapeTransaction(row, sum(mine, (a) => cents(a.amount)), refundBy.get(row.id) || 0);
      return { ...t, vendorName: row.vendorName, appliedTo: mine.map((a) => `${a.invoiceNumber}: ${toDecimal(cents(a.amount))}`).join("; ") };
    });
    const columns = [
      { header: "Number", value: (x) => x.number },
      { header: "Date", value: (x) => x.date },
      { header: "Vendor", value: (x) => x.vendorName },
      { header: "Status", value: (x) => x.status },
      { header: "Status date", value: (x) => x.failedOn || x.reversedOn || "" },
      { header: "Method", value: (x) => x.method },
      { header: "Reference", value: (x) => x.reference },
      { header: "Amount", value: (x) => x.amountCents, money: true },
      { header: "Applied", value: (x) => x.appliedCents, money: true },
      { header: "Refunded", value: (x) => x.refundedCents, money: true },
      { header: "Unapplied", value: (x) => x.unappliedCents, money: true },
      { header: "Applied to", value: (x) => x.appliedTo },
    ];
    const totals = {
      Amount: sum(list, (x) => x.amountCents),
      Applied: sum(list, (x) => x.appliedCents),
      Refunded: sum(list, (x) => x.refundedCents),
      Unapplied: sum(list, (x) => x.unappliedCents),
    };
    return { csv: toCsv(columns, list, totals, totalLabel(scope)), rows: list.length, totals };
  };

  const openObligations = async ({ asOf, vendorId } = {}, scope = od.SHOW_ALL) => {
    const state = await query.loadState({ vendorId: vendorId ? Number(vendorId) : null, scope });
    const d = asOf || query.today();
    const rows = query.openRowsOf(state, d);
    const columns = [
      { header: "Vendor", value: (x) => x.invoice.vendorName },
      { header: "Invoice", value: (x) => x.invoice.invoiceNumber },
      { header: "Order date", value: (x) => x.invoice.orderDate },
      { header: "Line", value: (x) => `${x.scheduleVersion}.${x.seq}` },
      { header: "Kind", value: (x) => x.kind },
      { header: "Due date", value: (x) => x.dueDate || "" },
      { header: "Bucket", value: (x) => x.bucket },
      { header: "Days late", value: (x) => x.daysLate },
      { header: "Amount", value: (x) => x.amountCents, money: true },
      { header: "Applied", value: (x) => x.appliedCents, money: true },
      { header: "Open", value: (x) => x.openCents, money: true },
      { header: "Held", value: (x) => x.heldCents, money: true },
      { header: "Payable now", value: (x) => x.payableCents, money: true },
    ];
    const totals = {
      Amount: sum(rows, (x) => x.amountCents),
      Applied: sum(rows, (x) => x.appliedCents),
      Open: sum(rows, (x) => x.openCents),
      Held: sum(rows, (x) => x.heldCents),
      "Payable now": sum(rows, (x) => x.payableCents),
    };
    return { csv: toCsv(columns, rows, totals, totalLabel(scope)), rows: rows.length, totals, asOf: d };
  };

  const aging = async ({ asOf, vendorId } = {}, scope = od.SHOW_ALL) => {
    const ag = await query.aging({ asOf, vendorId, scope });
    const columns = [
      { header: "Vendor code", value: (x) => x.vendorCode },
      { header: "Vendor", value: (x) => x.vendorName },
      { header: "Current", value: (x) => x.buckets.current, money: true },
      { header: "1-30 days late", value: (x) => x.buckets.a30, money: true },
      { header: "31-60 days late", value: (x) => x.buckets.a60, money: true },
      { header: "61-90 days late", value: (x) => x.buckets.a90, money: true },
      { header: "Over 90 days late", value: (x) => x.buckets.a90p, money: true },
      { header: "No due date", value: (x) => x.buckets.nodate, money: true },
      { header: "Total", value: (x) => x.totalCents, money: true },
    ];
    const totals = {
      Current: ag.totals.current,
      "1-30 days late": ag.totals.a30,
      "31-60 days late": ag.totals.a60,
      "61-90 days late": ag.totals.a90,
      "Over 90 days late": ag.totals.a90p,
      "No due date": ag.totals.nodate,
      Total: ag.totalCents,
    };
    return { csv: toCsv(columns, ag.vendors, totals, totalLabel(scope, `CONTROL TOTAL as of ${ag.asOf}`)), rows: ag.vendors.length, totals, asOf: ag.asOf };
  };

  return { payments, openObligations, aging };
};

module.exports = { createLedgerExports, toCsv };
