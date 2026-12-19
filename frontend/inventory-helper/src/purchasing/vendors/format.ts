// Words for vendor screens: statuses, terms, phone numbers, document kinds, history entries. Display only.
import { formatCents, type Status } from "../ui";
import { formatDate } from "../shared/dates";
import type { Agreement, AgreementEditLine, BankAccount, Sensitivity, Terms, VendorStatus } from "./types";

export const vendorStatus: Record<VendorStatus, Status> = {
  active: { tone: "ok", label: "Active" },
  prospective: { tone: "info", label: "Prospective" },
  inactive: { tone: "neutral", label: "Inactive" },
  merged: { tone: "held", label: "Merged" },
};

export const PAYMENT_METHOD_LABELS: Record<string, string> = {
  ach: "ACH",
  wire: "Wire",
  check: "Check",
  card: "Card",
  zelle: "Zelle",
  paypal: "PayPal",
  cash: "Cash",
  other: "Other",
};

export const ADDRESS_TYPE_LABELS: Record<string, string> = {
  corporate: "Corporate",
  billing: "Billing",
  remit_to: "Remit to",
  warehouse: "Warehouse",
  shipping: "Shipping",
  returns: "Returns",
  other: "Other",
};

export const CHANNEL_LABELS: Record<string, string> = { email: "Email", phone: "Phone", whatsapp: "WhatsApp", sms: "SMS" };

/** Message topics a contact can subscribe to (the notification topics Purchasing sends). */
export const TOPICS: Array<{ value: string; label: string }> = [
  { value: "payment.reminder", label: "Payment reminders" },
  { value: "payment.remittance", label: "Remittance advice (payment sent)" },
  { value: "statement.monthly", label: "Monthly statements" },
  { value: "credit.confirmation", label: "Credit balance requests" },
];
export const topicLabel = (t: string): string => TOPICS.find((x) => x.value === t)?.label ?? t;

export const AGREEMENT_KIND_LABELS: Record<string, string> = {
  terms: "Payment terms",
  credit_facility: "Credit facility",
  rebate: "Rebate",
  pricing: "Pricing",
  other: "Other",
};

export const TERM_TYPE_LABELS: Record<Terms["type"], string> = {
  net: "Net days",
  prepaid: "Prepaid",
  due_on_receipt: "Due on receipt",
  fixed_date: "Fixed due date",
  installments: "Installments",
  deposit_balance: "Deposit, then balance",
};

export const BASIS_LABELS: Record<string, string> = {
  invoice_date: "invoice date",
  order_date: "order date",
  ship_date: "ship date",
  received_date: "received date",
};

export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** One line for a terms document: "Net 30 from invoice date", "30% deposit, balance net 45 from received date". */
export const termsText = (t: Terms | null | undefined): string => {
  if (!t) return "No terms on file";
  const from = (b?: string) => (b ? ` from ${BASIS_LABELS[b] ?? b}` : "");
  switch (t.type) {
    case "net":
      return `Net ${t.netDays}${from(t.basis)}`;
    case "prepaid":
      return "Prepaid (due on the order date)";
    case "due_on_receipt":
      return t.basis ? `Due on receipt (${BASIS_LABELS[t.basis] ?? t.basis})` : "Due on receipt";
    case "fixed_date": {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t.fixedDate || "");
      return m ? `Due ${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}` : "Fixed due date";
    }
    case "installments":
      return t.installments
        ? `${t.installments.count} installments every ${t.installments.intervalDays} days, first after ${t.installments.firstDueDays} days${from(t.basis)}`
        : "Installments";
    case "deposit_balance":
      return `${t.depositPercent}% deposit, balance net ${t.netDays}${from(t.basis)}`;
    default:
      return "Terms on file";
  }
};

/**
 * An E.164 number for reading: "+13055550100" → "+1 (305) 555-0100"; other countries keep their country code
 * apart and group the rest ("+44 2079 460 958" style). Anything unexpected is shown as stored.
 */
