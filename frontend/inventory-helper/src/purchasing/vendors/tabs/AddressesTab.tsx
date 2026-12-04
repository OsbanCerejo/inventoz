// Addresses: any number per vendor, by type, with one default per type (the server unsets the old default).
import { useCallback, useMemo, useState } from "react";
import { Alert, Box, Button, FormControlLabel, Switch, Typography } from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import { DataTable, SideDrawer, StatusChip, tokens, type Column } from "../../ui";
import { toApiError, type ApiError } from "../../http";
import { useLoad } from "../../shared/useLoad";
import { ErrorState } from "../../shared/states";
import { Panel } from "../../shared/Panel";
import { FormGrid, SelectField, TextInput } from "../../shared/fields";
import { useOpenReset } from "../../shared/useOpenReset";
import { vendorApi } from "../vendorApi";
import { ADDRESS_TYPE_LABELS } from "../format";
import type { VendorTabProps } from "../VendorDetail";
import type { Address, Contact } from "../types";

const oneLine = (a: Address): string =>
  [a.line1, a.line2, [a.city, [a.region, a.postalCode].filter(Boolean).join(" ")].filter(Boolean).join(", "), a.countryCode !== "US" ? a.countryCode : null]
    .filter(Boolean)
    .join(", ");

export function AddressesTab({ vendor, canEdit, reloadVendor }: VendorTabProps) {
  const loader = useCallback(() => vendorApi.addresses(vendor.id), [vendor.id]);
  const addresses = useLoad(loader);
  const contactsLoader = useCallback(() => vendorApi.contacts(vendor.id), [vendor.id]);
  const contacts = useLoad(contactsLoader);
  const [editOpen, setEditOpen] = useState(false);
  const [editing, setEditing] = useState<Address | null>(null);
  const [actionError, setActionError] = useState<ApiError | null>(null);

  const edit = (a: Address | null) => {
    setEditing(a);
    setEditOpen(true);
  };
  const saved = () => {
    addresses.reload(); // a new default changes another row too
    reloadVendor();
  };
  const makeDefault = async (a: Address) => {
    setActionError(null);
    try {
      await vendorApi.updateAddress(vendor.id, a.id, { isDefault: true });
      saved();
    } catch (e) {
      setActionError(toApiError(e, { write: true }));
    }
  };

  const contactName = (id: number | null) => (id ? contacts.data?.find((c) => c.id === id)?.name ?? "" : "");
  const columns: Column<Address>[] = [
    {
      key: "type",
      label: "Type",
      render: (a) => (
        <Box sx={{ display: "flex", gap: 0.75, alignItems: "center", flexWrap: "wrap" }}>
          <span>{ADDRESS_TYPE_LABELS[a.addressType] ?? a.addressType}</span>
          {a.isDefault && <StatusChip tone="info" label="Default" title={`The default ${ADDRESS_TYPE_LABELS[a.addressType]?.toLowerCase() ?? a.addressType} address`} />}
          {a.status === "inactive" && <StatusChip tone="neutral" label="Inactive" />}
        </Box>
      ),
    },
    { key: "label", label: "Label", render: (a) => a.label || "—" },
    { key: "address", label: "Address", render: (a) => <Box sx={{ minWidth: 200 }}>{oneLine(a)}</Box> },
    { key: "contact", label: "Contact", render: (a) => contactName(a.contactId) || "—" },
    {
      key: "act",
      label: "",
      render: (a) =>
        canEdit && !a.isDefault && a.status === "active" ? (
          <Button
            size="small"
            onClick={(e) => {
              e.stopPropagation();
              makeDefault(a);
            }}
          >
            Make default
          </Button>
        ) : null,
    },
  ];

  return (
    <Panel
      title="Addresses"
      subtitle="Corporate, billing, remit-to, warehouse and others. One default per type."
      flush
      actions={
        canEdit && (
          <Button size="small" variant="contained" startIcon={<AddIcon />} onClick={() => edit(null)}>
            Add address
          </Button>
        )
      }
    >
      <Box sx={{ p: 1.5 }}>
        {actionError && (
          <Alert severity="error" sx={{ mb: 1.5 }} onClose={() => setActionError(null)}>
            {actionError.message}
          </Alert>
        )}
        {addresses.error && <ErrorState error={addresses.error} onRetry={addresses.reload} title="Addresses could not be loaded." />}
        {!(addresses.error && !addresses.data) && (
          <DataTable
            caption="Addresses"
            rows={addresses.data ?? []}
            columns={columns}
            rowKey={(a) => a.id}
            loading={addresses.loading && !addresses.data}
            onRowClick={canEdit ? (a) => edit(a) : undefined}
            empty={canEdit ? "No addresses yet. Add where to send payments and where goods ship from." : "No addresses yet."}
          />
        )}
      </Box>
      <AddressDrawer open={editOpen} vendorId={vendor.id} address={editing} contacts={contacts.data ?? []} onClose={() => setEditOpen(false)} onSaved={saved} />
    </Panel>
  );
}

