// One dialog for every change to an expense. Normal edits start from today or a later date; "Correct past" changes
// history on purpose. Either way the server decides: a change that touches an ended month comes back asking for a
// reason (useSaver shows the before/after totals). Each mode sends one change to /expenses/:id/changes.
import { useEffect, useMemo, useState } from "react";
import { Alert, Box, Button, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, MenuItem, Stack, TextField, Typography, useMediaQuery } from "@mui/material";
import { addMonths, centsToInput, dateLabel, ESTIMATE_LABEL, FREQUENCY_LABEL, money, monthLabel, parseAmount, type Occurrence } from "./logic";
import { api, type ExpenseDetail, type Version } from "./api";
import { Muted } from "./ui";
import { useOpex } from "./core";
import { useSaver } from "./saving";

export type ChangeMode = "details" | "fromDate" | "correct" | "end" | "restart" | "respread" | "payment" | "delete" | "restore" | "removeVersion";

const TITLES: Record<ChangeMode, string> = {
  details: "Edit name and notes",
  fromDate: "Change from a date",
  correct: "Correct past",
  end: "End this expense",
  restart: "Restart this expense",
  respread: "Change the spread from a month",
  payment: "Payment",
  delete: "Delete this expense",
  restore: "Restore this expense",
  removeVersion: "Remove a planned change",
};