export const formatPhone = (e164: string | null | undefined, ext?: string | null): string => {
  if (!e164) return "";
  let out = e164;
  const nanp = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  if (nanp) out = `+1 (${nanp[1]}) ${nanp[2]}-${nanp[3]}`;
  else if (/^\+\d{7,15}$/.test(e164)) {
    const digits = e164.slice(1);
    const ccLen = THREE_DIGIT_CC.has(digits.slice(0, 3)) ? 3 : TWO_DIGIT_CC.has(digits.slice(0, 2)) ? 2 : digits.startsWith("7") ? 1 : 2;
    const cc = digits.slice(0, ccLen);
    const rest = digits.slice(ccLen);
    const groups: string[] = [];
    let i = 0;
    while (rest.length - i > 4) {
      groups.push(rest.slice(i, i + 3));
      i += 3;
    }
    groups.push(rest.slice(i));
    out = `+${cc} ${groups.join(" ")}`;
  }
  return ext ? `${out} ext. ${ext}` : out;
};

const TWO_DIGIT_CC = new Set(["20", "27", "30", "31", "32", "33", "34", "36", "39", "40", "41", "43", "44", "45", "46", "47", "48", "49", "51", "52", "53", "54", "55", "56", "57", "58", "60", "61", "62", "63", "64", "65", "66", "81", "82", "84", "86", "90", "91", "92", "93", "94", "95", "98"]);
const THREE_DIGIT_CC = new Set(["212", "213", "216", "218", "233", "234", "254", "255", "256", "351", "352", "353", "354", "355", "356", "357", "358", "359", "370", "371", "372", "380", "381", "385", "386", "420", "421", "502", "503", "504", "505", "506", "507", "509", "591", "592", "593", "595", "598", "852", "853", "855", "880", "886", "960", "961", "962", "963", "964", "965", "966", "967", "968", "970", "971", "972", "973", "974", "975", "976", "977", "992", "993", "994", "995", "996", "998"]);

export const SENSITIVITY: Record<Sensitivity, Status & { help: string }> = {
  normal: { tone: "neutral", label: "Normal", help: "Anyone who can open vendor documents" },
  financial: { tone: "info", label: "Financial", help: "Only people allowed to open financial documents" },
  tax: { tone: "warn", label: "Tax", help: "Only people allowed to open financial and tax documents" },
  banking: { tone: "bad", label: "Banking", help: "Only people allowed to see bank details; every opening is recorded" },
};

/** Document kinds and the sensitivity the server gives each (documents/documentService.js). */
export const DOCUMENT_KINDS: Array<{ value: string; label: string; sensitivity: Sensitivity }> = [
  { value: "contract", label: "Contract", sensitivity: "normal" },
  { value: "price_list", label: "Price list", sensitivity: "normal" },
  { value: "catalog", label: "Catalog", sensitivity: "normal" },
  { value: "certificate", label: "Certificate", sensitivity: "normal" },
  { value: "correspondence", label: "Correspondence", sensitivity: "normal" },
  { value: "photo", label: "Photo", sensitivity: "normal" },
  { value: "packing_slip", label: "Packing slip", sensitivity: "normal" },
  { value: "credit_application", label: "Credit application", sensitivity: "financial" },
  { value: "credit_agreement", label: "Credit agreement", sensitivity: "financial" },
  { value: "statement", label: "Statement", sensitivity: "financial" },
  { value: "vendor_invoice", label: "Vendor invoice", sensitivity: "financial" },
  { value: "payment_proof", label: "Payment proof", sensitivity: "financial" },
  { value: "credit_memo", label: "Credit memo", sensitivity: "financial" },
  { value: "remittance", label: "Remittance", sensitivity: "financial" },
  { value: "w9", label: "W-9", sensitivity: "tax" },
  { value: "tax", label: "Tax document", sensitivity: "tax" },
  { value: "banking_instructions", label: "Banking instructions", sensitivity: "banking" },
  { value: "other", label: "Other", sensitivity: "normal" },
];
export const documentKindLabel = (kind: string): string => DOCUMENT_KINDS.find((k) => k.value === kind)?.label ?? kind;

export const ACCEPTED_FILES = ".pdf,.png,.jpg,.jpeg,.webp,.xls,.xlsx,.csv,.doc,.docx,.txt";
export const MAX_FILE_BYTES = 20 * 1024 * 1024;

export const fileSize = (bytes: number): string => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

export const bankStatus: Record<BankAccount["status"], Status> = {
  pending_approval: { tone: "warn", label: "Waiting for approval" },
  active: { tone: "ok", label: "Active" },
  inactive: { tone: "neutral", label: "Inactive" },
  superseded: { tone: "neutral", label: "Replaced" },
  rejected: { tone: "bad", label: "Rejected" },
};

