// Adds another invoice one shipping charge is also for, by its number or its vendor's name.
import { useEffect, useState } from "react";
import { Autocomplete, Box, TextField, Typography } from "@mui/material";
import { tokens } from "../../ui";
import { formatDate } from "../../shared/dates";
import { ledgerApi } from "../ledgerApi";

export interface PickedInvoice {
  invoiceId: number;
  invoiceNumber: string;
  vendorName: string | null;
}

type Option = PickedInvoice & { orderDate: string | null };

export function InvoicePicker({ exclude, onPick }: { exclude: number[]; onPick: (i: PickedInvoice) => void }) {
  const [input, setInput] = useState("");
  const [options, setOptions] = useState<Option[]>([]);
  const [listed, setListed] = useState(false);

  useEffect(() => {
    if (!listed) return undefined;
    let alive = true;
    const t = window.setTimeout(async () => {
      try {
        const res = await ledgerApi.invoices({ q: input.trim() || undefined, shipping: "exclude", sort: "orderDate", direction: "desc", pageSize: 20 });
        if (alive) setOptions(res.items.map((i) => ({ invoiceId: i.invoiceId, invoiceNumber: i.invoiceNumber, vendorName: i.vendorName, orderDate: i.orderDate })));
      } catch {
        if (alive) setOptions([]);
      }
    }, 250);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [listed, input]);

  return (
    <Autocomplete<Option>
      value={null}
      onOpen={() => setListed(true)}
      onClose={() => setListed(false)}
      onChange={(_, o) => {
        if (o) onPick({ invoiceId: o.invoiceId, invoiceNumber: o.invoiceNumber, vendorName: o.vendorName });
        setInput("");
      }}
      inputValue={input}
      onInputChange={(_, v, reason) => {
        if (reason !== "reset") setInput(v);
      }}
      options={options.filter((o) => !exclude.includes(o.invoiceId))}
      getOptionLabel={(o) => o.invoiceNumber}
      renderOption={(props, o) => (
        <li {...props} key={o.invoiceId}>
          <Box>
            {o.invoiceNumber}
            <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted }}>
              {o.vendorName ?? "No vendor"} · {formatDate(o.orderDate)}
            </Typography>
          </Box>
        </li>
      )}
      filterOptions={(x) => x}
      blurOnSelect
      noOptionsText="No matching invoice"
      size="small"
      renderInput={(params) => <TextField {...params} label="Also for another invoice (optional)" />}
    />
  );
}
