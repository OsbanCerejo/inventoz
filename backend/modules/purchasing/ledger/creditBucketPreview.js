"use strict";

// The credit-limit preview (Part A of docs/purchasing/build/CREDIT-BUCKET-PLAN.md): for every vendor with a credit limit
// in force today, what the bucket rule would change if it were switched on. Read only: nothing here writes, and no due
// date or payment changes. Shown to admins in Purchasing Settings.
//
// What it reads, per vendor with a limit:
// - its invoices that have a schedule and aren't archived (R2-3), with their open lines and active holds;
// - those entered from COUNT_FROM (CB-8) take part; older ones are only counted, as "not counted";
// - money not yet on any invoice: posted payments (advances) and credit memos with something left (CB-3);
// - the last available credit the vendor stated (CB-4).
// It never takes the "Show old data" scope: CB-8 decides what counts, whatever that switch says.

const { cents, select, holdAllocation, loadActiveHolds, sum } = require("./core");
const { todayNY, isDate, nyDateOfStored } = require("./dates");
const { httpError } = require("../shared/db");
const vendorTerms = require("./vendorTerms");
const { nyDayStart } = require("../flags/oldDataSetting");
const { toSqlDateTime } = require("../../../core/cost/sqlTime");
const { COUNT_FROM, previewVendor } = require("./creditBucket");

const groupBy = (list, key) => {
  const m = new Map();
  list.forEach((x) => {
    if (!m.has(x[key])) m.set(x[key], []);
    m.get(x[key]).push(x);
  });
  return m;
};

