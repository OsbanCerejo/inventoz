"use strict";

// The credit-limit bucket (docs/purchasing/build/CREDIT-BUCKET-PLAN.md, decisions CB-1 to CB-8). Pure functions, no
// database. Part A uses them only for the preview in Purchasing Settings: nothing here changes money or dates.
//
// The rule. A vendor's credit limit is a bucket. It fills with unpaid invoice amounts, oldest order date first (ties:
// the invoice entered first, so the lower id). The part of an invoice inside the bucket keeps the due dates its terms
// give; the part that doesn't fit is due on the invoice's order date, and is taken from the parts due soonest. Money
// not yet on an invoice (advances and credits, CB-3) first goes onto the oldest unpaid invoice, skipping held amounts.
//
// Left alone, but still taking space in the bucket: an invoice whose schedule someone changed by hand (CB-6) and an
// invoice with a hold on one specific line (plan rule 9). Not counted at all: invoices entered before the count-from
// day (CB-8). Archived invoices are never passed in.

/** CB-8: only invoices entered (created) on or after this New York day take part. */
const COUNT_FROM = "2026-12-01";

const sum = (list, f = (x) => x) => list.reduce((s, x) => s + f(x), 0);

/** Oldest first: earliest order date, then the invoice entered first. Invoices without an order date go last. */
const byOldest = (a, b) => {
  const x = a.orderDate || "9999-12-31";
  const y = b.orderDate || "9999-12-31";
  return x === y ? a.invoiceId - b.invoiceId : x < y ? -1 : 1;
};

/** Soonest due first; lines still waiting for a date go last. */
const bySoonest = (a, b) => {
  if (a.dueDate === b.dueDate) return (a.lineId || 0) - (b.lineId || 0);
  if (!a.dueDate) return 1;
  if (!b.dueDate) return -1;
  return a.dueDate < b.dueDate ? -1 : 1;
};

/** Lines as { dueDate → cents }, to tell whether a new schedule changes any date or amount. */
const byDate = (lines) => {
  const m = new Map();
  lines.forEach((l) => m.set(l.dueDate || "", (m.get(l.dueDate || "") || 0) + l.amountCents));
  return m;
};
const sameDates = (a, b) => {
  const x = byDate(a);
  const y = byDate(b);
  return x.size === y.size && [...x].every(([k, v]) => y.get(k) === v);
};

/** What is due on or before asOf. Lines without a date aren't due yet. */
const dueBy = (lines, asOf) => sum(lines.filter((l) => l.dueDate && l.dueDate <= asOf), (l) => l.amountCents);

/**
 * CB-3: money not yet on an invoice goes onto the oldest unpaid invoice first, soonest-due line first, never onto a
 * held amount. `free` is applied oldest money first ([{ transactionId, number, type, date, freeCents }]).
 * Returns { applications, invoices } with the invoices' lines reduced by what was applied (the input is not changed).
 */
const applyFreeMoney = (invoices, free) => {
  const copy = [...invoices].sort(byOldest).map((inv) => ({ ...inv, lines: inv.lines.map((l) => ({ ...l })).sort(bySoonest) }));
  const money = [...free].sort((a, b) => (a.date === b.date ? a.transactionId - b.transactionId : a.date < b.date ? -1 : 1));
  const applications = money.map((t) => {
    let left = t.freeCents;
    const to = [];
    copy.forEach((inv) => {
      let took = 0;
      inv.lines.forEach((l) => {
        const payable = l.openCents - (l.heldCents || 0);
        const take = Math.min(left, Math.max(0, payable));
        if (take > 0) {
          l.openCents -= take;
          left -= take;
          took += take;
        }
      });
      if (took > 0) to.push({ invoiceId: inv.invoiceId, invoiceNumber: inv.invoiceNumber, amountCents: took });
    });
    return { transactionId: t.transactionId, number: t.number, type: t.type, date: t.date, freeCents: t.freeCents, to, leftCents: left };
  });
  copy.forEach((inv) => {
    inv.lines = inv.lines.filter((l) => l.openCents > 0);
  });
  return { applications, invoices: copy };
};

/**
 * The bucket for one vendor. invoices: the counted invoices, each { invoiceId, invoiceNumber, orderDate, handMade,
 * lineHold, lines: [{ lineId, kind, dueDate, openCents }] }, where the lines are what the terms give for what is open.
 * Returns, oldest first, each invoice with { openCents, inBucketCents, overCents, status, before, after, changes }.
 *   status: "inside" (all of it fits), "over" (part or all doesn't fit), "hand_made" or "line_hold" (left alone;
 *   wouldBeOverCents says how much wouldn't have fit).
 *   after: the new lines, [{ dueDate, amountCents, over }]; the over line is due on the order date.
 */
