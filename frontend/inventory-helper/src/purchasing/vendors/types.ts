// Shapes of the vendor and document API (backend/modules/purchasing/vendors, documents). Money is integer cents.

export type VendorStatus = "prospective" | "active" | "inactive" | "merged";

export interface VendorSummary {
  id: number;
  vendorCode: string;
  name: string;
  status: VendorStatus;
  mergedIntoVendorId: number | null;
  matchedOn?: "name" | "alias" | "similar_name" | "similar_alias";
  matchedText?: string;
  alias?: string;
}

export interface Alias {
  id: number;
  alias: string;
  normalizedAlias: string;
  createdBy: number | null;
  createdAt: string | null;
}

interface VendorBase {
  id: number;
  vendorCode: string;
  hasCustomCode: boolean;
  name: string;
  normalizedName: string;
  legalName: string | null;
  status: VendorStatus;
  mergedIntoVendorId: number | null;
  categoryCode: string | null;
  businessType: string | null;
  website: string | null;
  ourAccountNumber: string | null;
  relationshipStartDate: string | null;
  notes: string | null;
  registrationInfo: string | null;
  taxClassification: string | null;
  hasTaxId: boolean;
  taxIdLast4: string | null;
  taxIdMasked: string | null;
  invoiceEmail: string | null;
  remittanceEmail: string | null;
  billingContactId: number | null;
  remittanceContactId: number | null;
  preferredPaymentMethod: string | null;
  currency: string | null;
  billingInstructions: string | null;
  deactivatedAt: string | null;
  deactivatedBy: number | null;
  deactivationReason: string | null;
  createdBy: number | null;
  lastUpdatedBy: number | null;
  createdAt: string | null;
  updatedAt: string;
}

export interface VendorListItem extends VendorBase {
  aliases: string[];
  invoiceCount: number;
}

export interface Vendor extends VendorBase {
  aliases: Alias[];
  counts: { invoices: number; activeContacts: number; activeAddresses: number; notes: number; documents: number };
  mergedFrom: Array<{ id: number; vendorCode: string; name: string }>;
}

export interface VendorList {
  items: VendorListItem[];
  total: number;
  page: number;
  pageSize: number;
  sort: string;
  dir: "asc" | "desc";
}

export interface Lookup {
  code: string;
  label: string;
  isActive: boolean;
}

export interface Lookups {
  categories: Lookup[];
  contactRoles: Lookup[];
  addressTypes: string[];
  paymentMethods: string[];
  agreementKinds: string[];
  termTypes: string[];
  termBases: string[];
}

export interface DuplicateCheck {
  normalizedName: string;
  exact: VendorSummary | null;
  possibleDuplicates: VendorSummary[];
}

export interface Subscription {
  id: number;
  contactId: number;
  topic: string;
  channel: "email" | "whatsapp" | "sms";
  status: "subscribed" | "opted_out";
  consentSource: string | null;
  consentAt: string | null;
  optedOutAt: string | null;
  createdBy: number | null;
  updatedAt: string | null;
}

export interface Contact {
  id: number;
  vendorId: number;
  name: string;
  jobTitle: string | null;
  department: string | null;
  email: string | null;
  officePhone: string | null;
  officePhoneExt: string | null;
  mobile: string | null;
  whatsapp: string | null;
  preferredChannel: "email" | "phone" | "whatsapp" | "sms" | null;
  isPrimary: boolean;
  status: "active" | "inactive";
  notes: string | null;
  roles: string[];
  subscriptions: Subscription[];
  updatedAt: string | null;
}

export interface Address {
  id: number;
  vendorId: number;
  addressType: string;
  label: string | null;
  line1: string;
  line2: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  countryCode: string;
  contactId: number | null;
  isDefault: boolean;
  status: "active" | "inactive";
  updatedAt: string | null;
}

export interface Profile {
  vendorId: number;
  minOrderValueCents: number | null;
  minOrderQty: number | null;
  leadTimeDays: number | null;
  casePackNotes: string | null;
  shippingTerms: string | null;
  freightArrangement: string | null;
  returnPolicy: string | null;
  brandsSupplied: string | null;
  categoriesSupplied: string | null;
  priceListNotes: string | null;
  purchasingNotes: string | null;
  updatedAt: string | null;
}

export interface Terms {
  schemaVersion: 1;
  type: "net" | "prepaid" | "due_on_receipt" | "fixed_date" | "installments" | "deposit_balance";
  netDays?: number;
  basis?: "invoice_date" | "order_date" | "ship_date" | "received_date";
  fixedDate?: string;
  installments?: { count: number; intervalDays: number; firstDueDays: number };
  depositPercent?: number;
}

export interface Agreement {
  id: number;
  vendorId: number;
  kind: "terms" | "credit_facility" | "rebate" | "pricing" | "other";
  effectiveFrom: string;
  effectiveTo: string | null;
  terms: Terms | null;
  creditLimitCents: number | null;
  exposureBasis: "net" | "gross" | null;
  creditLimitAction: "warn" | "require_reason" | null;
  reviewOn: string | null;
  expiresOn: string | null;
  conditions: string | null;
  documentId: number | null;
  supersedesId: number | null;
  status: "active" | "superseded" | "cancelled";
  createdBy: number | null;
  createdAt: string | null;
  effectiveToday?: boolean;
  /** In force today or not started yet: it can be edited in place (Dec 14). */
  editable?: boolean;
}

