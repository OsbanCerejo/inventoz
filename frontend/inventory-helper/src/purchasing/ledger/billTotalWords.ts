// Release 5.2 (decisions TT-1 to TT-8): how an invoice's typed bill total stands against what its items add up to
// (items + shipping + other charges), in plain words. Kept apart from the screen so the words are tested directly
// (test/purchasing/billTotal.test.ts).
import { formatCents } from "../ui/money.ts";
import type { BillTotal } from "./types";

/** "Items, shipping and other charges come to $980.00, $20.00 less than the bill ($1,000.00)." */
export const differenceWords = (b: Pick<BillTotal, "billCents" | "itemsCents">): string => {
  if (b.billCents === null) return "";
  const diff = b.itemsCents - b.billCents;
  if (diff === 0) return `Items, shipping and other charges come to ${formatCents(b.itemsCents)}, the same as the bill.`;
  return `Items, shipping and other charges come to ${formatCents(b.itemsCents)}, ${formatCents(Math.abs(diff))} ${diff < 0 ? "less" : "more"} than the bill (${formatCents(b.billCents)}).`;
};

/** One short line for where the invoice stands (the invoice page's Bill total panel). */
export const stateWords = (b: BillTotal): string => {
  const diff = b.billCents === null ? 0 : Math.abs(b.itemsCents - b.billCents);
  switch (b.state) {
    case "none":
      return "No bill total was typed for this invoice, so its total is what the items add up to.";
    case "matches":
      return "The items add up to the bill's total.";
    case "items_to_add":
      return `Items still to add: ${formatCents(diff)}. Checked again once the shipment is received and checked.`;
    case "items_over":
      return `The items come to ${formatCents(diff)} more than the bill. Checked again once the shipment is received and checked.`;
    case "to_check":
      return `The totals don't match: ${formatCents(diff)} ${b.itemsCents < (b.billCents ?? 0) ? "less" : "more"} than the bill. Needs checking.`;
    case "checked":
      return `Checked: the ${formatCents(diff)} difference stays.`;
    default:
      return "";
  }
};
