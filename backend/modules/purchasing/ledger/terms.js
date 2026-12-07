"use strict";

// Payment terms (termsJson) and schedule generation. Pure functions: no database.
//
// Basis dates. The Invoice Tracker has one date per invoice, `orderDate`; it has no separate invoice date, so
// `invoice_date` and `order_date` both use `orderDate`. `received_date` uses `receivedDate`; while that is
// empty the due date is empty too ("waiting for received date"): no due date is ever invented. There is no
// ship date in the data today, so `ship_date` always waits.

const { splitCents } = require("../shared/money");
const { httpError } = require("../shared/db");
const { isDate, addDays } = require("./dates");

const TYPES = ["net", "prepaid", "due_on_receipt", "fixed_date", "installments", "deposit_balance"];
const BASES = ["invoice_date", "order_date", "ship_date", "received_date"];
const MAX_DAYS = 3650;
const MAX_INSTALLMENTS = 120;

const bad = (message) => httpError(400, message, "bad_terms");

const intIn = (value, lo, hi, label) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < lo || n > hi) throw bad(`${label} must be a whole number from ${lo} to ${hi}.`);
  return n;
};

/**
 * Validates and normalizes termsJson:
 * {schemaVersion:1, type, netDays, basis, fixedDate, installments:{count, intervalDays, firstDueDays}, depositPercent}
 */
const validateTerms = (input) => {
  let t = input;
  if (typeof t === "string") {
    try {
      t = JSON.parse(t);
    } catch (error) {
      throw bad("Terms must be valid JSON.");
    }
  }
  if (!t || typeof t !== "object" || Array.isArray(t)) throw bad("Terms are required.");
  if (t.schemaVersion !== undefined && Number(t.schemaVersion) !== 1) throw bad("Only terms schemaVersion 1 is supported.");
  if (!TYPES.includes(t.type)) throw bad(`Terms type must be one of: ${TYPES.join(", ")}.`);
  const basis = t.basis === undefined || t.basis === null ? "invoice_date" : t.basis;
  if (!BASES.includes(basis)) throw bad(`Terms basis must be one of: ${BASES.join(", ")}.`);
  const out = { schemaVersion: 1, type: t.type, basis };
  if (t.type === "net") out.netDays = intIn(t.netDays, 0, MAX_DAYS, "netDays");
  if (t.type === "fixed_date") {
    if (!isDate(t.fixedDate)) throw bad("fixedDate must be a date like 2026-12-31.");
    out.fixedDate = t.fixedDate;
  }
  if (t.type === "installments") {
    const i = t.installments || {};
    const count = intIn(i.count, 1, MAX_INSTALLMENTS, "installments.count");
    const intervalDays = intIn(i.intervalDays, 0, MAX_DAYS, "installments.intervalDays");
    const firstDueDays =
      i.firstDueDays === undefined || i.firstDueDays === null ? intervalDays : intIn(i.firstDueDays, 0, MAX_DAYS, "installments.firstDueDays");
    out.installments = { count, intervalDays, firstDueDays };
  }
  if (t.type === "deposit_balance") {
    const pct = Number(t.depositPercent);
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100 || Math.round(pct * 100) !== pct * 100) {
      throw bad("depositPercent must be more than 0 and at most 100, with at most 2 decimals.");
    }
    out.depositPercent = pct;
    out.netDays = t.netDays === undefined || t.netDays === null ? 0 : intIn(t.netDays, 0, MAX_DAYS, "netDays");
  }
  return out;
};

/** Terms used when nothing is on file: one line with no due date. Internal only (source 'none'). */
const NO_TERMS = Object.freeze({ schemaVersion: 1, type: "none" });
/** Terms built from the Invoice Tracker's typed due date (source 'legacy_due_date'). */
const legacyTerms = (paymentDueBy) => ({ schemaVersion: 1, type: "fixed_date", basis: "invoice_date", fixedDate: paymentDueBy });

const WAITING = { received_date: "received date", ship_date: "ship date" };

/** The basis date for `terms` on this invoice, or null with what it is waiting for. */
const basisDateFor = (invoice, terms) => {
  const basis = terms.basis || "invoice_date";
  if (basis === "invoice_date" || basis === "order_date") return { date: invoice.orderDate, waitingFor: null };
  if (basis === "received_date" && invoice.receivedDate) return { date: invoice.receivedDate, waitingFor: null };
  return { date: null, waitingFor: WAITING[basis] };
};

/** Why a line has no due date, for display. */
const dueNote = (terms, row) => {
  if (row.dueDate) return null;
  if (!terms || terms.type === "none") return "No terms on file";
  return `Waiting for ${WAITING[terms.basis] || "a basis date"}`;
};

/**
 * Schedule lines for `totalCents` under `terms`: [{kind, amountCents, dueDate}]. Zero-amount lines are
 * dropped (a line must owe something), so a zero total has no lines.
 */
