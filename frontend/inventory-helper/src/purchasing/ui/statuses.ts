// Status words and tones for Purchasing screens, kept apart from the chip component.
import type { Tone } from "./tokens";

export type Status = { tone: Tone; label: string };

/** The Invoice Tracker's own statuses, shown with the same words employees already use. */
export const shipmentStatus: Record<string, Status> = {
  order_placed: { tone: "neutral", label: "Ordered" },
  shipped: { tone: "info", label: "Shipped" },
  received: { tone: "ok", label: "Received" },
};

export const receivingStatus: Record<string, Status> = {
  pending: { tone: "neutral", label: "Not received" },
  partial: { tone: "warn", label: "Partly received" },
  done: { tone: "ok", label: "Received in stock" },
};

/** "credit" in the Invoice Tracker means bought on terms, due later; it is not a vendor credit. */
export const legacyPaymentStatus: Record<string, Status> = {
  unpaid: { tone: "neutral", label: "Unpaid" },
  credit: { tone: "info", label: "On terms" },
  partial: { tone: "warn", label: "Partly paid" },
  paid: { tone: "ok", label: "Paid" },
};

export const dueStatus = (daysUntilDue: number | null, held = false): Status => {
  if (held) return { tone: "held", label: "Held" };
  if (daysUntilDue === null) return { tone: "neutral", label: "No due date" };
  if (daysUntilDue < 0) return { tone: "bad", label: `Overdue ${-daysUntilDue} d` };
  if (daysUntilDue === 0) return { tone: "warn", label: "Due today" };
  if (daysUntilDue <= 7) return { tone: "warn", label: `Due in ${daysUntilDue} d` };
  return { tone: "neutral", label: `Due in ${daysUntilDue} d` };
};
