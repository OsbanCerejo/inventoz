// Add or edit a vendor contact. Phone numbers are checked and stored by the server in international form (E.164);
// a WhatsApp number is only stored, never used for messages without a recorded consent (Subscriptions).
import { useMemo, useState } from "react";
import { Alert, Box, Button, Checkbox, FormControlLabel, FormGroup, FormLabel, Switch, Typography } from "@mui/material";
import { SideDrawer, tokens } from "../../ui";
import { toApiError, type ApiError } from "../../http";
import { FormGrid, SelectField, TextInput } from "../../shared/fields";
import { useOpenReset } from "../../shared/useOpenReset";
import { vendorApi } from "../vendorApi";
import { CHANNEL_LABELS, formatPhone } from "../format";
import type { Contact, Lookups } from "../types";

const EMPTY = {
  name: "",
  jobTitle: "",
  department: "",
  email: "",
  officePhone: "",
  officePhoneExt: "",
  mobile: "",
  whatsapp: "",
  preferredChannel: "",
  notes: "",
  status: "active",
};
type Form = typeof EMPTY & { roles: string[]; isPrimary: boolean };

const formOf = (c: Contact | null): Form =>
  c
    ? {
        name: c.name,
        jobTitle: c.jobTitle ?? "",
        department: c.department ?? "",
        email: c.email ?? "",
        officePhone: c.officePhone ?? "",
        officePhoneExt: c.officePhoneExt ?? "",
        mobile: c.mobile ?? "",
        whatsapp: c.whatsapp ?? "",
        preferredChannel: c.preferredChannel ?? "",
        notes: c.notes ?? "",
        status: c.status,
        roles: [...c.roles].sort(),
        isPrimary: c.isPrimary,
      }
    : { ...EMPTY, roles: [], isPrimary: false };

const TEXT_KEYS = Object.keys(EMPTY) as Array<keyof typeof EMPTY>;

