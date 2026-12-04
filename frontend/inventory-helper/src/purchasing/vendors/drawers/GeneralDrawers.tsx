// Small forms of the General tab: add an alias, set or remove the tax ID.
import { useState } from "react";
import { Alert, Box, Button, Link, Typography } from "@mui/material";
import { SideDrawer, tokens } from "../../ui";
import { toApiError, type ApiError } from "../../http";
import { TextInput } from "../../shared/fields";
import { useOpenReset } from "../../shared/useOpenReset";
import { vendorApi } from "../vendorApi";
import type { Vendor, VendorSummary } from "../types";

export function AliasDrawer({
  open,
  vendor,
  onClose,
  onSaved,
  onOpenVendor,
}: {
  open: boolean;
  vendor: Vendor;
  onClose: () => void;
  onSaved: (v: Vendor) => void;
  onOpenVendor: (id: number) => void;
}) {
  const [alias, setAlias] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setAlias("");
    setError(null);
    setBusy(false);
  });
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await vendorApi.addAlias(vendor.id, alias.trim());
      onSaved(res.vendor);
      onClose();
    } catch (e) {
      setError(toApiError(e, { write: true }));
    } finally {
      setBusy(false);
    }
  };
  const owner = error?.body.existing as VendorSummary | undefined;
  return (
    <SideDrawer
      open={open}
      title="Add alias"
      subtitle="Another name this vendor uses on invoices. An invoice typed with an alias finds this vendor."
      dirty={alias.trim() !== "" && !busy}
      onClose={onClose}
      width={460}
      actions={
        <Button variant="contained" disabled={busy || alias.trim() === ""} onClick={save}>
          {busy ? "Adding…" : "Add alias"}
        </Button>
      }
    >
      {error && (
        <Alert severity="error" sx={{ mb: 2 }} role="alert">
          {error.message}
          {owner && owner.id && (
            <Box sx={{ mt: 0.5 }}>
              <Link component="button" type="button" onClick={() => onOpenVendor(owner.id)}>
                Open {owner.vendorCode} {owner.name}
              </Link>
            </Box>
          )}
        </Alert>
      )}
      <TextInput label="Alias" required autoFocus value={alias} onChange={(v) => { setAlias(v); setError(null); }} inputProps={{ maxLength: 255 }} />
    </SideDrawer>
  );
}

export function TaxIdDrawer({ open, vendor, onClose, onSaved }: { open: boolean; vendor: Vendor; onClose: () => void; onSaved: () => void }) {
  const [taxId, setTaxId] = useState("");
  const [classification, setClassification] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setTaxId("");
    setClassification(vendor.taxClassification ?? "");
    setReason("");
    setError(null);
    setBusy(false);
  });
  const dirty = taxId !== "" || reason !== "" || classification !== (vendor.taxClassification ?? "");
  const send = async (value: string | null) => {
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = { taxId: value };
      if (classification !== (vendor.taxClassification ?? "")) body.taxClassification = classification.trim() || null;
      if (reason.trim()) body.reason = reason.trim();
      await vendorApi.setTaxId(vendor.id, body);
      setTaxId("");
      onSaved();
      onClose();
    } catch (e) {
      setError(toApiError(e, { write: true }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <SideDrawer
      open={open}
      title={vendor.hasTaxId ? "Change tax ID" : "Add tax ID"}
      subtitle="Stored encrypted. Screens show only the last four characters."
      dirty={dirty && !busy}
      onClose={onClose}
      width={460}
      actions={
        <>
          {vendor.hasTaxId && (
            <Button color="error" disabled={busy} onClick={() => send(null)}>
              Remove tax ID
            </Button>
          )}
          <Button variant="contained" disabled={busy || taxId.trim() === ""} onClick={() => send(taxId.trim())}>
            {busy ? "Saving…" : "Save tax ID"}
          </Button>
        </>
      }
    >
      {error && (
        <Alert severity="error" sx={{ mb: 2 }} role="alert">
          {error.message}
        </Alert>
      )}
      <Box sx={{ display: "grid", gap: 2 }}>
        <TextInput
          label="Tax ID (EIN, SSN or foreign tax number)"
          value={taxId}
          onChange={setTaxId}
          autoComplete="off"
          inputProps={{ maxLength: 30, spellCheck: false }}
          helperText={vendor.hasTaxId ? `On file now: ${vendor.taxIdMasked}. Typing a new one replaces it.` : "4 to 20 letters or digits; dashes and spaces are ignored."}
        />
        <TextInput label="Tax classification" value={classification} onChange={setClassification} helperText="For example: C corporation, LLC, individual." />
        <TextInput label="Reason (optional)" value={reason} onChange={setReason} helperText="Kept in the vendor's history." />
      </Box>
      <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block", mt: 2 }}>
        The full number is never shown again except to people allowed to view tax IDs, and each view is recorded.
      </Typography>
    </SideDrawer>
  );
}
