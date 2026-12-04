// Form fields used by Purchasing forms. Selects are the browser's own (native) lists: compact, keyboard friendly
// and readable by screen readers. Money is typed as text and converted to whole cents exactly (no floating point).
import type { ReactNode } from "react";
import { Box, TextField, type TextFieldProps } from "@mui/material";
import { formatCents, toCents } from "../ui";

export interface Option {
  value: string;
  label: string;
}

type Common = Omit<TextFieldProps, "onChange" | "value" | "select" | "children">;

export function SelectField({
  value,
  onChange,
  options,
  emptyLabel,
  ...rest
}: Common & { value: string; onChange: (value: string) => void; options: Option[]; emptyLabel?: string }) {
  return (
    <TextField
      {...rest}
      select
      size="small"
      fullWidth
      value={value}
      onChange={(e) => onChange(e.target.value)}
      SelectProps={{ native: true }}
      InputLabelProps={{ shrink: true }}
    >
      {emptyLabel !== undefined && <option value="">{emptyLabel}</option>}
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </TextField>
  );
}

export function TextInput({ value, onChange, ...rest }: Common & { value: string; onChange: (value: string) => void }) {
  return <TextField {...rest} size="small" fullWidth value={value} onChange={(e) => onChange(e.target.value)} />;
}

export function DateInput({ value, onChange, ...rest }: Common & { value: string; onChange: (value: string) => void }) {
  return (
    <TextField {...rest} type="date" size="small" fullWidth value={value} onChange={(e) => onChange(e.target.value)} InputLabelProps={{ shrink: true }} />
  );
}

/** Amount typed by a person; shows what will be saved. `allowNegative` for figures such as available credit. */
export function MoneyInput({
  value,
  onChange,
  allowNegative = false,
  helperText,
  ...rest
}: Common & { value: string; onChange: (value: string) => void; allowNegative?: boolean }) {
  const cents = value.trim() === "" ? null : toCents(value);
  const invalid = value.trim() !== "" && (cents === null || (!allowNegative && cents < 0));
  return (
    <TextField
      {...rest}
      size="small"
      fullWidth
      value={value}
      onChange={(e) => onChange(e.target.value)}
      error={invalid || rest.error}
      helperText={invalid ? "Enter an amount like 1,234.50" : cents !== null ? `${formatCents(cents)}` : helperText ?? " "}
      inputProps={{ inputMode: "decimal", ...(rest.inputProps || {}) }}
    />
  );
}

/** Two columns of fields on wide screens, one on narrow ones. Use `span` children for full-width rows. */
export function FormGrid({ children }: { children: ReactNode }) {
  return <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "1fr", sm: "1fr 1fr" }, "& > .span": { gridColumn: "1 / -1" } }}>{children}</Box>;
}
