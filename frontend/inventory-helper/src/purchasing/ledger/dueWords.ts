// The words for what is due and when in the invoice list: the Due now and Coming up columns, what was paid, and the
// boxes above the list; and for the Overview's chart of what to pay each week. Kept apart from the screen so the words are tested directly (test/purchasing/dueWords.test.ts).
// The amounts come from the server (backend/modules/purchasing/ledger/dueParts.js).
import { daysBetween, formatDate, shortDay } from "../shared/dates.ts";
import { formatCents } from "../ui/money.ts";
import type { DueSummary, InvoiceDue, InvoiceListItem, PayPart, PayWeeks } from "./types";

/** "today", "tomorrow", "in 10 days", "1 day late", "6 days late", counted from asOf. */
export const whenDue = (asOf: string, dueDate: string): string => {
  const days = daysBetween(asOf, dueDate);
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days > 1) return `in ${days} days`;
  return days === -1 ? "1 day late" : `${-days} days late`;
};

export interface DueCell {
  amount: string;
  /** Short lines under the amount. */
  lines: string[];
  late: boolean;
  /** The full dates, shown on hover. */
  title: string;
}

/** The Due now column: "$5,000.00", "Dec 16 (today)", "Over credit limit". Null when nothing is due now. */
export const dueNowCell = (due: InvoiceDue | null | undefined, asOf: string): DueCell | null => {
  if (!due || due.nowCents <= 0 || !due.since) return null;
  const late = due.lateCents > 0;
  // Part late, part due today: say how much is late.
  const when =
    late && due.lateCents < due.nowCents
      ? `${formatCents(due.lateCents)} of it late, since ${shortDay(due.since)}`
      : `${shortDay(due.since)} (${whenDue(asOf, due.since)})`;
  const lines = [when];
  if (due.overLimitCents > 0) lines.push(due.overLimitCents === due.nowCents ? "Over credit limit" : `${formatCents(due.overLimitCents)} over credit limit`);
  const limit = due.overLimitCents > 0 ? ` ${formatCents(due.overLimitCents)} doesn't fit in the vendor's credit limit, so it is due on the order date.` : "";
  return { amount: formatCents(due.nowCents), lines, late, title: `${late ? "Due since" : "Due on"} ${formatDate(due.since)}.${limit}` };
};

/** The Coming up column: "$10,000.00", "Jan 15 (in 30 days)", "+1 more, $2,000.00". Null when nothing is coming up. */
export const comingUpCell = (due: InvoiceDue | null | undefined, asOf: string): DueCell | null => {
  if (!due?.next) return null;
  const { cents, dueDate, dueNote } = due.next;
  const lines = [dueDate ? `${shortDay(dueDate)} (${whenDue(asOf, dueDate)})` : dueNote ?? "No due date yet"];
  if (due.moreCount > 0) lines.push(`+${due.moreCount} more, ${formatCents(due.moreCents)}`);
  return { amount: formatCents(cents), lines, late: false, title: dueDate ? `Due on ${formatDate(dueDate)}.` : lines[0] };
};

/** What was taken off the total so far: "$500.00 paid", "$348.00 credited", or both. Empty when nothing was. */
export const paidWords = (i: Pick<InvoiceListItem, "appliedCents" | "creditedCents">): string => {
  const credited = i.creditedCents ?? 0;
  const paid = i.appliedCents - credited;
  return [paid > 0 ? `${formatCents(paid)} paid` : "", credited > 0 ? `${formatCents(credited)} credited` : ""].filter(Boolean).join(", ");
};

/**
 * The Due column of a shipping invoice: "Today", "Dec 24" or "Dec 10 (7 days late)" while something is open, and how it
 * was paid after that ("Zelle, Dec 15").
 */