const generateRows = (invoice, terms, totalCents) => {
  if (totalCents <= 0) return [];
  const { date: base } = basisDateFor(invoice, terms);
  const plus = (d, n) => (d ? addDays(d, n) : null);
  let rows;
  switch (terms.type) {
    case "net":
      rows = [{ kind: "single", amountCents: totalCents, dueDate: plus(base, terms.netDays) }];
      break;
    case "prepaid":
      rows = [{ kind: "single", amountCents: totalCents, dueDate: invoice.orderDate }];
      break;
    case "due_on_receipt":
      rows = [{ kind: "single", amountCents: totalCents, dueDate: base }];
      break;
    case "fixed_date":
      rows = [{ kind: "single", amountCents: totalCents, dueDate: terms.fixedDate }];
      break;
    case "installments": {
      const { count, intervalDays, firstDueDays } = terms.installments;
      rows = splitCents(totalCents, Array(count).fill(1)).map((amountCents, i) => ({
        kind: "installment",
        amountCents,
        dueDate: plus(base, firstDueDays + i * intervalDays),
      }));
      break;
    }
    case "deposit_balance": {
      const pct = Math.round(terms.depositPercent * 100);
      const [deposit, balance] = splitCents(totalCents, [pct, 10000 - pct]);
      rows = [
        { kind: "deposit", amountCents: deposit, dueDate: invoice.orderDate },
        { kind: "balance", amountCents: balance, dueDate: plus(base, terms.netDays || 0) },
      ];
      break;
    }
    case "none":
      rows = [{ kind: "single", amountCents: totalCents, dueDate: null }];
      break;
    default:
      throw bad(`Unknown terms type ${terms.type}.`);
  }
  return rows.filter((r) => r.amountCents > 0);
};

/**
 * The due date a waiting line gets once its basis date is known: same rule as generateRows, for the line's
 * position among the lines that were waiting.
 */
const dueDateOnceKnown = (invoice, terms, row, index) => {
  const { date: base } = basisDateFor(invoice, terms);
  if (!base) return null;
  if (terms.type === "net") return addDays(base, terms.netDays);
  if (terms.type === "due_on_receipt") return base;
  if (terms.type === "installments") return addDays(base, terms.installments.firstDueDays + index * terms.installments.intervalDays);
  if (terms.type === "deposit_balance") return row.kind === "deposit" ? invoice.orderDate : addDays(base, terms.netDays || 0);
  return null;
};

const describeTerms = (t) => {
  if (!t || t.type === "none") return "No terms on file";
  const basis = { invoice_date: "invoice date", order_date: "order date", received_date: "received date", ship_date: "ship date" }[t.basis] || "invoice date";
  switch (t.type) {
    case "net":
      return `Net ${t.netDays} from ${basis}`;
    case "prepaid":
      return "Prepaid";
    case "due_on_receipt":
      return `Due on ${basis}`;
    case "fixed_date":
      return `Due ${t.fixedDate}`;
    case "installments":
      return `${t.installments.count} installments, every ${t.installments.intervalDays} days, first ${t.installments.firstDueDays} days from ${basis}`;
    case "deposit_balance":
      return `${t.depositPercent}% deposit on order, balance net ${t.netDays || 0} from ${basis}`;
    default:
      return t.type;
  }
};

/**
 * Decision R2-4 (owner, Dec 7 2026): "we dont want anyone to win". When an invoice has a typed due date (the Invoice
 * Tracker's paymentDueBy) and its vendor has terms that don't give exactly that one date, a person chooses which to
 * use when the invoice gets its schedule. Returns null when there is nothing to choose (no typed date, no terms, or the
 * terms give exactly the typed date); otherwise what both would give. Dates only: amounts don't matter here.
 */
const DUE_DATE_CHOICES = ["typed", "terms"];
const dueDateConflictOf = (invoice, vendorTermsJson) => {
  if (!invoice || !invoice.paymentDueBy || !vendorTermsJson || vendorTermsJson.type === "none") return null;
  const rows = generateRows(invoice, vendorTermsJson, 1000000);
  if (rows.length === 1 && rows[0].dueDate === invoice.paymentDueBy) return null;
  return {
    typedDueDate: invoice.paymentDueBy,
    termsLabel: describeTerms(vendorTermsJson),
    termsDueDates: rows.map((r) => ({ kind: r.kind, dueDate: r.dueDate || null, dueNote: dueNote(vendorTermsJson, r) })),
  };
};

/** The two dates in words, for a message: "Dec 15 typed; Net 30 from invoice date gives 2026-12-31". */
const describeConflict = (c) => {
  const dates = c.termsDueDates.map((r) => r.dueDate || (r.dueNote || "no date yet").toLowerCase()).join(", ");
  return `the typed due date is ${c.typedDueDate}; the vendor's terms (${c.termsLabel}) give ${dates}`;
};

module.exports = {
  TYPES,
  BASES,
  validateTerms,
  NO_TERMS,
  legacyTerms,
  basisDateFor,
  dueNote,
  generateRows,
  dueDateOnceKnown,
  describeTerms,
  DUE_DATE_CHOICES,
  dueDateConflictOf,
  describeConflict,
};
