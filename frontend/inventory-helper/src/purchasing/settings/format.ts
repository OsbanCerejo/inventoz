// Words for the Settings page: area names, states, audiences and who records each kind of change.
import type { Tone } from "../ui";
import type { Audience, Mode, Owner } from "./settingsApi";

export interface SettingRow {
  key: string;
  label: string;
  about: string;
  capability?: boolean;
  /** Only ever for admins: the server refuses any other audience (Corrections, decision SC-2). */
  adminsOnly?: boolean;
}

/** One row per area and capability the server knows (backend/modules/purchasing/constants.js). */
export const SETTING_ROWS: SettingRow[] = [
  { key: "overview", label: "Overview", about: "What we owe, what is due and what needs attention." },
  { key: "invoices", label: "Invoices", about: "Invoice schedules, due dates and holds." },
  { key: "receiving", label: "Receiving", about: "Count and receive invoices, items found later, and the list of differences. Needs the permission Receiving: receive invoices in Purchasing." },
  { key: "payments", label: "Payments", about: "Payments, credits and refunds." },
  { key: "vendors", label: "Vendors", about: "Vendor profiles, contacts, terms and documents." },
  { key: "reports", label: "Reports", about: "Aging, integrity checks, statements and exports." },
  { key: "settings", label: "Settings area", about: "Reserved for later settings pages. This page is always open to admins." },
  {
    key: "corrections",
    label: "Corrections",
    about: "Fix a line entered under the wrong SKU after its invoice's lines are locked: the records, stock and costs move to the right product. Always admins only.",
    adminsOnly: true,
  },
  { key: "vendor_banking", label: "Bank details", about: "Bank accounts on vendor profiles, inside Vendors.", capability: true },
];

export const MODE_LABELS: Record<Mode, string> = { off: "Off", read: "Read only", write: "Read and write" };
export const MODE_TONE: Record<Mode, Tone> = { off: "neutral", read: "info", write: "ok" };
export const MODE_HELP: Record<Mode, string> = {
  off: "Hidden from everyone. Nothing is deleted; turning it back on shows everything again.",
  read: "People can look but not change anything.",
  write: "People can look and make changes their permissions allow.",
};

export const AUDIENCE_LABELS: Record<Audience, string> = {
  admins: "Admins only",
  named: "Named people",
  permitted: "Everyone with the permission",
};
export const AUDIENCE_HELP: Record<Audience, string> = {
  admins: "Only users with the admin role.",
  named: "Only the people you pick below (their permissions still apply).",
  permitted: "Anyone whose permissions allow it.",
};

/** Plain names for the kinds of change in the write-authority table (constants.js WRITE_TYPES). */
export const WRITE_TYPE_LABELS: Record<string, string> = {
  "invoice.header_lines": "Invoices (entering and editing)",
  "invoice.shipment_tracking": "Shipment status and tracking",
  "invoice.due_dates": "Payment due dates",
  "invoice.payment_status_fields": "Invoice payment status fields",
  "invoice.archive": "Archiving invoices",
  "receiving.stock_inbound": "Receiving stock",
  "cost.acquisition": "Purchase costs",
  "vendor.master": "Vendor names",
  "vendor.profile_terms": "Vendor profiles, terms and credit",
  "payments.record": "Payments",
  "credits.refunds_holds": "Credits, refunds and holds",
  "documents.proofs_attachments": "Payment proofs and attachments",
  "reminders.payment": "Payment reminder emails",
};

export const OWNER_TEXT: Record<Owner, { text: string; tone: Tone }> = {
  legacy_route: { text: "Recorded in the Invoice Tracker", tone: "warn" },
  service: { text: "Recorded in Purchasing", tone: "ok" },
  none: { text: "Not recorded anywhere yet", tone: "neutral" },
};