const placeInBucket = (limitCents, invoices) => {
  let used = 0;
  return [...invoices].sort(byOldest).map((inv) => {
    const lines = inv.lines.filter((l) => l.openCents > 0);
    const before = lines.map((l) => ({ dueDate: l.dueDate || null, amountCents: l.openCents, over: false })).sort(bySoonest);
    const openCents = sum(lines, (l) => l.openCents);
    const space = Math.max(0, limitCents - used);
    const fits = Math.min(openCents, space);
    used += openCents;
    const base = { invoiceId: inv.invoiceId, invoiceNumber: inv.invoiceNumber, orderDate: inv.orderDate, openCents, before };
    if (inv.handMade || inv.lineHold) {
      return { ...base, status: inv.handMade ? "hand_made" : "line_hold", inBucketCents: openCents, overCents: 0, wouldBeOverCents: openCents - fits, after: before, changes: false };
    }
    const overCents = openCents - fits;
    if (overCents === 0) return { ...base, status: "inside", inBucketCents: openCents, overCents: 0, after: before, changes: false };
    // The part inside the bucket keeps the latest dates; the overflow comes off the parts due soonest.
    let left = fits;
    const keep = [];
    [...lines].sort(bySoonest).reverse().forEach((l) => {
      const take = Math.min(left, l.openCents);
      if (take > 0) {
        keep.unshift({ dueDate: l.dueDate || null, amountCents: take, over: false });
        left -= take;
      }
    });
    const after = [{ dueDate: inv.orderDate || null, amountCents: overCents, over: true }, ...keep];
    return { ...base, status: "over", inBucketCents: fits, overCents, after, changes: !sameDates(before, after) };
  });
};

/**
 * The preview for one vendor: the money that would go onto invoices (CB-3), then the bucket.
 *   limitCents: the credit limit in force; asOf: today; invoices: counted invoices (as for placeInBucket, plus
 *   heldCents on lines); free: money not yet on an invoice; notCounted: { invoices, openCents } entered before COUNT_FROM;
 *   vendorSaid: the last available credit the vendor stated (CB-4), or null.
 */
const previewVendor = ({ limitCents, asOf, invoices, free = [], notCounted = { invoices: 0, openCents: 0 }, vendorSaid = null }) => {
  const unpaidBeforeCents = sum(invoices, (i) => sum(i.lines, (l) => l.openCents));
  const dueByTodayBeforeCents = sum(invoices, (i) => dueBy(i.lines.map((l) => ({ dueDate: l.dueDate, amountCents: l.openCents })), asOf));
  const { applications, invoices: afterMoney } = applyFreeMoney(invoices, free);
  const placed = placeInBucket(limitCents, afterMoney);
  const appliedBy = new Map();
  applications.forEach((a) => a.to.forEach((t) => appliedBy.set(t.invoiceId, (appliedBy.get(t.invoiceId) || 0) + t.amountCents)));
  const beforeBy = new Map(invoices.map((i) => [i.invoiceId, i]));
  const rows = placed.map((p) => {
    const original = beforeBy.get(p.invoiceId);
    const before = original.lines
      .filter((l) => l.openCents > 0)
      .map((l) => ({ dueDate: l.dueDate || null, amountCents: l.openCents, over: false }))
      .sort(bySoonest);
    const moneyOnCents = appliedBy.get(p.invoiceId) || 0;
    // An invoice the money pays off entirely is listed too: its lines simply go.
    const status = p.openCents === 0 && moneyOnCents > 0 ? "paid_by_money" : p.status;
    return { ...p, status, before, moneyOnCents, changes: p.changes || moneyOnCents > 0 };
  });
  const afterLines = rows.flatMap((r) => r.after);
  const unpaidAfterCents = sum(rows, (r) => r.openCents);
  const availableCents = Math.max(0, limitCents - unpaidAfterCents);
  return {
    limitCents,
    asOf,
    unpaidBeforeCents,
    moneyToApply: applications.filter((a) => a.to.length),
    moneyLeftCents: sum(applications, (a) => a.leftCents),
    unpaidAfterCents,
    inBucketCents: Math.min(limitCents, unpaidAfterCents),
    overCents: sum(rows, (r) => r.overCents),
    leftAloneOverCents: sum(rows, (r) => r.wouldBeOverCents || 0),
    availableCents,
    dueByTodayBeforeCents,
    dueByTodayAfterCents: dueBy(afterLines, asOf),
    lateFromDayOneCents: sum(afterLines.filter((l) => l.over && l.dueDate && l.dueDate < asOf), (l) => l.amountCents),
    notCounted,
    vendorSaid: vendorSaid ? { ...vendorSaid, differsByCents: vendorSaid.availableCreditCents - availableCents } : null,
    invoices: rows,
    changedInvoices: rows.filter((r) => r.changes).length,
  };
};

module.exports = { COUNT_FROM, byOldest, applyFreeMoney, placeInBucket, previewVendor, dueBy };
