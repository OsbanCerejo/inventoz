// Picks a vendor by typing part of its name, code or alias (searched on the server).
import { useEffect, useState } from "react";
import { Autocomplete, TextField } from "@mui/material";
import { vendorApi } from "../vendors/vendorApi";

export interface VendorOption {
  id: number;
  name: string;
  vendorCode: string;
}

export function VendorPicker({
  value,
  onChange,
  label = "Vendor",
  required = false,
  disabled = false,
  includeInactive = false,
  helperText,
}: {
  value: VendorOption | null;
  onChange: (vendor: VendorOption | null) => void;
  label?: string;
  required?: boolean;
  disabled?: boolean;
  includeInactive?: boolean;
  helperText?: string;
}) {
  const [input, setInput] = useState("");
  const [options, setOptions] = useState<VendorOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    const t = window.setTimeout(async () => {
      setLoading(true);
      setFailed(false);
      try {
        const res = await vendorApi.list({ q: input.trim() || undefined, status: includeInactive ? "all" : "active", pageSize: 25, sort: "name", dir: "asc" });
        if (alive) setOptions(res.items.filter((v) => v.status !== "merged").map((v) => ({ id: v.id, name: v.name, vendorCode: v.vendorCode })));
      } catch {
        if (alive) setFailed(true);
      } finally {
        if (alive) setLoading(false);
      }
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [input, includeInactive]);

  return (
    <Autocomplete
      value={value}
      onChange={(_, v) => onChange(v)}
      inputValue={input}
      onInputChange={(_, v) => setInput(v)}
      options={value && !options.some((o) => o.id === value.id) ? [value, ...options] : options}
      getOptionLabel={(o) => (o.vendorCode ? `${o.name} (${o.vendorCode})` : o.name)}
      isOptionEqualToValue={(a, b) => a.id === b.id}
      filterOptions={(x) => x}
      loading={loading}
      disabled={disabled}
      noOptionsText={failed ? "Vendors could not be loaded." : "No matching vendor"}
      size="small"
      renderInput={(params) => <TextField {...params} label={label} required={required} helperText={helperText} />}
    />
  );
}
