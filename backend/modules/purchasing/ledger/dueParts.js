"use strict";

// What is due, and when, for the invoice list (Purchasing → Invoices): the "Due now" and "Coming up" columns, the
// boxes above the list and its due views; and for the Overview's chart of what to pay each week. Pure functions, no
// database.
//
// Due now is what is overdue or due today. Amounts on hold are never due: they are kept from being paid. So for one
// invoice, and for the boxes, always: open = due now + next 7 days + later + on hold.

const { bucketOf } = require("./core");
const { addDays } = require("./dates");

const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);

/**
 * One invoice's due amounts from its schedule lines ({ dueDate, dueDateSource, dueNote, openCents, heldCents }):
 *   nowCents, lateCents (the part due before today), since (the earliest due date in it), overLimitCents (the part due
 *   on the order date because it doesn't fit in the vendor's credit limit);
 *   next: the next amount to fall due, { cents, dueDate, dueNote } (lines without a date come last), or null;
 *   moreCount, moreCents: the due dates after that one; next7Cents, laterCents (noDateCents of it has no date yet).
 */
const duePartsOf = (lines, asOf) => {
  const parts = lines
    .map((l) => ({ ...l, cents: l.openCents - (l.heldCents || 0), bucket: bucketOf(asOf, l.dueDate) }))
    .filter((l) => l.cents > 0);
  const now = parts.filter((l) => l.bucket === "overdue" || l.bucket === "today");
  const coming = new Map();
  parts
    .filter((l) => !now.includes(l))
    .forEach((l) => {
      const key = l.dueDate || "";
      if (!coming.has(key)) coming.set(key, { cents: 0, dueDate: l.dueDate || null, dueNote: l.dueNote || null });
      coming.get(key).cents += l.cents;
    });
  const dates = [...coming.values()].sort((a, b) => ((a.dueDate || "9999-12-31") < (b.dueDate || "9999-12-31") ? -1 : 1));
  const [next = null, ...more] = dates;
  const inBucket = (...buckets) => sum(parts.filter((l) => buckets.includes(l.bucket)), (l) => l.cents);
  return {
    nowCents: sum(now, (l) => l.cents),
    lateCents: inBucket("overdue"),
    since: now.map((l) => l.dueDate).sort()[0] || null,
    overLimitCents: sum(now.filter((l) => l.dueDateSource === "credit_limit"), (l) => l.cents),
    next,
    moreCount: more.length,
    moreCents: sum(more, (d) => d.cents),
    next7Cents: inBucket("d7"),
    laterCents: inBucket("d30", "later", "nodate"),
    noDateCents: inBucket("nodate"),
  };
};

/** The boxes above the list: the sum over list items that owe something (`due` is null for the others). */
const dueSummary = (items) => {
  const owing = items.filter((i) => i.due && i.openCents > 0);
  return {
    openInvoices: owing.length,
    openCents: sum(owing, (i) => i.openCents),
    dueNowCents: sum(owing, (i) => i.due.nowCents),
    lateCents: sum(owing, (i) => i.due.lateCents),
    next7Cents: sum(owing, (i) => i.due.next7Cents),
    laterCents: sum(owing, (i) => i.due.laterCents),
    noDateCents: sum(owing, (i) => i.due.noDateCents),
    heldCents: sum(owing, (i) => i.heldCents),
  };
};

/** The list's due views: the invoices behind each box. */
const DUE_VIEWS = {
  open: (i) => i.openCents > 0,
  now: (i) => i.due.nowCents > 0,
  next7: (i) => i.due.next7Cents > 0,
  later: (i) => i.due.laterCents > 0,
  held: (i) => i.heldCents > 0,
};

/**
 * What to pay each week, for the Overview's chart, from open schedule lines ({ vendorId, dueDate, openCents, heldCents }).
 * Weeks run Monday to Sunday; the first starts today and ends this Sunday. Each part is { cents, vendors: [{ vendorId,
 * cents }] }, largest vendor first:
 *   overdue (due before today), weeks ([{ from, to, ... }]), later (after the last week); noDateCents, heldCents.
 * Always: overdue + weeks + later + noDateCents + heldCents = everything open.
 */
const payWeeksOf = (lines, asOf, count = 6) => {
  const weekday = new Date(`${asOf}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  const firstTo = addDays(asOf, (7 - weekday) % 7);
  const part = () => ({ cents: 0, by: new Map() });
  const overdue = part();
  const later = part();
  const weeks = Array.from({ length: count }, (_, i) => ({ from: i === 0 ? asOf : addDays(firstTo, 7 * i - 6), to: addDays(firstTo, 7 * i), ...part() }));
  let noDateCents = 0;
  let heldCents = 0;
  lines.forEach((l) => {
    const held = l.heldCents || 0;
    const cents = l.openCents - held;
    heldCents += held;
    if (cents <= 0) return;
    if (!l.dueDate) {
      noDateCents += cents;
      return;
    }
    const p = l.dueDate < asOf ? overdue : weeks.find((w) => l.dueDate <= w.to) || later;
    p.cents += cents;
    p.by.set(l.vendorId, (p.by.get(l.vendorId) || 0) + cents);
  });
  const done = ({ by, ...p }) => ({ ...p, vendors: [...by].map(([vendorId, cents]) => ({ vendorId, cents })).sort((a, b) => b.cents - a.cents || a.vendorId - b.vendorId) });
  return { overdue: done(overdue), weeks: weeks.map(done), later: done(later), noDateCents, heldCents };
};

module.exports = { duePartsOf, dueSummary, DUE_VIEWS, payWeeksOf };
