// New vendor: only the name is required. While the name is typed, the server's duplicate check shows vendors with
// the same name or alias (blocked) and similar names (allowed after "Create anyway"). The request carries an
// Idempotency-Key made when the panel opens, so sending the same form twice creates one vendor.
import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, AlertTitle, Box, Button, Link, Typography } from "@mui/material";
import { SideDrawer, StatusChip, tokens } from "../ui";
import { newRequestKey, toApiError, type ApiError } from "../http";
import { FormGrid, SelectField, TextInput } from "../shared/fields";
import { textOrNull } from "../shared/parse";
import { vendorApi } from "./vendorApi";
import { PAYMENT_METHOD_LABELS, vendorStatus } from "./format";
import type { DuplicateCheck, Lookups, Vendor, VendorSummary } from "./types";

const EMPTY = {
  name: "",
  status: "active",
  legalName: "",
  categoryCode: "",
  vendorCode: "",
  invoiceEmail: "",
  remittanceEmail: "",
  website: "",
  preferredPaymentMethod: "",
  notes: "",
};
type Form = typeof EMPTY;

export interface VendorCreateDrawerProps {
  open: boolean;
  lookups: Lookups;
  onClose: () => void;
  onCreated: (vendor: Vendor) => void;
  onOpenVendor: (id: number) => void;
}

function VendorLinks({ vendors, onOpen }: { vendors: VendorSummary[]; onOpen: (id: number) => void }) {
  return (
    <Box component="ul" sx={{ m: 0, mt: 0.5, pl: 2.5 }}>
      {vendors.map((v) => (
        <li key={v.id}>
          <Link component="button" type="button" onClick={() => onOpen(v.id)} sx={{ verticalAlign: "baseline" }}>
            {v.vendorCode} {v.name}
          </Link>{" "}
          <StatusChip {...vendorStatus[v.status]} />
          {v.matchedOn === "alias" && v.alias && <Typography component="span" variant="body2"> (alias “{v.alias}”)</Typography>}
          {v.matchedOn === "similar_alias" && v.matchedText && <Typography component="span" variant="body2"> (alias “{v.matchedText}”)</Typography>}
        </li>
      ))}
    </Box>
  );
}

