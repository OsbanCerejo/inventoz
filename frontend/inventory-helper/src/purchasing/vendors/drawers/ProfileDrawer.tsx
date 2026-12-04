// The vendor's purchasing profile: minimums, lead time, shipping and returns. Sends only what changed.
import { useMemo, useState } from "react";
import { Box, Button } from "@mui/material";
import { SideDrawer } from "../../ui";
import { toApiError, type ApiError } from "../../http";
import { FormGrid, MoneyInput, TextInput } from "../../shared/fields";
import { SaveError } from "../../shared/states";
import { centsOf, centsToInput, intOf } from "../../shared/parse";
import { useOpenReset } from "../../shared/useOpenReset";
import { vendorApi } from "../vendorApi";
import type { Profile } from "../types";

const TEXTS = ["casePackNotes", "shippingTerms", "freightArrangement", "returnPolicy", "brandsSupplied", "categoriesSupplied", "priceListNotes", "purchasingNotes"] as const;
type Form = Record<(typeof TEXTS)[number] | "minOrderValue" | "minOrderQty" | "leadTimeDays", string>;

const formOf = (p: Profile): Form => ({
  minOrderValue: centsToInput(p.minOrderValueCents),
  minOrderQty: p.minOrderQty === null ? "" : String(p.minOrderQty),
  leadTimeDays: p.leadTimeDays === null ? "" : String(p.leadTimeDays),
  ...(Object.fromEntries(TEXTS.map((k) => [k, p[k] ?? ""])) as Record<(typeof TEXTS)[number], string>),
});

export function ProfileDrawer({ open, vendorId, profile, onClose, onSaved }: { open: boolean; vendorId: number; profile: Profile; onClose: () => void; onSaved: (p: Profile) => void }) {
  const initial = useMemo(() => formOf(profile), [profile]);
  const [form, setForm] = useState<Form>(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setForm(initial);
    setError(null);
    setBusy(false);
  });
  const set = (k: keyof Form) => (value: string) => setForm((f) => ({ ...f, [k]: value }));
  const changed = (Object.keys(form) as Array<keyof Form>).filter((k) => form[k] !== initial[k]);

  const minValue = centsOf(form.minOrderValue);
  const minQty = intOf(form.minOrderQty, { min: 0, max: 100000000 });
  const lead = intOf(form.leadTimeDays, { min: 0, max: 3650 });
  const invalid = minValue === undefined || minQty === undefined || lead === undefined;

  const save = async () => {
    setBusy(true);
    setError(null);
    const body: Record<string, unknown> = {};
    changed.forEach((k) => {
      if (k === "minOrderValue") body.minOrderValueCents = minValue;
      else if (k === "minOrderQty") body.minOrderQty = minQty;
      else if (k === "leadTimeDays") body.leadTimeDays = lead;
      else body[k] = form[k].trim() === "" ? null : form[k].trim();
    });
    try {
      const res = await vendorApi.putProfile(vendorId, body);
      onSaved(res.profile);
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
      title="Edit purchasing profile"
      subtitle="Minimums, lead time, shipping and returns."
      dirty={changed.length > 0 && !busy}
      onClose={onClose}
      width={560}
      actions={
        <Button variant="contained" disabled={busy || invalid || changed.length === 0} onClick={save}>
          {busy ? "Saving…" : "Save profile"}
        </Button>
      }
    >
      <SaveError error={error} />
      <FormGrid>
        <MoneyInput label="Minimum order value" value={form.minOrderValue} onChange={set("minOrderValue")} />
        <TextInput
          label="Minimum order quantity"
          value={form.minOrderQty}
          onChange={set("minOrderQty")}
          error={minQty === undefined}
          helperText={minQty === undefined ? "A whole number, 0 or more." : " "}
          inputProps={{ inputMode: "numeric" }}
        />
        <TextInput
          label="Lead time (days)"
          value={form.leadTimeDays}
          onChange={set("leadTimeDays")}
          error={lead === undefined}
          helperText={lead === undefined ? "A whole number of days, 0 to 3650." : " "}
          inputProps={{ inputMode: "numeric" }}
        />
        <TextInput label="Case pack" value={form.casePackNotes} onChange={set("casePackNotes")} />
        <TextInput label="Shipping terms" value={form.shippingTerms} onChange={set("shippingTerms")} />
        <TextInput label="Freight arrangement" value={form.freightArrangement} onChange={set("freightArrangement")} />
        <Box className="span">
          <TextInput label="Brands supplied" value={form.brandsSupplied} onChange={set("brandsSupplied")} multiline minRows={2} />
        </Box>
        <Box className="span">
          <TextInput label="Categories supplied" value={form.categoriesSupplied} onChange={set("categoriesSupplied")} multiline minRows={2} />
        </Box>
        <Box className="span">
          <TextInput label="Return policy" value={form.returnPolicy} onChange={set("returnPolicy")} multiline minRows={2} />
        </Box>
        <Box className="span">
          <TextInput label="Price list notes" value={form.priceListNotes} onChange={set("priceListNotes")} multiline minRows={2} />
        </Box>
        <Box className="span">
          <TextInput label="Purchasing notes" value={form.purchasingNotes} onChange={set("purchasingNotes")} multiline minRows={2} />
        </Box>
      </FormGrid>
    </SideDrawer>
  );
}
