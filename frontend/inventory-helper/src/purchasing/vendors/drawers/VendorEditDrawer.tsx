// Edit a vendor's details. Sends only what changed, with the version the employee loaded (expectedUpdatedAt):
// if someone else saved in the meantime the server refuses, and the panel offers to load their version.
import { useMemo, useState } from "react";
import { Alert, AlertTitle, Box, Button, Link } from "@mui/material";
import { SideDrawer } from "../../ui";
import { toApiError, type ApiError } from "../../http";
import { DateInput, FormGrid, SelectField, TextInput } from "../../shared/fields";
import { useOpenReset } from "../../shared/useOpenReset";
import { vendorApi } from "../vendorApi";
import { PAYMENT_METHOD_LABELS } from "../format";
import type { Contact, Lookups, Vendor, VendorSummary } from "../types";

const TEXT_FIELDS = [
  "name",
  "legalName",
  "categoryCode",
  "vendorCode",
  "status",
  "businessType",
  "website",
  "relationshipStartDate",
  "ourAccountNumber",
  "registrationInfo",
  "taxClassification",
  "invoiceEmail",
  "remittanceEmail",
  "billingContactId",
  "remittanceContactId",
  "preferredPaymentMethod",
  "currency",
  "billingInstructions",
  "notes",
] as const;
type Field = (typeof TEXT_FIELDS)[number];
type Form = Record<Field, string>;

const formOf = (v: Vendor): Form => ({
  name: v.name,
  legalName: v.legalName ?? "",
  categoryCode: v.categoryCode ?? "",
  vendorCode: v.hasCustomCode ? v.vendorCode : "",
  status: v.status,
  businessType: v.businessType ?? "",
  website: v.website ?? "",
  relationshipStartDate: v.relationshipStartDate ?? "",
  ourAccountNumber: v.ourAccountNumber ?? "",
  registrationInfo: v.registrationInfo ?? "",
  taxClassification: v.taxClassification ?? "",
  invoiceEmail: v.invoiceEmail ?? "",
  remittanceEmail: v.remittanceEmail ?? "",
  billingContactId: v.billingContactId ? String(v.billingContactId) : "",
  remittanceContactId: v.remittanceContactId ? String(v.remittanceContactId) : "",
  preferredPaymentMethod: v.preferredPaymentMethod ?? "",
  currency: v.currency ?? "USD",
  billingInstructions: v.billingInstructions ?? "",
  notes: v.notes ?? "",
});

export interface VendorEditDrawerProps {
  open: boolean;
  vendor: Vendor;
  contacts: Contact[];
  lookups: Lookups;
  onClose: () => void;
  onSaved: (vendor: Vendor) => void;
  onReload: () => void;
  onOpenVendor: (id: number) => void;
}