export function VendorCreateDrawer({ open, lookups, onClose, onCreated, onOpenVendor }: VendorCreateDrawerProps) {
  const [form, setForm] = useState<Form>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [check, setCheck] = useState<DuplicateCheck | null>(null);
  const key = useRef(newRequestKey("vendor-create"));

  useEffect(() => {
    if (open) {
      setForm(EMPTY);
      setError(null);
      setCheck(null);
      setBusy(false);
      key.current = newRequestKey("vendor-create");
    }
  }, [open]);

  // The server's duplicate check, a moment after the name stops changing.
  useEffect(() => {
    const name = form.name.trim();
    if (!open || name.length < 2) {
      setCheck(null);
      return undefined;
    }
    let alive = true;
    const t = window.setTimeout(() => {
      vendorApi.checkName(name).then(
        (r) => {
          if (alive) setCheck(r);
        },
        () => {
          if (alive) setCheck(null);
        }
      );
    }, 350);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [form.name, open]);

  // Any change makes the last refusal out of date.
  const set = (k: keyof Form) => (value: string) => {
    setForm((f) => ({ ...f, [k]: value }));
    setError(null);
  };
  const dirty = useMemo(() => Object.keys(EMPTY).some((k) => form[k as keyof Form] !== EMPTY[k as keyof Form]), [form]);

  const submit = async (confirmNotDuplicate = false) => {
    setBusy(true);
    setError(null);
    const body: Record<string, unknown> = { name: form.name.trim(), status: form.status };
    (["legalName", "categoryCode", "vendorCode", "invoiceEmail", "remittanceEmail", "website", "preferredPaymentMethod", "notes"] as const).forEach((k) => {
      const v = textOrNull(form[k]);
      if (v !== null) body[k] = v;
    });
    if (confirmNotDuplicate) body.confirmNotDuplicate = true;
    try {
      const res = await vendorApi.create(body, key.current);
      onCreated(res.vendor);
    } catch (e) {
      setError(toApiError(e, { write: true }));
    } finally {
      setBusy(false);
    }
  };

  const fieldError = (field: string) => (error?.field === field ? error.message : undefined);
  const existing = error?.code === "duplicate_vendor" ? (error.body.existing as VendorSummary | undefined) : undefined;
  const possible = error?.code === "possible_duplicate" ? ((error.body.possibleDuplicates as VendorSummary[] | undefined) ?? []) : [];

  return (
    <SideDrawer
      open={open}
      title="New vendor"
      subtitle="Only the name is required. Everything else can be added later."
      dirty={dirty && !busy}
      onClose={onClose}
      actions={
        <Button variant="contained" disabled={busy || form.name.trim() === ""} onClick={() => submit(false)}>
          {busy ? "Creating…" : "Create vendor"}
        </Button>
      }
    >
      {existing ? (
        <Alert severity="error" sx={{ mb: 2 }} role="alert">
          <AlertTitle>This vendor already exists</AlertTitle>
          {error?.message}
          <VendorLinks vendors={[existing]} onOpen={onOpenVendor} />
        </Alert>
      ) : possible.length > 0 ? (
        <Alert
          severity="warning"
          sx={{ mb: 2 }}
          role="alert"
          action={
            <Button color="inherit" size="small" disabled={busy} onClick={() => submit(true)}>
              Create anyway
            </Button>
          }
        >
          <AlertTitle>Similar vendors exist</AlertTitle>
          Check that this is not one of them. If it is a different vendor, choose Create anyway.
          <VendorLinks vendors={possible} onOpen={onOpenVendor} />
        </Alert>
      ) : (
        error && !error.field && (
          <Alert severity="error" sx={{ mb: 2 }} role="alert">
            {error.message}
          </Alert>
        )
      )}

      <FormGrid>
        <Box className="span">
          <TextInput
            label="Name"
            required
            autoFocus
            value={form.name}
            onChange={set("name")}
            error={Boolean(fieldError("name")) || Boolean(check?.exact)}
            helperText={fieldError("name") ?? "As it appears on the vendor's invoices."}
            inputProps={{ maxLength: 255 }}
          />
          {!error && check?.exact && (
            <Alert severity="error" sx={{ mt: 1 }}>
              {check.exact.matchedOn === "alias" ? "This name is an alias of an existing vendor." : "A vendor with this name already exists."}
              <VendorLinks vendors={[check.exact]} onOpen={onOpenVendor} />
            </Alert>
          )}
          {!error && !check?.exact && check && check.possibleDuplicates.length > 0 && (
            <Alert severity="info" sx={{ mt: 1 }}>
              Vendors with a similar name:
              <VendorLinks vendors={check.possibleDuplicates} onOpen={onOpenVendor} />
            </Alert>
          )}
        </Box>
        <SelectField
          label="Status"
          value={form.status}
          onChange={set("status")}
          options={[
            { value: "active", label: "Active" },
            { value: "prospective", label: "Prospective (not buying yet)" },
          ]}
        />
        <SelectField
          label="Category"
          value={form.categoryCode}
          onChange={set("categoryCode")}
          emptyLabel="Not set"
          options={lookups.categories.filter((c) => c.isActive).map((c) => ({ value: c.code, label: c.label }))}
          error={Boolean(fieldError("categoryCode"))}
          helperText={fieldError("categoryCode")}
        />
        <TextInput label="Legal name" value={form.legalName} onChange={set("legalName")} error={Boolean(fieldError("legalName"))} helperText={fieldError("legalName")} />
        <TextInput
          label="Vendor code"
          value={form.vendorCode}
          onChange={set("vendorCode")}
          error={Boolean(fieldError("vendorCode"))}
          helperText={fieldError("vendorCode") ?? "Optional. Left empty, the code is V plus the vendor's number."}
          inputProps={{ maxLength: 32, style: { textTransform: "uppercase" } }}
        />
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
        <SelectField
          label="Preferred payment method"
          value={form.preferredPaymentMethod}
          onChange={set("preferredPaymentMethod")}
          emptyLabel="Not set"
          options={Object.entries(PAYMENT_METHOD_LABELS).map(([value, label]) => ({ value, label }))}
        />
        <Box className="span">
          <TextInput label="Notes" value={form.notes} onChange={set("notes")} multiline minRows={2} />
        </Box>
      </FormGrid>
      <Typography variant="body2" sx={{ color: tokens.color.muted, mt: 2 }}>
        Contacts, addresses, terms, bank details and documents are added on the vendor&apos;s page after it is created.
      </Typography>
    </SideDrawer>
  );
}
