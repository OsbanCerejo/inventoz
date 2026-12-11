// Add an expense (or a duplicate of one). One-time is the default and needs only a name, an amount and a category
// (the date starts at today); "Save and add another" keeps the dialog open for the next receipt. Earlier names are
// suggested as you type and bring their category with them.
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Autocomplete,
  Box,
  Button,
  Checkbox,
  Collapse,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  MenuItem,
  Stack,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Typography,
  useMediaQuery,
} from "@mui/material";
import { toast } from "react-toastify";
import {
  buildExpense,
  emptyForm,
  ESTIMATE_LABEL,
  formFromTemplate,
  FREQUENCY_LABEL,
  KIND_LABEL,
  monthLabel,
  addMonths,
  money,
  monthlyFromAmount,
  newRequestId,
  parseAmount,
  spreadParts,
  type ExpenseForm,
  type FormErrors,
  type Kind,
  type Template,
} from "./logic";
import { api, toApiError } from "./api";
import { Muted } from "./ui";
import { C, useOpex } from "./core";

export interface AddRequest {
  prefill?: Partial<ExpenseForm>;
  fromTemplate?: Template;
}

type Suggestion = Awaited<ReturnType<typeof api.suggestions>>["items"][number];

export const ExpenseDialog = ({ open, request, onClose }: { open: boolean; request: AddRequest | null; onClose: () => void }) => {
  const { me, categories, changed } = useOpex();
  const full = useMediaQuery("(max-width:600px)");
  const [form, setForm] = useState<ExpenseForm>(emptyForm(me.today));
  const [errors, setErrors] = useState<FormErrors>({});
  const [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [saved, setSaved] = useState(0);
  const requestId = useRef(newRequestId());
  const saving = useRef(false); // set at once, so a double click can't send a second request
  const amountRef = useRef<HTMLInputElement | null>(null);
  const active = useMemo(() => categories.filter((c) => !c.archivedAt), [categories]);

  useEffect(() => {
    if (!open) return;
    const base = request?.fromTemplate ? formFromTemplate(request.fromTemplate, me.today) : emptyForm(me.today);
    setForm({ ...base, ...(request?.prefill || {}) });
    setErrors({});
    setMore(false);
    setSaved(0);
    requestId.current = newRequestId();
  }, [open, request, me.today]);

  const set = <K extends keyof ExpenseForm>(key: K, value: ExpenseForm[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    setErrors((e) => ({ ...e, [key]: undefined }));
    requestId.current = newRequestId(); // a different form is a different request
  };

  useEffect(() => {
    if (!open || form.name.trim().length < 2) {
      setSuggestions([]);
      return undefined;
    }
    const t = setTimeout(() => {
      api
        .suggestions(form.name.trim())
        .then((r) => setSuggestions(r.items))
        .catch(() => setSuggestions([]));
    }, 200);
    return () => clearTimeout(t);
  }, [open, form.name]);

  const pickSuggestion = (s: Suggestion | null) => {
    if (!s) return;
    setForm((f) => ({
      ...f,
      name: s.name,
      categoryId: active.some((c) => c.id === s.categoryId) ? s.categoryId : f.categoryId,
      vendor: f.vendor || s.vendor || "",
    }));
    setTimeout(() => amountRef.current?.focus(), 0);
  };
  const lastAmount = suggestions.find((s) => s.name.toLowerCase() === form.name.trim().toLowerCase());

  const save = async (another: boolean) => {
    if (saving.current) return;
    const built = buildExpense(form);
    if (!built.ok) {
      setErrors(built.errors);
      return;
    }
    saving.current = true;
    setBusy(true);
    try {
      const r = await api.createExpense(built.expense, requestId.current);
      requestId.current = newRequestId();
      changed();
      toast.success(r.changeKind === "late_entry" ? `Saved. ${form.name.trim()} is added to an ended month too, which is noted in the history.` : `Saved: ${form.name.trim()}`);
      if (another) {
        setForm({ ...emptyForm(me.today), date: form.date, categoryId: form.categoryId });
        setSaved((n) => n + 1);
        setErrors({});
      } else onClose();
    } catch (e) {
      const err = toApiError(e);
      if (err.field && err.field in form) setErrors({ [err.field]: err.message } as FormErrors);
      else toast.error(err.message);
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };

  const amount = parseAmount(form.amount, { allowNegative: form.kind === "one_time" });
  const kindHelp: Record<Kind, string> = {
    one_time: "A single cost on one date: snacks, a repair, a bonus. Use a minus sign for a refund or credit.",
    recurring: "Paid again and again: wages, rent, subscriptions, utilities, insurance.",
    allocated: "A big purchase counted a part each month: a forklift, computers, shelving.",
  };
  const months = Number(form.allocationMonths);
  const startMonth = form.allocationStartMonth || (form.date ? form.date.slice(0, 7) : "");
  const parts = amount.ok && Number.isInteger(months) && months > 0 ? spreadParts(amount.cents, months) : [];

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} fullScreen={full} maxWidth="sm" fullWidth aria-labelledby="opex-add-title">
      <DialogTitle id="opex-add-title" sx={{ pb: 1 }}>
        {request?.fromTemplate ? "Duplicate expense" : "Add expense"}
        {saved > 0 && <Muted sx={{ display: "inline", ml: 1 }}>{saved} saved</Muted>}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 0.5 }}>
          <Box>
            <ToggleButtonGroup exclusive fullWidth size="small" value={form.kind} onChange={(_, v) => v && set("kind", v)} aria-label="Kind of expense">
              {(Object.keys(KIND_LABEL) as Kind[]).map((k) => (
                <ToggleButton key={k} value={k} sx={{ textTransform: "none", fontWeight: 500 }}>
                  {k === "allocated" ? "Spread over months" : KIND_LABEL[k]}
                </ToggleButton>
              ))}
            </ToggleButtonGroup>
            <Muted sx={{ mt: 0.75, fontSize: 12.5 }}>{kindHelp[form.kind]}</Muted>
          </Box>

          <Autocomplete
            freeSolo
            options={suggestions}
            filterOptions={(x) => x}
            getOptionLabel={(o) => (typeof o === "string" ? o : o.name)}
            inputValue={form.name}
            onInputChange={(_, v, reason) => reason !== "reset" && set("name", v)}
            onChange={(_, v) => typeof v !== "string" && pickSuggestion(v)}
            renderOption={(props, o) => (
              <li {...props} key={`${o.name}|${o.kind}`}>
                <Box>
                  <Typography sx={{ fontSize: 14 }}>{o.name}</Typography>
                  <Muted sx={{ fontSize: 12 }}>
                    {categories.find((c) => c.id === o.categoryId)?.name} · {KIND_LABEL[o.kind]} · last {money(o.amount)}
                  </Muted>
                </Box>
              </li>
            )}
            renderInput={(params) => (
              <TextField {...params} label="What was it for?" autoFocus error={!!errors.name} helperText={errors.name} inputProps={{ ...params.inputProps, "data-testid": "opex-name", maxLength: 120 }} />
            )}
          />

          <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
            <TextField
              label={form.kind === "allocated" ? "Total paid" : form.kind === "recurring" && form.isVariable ? "Usual amount (starting estimate)" : "Amount"}
              value={form.amount}
              onChange={(e) => set("amount", e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && save(false)}
              inputRef={amountRef}
              inputProps={{ inputMode: "decimal", "data-testid": "opex-amount" }}
              InputProps={{ startAdornment: <Box component="span" sx={{ color: C.muted, mr: 0.5 }}>$</Box> }}
              error={!!errors.amount}
              helperText={errors.amount || (lastAmount ? `Last time: ${money(lastAmount.amount)}` : amount.ok && amount.cents < 0 ? "A credit: it lowers the month's total." : " ")}
              fullWidth
            />
            {form.kind !== "recurring" && (
              <TextField
                label={form.kind === "allocated" ? "Purchase date" : "Date"}
                type="date"
                value={form.date}
                onChange={(e) => set("date", e.target.value)}
                InputLabelProps={{ shrink: true }}
                inputProps={{ "data-testid": "opex-date", min: `${me.recordsStart}-01` }}
                error={!!errors.date}
                helperText={errors.date || " "}
                fullWidth
              />
            )}
          </Stack>

          <TextField
            select
            label="Category"
            value={form.categoryId}
            onChange={(e) => set("categoryId", Number(e.target.value))}
            error={!!errors.categoryId}
            helperText={errors.categoryId}
            SelectProps={{ MenuProps: { disablePortal: false } }}
            inputProps={{ "data-testid": "opex-category" }}
          >
            {active.map((c) => (
              <MenuItem key={c.id} value={c.id}>
                {c.name}
              </MenuItem>
            ))}
          </TextField>

          {form.kind === "one_time" && (
            <FormControlLabel
              control={<Checkbox checked={form.excludeFromTypical} onChange={(e) => set("excludeFromTypical", e.target.checked)} />}
              label={
                <Box>
                  <Typography sx={{ fontSize: 14 }}>Exclude from typical operating cost</Typography>
                  <Muted sx={{ fontSize: 12 }}>For something unusual (a roof repair). It still counts in its month.</Muted>
                </Box>
              }
            />
          )}

          {form.kind === "recurring" && (
            <>
              <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
                <TextField select label="How often" value={form.frequency} onChange={(e) => set("frequency", e.target.value as ExpenseForm["frequency"])} fullWidth>
                  {Object.entries(FREQUENCY_LABEL).map(([k, v]) => (
                    <MenuItem key={k} value={k}>
                      {v}
                    </MenuItem>
                  ))}
                </TextField>
                <TextField
                  label="A payment date"
                  type="date"
                  value={form.firstDate}
                  onChange={(e) => set("firstDate", e.target.value)}
                  InputLabelProps={{ shrink: true }}
                  helperText={errors.firstDate || "The next one, or one already paid"}
                  error={!!errors.firstDate}
                  fullWidth
                />
              </Stack>
              <FormControlLabel
                control={<Checkbox checked={form.isVariable} onChange={(e) => set("isVariable", e.target.checked)} />}
                label={
                  <Box>
                    <Typography sx={{ fontSize: 14 }}>The amount changes each time</Typography>
                    <Muted sx={{ fontSize: 12 }}>Hourly wages, electricity... It is estimated until you enter what was paid.</Muted>
                  </Box>
                }
              />
              {form.isVariable && (
                <TextField select label="Estimate it as" value={form.estimateMethod} onChange={(e) => set("estimateMethod", e.target.value as ExpenseForm["estimateMethod"])}>
                  {(["average3", "latest", "manual"] as const).map((k) => (
                    <MenuItem key={k} value={k}>
                      {ESTIMATE_LABEL[k]}
                    </MenuItem>
                  ))}
                </TextField>
              )}
              {amount.ok && <Muted>About {money(monthlyFromAmount(amount.cents, form.frequency))} a month.</Muted>}
            </>
          )}

          {form.kind === "allocated" && (
            <>
              <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
                <TextField
                  label="Spread over (months)"
                  value={form.allocationMonths}
                  onChange={(e) => set("allocationMonths", e.target.value.replace(/[^0-9]/g, ""))}
                  inputProps={{ inputMode: "numeric" }}
                  error={!!errors.allocationMonths}
                  helperText={errors.allocationMonths || " "}
                  fullWidth
                />
                <TextField
                  label="First month"
                  type="month"
                  value={form.allocationStartMonth || startMonth}
                  onChange={(e) => set("allocationStartMonth", e.target.value)}
                  InputLabelProps={{ shrink: true }}
                  error={!!errors.allocationStartMonth}
                  helperText={errors.allocationStartMonth || "Usually the month of purchase"}
                  fullWidth
                />
              </Stack>
              {parts.length > 0 && startMonth && (
                <Muted>
                  {money(parts[0])} a month{parts[0] !== parts[parts.length - 1] ? ` (the last ones ${money(parts[parts.length - 1])})` : ""}, {monthLabel(startMonth)} to {monthLabel(addMonths(startMonth, parts.length - 1))}.
                </Muted>
              )}
            </>
          )}

          <Box>
            <Button size="small" onClick={() => setMore((m) => !m)} sx={{ textTransform: "none", px: 0 }}>
              {more ? "Fewer details" : form.kind === "recurring" ? "Start, end, paid to, notes" : "Paid to, notes"}
            </Button>
            <Collapse in={more}>
              <Stack spacing={2} sx={{ pt: 1 }}>
                {form.kind === "recurring" && (
                  <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
                    <TextField
                      label="Counting from"
                      type="date"
                      value={form.startDate}
                      onChange={(e) => set("startDate", e.target.value)}
                      InputLabelProps={{ shrink: true }}
                      helperText="Already paying it? An earlier date counts it in the normal monthly cost now."
                      fullWidth
                    />
                    <TextField label="Ends on (optional)" type="date" value={form.endDate} onChange={(e) => set("endDate", e.target.value)} InputLabelProps={{ shrink: true }} error={!!errors.endDate} helperText={errors.endDate || " "} fullWidth />
                  </Stack>
                )}
                <TextField label="Paid to" value={form.vendor} onChange={(e) => set("vendor", e.target.value)} inputProps={{ maxLength: 120 }} />
                <TextField label="Notes" value={form.notes} onChange={(e) => set("notes", e.target.value)} multiline minRows={2} inputProps={{ maxLength: 2000 }} />
              </Stack>
            </Collapse>
          </Box>
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2, flexWrap: "wrap", gap: 1 }}>
        <Button onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        {form.kind === "one_time" && (
          <Button onClick={() => save(true)} disabled={busy} data-testid="opex-save-another">
            Save and add another
          </Button>
        )}
        <Button variant="contained" onClick={() => save(false)} disabled={busy} data-testid="opex-save" disableElevation>
          Save
        </Button>
      </DialogActions>
    </Dialog>
  );
};