export const shippingDueCell = (
  i: Pick<InvoiceListItem, "openCents" | "nextDueDate" | "nextDueNote" | "lastPayment">,
  asOf: string,
  methodName: (method: string) => string
): { text: string; open: boolean; late: boolean } => {
  if ((i.openCents ?? 0) > 0) {
    if (!i.nextDueDate) return { text: i.nextDueNote ?? "No due date yet", open: true, late: false };
    const days = daysBetween(asOf, i.nextDueDate);
    if (days === 0) return { text: "Today", open: true, late: false };
    return { text: days < 0 ? `${shortDay(i.nextDueDate)} (${whenDue(asOf, i.nextDueDate)})` : shortDay(i.nextDueDate), open: true, late: days < 0 };
  }
  if (!i.lastPayment) return { text: "—", open: false, late: false };
  const { method, date } = i.lastPayment;
  return { text: `${method ? `${methodName(method)}, ` : "Paid "}${shortDay(date)}`, open: false, late: false };
};

/** The short line under the Overview's shipping box. */
export const shippingNote = (s: { openCents: number; dueNowCents: number; openInvoices: number }): string => {
  if (s.openCents === 0) return "Nothing to pay";
  const count = `${s.openInvoices} open ${s.openInvoices === 1 ? "invoice" : "invoices"}`;
  return s.dueNowCents > 0 ? `${formatCents(s.dueNowCents)} due now` : count;
};

const plusDays = (iso: string, days: number): string => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10);

const dueNowNote = (s: DueSummary): string => {
  if (s.dueNowCents === 0) return "Nothing is due";
  if (s.lateCents === 0) return "None of it late";
  return s.lateCents === s.dueNowCents ? "All of it late" : `${formatCents(s.lateCents)} of it late`;
};

/** The short line under each box. */
export const boxNotes = (s: DueSummary, asOf: string) => ({
  open: s.openInvoices === 1 ? "1 open invoice" : `${s.openInvoices} open invoices`,
  now: dueNowNote(s),
  next7: `${shortDay(plusDays(asOf, 1))} to ${shortDay(plusDays(asOf, 7))}`,
  later: s.noDateCents > 0 ? `${formatCents(s.noDateCents)} of it waiting for a date` : `After ${shortDay(plusDays(asOf, 7))}`,
});

/** "Dec 21–27", "Dec 28–Jan 3", one day "Dec 20". */
export const dayRange = (from: string, to: string): string => {
  if (from === to) return shortDay(from);
  return from.slice(0, 7) === to.slice(0, 7) ? `${shortDay(from)}–${Number(to.slice(8, 10))}` : `${shortDay(from)}–${shortDay(to)}`;
};

export interface PayColumn extends PayPart {
  key: string;
  /** Under the column, with sub on a second line. */
  label: string;
  sub?: string;
  /** In full, for the list of vendors and screen readers. */
  title: string;
  late: boolean;
}

/** The chart's columns: overdue, each week, and what comes after them only when there is something. */
export const payColumns = (w: PayWeeks): PayColumn[] => {
  const columns: PayColumn[] = [{ ...w.overdue, key: "overdue", label: "Overdue", title: "Overdue", late: true }];
  w.weeks.forEach(({ from, to, cents, vendors }, i) => {
    const range = dayRange(from, to);
    const name = i === 0 ? "This week" : i === 1 ? "Next week" : null;
    columns.push({ cents, vendors, key: from, label: name ?? range, sub: name ? range : undefined, title: name ? `${name}, ${range}` : range, late: false });
  });
  if (w.later.cents > 0 && w.weeks.length) {
    const after = `After ${shortDay(w.weeks[w.weeks.length - 1].to)}`;
    columns.push({ ...w.later, key: "later", label: after, title: after, late: false });
  }
  return columns;
};

/** What has no week, so the chart leaves it out. Empty when there is none. */
export const notInWeeks = (w: PayWeeks): string => {
  const parts = [w.noDateCents > 0 ? `${formatCents(w.noDateCents)} has no due date yet` : "", w.heldCents > 0 ? `${formatCents(w.heldCents)} is on hold` : ""].filter(Boolean);
  return parts.length ? `Not in the chart: ${parts.join(", ")}` : "";
};
