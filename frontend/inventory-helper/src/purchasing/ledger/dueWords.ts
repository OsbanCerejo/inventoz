// The words for what is due and when in the invoice list: the Due now and Coming up columns, what was paid, and the
// boxes above the list. Kept apart from the screen so the words are tested directly (test/purchasing/dueWords.test.ts).
// The amounts come from the server (backend/modules/purchasing/ledger/dueParts.js).
import { daysBetween, formatDate, shortDay } from "../shared/dates.ts";
import { formatCents } from "../ui/money.ts";
import type { DueSummary, InvoiceDue, InvoiceListItem } from "./types";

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