export const ChangeDialog = ({ open, mode, detail, occurrence, version, onClose }: { open: boolean; mode: ChangeMode; detail: ExpenseDetail; occurrence?: Occurrence | null; version?: Version | null; onClose: () => void }) => {
  const { me, categories } = useOpex();
  const full = useMediaQuery("(max-width:600px)");
  const { run, busy, dialog } = useSaver();
  const e = detail.expense;
  const s = detail.summary;
  const versions = e.versions;
  const firstVersion = versions[0];
  const activeCats = useMemo(() => categories.filter((c) => !c.archivedAt || c.id === s.categoryId), [categories, s.categoryId]);

  const [f, setF] = useState<Record<string, string | boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const set = (k: string, v: string | boolean) => {
    setF((x) => ({ ...x, [k]: v }));
    setError(null);
  };

  useEffect(() => {
    if (!open) return;
    setError(null);
    const current = versions.find((v) => v.effectiveFrom <= me.today && v.active) || versions.find((v) => v.active) || firstVersion;
    const v = version || (mode === "correct" ? firstVersion : current);
    const next = s.nextDate || me.today;
    const init: Record<string, string | boolean> = {
      name: e.name,
      vendor: e.vendor || "",
      notes: e.notes || "",
      excludeFromTypical: e.excludeFromTypical,
      effectiveFrom: mode === "fromDate" ? next : v.effectiveFrom,
      amount: centsToInput(v.amount),
      categoryId: String(v.categoryId ?? s.categoryId),
      frequency: v.frequency || "monthly",
      firstDate: v.firstDate || "",
      newRhythm: false,
      isVariable: !!v.isVariable,
      estimateMethod: v.estimateMethod || "average3",
      date: v.date || "",
      allocationMonths: String(v.allocationMonths || ""),
      allocationStartMonth: v.allocationStartMonth || "",
      fromMonth: addMonths(me.currentMonth, 1),
      endDate: s.endsOn || me.today,
      fromDate: me.today,
      reason: "",
      versionId: String(v.id),
      payAmount: occurrence && occurrence.entered ? centsToInput(occurrence.amount) : "",
      movedToDate: occurrence ? occurrence.date : "",
      skipped: occurrence ? occurrence.status === "skipped" : false,
      note: occurrence?.note || "",
    };
    setF(init);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode, version, occurrence, detail]);

  const str = (k: string) => String(f[k] ?? "");
  const amountOf = (k: string, opts: { allowNegative?: boolean; allowZero?: boolean } = {}) => {
    const r = parseAmount(str(k), opts);
    if (!r.ok) throw new Error(r.message);
    return r.text;
  };

  /** The change to send, with only what differs from the version it replaces. */
  const buildChange = (): Record<string, unknown> => {
    const v = versions.find((x) => String(x.id) === str("versionId")) || firstVersion;
    const diff: Record<string, unknown> = {};
    const amountText = () => amountOf("amount", { allowNegative: e.kind === "one_time", allowZero: !!f.isVariable });
    const pickRecurring = () => {
      if (str("amount") !== centsToInput(v.amount)) diff.amount = amountText();
      if (Number(str("categoryId")) !== v.categoryId) diff.categoryId = Number(str("categoryId"));
      if (!!f.isVariable !== !!v.isVariable) diff.isVariable = !!f.isVariable;
      if (f.isVariable && str("estimateMethod") !== (v.estimateMethod || "average3")) diff.estimateMethod = str("estimateMethod");
      if (str("frequency") !== v.frequency) diff.frequency = str("frequency");
      if (str("firstDate") && str("firstDate") !== v.firstDate) diff.firstDate = str("firstDate");
    };
    switch (mode) {
      case "details":
        return { type: "labels", name: str("name"), vendor: str("vendor"), notes: str("notes"), ...(e.kind === "one_time" ? { excludeFromTypical: !!f.excludeFromTypical } : {}) };
      case "fromDate":
        pickRecurring();
        if (f.newRhythm && !diff.firstDate) diff.firstDate = str("effectiveFrom");
        return { type: "version", effectiveFrom: str("effectiveFrom"), ...diff };
      case "correct":
        if (e.kind === "one_time") {
          const d: Record<string, unknown> = {};
          if (str("date") !== v.date) d.date = str("date");
          if (str("amount") !== centsToInput(v.amount)) d.amount = amountText();
          if (Number(str("categoryId")) !== v.categoryId) d.categoryId = Number(str("categoryId"));
          return { type: "one_time", ...d };
        }
        if (e.kind === "allocated") {
          const d: Record<string, unknown> = {};
          if (str("date") !== v.date) d.date = str("date");
          if (str("amount") !== centsToInput(v.amount)) d.amount = amountText();
          if (Number(str("allocationMonths")) !== v.allocationMonths) d.allocationMonths = Number(str("allocationMonths"));
          if (str("allocationStartMonth") !== v.allocationStartMonth) d.allocationStartMonth = str("allocationStartMonth");
          if (Number(str("categoryId")) !== v.categoryId) d.categoryId = Number(str("categoryId"));
          return { type: "respread_all", ...d };
        }
        pickRecurring();
        if (str("effectiveFrom") !== v.effectiveFrom) diff.effectiveFrom = str("effectiveFrom");
        return { type: "rewrite", versionId: v.id, ...diff };
      case "end":
        return { type: "end", endDate: f.removeEnd ? null : str("endDate") };
      case "restart":
        return { type: "restart", fromDate: str("fromDate"), firstDate: str("firstDate") || str("fromDate"), ...(str("amount") ? { amount: amountText() } : {}) };
      case "respread": {
        const d: Record<string, unknown> = { type: "respread", fromMonth: str("fromMonth") };
        const cur = versions[versions.length - 1];
        if (str("amount") !== centsToInput(cur.amount)) d.amount = amountText();
        if (Number(str("allocationMonths")) !== cur.allocationMonths) d.allocationMonths = Number(str("allocationMonths"));
        if (Number(str("categoryId")) !== cur.categoryId) d.categoryId = Number(str("categoryId"));
        return d;
      }
      case "payment": {
        const d: Record<string, unknown> = { type: "entry", scheduledDate: occurrence!.scheduledDate };
        const typed = str("payAmount").trim();
        const had = occurrence!.entered ? centsToInput(occurrence!.amount) : "";
        if (typed !== had) d.amount = typed ? amountOf("payAmount", { allowZero: true }) : null;
        const moved = str("movedToDate");
        if (moved !== occurrence!.date) d.movedToDate = moved === occurrence!.scheduledDate ? null : moved;
        if (!!f.skipped !== (occurrence!.status === "skipped")) d.skipped = !!f.skipped;
        if (str("note") !== (occurrence!.note || "")) d.note = str("note");
        return d;
      }
      case "removeVersion":
        return { type: "remove_version", versionId: version!.id };
      case "delete":
        return { type: "delete" };
      case "restore":
        return { type: "restore" };
      default:
        return {};
    }
  };

  const submit = async () => {
    let change: Record<string, unknown>;
    try {
      change = buildChange();
    } catch (err) {
      setError((err as Error).message);
      return;
    }
    if (Object.keys(change).length <= (mode === "payment" ? 2 : 1) && !["end", "delete", "restore", "removeVersion", "details"].includes(mode)) {
      setError("Nothing was changed.");
      return;
    }
    if ((mode === "delete" || mode === "restore") && !str("reason").trim()) {
      setError("Give a reason.");
      return;
    }
    const reasonUpFront = mode === "delete" || mode === "restore" ? str("reason").trim() : undefined;
    const ok = await run((reason) => api.change(e.id, e.rowVersion, change, reason ?? reasonUpFront), {
      success: mode === "delete" ? "Deleted. It can be restored from Expenses → Deleted." : "Saved.",
      title: mode === "correct" ? "Correct past" : "This changes ended months",
    });
    if (ok) onClose();
  };

  const categorySelect = (
    <TextField select label="Category" value={str("categoryId")} onChange={(ev) => set("categoryId", ev.target.value)} fullWidth>
      {activeCats.map((c) => (
        <MenuItem key={c.id} value={String(c.id)}>
          {c.name}
          {c.archivedAt ? " (archived)" : ""}
        </MenuItem>
      ))}
    </TextField>
  );
  const recurringFields = (
    <>
      <TextField label={f.isVariable ? "Starting estimate" : "Amount each time"} value={str("amount")} onChange={(ev) => set("amount", ev.target.value)} inputProps={{ inputMode: "decimal" }} fullWidth />
      {categorySelect}
      <FormControlLabel control={<Checkbox checked={!!f.isVariable} onChange={(ev) => set("isVariable", ev.target.checked)} />} label="The amount changes each time" />
      {!!f.isVariable && (
        <TextField select label="Estimate it as" value={str("estimateMethod")} onChange={(ev) => set("estimateMethod", ev.target.value)}>
          {(["average3", "latest", "manual"] as const).map((k) => (
            <MenuItem key={k} value={k}>
              {ESTIMATE_LABEL[k]}
            </MenuItem>
          ))}
        </TextField>
      )}
    </>
  );
  const rhythmFields = (
    <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
      <TextField select label="How often" value={str("frequency")} onChange={(ev) => set("frequency", ev.target.value)} fullWidth>
        {Object.entries(FREQUENCY_LABEL).map(([k, v]) => (
          <MenuItem key={k} value={k}>
            {v}
          </MenuItem>
        ))}
      </TextField>
      <TextField label="A payment date" type="date" value={str("firstDate")} onChange={(ev) => set("firstDate", ev.target.value)} InputLabelProps={{ shrink: true }} fullWidth />
    </Stack>
  );

  let body: JSX.Element | null = null;
  if (mode === "details") {
    body = (
      <>
        <TextField label="Name" value={str("name")} onChange={(ev) => set("name", ev.target.value)} inputProps={{ maxLength: 120 }} />
        <TextField label="Paid to" value={str("vendor")} onChange={(ev) => set("vendor", ev.target.value)} inputProps={{ maxLength: 120 }} />
        <TextField label="Notes" value={str("notes")} onChange={(ev) => set("notes", ev.target.value)} multiline minRows={2} />
        {e.kind === "one_time" && (
          <FormControlLabel control={<Checkbox checked={!!f.excludeFromTypical} onChange={(ev) => set("excludeFromTypical", ev.target.checked)} />} label="Exclude from typical operating cost" />
        )}
        <Muted>Names and notes are labels: changing them changes no amount in any month.</Muted>
      </>
    );
  } else if (mode === "fromDate") {
    body = (
      <>
        <Muted>From this date on; payments before it keep their amounts. A date in an ended month makes this a correction.</Muted>
        <TextField label="From" type="date" value={str("effectiveFrom")} onChange={(ev) => set("effectiveFrom", ev.target.value)} InputLabelProps={{ shrink: true }} inputProps={{ "data-testid": "opex-from-date" }} />
        {recurringFields}
        <FormControlLabel control={<Checkbox checked={!!f.newRhythm} onChange={(ev) => set("newRhythm", ev.target.checked)} />} label="Change how often or on which day it is paid" />
        {!!f.newRhythm && (
          <>
            {rhythmFields}
            <Muted>The new schedule starts with that payment date.</Muted>
          </>
        )}
      </>
    );
  } else if (mode === "correct") {
    body =
      e.kind === "recurring" ? (
        <>
          <Alert severity="info" sx={{ fontSize: 13 }}>
            Correct past changes the history as if it had always been this way. Months that have ended will show the corrected totals; you'll see the effect and give a reason.
          </Alert>
          <TextField select label="Which period" value={str("versionId")} onChange={(ev) => {
            const v = versions.find((x) => String(x.id) === ev.target.value);
            if (!v) return;
            setF((x) => ({ ...x, versionId: ev.target.value, effectiveFrom: v.effectiveFrom, amount: centsToInput(v.amount), categoryId: String(v.categoryId), frequency: v.frequency || "monthly", firstDate: v.firstDate || "", isVariable: v.isVariable, estimateMethod: v.estimateMethod || "average3" }));
          }}>
            {versions.filter((v) => v.active).map((v, i, list) => (
              <MenuItem key={v.id} value={String(v.id)}>
                From {dateLabel(v.effectiveFrom)}{list[i + 1] ? ` to ${dateLabel(list[i + 1].effectiveFrom)}` : ""}: {money(v.amount)} {v.frequency ? FREQUENCY_LABEL[v.frequency].toLowerCase() : ""}
              </MenuItem>
            ))}
          </TextField>
          <TextField label={str("versionId") === String(firstVersion.id) ? "Started on" : "From"} type="date" value={str("effectiveFrom")} onChange={(ev) => set("effectiveFrom", ev.target.value)} InputLabelProps={{ shrink: true }} />
          {recurringFields}
          {rhythmFields}
        </>
      ) : (
        <>
          <Alert severity="info" sx={{ fontSize: 13 }}>
            {e.kind === "allocated" ? "This spreads the purchase again from its first month." : "Changing a cost in an ended month is a correction: you'll see the effect and give a reason."}
          </Alert>
          <TextField label={e.kind === "allocated" ? "Purchase date" : "Date"} type="date" value={str("date")} onChange={(ev) => set("date", ev.target.value)} InputLabelProps={{ shrink: true }} />
          <TextField label={e.kind === "allocated" ? "Total paid" : "Amount"} value={str("amount")} onChange={(ev) => set("amount", ev.target.value)} inputProps={{ inputMode: "decimal" }} />
          {e.kind === "allocated" && (
            <Stack direction={{ xs: "column", sm: "row" }} spacing={2}>
              <TextField label="Months" value={str("allocationMonths")} onChange={(ev) => set("allocationMonths", ev.target.value.replace(/[^0-9]/g, ""))} fullWidth />
              <TextField label="First month" type="month" value={str("allocationStartMonth")} onChange={(ev) => set("allocationStartMonth", ev.target.value)} InputLabelProps={{ shrink: true }} fullWidth />
            </Stack>
          )}
          {categorySelect}
        </>
      );
  } else if (mode === "end") {
    body = (
      <>
        <TextField label="Last day it runs" type="date" value={str("endDate")} onChange={(ev) => set("endDate", ev.target.value)} InputLabelProps={{ shrink: true }} disabled={!!f.removeEnd} inputProps={{ "data-testid": "opex-end-date" }} />
        <Muted>Payments after this date stop. Planned changes after it are removed. An end date in an ended month is a correction.</Muted>
        {(s.endsOn || s.state === "ended") && <FormControlLabel control={<Checkbox checked={!!f.removeEnd} onChange={(ev) => set("removeEnd", ev.target.checked)} />} label="Remove the end date (keep it running)" />}
      </>
    );
  } else if (mode === "restart") {
    body = (
      <>
        <TextField label="Restart on" type="date" value={str("fromDate")} onChange={(ev) => set("fromDate", ev.target.value)} InputLabelProps={{ shrink: true }} />
        <TextField label="First payment date" type="date" value={str("firstDate") || str("fromDate")} onChange={(ev) => set("firstDate", ev.target.value)} InputLabelProps={{ shrink: true }} />
        <TextField label="Amount each time" value={str("amount")} onChange={(ev) => set("amount", ev.target.value)} inputProps={{ inputMode: "decimal" }} helperText="Leave as it was, or change it." />
      </>
    );
  } else if (mode === "respread") {
    const a = detail.allocation;
    body = (
      <>
        {a && <Muted>{money(a.allocated)} spread so far over {a.monthsDone} {a.monthsDone === 1 ? "month" : "months"}. From the month you choose, what is left is spread over the months left. Earlier months don't change.</Muted>}
        <TextField label="From" type="month" value={str("fromMonth")} onChange={(ev) => set("fromMonth", ev.target.value)} InputLabelProps={{ shrink: true }} />
        <TextField label="Total paid" value={str("amount")} onChange={(ev) => set("amount", ev.target.value)} inputProps={{ inputMode: "decimal" }} />
        <TextField label="Spread over (months, counted from the first month)" value={str("allocationMonths")} onChange={(ev) => set("allocationMonths", ev.target.value.replace(/[^0-9]/g, ""))} />
        {categorySelect}
      </>
    );
  } else if (mode === "payment" && occurrence) {
    body = (
      <>
        <Typography sx={{ fontSize: 14 }}>
          {occurrence.name}, due {dateLabel(occurrence.scheduledDate)}
          {occurrence.estimated && occurrence.estimate ? ` · estimated at ${money(occurrence.amount)} (${ESTIMATE_LABEL[occurrence.estimate.method as keyof typeof ESTIMATE_LABEL] || occurrence.estimate.method})` : ""}
        </Typography>
        <TextField
          label={occurrence.isVariable ? "Amount paid" : "Amount paid (if different)"}
          value={str("payAmount")}
          onChange={(ev) => set("payAmount", ev.target.value)}
          inputProps={{ inputMode: "decimal", "data-testid": "opex-pay-amount" }}
          helperText={occurrence.isVariable ? "Leave empty to keep it estimated." : `Normally ${money(occurrence.amount)}.`}
          autoFocus
        />
        <TextField label="Paid on" type="date" value={str("movedToDate")} onChange={(ev) => set("movedToDate", ev.target.value)} InputLabelProps={{ shrink: true }} helperText="Change it if it was paid on another day; it then counts in that day's month." />
        <FormControlLabel control={<Checkbox checked={!!f.skipped} onChange={(ev) => set("skipped", ev.target.checked)} />} label="Skipped (not paid this time)" />
        <TextField label="Note" value={str("note")} onChange={(ev) => set("note", ev.target.value)} inputProps={{ maxLength: 500 }} />
      </>
    );
  } else if (mode === "delete" || mode === "restore") {
    body = (
      <>
        <Muted>
          {mode === "delete"
            ? "It disappears from every month it was in, and the history keeps a record. It can be restored."
            : "It comes back in every month it was in, exactly as before."}
        </Muted>
        <TextField label="Reason" value={str("reason")} onChange={(ev) => set("reason", ev.target.value)} multiline minRows={2} inputProps={{ maxLength: 500, "data-testid": "opex-reason" }} autoFocus />
      </>
    );
  } else if (mode === "removeVersion" && version) {
    body = <Muted>Remove the change planned from {dateLabel(version.effectiveFrom)}? The expense continues as it was before it.</Muted>;
  }

  return (
    <>
      <Dialog open={open} onClose={busy ? undefined : onClose} fullScreen={full} maxWidth="sm" fullWidth aria-labelledby="opex-change-title">
        <DialogTitle id="opex-change-title">
          {mode === "payment" ? `Payment of ${monthLabel((occurrence?.date || me.today).slice(0, 7))}` : TITLES[mode]}
        </DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ pt: 1 }}>
            {body}
            {error && (
              <Box role="alert" sx={{ color: "#b3261e", fontSize: 14 }}>
                {error}
              </Box>
            )}
          </Stack>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="contained" color={mode === "delete" ? "error" : "primary"} onClick={submit} disabled={busy} disableElevation data-testid="opex-change-save">
            {mode === "delete" ? "Delete" : mode === "restore" ? "Restore" : mode === "removeVersion" ? "Remove" : "Save"}
          </Button>
        </DialogActions>
      </Dialog>
      {dialog}
    </>
  );
};
