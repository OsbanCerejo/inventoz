"use strict";

// The credit-limit bucket (docs/purchasing/build/CREDIT-BUCKET-PLAN.md, decisions CB-1 to CB-8 and the 11 smaller
// rules). Pure functions, no database. The preview in Purchasing Settings (Part A) and the rule itself (Part B,
// ledgerService settleCreditLimit) both use planVendor, so the preview shows exactly what switching on does.
//
// The rule. A vendor's credit limit is a bucket. It fills with unpaid invoice amounts, oldest order date first (ties:
// the invoice entered first, so the lower id). The part of an invoice inside the bucket keeps the due dates its terms
// give; the part that doesn't fit is due on the invoice's order date, and is taken from the parts due soonest. Money
// not yet on an invoice (advances and credits, CB-3) first goes onto the oldest unpaid invoice, skipping held amounts.
//
// Left alone, but still taking space in the bucket: an invoice whose schedule someone changed by hand (CB-6) and an
// invoice with a hold on one specific line (plan rule 9). Not counted at all: invoices entered before the count-from
// day (CB-8). Archived invoices are never passed in (rule 5). An invoice inside the limit keeps its lines exactly as
// they are (rule 6), unless the rule moved part of it before: then it goes back to its terms dates.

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
 * What an invoice's terms give for what is still open: `rows` is its whole schedule as the terms generate it
 * ([{ kind, dueDate, amountCents }] for everything scheduled, paid or not), and what has been paid comes off the lines
 * due soonest, as payments do. Used for an invoice the rule moved before, to put it back on its terms dates.
 */
const naturalOpen = (rows, openCents, source = "terms") => {
  let paid = sum(rows, (r) => r.amountCents) - openCents;
  const out = [];
  [...rows]
    .map((r, i) => ({ ...r, lineId: i + 1 }))
    .sort(bySoonest)
    .forEach((r) => {
      const off = Math.min(Math.max(0, paid), r.amountCents);
      paid -= off;
      if (r.amountCents - off > 0) out.push({ kind: r.kind, dueDate: r.dueDate || null, source, openCents: r.amountCents - off });
    });
  // A schedule that no longer adds up (it can't, but never lose money): the rest on the last line.
  const short = openCents - sum(out, (l) => l.openCents);
  if (short > 0) {
    if (out.length) out[out.length - 1].openCents += short;
    else out.push({ kind: "single", dueDate: null, source, openCents: short });
  }
  return out;
};

/**
 * CB-3: money not yet on an invoice goes onto the oldest unpaid invoice first, soonest-due line first, never onto a
 * held amount. `free` is applied oldest money first ([{ transactionId, number, type, date, freeCents }]).
 * Returns { applications, invoices } with the invoices' lines reduced by what was applied (the input is not changed).
 * Each application's `to` lists, per invoice, the lines it went to ({ lineId, amountCents }).
 */
const applyFreeMoney = (invoices, free) => {
  const copy = [...invoices].sort(byOldest).map((inv) => ({ ...inv, lines: inv.lines.map((l) => ({ ...l })).sort(bySoonest) }));
  const money = [...free].sort((a, b) => (a.date === b.date ? a.transactionId - b.transactionId : a.date < b.date ? -1 : 1));
  const applications = money.map((t) => {
    let left = t.freeCents;
    const to = [];
    copy.forEach((inv) => {
      const lines = [];
      inv.lines.forEach((l) => {
        const payable = l.openCents - (l.heldCents || 0);
        const take = Math.min(left, Math.max(0, payable));
        if (take > 0) {
          l.openCents -= take;
          left -= take;
          lines.push({ lineId: l.lineId, amountCents: take });
        }
      });
      if (lines.length) to.push({ invoiceId: inv.invoiceId, invoiceNumber: inv.invoiceNumber, amountCents: sum(lines, (l) => l.amountCents), lines });
    });
    return { transactionId: t.transactionId, number: t.number, type: t.type, date: t.date, freeCents: t.freeCents, to, leftCents: left };
  });
  copy.forEach((inv) => {
    inv.lines = inv.lines.filter((l) => l.openCents > 0);
  });
  return { applications, invoices: copy };
};

const lineOut = (l, over = false) => ({
  dueDate: l.dueDate || null,
  amountCents: l.openCents,
  over: over || l.source === "credit_limit",
  kind: l.kind || "single",
  source: l.source || "terms",
});

/**
 * The bucket for one vendor. invoices: the counted invoices, each { invoiceId, invoiceNumber, orderDate, handMade,
 * lineHold, lines: [{ lineId, kind, dueDate, source, openCents }], natural? }. `lines` are the invoice's open lines as
 * they are; `natural` (optional, same shape) what its terms give for what is open, when the rule moved part of it
 * before. Returns, oldest first, each invoice with { openCents, inBucketCents, overCents, status, before, after,
 * changes }.
 *   status: "inside" (all of it fits), "over" (part or all doesn't fit), "hand_made" or "line_hold" (left alone;
 *   wouldBeOverCents says how much wouldn't have fit).
 *   after: the new lines, [{ dueDate, amountCents, over, kind, source }]; the over line is due on the order date.
 */
