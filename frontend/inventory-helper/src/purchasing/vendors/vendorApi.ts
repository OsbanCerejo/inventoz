// Calls to /api/purchasing/vendors and /api/purchasing/documents. Each returns exactly what the server answered.
import axios from "axios";
import { del, get, post, purchasingUrl, put, qs, withKey } from "../http";
import type {
  ActivityPage,
  Address,
  Agreement,
  AgreementDeleteResult,
  AgreementEditResult,
  Alias,
  BankAccount,
  BankAuditRow,
  Contact,
  CreditConfirmation,
  DocumentList,
  DuplicateCheck,
  Effective,
  Lookups,
  Note,
  Profile,
  PurchasingDocument,
  RevealedBankAccount,
  Vendor,
  VendorList,
} from "./types";

const V = "/vendors";
const one = (id: number) => `${V}/${id}`;

export interface ListQuery {
  q?: string;
  status?: string;
  category?: string;
  page?: number;
  pageSize?: number;
  sort?: string;
  dir?: string;
}

export const vendorApi = {
  list: (query: ListQuery) => get<VendorList>(`${V}${qs({ ...query })}`),
  exportCsv: async (query: ListQuery): Promise<Blob> =>
    (await axios.get<Blob>(purchasingUrl(`${V}/export.csv${qs({ ...query })}`), { responseType: "blob" })).data,
  lookups: () => get<Lookups>(`${V}/lookups`),
  checkName: (name: string, excludeVendorId?: number) => get<DuplicateCheck>(`${V}/check-name${qs({ name, excludeVendorId })}`),
  create: (body: Record<string, unknown>, key: string) => post<{ vendor: Vendor; replayed: boolean }>(V, body, withKey(key)),
  get: (id: number) => get<Vendor>(one(id)),
  update: (id: number, body: Record<string, unknown>) => put<{ vendor: Vendor; changed: boolean }>(one(id), body),
  addAlias: (id: number, alias: string) => post<{ alias: Alias; vendor: Vendor }>(`${one(id)}/aliases`, { alias }),
  removeAlias: (id: number, aliasId: number, reason: string) => del<{ vendor: Vendor }>(`${one(id)}/aliases/${aliasId}`, { reason }),
  deactivate: (id: number, reason: string) => post<{ vendor: Vendor }>(`${one(id)}/deactivate`, { reason }),
  reactivate: (id: number, reason: string) => post<{ vendor: Vendor }>(`${one(id)}/reactivate`, { reason }),

  contacts: (id: number) => get<Contact[]>(`${one(id)}/contacts`),
  addContact: (id: number, body: Record<string, unknown>) => post<{ contact: Contact }>(`${one(id)}/contacts`, body),
  updateContact: (id: number, contactId: number, body: Record<string, unknown>) => put<{ contact: Contact; changed: boolean }>(`${one(id)}/contacts/${contactId}`, body),
  setSubscription: (id: number, contactId: number, body: Record<string, unknown>) =>
    put<{ contact: Contact }>(`${one(id)}/contacts/${contactId}/subscriptions`, body),

  addresses: (id: number) => get<Address[]>(`${one(id)}/addresses`),
  addAddress: (id: number, body: Record<string, unknown>) => post<{ address: Address }>(`${one(id)}/addresses`, body),
  updateAddress: (id: number, addressId: number, body: Record<string, unknown>) => put<{ address: Address; changed: boolean }>(`${one(id)}/addresses/${addressId}`, body),

  profile: (id: number) => get<Profile>(`${one(id)}/profile`),
  putProfile: (id: number, body: Record<string, unknown>) => put<{ profile: Profile }>(`${one(id)}/profile`, body),

  agreements: (id: number) => get<Agreement[]>(`${one(id)}/agreements`),
  addAgreement: (id: number, body: Record<string, unknown>) => post<{ agreement: Agreement }>(`${one(id)}/agreements`, body),
  previewAgreementEdit: (id: number, agreementId: number, body: Record<string, unknown>) =>
    post<AgreementEditResult>(`${one(id)}/agreements/${agreementId}/edit-preview`, body),
  saveAgreementEdit: (id: number, agreementId: number, body: Record<string, unknown>) => put<AgreementEditResult>(`${one(id)}/agreements/${agreementId}`, body),
  previewAgreementDelete: (id: number, agreementId: number) => post<AgreementDeleteResult>(`${one(id)}/agreements/${agreementId}/delete-preview`, {}),
  deleteAgreement: (id: number, agreementId: number, reason: string) => del<AgreementDeleteResult>(`${one(id)}/agreements/${agreementId}`, { reason }),
  effective: (id: number, onDate?: string) => get<Effective>(`${one(id)}/effective${qs({ onDate })}`),
  confirmations: (id: number) => get<{ items: CreditConfirmation[]; latest: CreditConfirmation | null }>(`${one(id)}/credit-confirmations`),
  addConfirmation: (id: number, body: Record<string, unknown>) => post<{ confirmation: CreditConfirmation }>(`${one(id)}/credit-confirmations`, body),

  notes: (id: number) => get<Note[]>(`${one(id)}/notes`),
  addNote: (id: number, body: { body: string; pinned: boolean }) => post<{ note: Note }>(`${one(id)}/notes`, body),
  deleteNote: (id: number, noteId: number, reason: string) => del<{ note: Note }>(`${one(id)}/notes/${noteId}`, { reason }),
  activity: (id: number, page: number, pageSize = 25) => get<ActivityPage>(`${one(id)}/activity${qs({ page, pageSize })}`),

  setTaxId: (id: number, body: Record<string, unknown>) =>
    put<{ vendorId: number; taxIdLast4: string | null; taxIdMasked: string | null; hasTaxId: boolean }>(`${one(id)}/tax-id`, body),
  revealTaxId: (id: number, reason: string) =>
    post<{ vendorId: number; taxId: string }>(`${one(id)}/tax-id/reveal`, { reason }),

  bankAccounts: (id: number) => get<BankAccount[]>(`${one(id)}/bank-accounts`),
  bankAudit: (id: number) => get<BankAuditRow[]>(`${one(id)}/bank-accounts/audit${qs({ pageSize: 50 })}`),
  requestBankChange: (id: number, body: Record<string, unknown>) => post<{ bankAccount: BankAccount }>(`${one(id)}/bank-accounts`, body),
  approveBank: (id: number, accountId: number, reason: string) =>
    post<{ bankAccount: BankAccount; supersededIds: number[] }>(`${one(id)}/bank-accounts/${accountId}/approve`, reason ? { reason } : {}),
  rejectBank: (id: number, accountId: number, reason: string) => post<{ bankAccount: BankAccount }>(`${one(id)}/bank-accounts/${accountId}/reject`, { reason }),
  verifyBank: (id: number, accountId: number, body: Record<string, unknown>) => post<{ bankAccount: BankAccount }>(`${one(id)}/bank-accounts/${accountId}/verify`, body),
  deactivateBank: (id: number, accountId: number, reason: string) => post<{ bankAccount: BankAccount }>(`${one(id)}/bank-accounts/${accountId}/deactivate`, { reason }),
  revealBank: (id: number, accountId: number, reason: string) => post<{ bankAccount: RevealedBankAccount }>(`${one(id)}/bank-accounts/${accountId}/reveal`, { reason }),
};

