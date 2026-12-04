// Requests to /api/purchasing and the error messages employees see. The server decides every request; this
// file only sends them and turns a refusal into plain words (never a code or a field name).
import axios, { type AxiosRequestConfig } from "axios";
import { getApiUrl } from "../config/api";

export const purchasingUrl = (path: string): string => getApiUrl(`/api/purchasing${path}`);

export interface ApiError {
  /** HTTP status, or null when the server could not be reached. */
  status: number | null;
  code: string;
  /** What to show the employee. */
  message: string;
  field?: string;
  /** The whole error answer (existing vendor, possible duplicates, ...). */
  body: Record<string, unknown>;
}

// Field names the server may put in a message, in the words used on screen.
const FIELD_LABELS: Record<string, string> = {
  name: "Name",
  legalName: "Legal name",
  categoryCode: "Category",
  businessType: "Business type",
  website: "Website",
  ourAccountNumber: "Our account number",
  relationshipStartDate: "Customer since",
  registrationInfo: "Registration",
  taxClassification: "Tax classification",
  invoiceEmail: "Invoice email",
  remittanceEmail: "Remittance email",
  preferredPaymentMethod: "Preferred payment method",
  currency: "Currency",
  billingInstructions: "Billing instructions",
  billingContactId: "Billing contact",
  remittanceContactId: "Remittance contact",
  vendorCode: "Vendor code",
  alias: "Alias",
  jobTitle: "Job title",
  department: "Department",
  email: "Email",
  officePhone: "Office phone",
  officePhoneExt: "Extension",
  mobile: "Mobile",
  whatsapp: "WhatsApp",
  preferredChannel: "Preferred channel",
  roles: "Roles",
  consentSource: "Consent source",
  consentAt: "Consent time",
  topic: "Topic",
  addressType: "Address type",
  line1: "Address line 1",
  line2: "Address line 2",
  city: "City",
  region: "State or region",
  postalCode: "Postal code",
  countryCode: "Country",
  contactId: "Contact",
  effectiveFrom: "Starts on",
  creditLimitCents: "Credit limit",
  availableCreditCents: "Available credit",
  confirmedOn: "Confirmed on",
  reviewOn: "Review on",
  expiresOn: "Expires on",
  minOrderValueCents: "Minimum order value",
  minOrderQty: "Minimum order quantity",
  leadTimeDays: "Lead time",
  "termsJson.netDays": "Days",
  "termsJson.fixedDate": "Fixed due date",
  "termsJson.depositPercent": "Deposit percent",
  "termsJson.installments.count": "Number of installments",
  "termsJson.installments.intervalDays": "Days between installments",
  "termsJson.installments.firstDueDays": "Days until the first installment",
  bankName: "Bank name",
  beneficiaryName: "Beneficiary name",
  accountNumber: "Account number",
  routingNumber: "Routing number",
  iban: "IBAN",
  swiftBic: "SWIFT/BIC",
  taxId: "Tax ID",
  reason: "Reason",
  body: "Note",
  method: "Verification method",
  verifiedOn: "Verified on",
};

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Replaces field names in a server message with their labels, in one pass (so a label is never replaced again).
 * Identifiers such as "invoiceEmail" or "termsJson.netDays" are replaced anywhere; plain words such as "name" only
 * when the message starts with them ("name is required."), so ordinary sentences are left alone.
 */
export const plainWords = (message: string, extraLabels: Record<string, string> = {}): string => {
  const labels = { ...FIELD_LABELS, ...extraLabels };
  const keys = Object.keys(labels).sort((a, b) => b.length - a.length);
  const identifiers = keys.filter((k) => /[A-Z.]/.test(k));
  let out = message;
  const lead = keys.find((k) => !/[A-Z.]/.test(k) && new RegExp(`^${escapeRe(k)}(?![A-Za-z0-9_.])`).test(out));
  if (lead) out = labels[lead] + out.slice(lead.length);
  if (identifiers.length) {
    const re = new RegExp(`(^|[^A-Za-z0-9_.])(${identifiers.map(escapeRe).join("|")})(?![A-Za-z0-9_])`, "g");
    out = out.replace(re, (_m, pre: string, key: string) => `${pre}${labels[key]}`);
  }
  return out.charAt(0).toUpperCase() + out.slice(1);
};

const BY_STATUS: Record<number, string> = {
  401: "Your session has ended. Sign in again, then retry.",
  403: "You don't have permission to do this. Ask an administrator if you need it.",
  404: "This was not found. It may have been removed, or this part of Purchasing is not enabled for you.",
  413: "The file is too large.",
  429: "Too many requests at once. Wait a moment and try again.",
};

/** Turns any failed request into an ApiError with a message for the employee. */
export const toApiError = (error: unknown, { write = false }: { write?: boolean } = {}): ApiError => {
  if (axios.isAxiosError(error)) {
    const status = error.response?.status ?? null;
    const data = error.response?.data;
    const body = data && typeof data === "object" && !(data instanceof Blob) ? (data as Record<string, unknown>) : {};
    const code = typeof body.code === "string" ? body.code : status === null ? "network_error" : "request_error";
    const field = typeof body.field === "string" ? body.field : undefined;
    const serverText = typeof body.error === "string" ? body.error : "";
    let message: string;
    if (status === null) {
      message = write
        ? "The server could not be reached. Check your connection and try again; it is safe to retry."
        : "The server could not be reached. Check your connection and try again.";
    } else if (status >= 500 && code !== "encryption_unavailable") {
      message = write
        ? "Something went wrong on the server and nothing was saved. Try again; if it keeps happening, tell an administrator."
        : "Something went wrong on the server. Try again; if it keeps happening, tell an administrator.";
    } else if (code === "forbidden") {
      message = BY_STATUS[403];
    } else if (code === "request_id_reused") {
      message = "This form was already sent with different details. Close it and start again.";
    } else if (serverText) {
      message = plainWords(serverText);
    } else {
      message = BY_STATUS[status] ?? "The request was refused.";
    }
    return { status, code, message, field, body };
  }
  return { status: null, code: "client_error", message: "Something went wrong in this page. Reload it and try again.", body: {} };
};

export const get = async <T>(path: string, config?: AxiosRequestConfig): Promise<T> => (await axios.get<T>(purchasingUrl(path), config)).data;
export const post = async <T>(path: string, body?: unknown, config?: AxiosRequestConfig): Promise<T> =>
  (await axios.post<T>(purchasingUrl(path), body ?? {}, config)).data;
export const put = async <T>(path: string, body?: unknown, config?: AxiosRequestConfig): Promise<T> =>
  (await axios.put<T>(purchasingUrl(path), body ?? {}, config)).data;
export const del = async <T>(path: string, body?: unknown): Promise<T> => (await axios.delete<T>(purchasingUrl(path), { data: body ?? {} })).data;

/** A request id for an idempotent command: one per form, reused when the same form is sent again. */
export const newRequestKey = (prefix = "ui"): string => {
  const random =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "")
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
  return `${prefix}-${random}`.slice(0, 64);
};

export const withKey = (key: string): AxiosRequestConfig => ({ headers: { "Idempotency-Key": key } });

/** Query string from an object, leaving out empty values. */
export const qs = (params: Record<string, string | number | null | undefined>): string => {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  return parts.length ? `?${parts.join("&")}` : "";
};