const createCreditBucketPreview = ({ sequelize, today = () => todayNY() }) => {
  const q = (sql, replacements = {}) => select(sequelize, sql, replacements);

  return async ({ asOf } = {}) => {
    if (asOf !== undefined && asOf !== null && asOf !== "" && !isDate(asOf)) throw httpError(400, "asOf must be a date like 2026-12-11.", "bad_date");
    const d = asOf || today();
    const facilities = await vendorTerms.getCreditFacilities(sequelize, d);
    const limited = [...facilities].filter(([, f]) => f.creditLimitCents !== null);
    const result = { asOf: d, countFrom: COUNT_FROM, vendors: [] };
    if (!limited.length) return result;
    const vendorIds = limited.map(([id]) => id);
    const countFromSql = toSqlDateTime(sequelize, nyDayStart(COUNT_FROM));

    const vendors = await q("SELECT id, vendorCode, name FROM invoiceTrackerVendors WHERE id IN (:vendorIds)", { vendorIds });
    const invoices = await q(
      `SELECT i.id, i.vendorId, i.invoiceNumber, DATE_FORMAT(i.orderDate, '%Y-%m-%d') AS orderDate,
              DATE_FORMAT(i.createdAt, '%Y-%m-%d %H:%i:%s') AS createdAt, i.createdAt >= :countFrom AS counted
         FROM invoiceTrackerInvoices i JOIN invoiceTerms it ON it.invoiceId = i.id
        WHERE i.vendorId IN (:vendorIds) AND i.isArchived = 0
        ORDER BY i.id`,
      { vendorIds, countFrom: countFromSql }
    );
    const invoiceIds = invoices.map((i) => i.id);
    const lines = invoiceIds.length
      ? await q(
          `SELECT o.id, o.invoiceId, o.kind, DATE_FORMAT(o.dueDate, '%Y-%m-%d') AS dueDate, o.dueDateSource,
                  o.amount - COALESCE(a.s, 0) AS openAmount
             FROM invoiceObligations o
             LEFT JOIN (SELECT obligationId, SUM(amount) AS s FROM vendorApplications WHERE status = 'active' GROUP BY obligationId) a ON a.obligationId = o.id
            WHERE o.invoiceId IN (:invoiceIds) AND o.status = 'active'
            ORDER BY o.id`,
          { invoiceIds }
        )
      : [];
    const holds = await loadActiveHolds(sequelize, null, invoiceIds);
    const free = await q(
      `SELECT t.id, t.vendorId, t.number, t.type, DATE_FORMAT(t.transactionDate, '%Y-%m-%d') AS date,
              t.amount - COALESCE(a.s, 0) - COALESCE(r.s, 0) AS freeAmount
         FROM vendorTransactions t
         LEFT JOIN (SELECT transactionId, SUM(amount) AS s FROM vendorApplications WHERE status = 'active' GROUP BY transactionId) a ON a.transactionId = t.id
         LEFT JOIN (SELECT refundOfId, SUM(amount) AS s FROM vendorTransactions WHERE type = 'refund' AND status = 'posted' GROUP BY refundOfId) r ON r.refundOfId = t.id
        WHERE t.vendorId IN (:vendorIds) AND t.status = 'posted' AND t.type IN ('payment', 'credit_memo')
          AND t.amount - COALESCE(a.s, 0) - COALESCE(r.s, 0) > 0
        ORDER BY t.transactionDate, t.id`,
      { vendorIds }
    );
    const said = await vendorTerms.latestConfirmations(sequelize, vendorIds, d);

    const linesBy = groupBy(lines, "invoiceId");
    const holdsBy = groupBy(holds, "invoiceId");
    const invoicesBy = groupBy(invoices, "vendorId");
    const freeBy = groupBy(free, "vendorId");
    const offset = sequelize.options.timezone;

    const shaped = (inv) => {
      const open = (linesBy.get(inv.id) || [])
        .map((l) => ({ id: l.id, lineId: l.id, kind: l.kind, dueDate: l.dueDate, dueDateSource: l.dueDateSource, openCents: cents(l.openAmount) }))
        .filter((l) => l.openCents > 0);
      const invHolds = holdsBy.get(inv.id) || [];
      const ha = holdAllocation(open, invHolds);
      return {
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNumber,
        orderDate: inv.orderDate,
        enteredOn: nyDateOfStored(inv.createdAt, offset),
        // CB-6: someone changed the schedule by hand (Change schedule). Plan rule 9: a hold on one specific line.
        handMade: open.some((l) => l.dueDateSource === "extension"),
        lineHold: invHolds.some((h) => h.obligationId),
        lines: open.map((l) => ({ lineId: l.lineId, kind: l.kind, dueDate: l.dueDate, openCents: l.openCents, heldCents: ha.byObligation.get(l.id) || 0 })),
      };
    };

    const byVendor = new Map(vendors.map((v) => [v.id, v]));
    limited.forEach(([vendorId, facility]) => {
      const v = byVendor.get(vendorId);
      if (!v) return;
      const all = (invoicesBy.get(vendorId) || []).map((inv) => ({ ...shaped(inv), counted: Boolean(Number(inv.counted)) }));
      const counted = all.filter((i) => i.counted && i.lines.length);
      const old = all.filter((i) => !i.counted && i.lines.length);
      const preview = previewVendor({
        limitCents: facility.creditLimitCents,
        asOf: d,
        invoices: counted,
        free: (freeBy.get(vendorId) || []).map((t) => ({ transactionId: t.id, number: t.number, type: t.type, date: t.date, freeCents: cents(t.freeAmount) })),
        notCounted: { invoices: old.length, openCents: sum(old, (i) => sum(i.lines, (l) => l.openCents)) },
        vendorSaid: said.get(vendorId) || null,
      });
      const enteredBy = new Map(counted.map((i) => [i.invoiceId, i.enteredOn]));
      result.vendors.push({
        vendorId,
        vendorCode: v.vendorCode || `V${String(v.id).padStart(5, "0")}`,
        vendorName: v.name,
        agreementId: facility.agreementId,
        ...preview,
        invoices: preview.invoices.map((r) => ({ ...r, enteredOn: enteredBy.get(r.invoiceId) || null })),
      });
    });
    // Vendors whose money or dates would change first, then by name.
    result.vendors.sort((a, b) => Number(b.changedInvoices > 0 || b.moneyToApply.length > 0) - Number(a.changedInvoices > 0 || a.moneyToApply.length > 0) || a.vendorName.localeCompare(b.vendorName));
    return result;
  };
};

module.exports = { createCreditBucketPreview };