export function VendorEditDrawer({ open, vendor, contacts, lookups, onClose, onSaved, onReload, onOpenVendor }: VendorEditDrawerProps) {
  const initial = useMemo(() => formOf(vendor), [vendor]);
  const [form, setForm] = useState<Form>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);

  useOpenReset(open, () => {
    setForm(initial);
    setError(null);
    setBusy(false);
  });

  const changed = TEXT_FIELDS.filter((k) => form[k] !== initial[k]);
  const set = (k: Field) => (value: string) => {
    setForm((f) => ({ ...f, [k]: value }));
    setError(null);
  };

  const save = async (confirmNotDuplicate = false) => {
    setBusy(true);
    setError(null);
    const body: Record<string, unknown> = { expectedUpdatedAt: vendor.updatedAt };
    changed.forEach((k) => {
      const value = form[k].trim();
      if (k === "billingContactId" || k === "remittanceContactId") body[k] = value ? Number(value) : null;
      else body[k] = value === "" ? null : value;
    });
    if (confirmNotDuplicate) body.confirmNotDuplicate = true;
    try {
      const res = await vendorApi.update(vendor.id, body);
      onSaved(res.vendor);
      onClose();
    } catch (e) {
      setError(toApiError(e, { write: true }));
    } finally {
      setBusy(false);
    }
  };

  const fieldError = (f: string) => (error?.field === f ? error.message : undefined);
  const activeContacts = contacts.filter((c) => c.status === "active" || String(c.id) === form.billingContactId || String(c.id) === form.remittanceContactId);
  const contactOptions = activeContacts.map((c) => ({ value: String(c.id), label: c.name }));
  const existing = error?.code === "duplicate_vendor" ? (error.body.existing as VendorSummary | undefined) : undefined;
  const possible = error?.code === "possible_duplicate" ? ((error.body.possibleDuplicates as VendorSummary[] | undefined) ?? []) : [];

  return (
    <SideDrawer
      open={open}
      title="Edit vendor details"
      subtitle={`${vendor.vendorCode} ${vendor.name}`}
      dirty={changed.length > 0 && !busy}
      onClose={onClose}
      width={600}
      actions={
        <Button variant="contained" disabled={busy || changed.length === 0 || form.name.trim() === ""} onClick={() => save(false)}>
          {busy ? "Saving…" : "Save changes"}
        </Button>
      }
    >
      {error?.code === "stale_vendor" ? (
        <Alert
          severity="warning"
          sx={{ mb: 2 }}
          role="alert"
          action={
            <Button
              color="inherit"
              size="small"
              onClick={() => {
                onReload();
                onClose();
              }}
            >
              Load latest
            </Button>
          }
        >
          <AlertTitle>Someone else changed this vendor</AlertTitle>
          Your changes were not saved. Load the latest version, then make your changes again.
        </Alert>
      ) : possible.length > 0 ? (
        <Alert
          severity="warning"
          sx={{ mb: 2 }}
          role="alert"
          action={
            <Button color="inherit" size="small" disabled={busy} onClick={() => save(true)}>
              Save anyway
            </Button>
          }
        >
          <AlertTitle>Similar vendors exist</AlertTitle>
          {possible.map((p) => (
            <Box key={p.id}>
              <Link component="button" type="button" onClick={() => onOpenVendor(p.id)}>
                {p.vendorCode} {p.name}
              </Link>
            </Box>
          ))}
        </Alert>
      ) : (
        error && (
          <Alert severity="error" sx={{ mb: 2 }} role="alert">
            {error.message}
            {existing && (
              <Box sx={{ mt: 0.5 }}>
                <Link component="button" type="button" onClick={() => onOpenVendor(existing.id)}>
                  Open {existing.vendorCode} {existing.name}
                </Link>
              </Box>
            )}
          </Alert>
        )
      )}
      <FormGrid>
        <TextInput label="Name" required value={form.name} onChange={set("name")} error={Boolean(fieldError("name"))} helperText={fieldError("name") ?? "Renaming keeps the old name as an alias."} />
        <TextInput label="Legal name" value={form.legalName} onChange={set("legalName")} error={Boolean(fieldError("legalName"))} helperText={fieldError("legalName")} />
        <TextInput
          label="Vendor code"
          value={form.vendorCode}
          onChange={set("vendorCode")}
          error={Boolean(fieldError("vendorCode"))}
          helperText={fieldError("vendorCode") ?? (vendor.hasCustomCode ? "Clear it to use the automatic code." : `Empty: the automatic code ${vendor.vendorCode}.`)}
          inputProps={{ maxLength: 32, style: { textTransform: "uppercase" } }}
        />
        {vendor.status === "inactive" ? (
          <TextInput label="Status" value="Inactive (reactivate it on the General tab)" onChange={() => undefined} disabled />
        ) : (
          <SelectField
            label="Status"
            value={form.status}
            onChange={set("status")}
            options={[
              { value: "active", label: "Active" },
              { value: "prospective", label: "Prospective (not buying yet)" },
            ]}
          />
        )}
        <SelectField
          label="Category"
          value={form.categoryCode}
          onChange={set("categoryCode")}
          emptyLabel="Not set"
          options={lookups.categories.filter((c) => c.isActive || c.code === form.categoryCode).map((c) => ({ value: c.code, label: c.label }))}
        />
        <TextInput label="Business type" value={form.businessType} onChange={set("businessType")} />
        <TextInput label="Invoice email" type="email" value={form.invoiceEmail} onChange={set("invoiceEmail")} error={Boolean(fieldError("invoiceEmail"))} helperText={fieldError("invoiceEmail")} />
        <TextInput
          label="Remittance email"
          type="email"
          value={form.remittanceEmail}
          onChange={set("remittanceEmail")}
          error={Boolean(fieldError("remittanceEmail"))}
          helperText={fieldError("remittanceEmail")}
        />
        <TextInput label="Website" value={form.website} onChange={set("website")} error={Boolean(fieldError("website"))} helperText={fieldError("website")} />
        <DateInput
          label="Customer since"
          value={form.relationshipStartDate}
          onChange={set("relationshipStartDate")}
          error={Boolean(fieldError("relationshipStartDate"))}
          helperText={fieldError("relationshipStartDate")}
        />
        <TextInput label="Our account number with them" value={form.ourAccountNumber} onChange={set("ourAccountNumber")} />
        <TextInput label="Registration" value={form.registrationInfo} onChange={set("registrationInfo")} />
        <TextInput label="Tax classification" value={form.taxClassification} onChange={set("taxClassification")} />
        <SelectField
          label="Preferred payment method"
          value={form.preferredPaymentMethod}
          onChange={set("preferredPaymentMethod")}
          emptyLabel="Not set"
          options={Object.entries(PAYMENT_METHOD_LABELS).map(([value, label]) => ({ value, label }))}
        />
        <SelectField label="Billing contact" value={form.billingContactId} onChange={set("billingContactId")} emptyLabel="Not set" options={contactOptions} error={Boolean(fieldError("billingContactId"))} helperText={fieldError("billingContactId")} />
        <SelectField
          label="Remittance contact"
          value={form.remittanceContactId}
          onChange={set("remittanceContactId")}
          emptyLabel="Not set"
          options={contactOptions}
          error={Boolean(fieldError("remittanceContactId"))}
          helperText={fieldError("remittanceContactId")}
        />
        <TextInput label="Currency" value={form.currency} onChange={set("currency")} error={Boolean(fieldError("currency"))} helperText={fieldError("currency") ?? "3 letters, such as USD."} inputProps={{ maxLength: 3, style: { textTransform: "uppercase" } }} />
        <Box className="span">
          <TextInput label="Billing instructions" value={form.billingInstructions} onChange={set("billingInstructions")} multiline minRows={2} />
        </Box>
        <Box className="span">
          <TextInput label="Notes" value={form.notes} onChange={set("notes")} multiline minRows={2} />
        </Box>
      </FormGrid>
    </SideDrawer>
  );
}