export const verificationStatus: Record<BankAccount["verificationStatus"], Status> = {
  unverified: { tone: "neutral", label: "Not verified" },
  verified: { tone: "ok", label: "Verified" },
  failed: { tone: "bad", label: "Verification failed" },
};

const ACTIONS: Record<string, string> = {
  "vendor.created": "Vendor created",
  "vendor.updated": "Details changed",
  "vendor.alias_added": "Alias added",
  "vendor.alias_added_by_merge": "Alias added by a merge",
  "vendor.alias_removed": "Alias removed",
  "vendor.deactivated": "Vendor deactivated",
  "vendor.reactivated": "Vendor reactivated",
  "vendor.profile_updated": "Purchasing profile changed",
  "vendor.contact_added": "Contact added",
  "vendor.contact_updated": "Contact changed",
  "vendor.contact_subscribed": "Contact subscribed",
  "vendor.contact_opted_out": "Contact opted out",
  "vendor.address_added": "Address added",
  "vendor.address_updated": "Address changed",
  "vendor.agreement_created": "Agreement recorded",
  "vendor.agreement_superseded": "Agreement replaced by a newer one",
  "vendor.agreement_cancelled": "Agreement cancelled",
  "vendor.agreement_restored": "Agreement in force again",
  "vendor.credit_confirmed": "Available credit confirmed",
  "vendor.note_added": "Note added",
  "vendor.note_deleted": "Note deleted",
  "vendor.tax_id_set": "Tax ID saved",
  "vendor.tax_id_cleared": "Tax ID removed",
  "vendor.tax_id_revealed": "Tax ID viewed",
  "vendor.bank_account_requested": "Bank details requested",
  "vendor.bank_account_approved": "Bank details approved",
  "vendor.bank_account_rejected": "Bank details rejected",
  "vendor.bank_account_verified": "Bank details verified",
  "vendor.bank_account_deactivated": "Bank account deactivated",
  "vendor.bank_account_superseded": "Bank account replaced",
  "vendor.bank_account_revealed": "Bank details viewed",
  "document.uploaded": "Document uploaded",
  "document.deleted": "Document deleted",
  "document.downloaded": "Sensitive document opened",
  "vendor.merged": "Vendor merged",
  "vendor.merge_received": "Another vendor was merged into this one",
  "vendor.merge.invoices_moved": "Invoices moved by a merge",
  "vendor.merge.contacts_moved": "Contacts moved by a merge",
  "vendor.merge.addresses_moved": "Addresses moved by a merge",
  "vendor.merge.notes_moved": "Notes moved by a merge",
  "vendor.merge.documents_moved": "Documents moved by a merge",
  "vendor.merge.aliases_moved": "Aliases moved by a merge",
  "vendor.merge.bank_accounts_moved": "Bank accounts moved by a merge",
  "invoice.vendor_changed_by_merge": "Invoice moved by a merge",
};

/** "vendor.contact_added" → "Contact added"; unknown actions are made readable. */
export const actionLabel = (action: string): string => {
  if (ACTIONS[action]) return ACTIONS[action];
  const last = action.split(".").pop() || action;
  const words = last.replace(/_/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** "legalName" → "Legal name" for change lists in the history. */
export const keyLabel = (key: string): string => {
  const spaced = key.replace(/Cents$/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
};

/** What an invoice still owes and when, for a change that moves its due dates: "$50.00 due Dec 10, 2026; $50.00 …". */
export const openLinesText = (lines: AgreementEditLine[]): string =>
  lines.length
    ? lines.map((l) => `${formatCents(l.amountCents)} ${l.dueDate ? `due ${formatDate(l.dueDate)}` : "with no due date yet"}${l.overLimit ? " (over the credit limit)" : ""}`).join("; ")
    : "nothing open";

/** An agreement in a few words: its terms, its credit limit, or its conditions. */
export const agreementSummary = (a: Agreement): string => {
  if (a.kind === "terms") return termsText(a.terms);
  if (a.kind === "credit_facility" && a.creditLimitCents !== null) {
    return `Limit ${formatCents(a.creditLimitCents)}, measured ${a.exposureBasis === "gross" ? "gross" : "net of unused credits"}${a.creditLimitAction === "require_reason" ? ", reason needed above it" : ""}`;
  }
  return a.conditions || AGREEMENT_KIND_LABELS[a.kind];
};