const EMPTY = { addressType: "billing", label: "", line1: "", line2: "", city: "", region: "", postalCode: "", countryCode: "US", contactId: "", status: "active" };
type Form = typeof EMPTY & { isDefault: boolean };

function AddressDrawer({
  open,
  vendorId,
  address,
  contacts,
  onClose,
  onSaved,
}: {
  open: boolean;
  vendorId: number;
  address: Address | null;
  contacts: Contact[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const initial = useMemo<Form>(
    () =>
      address
        ? {
            addressType: address.addressType,
            label: address.label ?? "",
            line1: address.line1,
            line2: address.line2 ?? "",
            city: address.city ?? "",
            region: address.region ?? "",
            postalCode: address.postalCode ?? "",
            countryCode: address.countryCode,
            contactId: address.contactId ? String(address.contactId) : "",
            status: address.status,
            isDefault: address.isDefault,
          }
        : { ...EMPTY, isDefault: false },
    [address]
  );
  const [form, setForm] = useState<Form>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setForm(initial);
    setError(null);
    setBusy(false);
  });
  const set = (k: keyof typeof EMPTY) => (value: string) => setForm((f) => ({ ...f, [k]: value }));
  const keys = Object.keys(initial) as Array<keyof Form>;
  const changed = keys.filter((k) => form[k] !== initial[k]);

  const save = async () => {
    setBusy(true);
    setError(null);
    const body: Record<string, unknown> = {};
    (address ? changed : keys).forEach((k) => {
      if (k === "isDefault") body.isDefault = form.isDefault;
      else if (k === "contactId") body.contactId = form.contactId ? Number(form.contactId) : null;
      else if (k === "status") {
        if (address) body.status = form.status;
      } else {
        const v = String(form[k]).trim();
        if (v !== "" || address) body[k] = v === "" ? null : v;
      }
    });
    try {
      if (address) await vendorApi.updateAddress(vendorId, address.id, body);
      else await vendorApi.addAddress(vendorId, body);
      onSaved();
      onClose();
    } catch (e) {
      setError(toApiError(e, { write: true }));
    } finally {
      setBusy(false);
    }
  };
  const fe = (f: string) => (error?.field === f ? error.message : undefined);

  return (
    <SideDrawer
      open={open}
      title={address ? "Edit address" : "Add address"}
      dirty={changed.length > 0 && !busy}
      onClose={onClose}
      width={560}
      actions={
        <Button variant="contained" disabled={busy || changed.length === 0 || form.line1.trim() === ""} onClick={save}>
          {busy ? "Saving…" : address ? "Save address" : "Add address"}
        </Button>
      }
    >
      {error && (
        <Alert severity="error" sx={{ mb: 2 }} role="alert">
          {error.message}
        </Alert>
      )}
      <FormGrid>
        <SelectField label="Address type" value={form.addressType} onChange={set("addressType")} options={Object.entries(ADDRESS_TYPE_LABELS).map(([value, label]) => ({ value, label }))} />
        <TextInput label="Label" value={form.label} onChange={set("label")} helperText="Optional, e.g. Miami warehouse." />
        <Box className="span">
          <TextInput label="Address line 1" required value={form.line1} onChange={set("line1")} error={Boolean(fe("line1"))} helperText={fe("line1")} />
        </Box>
        <Box className="span">
          <TextInput label="Address line 2" value={form.line2} onChange={set("line2")} />
        </Box>
        <TextInput label="City" value={form.city} onChange={set("city")} />
        <TextInput label="State or region" value={form.region} onChange={set("region")} />
        <TextInput label="Postal code" value={form.postalCode} onChange={set("postalCode")} />
        <TextInput
          label="Country"
          value={form.countryCode}
          onChange={set("countryCode")}
          error={Boolean(fe("countryCode"))}
          helperText={fe("countryCode") ?? "2 letters, such as US."}
          inputProps={{ maxLength: 2, style: { textTransform: "uppercase" } }}
        />
        <SelectField
          label="Contact"
          value={form.contactId}
          onChange={set("contactId")}
          emptyLabel="None"
          options={contacts.filter((c) => c.status === "active" || String(c.id) === form.contactId).map((c) => ({ value: String(c.id), label: c.name }))}
        />
        {address ? (
          <SelectField
            label="Address status"
            value={form.status}
            onChange={set("status")}
            options={[
              { value: "active", label: "Active" },
              { value: "inactive", label: "Inactive (no longer used)" },
            ]}
          />
        ) : (
          <Box />
        )}
        <Box className="span">
          <FormControlLabel
            control={<Switch checked={form.isDefault} disabled={form.status === "inactive"} onChange={(e) => setForm((f) => ({ ...f, isDefault: e.target.checked }))} />}
            label={`Default ${ADDRESS_TYPE_LABELS[form.addressType]?.toLowerCase() ?? ""} address`}
          />
          <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
            Replaces the current default of this type, if there is one.
          </Typography>
        </Box>
      </FormGrid>
    </SideDrawer>
  );
}