export function ContactDrawer({
  open,
  vendorId,
  contact,
  lookups,
  onClose,
  onSaved,
}: {
  open: boolean;
  vendorId: number;
  contact: Contact | null;
  lookups: Lookups;
  onClose: () => void;
  onSaved: (c: Contact) => void;
}) {
  const initial = useMemo(() => formOf(contact), [contact]);
  const [form, setForm] = useState<Form>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setForm(initial);
    setError(null);
    setBusy(false);
  });
  const set = (k: keyof typeof EMPTY) => (value: string) => {
    setForm((f) => ({ ...f, [k]: value }));
    if (error?.field === k) setError(null);
  };
  const changedText = TEXT_KEYS.filter((k) => form[k] !== initial[k]);
  const rolesChanged = form.roles.join(",") !== initial.roles.join(",");
  const primaryChanged = form.isPrimary !== initial.isPrimary;
  const dirty = changedText.length > 0 || rolesChanged || primaryChanged;

  const save = async () => {
    setBusy(true);
    setError(null);
    const body: Record<string, unknown> = {};
    changedText.forEach((k) => {
      if (k === "status") {
        if (contact) body.status = form.status;
        return;
      }
      const v = form[k].trim();
      body[k] = v === "" ? null : v;
    });
    if (!contact) body.name = form.name.trim();
    if (rolesChanged || !contact) body.roles = form.roles;
    if (primaryChanged) body.isPrimary = form.isPrimary;
    try {
      const res = contact ? await vendorApi.updateContact(vendorId, contact.id, body) : await vendorApi.addContact(vendorId, body);
      onSaved(res.contact);
      onClose();
    } catch (e) {
      setError(toApiError(e, { write: true }));
    } finally {
      setBusy(false);
    }
  };

  const fe = (f: string) => (error?.field === f ? error.message : undefined);
  const phoneHelp = (f: "officePhone" | "mobile" | "whatsapp", stored: string | null | undefined) =>
    fe(f) ?? (stored && form[f] === stored ? formatPhone(stored) : "US numbers can be typed as (305) 555-0100; others with + and the country code.");
  const roles = lookups.contactRoles.filter((r) => r.isActive || form.roles.includes(r.code));

  return (
    <SideDrawer
      open={open}
      title={contact ? "Edit contact" : "Add contact"}
      subtitle={contact ? contact.name : "Someone at the vendor you deal with."}
      dirty={dirty && !busy}
      onClose={onClose}
      width={580}
      actions={
        <Button variant="contained" disabled={busy || !dirty || form.name.trim() === ""} onClick={save}>
          {busy ? "Saving…" : contact ? "Save contact" : "Add contact"}
        </Button>
      }
    >
      {error && (
        <Alert severity="error" sx={{ mb: 2 }} role="alert">
          {error.message}
        </Alert>
      )}
      <FormGrid>
        <TextInput label="Name" required autoFocus={!contact} value={form.name} onChange={set("name")} error={Boolean(fe("name"))} helperText={fe("name")} />
        <TextInput label="Job title" value={form.jobTitle} onChange={set("jobTitle")} />
        <TextInput label="Email" type="email" value={form.email} onChange={set("email")} error={Boolean(fe("email"))} helperText={fe("email")} />
        <TextInput label="Department" value={form.department} onChange={set("department")} />
        <TextInput label="Office phone" type="tel" value={form.officePhone} onChange={set("officePhone")} error={Boolean(fe("officePhone"))} helperText={phoneHelp("officePhone", contact?.officePhone)} />
        <TextInput label="Extension" value={form.officePhoneExt} onChange={set("officePhoneExt")} error={Boolean(fe("officePhoneExt"))} helperText={fe("officePhoneExt") ?? "Digits only."} inputProps={{ inputMode: "numeric", maxLength: 10 }} />
        <TextInput label="Mobile" type="tel" value={form.mobile} onChange={set("mobile")} error={Boolean(fe("mobile"))} helperText={phoneHelp("mobile", contact?.mobile)} />
        <TextInput
          label="WhatsApp"
          type="tel"
          value={form.whatsapp}
          onChange={set("whatsapp")}
          error={Boolean(fe("whatsapp"))}
          helperText={fe("whatsapp") ?? "Stored only. Messages need a subscription with recorded consent."}
        />
        <SelectField
          label="Preferred channel"
          value={form.preferredChannel}
          onChange={set("preferredChannel")}
          emptyLabel="No preference"
          options={Object.entries(CHANNEL_LABELS).map(([value, label]) => ({ value, label }))}
        />
        {contact ? (
          <SelectField
            label="Contact status"
            value={form.status}
            onChange={set("status")}
            options={[
              { value: "active", label: "Active" },
              { value: "inactive", label: "Inactive (left, or no longer the right person)" },
            ]}
          />
        ) : (
          <Box />
        )}
        <Box className="span">
          <FormLabel component="legend" sx={{ fontSize: "0.85rem", mb: 0.5 }}>
            Roles
          </FormLabel>
          <FormGroup row>
            {roles.map((r) => (
              <FormControlLabel
                key={r.code}
                label={r.label}
                control={
                  <Checkbox
                    size="small"
                    checked={form.roles.includes(r.code)}
                    onChange={(e) =>
                      setForm((f) => ({ ...f, roles: (e.target.checked ? [...f.roles, r.code] : f.roles.filter((x) => x !== r.code)).sort() }))
                    }
                  />
                }
              />
            ))}
          </FormGroup>
        </Box>
        <Box className="span">
          <FormControlLabel
            control={<Switch checked={form.isPrimary} disabled={form.status === "inactive"} onChange={(e) => setForm((f) => ({ ...f, isPrimary: e.target.checked }))} />}
            label="Primary contact for this vendor"
          />
          <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
            A vendor has at most one primary contact; choosing this one replaces the current one.
          </Typography>
        </Box>
        <Box className="span">
          <TextInput label="Notes" value={form.notes} onChange={set("notes")} multiline minRows={2} />
        </Box>
      </FormGrid>
    </SideDrawer>
  );
}
