"use strict";

// Editing a vendor's payment terms (Dec 14, the owner's choice): invoices still owing that use the vendor's terms
// (invoiceTerms.source 'vendor_default') follow the terms now in force on their order date. Pure: plans one invoice.
//
// - What is paid stays where it is: the new schedule is worked out for what the invoice's lines add up to now, the
//   money already on it pays the new lines in their order (a deposit first, then the balance; installments in turn),
//   and only what is left becomes the new open lines (replaceLines keeps paid lines and splits a partly paid one).
// - A schedule changed by hand (Change schedule) and a hold on one line keep their dates; the preview says why.
// - A part the credit-limit rule made due on the order date is planned like the rest: the rule, which runs after the
//   change, works it out again.

const terms = require("./terms");
const { sum } = require("./core");

const HAND_MADE = new Set(["extension", "manual"]);

/** Why an invoice that uses the vendor's terms keeps its dates, in words for the preview. */
const LEFT_ALONE = {
  hand_changed: "Its schedule was changed by hand, so its dates stay.",
  line_hold: "A hold is on one of its lines, so its dates stay. Change its schedule by hand if they should move.",
  no_terms: "The vendor would have no payment terms in force on its order date, so its dates stay.",
  bad_terms: "The vendor's terms in force on its order date can't be read, so its dates stay.",
};

/** JSON with sorted keys (stored terms come back from MySQL with their keys reordered). */
const stable = (value) => {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
};

const sameTerms = (a, b) => stable(a) === stable(b);

const byDue = (a, b) => (a.dueDate || "9999-12-31").localeCompare(b.dueDate || "9999-12-31") || a.amountCents - b.amountCents;

/**
 * Plans one invoice. invoice: { orderDate, receivedDate, ... } (the terms count from its dates); captured: the
 * invoice's terms ({ terms, agreementId }); lines: its active lines (loadObligations); lineHoldIds: Set of line ids
 * with a hold on that line; newTerms / newAgreementId: the vendor's terms in force on the order date now (null: none),
 * or termsProblem: "bad_terms" when they can't be read.
 * Returns { status: "paid" | "same" | "left" | "terms_only" | "moves", why?, rows?, scheduledCents? }:
 * - paid: nothing open, left as it is; same: the terms didn't change for it;
 * - left: it keeps its dates (why: a LEFT_ALONE key);
 * - terms_only: the terms change but every open line keeps its date and amount;
 * - moves: rows are the new open lines ({ kind, amountCents, dueDate, dueDateSource: "terms" }), adding up to what is open.
 */
const planFollow = ({ invoice, captured, lines, lineHoldIds = new Set(), newTerms, newAgreementId = null, termsProblem = null }) => {
  const open = lines.filter((l) => l.openCents > 0);
  if (!open.length) return { status: "paid" };
  if (termsProblem) return { status: "left", why: termsProblem };
  if (!newTerms) return { status: "left", why: "no_terms" };
  if (sameTerms(captured.terms, newTerms) && captured.agreementId === newAgreementId) return { status: "same" };
  if (open.some((l) => HAND_MADE.has(l.dueDateSource))) return { status: "left", why: "hand_changed" };
  if (open.some((l) => lineHoldIds.has(l.id))) return { status: "left", why: "line_hold" };

  const scheduledCents = sum(lines, (l) => l.amountCents);
  let paid = sum(lines, (l) => l.appliedCents);
  const rows = [];
  terms.generateRows(invoice, newTerms, scheduledCents).forEach((r) => {
    const take = Math.min(paid, r.amountCents);
    paid -= take;
    if (r.amountCents - take > 0) rows.push({ kind: r.kind, amountCents: r.amountCents - take, dueDate: r.dueDate, dueDateSource: "terms" });
  });
  const now = open.map((l) => ({ dueDate: l.dueDate, amountCents: l.openCents, source: l.dueDateSource })).sort(byDue);
  const next = rows.map((r) => ({ dueDate: r.dueDate, amountCents: r.amountCents, source: "terms" })).sort(byDue);
  const unchanged = now.length === next.length && now.every((l, i) => l.dueDate === next[i].dueDate && l.amountCents === next[i].amountCents && l.source === "terms");
  return { status: unchanged ? "terms_only" : "moves", rows, scheduledCents };
};

module.exports = { planFollow, sameTerms, LEFT_ALONE };