/** One open line of an invoice, before or after an agreement is edited or deleted. */
export interface AgreementEditLine {
  dueDate: string | null;
  amountCents: number;
  /** The credit-limit rule made it due on the order date. */
  overLimit: boolean;
}

/** What editing or deleting an agreement does to the vendor's invoices (the preview) or did (once saved). */
export interface AgreementEffects {
  preview: boolean;
  agreement: Agreement;
  invoices: { invoiceId: number; invoiceNumber: string; orderDate: string | null; before: AgreementEditLine[]; after: AgreementEditLine[] }[];
  leftAlone: { invoiceId: number; invoiceNumber: string; why: string; whyText: string }[];
  termsOnly: { invoiceId: number; invoiceNumber: string }[];
  creditLimit: { ruleOn: boolean; limitCents: number | null } | null;
}

export interface AgreementEditResult extends AgreementEffects {
  before: Agreement;
  changes: { field: string; from: unknown; to: unknown }[];
  previousMoved: { agreementId: number; effectiveToFrom: string | null; effectiveTo: string } | null;
}

/** Deleting an agreement (Dec 15): replacedBy is the one before it, which takes over its dates, or null. */
export interface AgreementDeleteResult extends AgreementEffects {
  replacedBy: Agreement | null;
}

export interface CreditConfirmation {
  id: number;
  vendorId: number;
  availableCreditCents: number;
  confirmedOn: string;
  source: string | null;
  notes: string | null;
  documentId: number | null;
  createdBy: number | null;
  createdAt: string | null;
  ageDays: number | null;
}

export interface Effective {
  onDate: string;
  terms: { agreementId: number; effectiveFrom: string; effectiveTo: string | null; status: string; terms: Terms } | null;
  creditFacility: {
    agreementId: number;
    creditLimitCents: number;
    exposureBasis: "net" | "gross";
    creditLimitAction: "warn" | "require_reason";
    effectiveFrom: string;
    effectiveTo: string | null;
    reviewOn: string | null;
    expiresOn: string | null;
    conditions: string | null;
    reviewDue: boolean;
  } | null;
  lastCreditConfirmation: CreditConfirmation | null;
}

export type BankStatus = "pending_approval" | "active" | "inactive" | "superseded" | "rejected";

export interface BankAccount {
  id: number;
  vendorId: number;
  label: string | null;
  bankName: string;
  beneficiaryName: string;
  bankAddress: string | null;
  accountNumberLast4: string | null;
  accountNumberMasked: string | null;
  routingNumberLast4: string | null;
  routingNumberMasked: string | null;
  ibanLast4: string | null;
  ibanMasked: string | null;
  swiftBic: string | null;
  accountType: string | null;
  currency: string;
  paymentMethods: string[] | null;
  hasIntermediary: boolean;
  hasInstructions: boolean;
  isDefault: boolean;
  status: BankStatus;
  verificationStatus: "unverified" | "verified" | "failed";
  verifiedOn: string | null;
  verifiedBy: number | null;
  verificationMethod: string | null;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  supersedesId: number | null;
  requestedBy: number | null;
  requestedByName?: string | null;
  requestedAt: string | null;
  approvedBy: number | null;
  approvedByName?: string | null;
  approvedAt: string | null;
  rejectedBy: number | null;
  rejectedAt: string | null;
  rejectionReason: string | null;
}

/** Only from the audited reveal. Never kept after the panel closes. */
export interface RevealedBankAccount extends BankAccount {
  accountNumber: string | null;
  routingNumber: string | null;
  iban: string | null;
  intermediary: string | null;
  instructions: string | null;
}

export interface BankAuditRow {
  id: number;
  vendorId: number;
  bankAccountId: number | null;
  action: string;
  userId: number | null;
  reason: string | null;
  occurredAt: string | null;
}

export interface Note {
  id: number;
  vendorId: number;
  body: string;
  pinned: boolean;
  createdBy: number | null;
  createdByName: string | null;
  createdAt: string | null;
}

export interface ActivityItem {
  id: number;
  occurredAt: string | null;
  userId: number | null;
  userName: string | null;
  action: string;
  entityType: string;
  entityId: string;
  invoiceId: number | null;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  reason: string | null;
}

export interface ActivityPage {
  items: ActivityItem[];
  total: number;
  page: number;
  pageSize: number;
}

export type Sensitivity = "normal" | "financial" | "tax" | "banking";

export interface PurchasingDocument {
  id: number;
  ownerType: "vendor" | "agreement" | "credit_confirmation" | "bank_account" | "invoice" | "payment";
  ownerId: number;
  vendorId: number | null;
  kind: string;
  sensitivity: Sensitivity;
  originalName: string;
  mimeType: string | null;
  sizeBytes: number;
  sha256: string;
  uploadedBy: number | null;
  uploadedAt: string | null;
}

export interface DocumentList {
  items: PurchasingDocument[];
  hiddenCount: number;
}