const D = "/documents";

export const documentApi = {
  byVendor: (vendorId: number) => get<DocumentList>(`${D}${qs({ vendorId })}`),
  upload: async (form: { file: File; ownerType: string; ownerId: number; kind: string }, onProgress?: (fraction: number) => void) => {
    const data = new FormData();
    data.append("ownerType", form.ownerType);
    data.append("ownerId", String(form.ownerId));
    data.append("kind", form.kind);
    data.append("file", form.file, form.file.name);
    const res = await axios.post<{ document: PurchasingDocument }>(purchasingUrl(D), data, {
      onUploadProgress: (e) => {
        if (onProgress && e.total) onProgress(e.loaded / e.total);
      },
    });
    return res.data;
  },
  /** The file's bytes, fetched with the employee's sign-in (a plain link would not carry it). */
  download: async (id: number): Promise<Blob> => {
    try {
      return (await axios.get<Blob>(purchasingUrl(`${D}/${id}/download`), { responseType: "blob" })).data;
    } catch (error) {
      // A refusal arrives as a Blob too; read it so the employee sees the reason.
      if (axios.isAxiosError(error) && error.response && error.response.data instanceof Blob) {
        try {
          error.response.data = JSON.parse(await error.response.data.text());
        } catch {
          error.response.data = {};
        }
      }
      throw error;
    }
  },
  remove: (id: number, reason: string) => del<{ document: PurchasingDocument }>(`${D}/${id}`, { reason }),
};