const placeInBucket = (limitCents, invoices) => {
  let used = 0;
  return [...invoices].sort(byOldest).map((inv) => {
    const lines = inv.lines.filter((l) => l.openCents > 0);
    const natural = (inv.natural || lines).filter((l) => l.openCents > 0);
    const before = lines.map((l) => lineOut(l)).sort(bySoonest);
    const openCents = sum(lines, (l) => l.openCents);
    const space = Math.max(0, limitCents - used);
    const fits = Math.min(openCents, space);
    used += openCents;
    const base = { invoiceId: inv.invoiceId, invoiceNumber: inv.invoiceNumber, orderDate: inv.orderDate, openCents, before };
    if (inv.handMade || inv.lineHold) {
      return { ...base, status: inv.handMade ? "hand_made" : "line_hold", inBucketCents: openCents, overCents: 0, wouldBeOverCents: openCents - fits, after: before, changes: false };
    }
    const overCents = openCents - fits;
    if (overCents === 0) {
      // Rule 6: inside the limit, nothing moves; an invoice the rule moved before goes back to its terms dates.
      const after = natural.map((l) => lineOut({ ...l, source: l.source === "credit_limit" ? "terms" : l.source })).sort(bySoonest);
      return { ...base, status: "inside", inBucketCents: openCents, overCents: 0, after, changes: !sameDates(before, after) };
    }
    // The part inside the bucket keeps the latest dates; the overflow comes off the parts due soonest.
    let left = fits;
    const keep = [];
    const sorted = [...natural].sort(bySoonest);
    [...sorted].reverse().forEach((l) => {
      const take = Math.min(left, l.openCents);
      if (take > 0) {
        keep.unshift(lineOut({ ...l, openCents: take, source: l.source === "credit_limit" ? "terms" : l.source }));
        left -= take;
      }
    });
    const first = sorted[0] || {};
    const after = [{ dueDate: inv.orderDate || null, amountCents: overCents, over: true, kind: first.kind || "single", source: "credit_limit" }, ...keep];
    return { ...base, status: "over", inBucketCents: fits, overCents, after, changes: !sameDates(before, after) };
  });
};

/**
 * The rule for one vendor: the money that goes onto invoices (CB-3), then the bucket. Each invoice may carry
 * `schedule` (its whole schedule as its terms give it) and `scheduledCents`: then, after the money, its natural lines
 * are worked out from them (naturalOpen). Returns { applications, placed }.
 */
const planVendor = ({ limitCents, invoices, free = [] }) => {
  const { applications, invoices: afterMoney } = applyFreeMoney(invoices, free);
  const withNatural = afterMoney.map((inv) => {
    if (!inv.schedule) return inv;
    const open = sum(inv.lines, (l) => l.openCents);
    return { ...inv, natural: naturalOpen(inv.schedule, open, inv.naturalSource || "terms") };
  });
  return { applications, placed: placeInBucket(limitCents, withNatural) };
};

/**
 * The preview for one vendor: the money that would go onto invoices (CB-3), then the bucket.
 *   limitCents: the credit limit in force; asOf: today; invoices: counted invoices (as for planVendor, plus
 *   heldCents on lines); free: money not yet on an invoice; notCounted: { invoices, openCents } entered before COUNT_FROM;
 *   vendorSaid: the last available credit the vendor stated (CB-4), or null.
 */
const previewVendor = ({ limitCents, asOf, invoices, free = [], notCounted = { invoices: 0, openCents: 0 }, vendorSaid = null }) => {
  const unpaidBeforeCents = sum(invoices, (i) => sum(i.lines, (l) => l.openCents));
  const dueByTodayBeforeCents = sum(invoices, (i) => dueBy(i.lines.map((l) => ({ dueDate: l.dueDate, amountCents: l.openCents })), asOf));
  const { applications, placed } = planVendor({ limitCents, invoices, free });
  const appliedBy = new Map();
  applications.forEach((a) => a.to.forEach((t) => appliedBy.set(t.invoiceId, (appliedBy.get(t.invoiceId) || 0) + t.amountCents)));
  const beforeBy = new Map(invoices.map((i) => [i.invoiceId, i]));
  const rows = placed.map((p) => {
    const original = beforeBy.get(p.invoiceId);
    const before = original.lines
      .filter((l) => l.openCents > 0)
      .map((l) => lineOut(l))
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

module.exports = { COUNT_FROM, byOldest, bySoonest, sameDates, naturalOpen, applyFreeMoney, placeInBucket, planVendor, previewVendor, dueBy };
