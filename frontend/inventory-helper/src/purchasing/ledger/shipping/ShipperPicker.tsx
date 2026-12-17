// "Who shipped it": the shippers used before come first, then any vendor by name, code or alias. A name that isn't on
// file can be added as it is typed; it becomes a vendor when the shipping is saved.
import { useEffect, useMemo, useState } from "react";
import { Autocomplete, TextField } from "@mui/material";
import { useLoad } from "../../shared/useLoad";
import { ledgerApi } from "../ledgerApi";
import { vendorApi } from "../../vendors/vendorApi";

export interface Shipper {
  /** Null: a new name, added when the shipping is saved. */
  id: number | null;
  name: string;
  vendorCode: string;
  /** How this shipper was last paid, when it shipped before. */
  lastMethod?: string | null;
}

type Option = Shipper & { group: string };
const BEFORE = "Shipped before";
const VENDORS = "Vendors";
const NEW = "New";
const tidy = (s: string): string => s.trim().replace(/\s+/g, " ");
const same = (a: string, b: string): boolean => tidy(a).toLowerCase() === tidy(b).toLowerCase();

export function ShipperPicker({ open, value, onChange, canAdd }: { open: boolean; value: Shipper | null; onChange: (s: Shipper | null) => void; canAdd: boolean }) {
  const [input, setInput] = useState("");
  const [found, setFound] = useState<{ q: string; vendors: Shipper[] } | null>(null);
  const before = useLoad(open ? ledgerApi.shippers : null);
  const q = tidy(input);
  const typing = q !== "" && !(value && q === value.name);

  useEffect(() => {
    if (!open || !typing) return undefined;
    let alive = true;
    const t = window.setTimeout(async () => {
      try {
        const res = await vendorApi.list({ q, status: "active", pageSize: 15, sort: "name", dir: "asc" });
        if (alive) setFound({ q, vendors: res.items.filter((v) => v.status !== "merged").map((v) => ({ id: v.id, name: v.name, vendorCode: v.vendorCode })) });
      } catch {
        if (alive) setFound(null);
      }
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [open, q, typing]);

  const options = useMemo<Option[]>(() => {
    const shown: Option[] = (before.data?.items ?? [])
      .filter((s) => !typing || s.name.toLowerCase().includes(q.toLowerCase()))
      .map((s) => ({ ...s, group: BEFORE }));
    if (typing) shown.push(...(found?.vendors ?? []).filter((v) => !shown.some((s) => s.id === v.id)).map((v) => ({ ...v, group: VENDORS })));
    if (value && !typing && !shown.some((s) => s.id === value.id && s.name === value.name)) shown.unshift({ ...value, group: value.id ? VENDORS : NEW });
    if (typing && canAdd && q.length >= 2 && !shown.some((s) => same(s.name, q))) shown.push({ id: null, name: q, vendorCode: "", group: NEW });
    return shown;
  }, [before.data, found, q, typing, value, canAdd]);

  // Typed a new name and went on to the next field: it is kept, when nothing on file matches it.
  const keepNewName = () => {
    if (!typing || value || found?.q !== q) return;
    const [only, ...more] = options;
    if (only && only.group === NEW && more.length === 0) onChange({ id: null, name: only.name, vendorCode: "" });
  };

  return (
    <Autocomplete<Option>
      value={value ? { ...value, group: "" } : null}
      onChange={(_, o) => onChange(o ? { id: o.id, name: o.name, vendorCode: o.vendorCode, lastMethod: o.lastMethod } : null)}
      inputValue={input}
      onInputChange={(_, v) => setInput(v)}
      onBlur={keepNewName}
      options={options}
      groupBy={(o) => o.group}
      getOptionLabel={(o) => o.name}
      renderOption={(props, o) => (
        <li {...props} key={`${o.id ?? "new"}-${o.name}`}>
          {o.id ? `${o.name}${o.vendorCode ? ` (${o.vendorCode})` : ""}` : `Add "${o.name}"`}
        </li>
      )}
      isOptionEqualToValue={(a, b) => a.id === b.id && a.name === b.name}
      filterOptions={(x) => x}
      noOptionsText={q ? "No matching vendor" : "Type a name"}
      size="small"
      renderInput={(params) => <TextField {...params} label="Who shipped it" required helperText={value && !value.id ? "New, added as a vendor" : undefined} />}
    />
  );
}
