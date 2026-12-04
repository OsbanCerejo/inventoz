// Actions on one invoice's schedule: place a hold (withholds from what is payable, never changes what is owed)
// and change the schedule of what is still open (extension, installments).
import { useState } from "react";
import { Box, Button, IconButton, Typography } from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import { SideDrawer, formatCents, tokens } from "../../ui";
import { DateInput, FormGrid, MoneyInput, SelectField, TextInput } from "../../shared/fields";
import { centsOf, centsToInput } from "../../shared/parse";
import { formatDate } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { ledgerApi } from "../ledgerApi";
import { HOLD_REASONS } from "../format";
import { useWrite } from "../useWrite";
import { NotMovedBanner, ReadOnlyWhen, WriteError } from "../LedgerNotice";
import type { InvoiceDetail } from "../types";

export function HoldDrawer({ open, invoice, onClose, onSaved }: { open: boolean; invoice: InvoiceDetail; onClose: () => void; onSaved: () => void }) {
  const form = useWrite(open, "credits.refunds_holds");
  const [line, setLine] = useState("");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  useOpenReset(open, () => {
    setLine("");
    setAmount("");
    setReason("");
    setNotes("");
  });
  const openLines = (invoice.obligations ?? []).filter((o) => o.openCents > 0);
  const lineOpen = line ? openLines.find((o) => String(o.id) === line)?.openCents ?? 0 : invoice.openCents ?? 0;
  const cents = centsOf(amount);
  const problem = !reason ? "Choose why." : cents === undefined || cents === 0 ? "Enter an amount, or leave it empty to hold everything open." : null;
  const save = async () => {
    const ok = await form.run((key) =>
      ledgerApi.placeHold(key, {
        invoiceId: invoice.invoiceId,
        ...(line ? { obligationId: Number(line) } : {}),
        ...(typeof cents === "number" ? { amountCents: cents } : {}),
        reason,
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      })
    );
    if (ok) {
      onSaved();
      onClose();
    }
  };
  return (
    <SideDrawer
      open={open}
      title="Place hold"
      subtitle={`Invoice ${invoice.invoiceNumber}. A hold keeps an amount from being paid; what is owed doesn't change.`}
      dirty={(line !== "" || amount !== "" || reason !== "" || notes !== "") && !form.busy && !form.locked}
      onClose={onClose}
      width={520}
      actions={
        <Button variant="contained" disabled={form.busy || form.locked || Boolean(problem)} onClick={save}>
          {form.busy ? "Saving…" : "Place hold"}
        </Button>
      }
    >
      <NotMovedBanner writeType="credits.refunds_holds" />
      {form.error?.code !== "not_moved_to_purchasing" && <WriteError error={form.error} writeType="credits.refunds_holds" />}
      <ReadOnlyWhen locked={form.locked}>
        <FormGrid>
          <Box className="span">
            <SelectField
              label="Hold on"
              value={line}
              onChange={setLine}
              emptyLabel={`The whole invoice (${formatCents(invoice.openCents ?? 0)} open)`}
              options={openLines.map((o) => ({ value: String(o.id), label: `Line ${o.seq}${o.dueDate ? `, due ${formatDate(o.dueDate)}` : ""} (${formatCents(o.openCents)} open)` }))}
            />
          </Box>
          <MoneyInput label="Amount to hold" value={amount} onChange={setAmount} helperText={`Empty: all of it (${formatCents(lineOpen)}).`} />
          <SelectField label="Why" required value={reason} onChange={setReason} emptyLabel="Choose a reason" options={HOLD_REASONS} />
          <Box className="span">
            <TextInput label="Notes" value={notes} onChange={setNotes} multiline minRows={2} />
          </Box>
        </FormGrid>
      </ReadOnlyWhen>
    </SideDrawer>
  );
}

interface Row {
  key: number;
  amount: string;
  dueDate: string;
}

export function ScheduleDrawer({ open, invoice, onClose, onSaved }: { open: boolean; invoice: InvoiceDetail; onClose: () => void; onSaved: () => void }) {
  const form = useWrite(open, null);
  const openLines = (invoice.obligations ?? []).filter((o) => o.openCents > 0);
  const remainder = openLines.reduce((s, o) => s + o.openCents, 0);
  const startRows = (): Row[] => openLines.map((o, i) => ({ key: i, amount: centsToInput(o.openCents), dueDate: o.dueDate ?? "" }));
  const [rows, setRows] = useState<Row[]>(startRows);
  const [reason, setReason] = useState("");
  const [nextKey, setNextKey] = useState(1000);
  useOpenReset(open, () => {
    setRows(startRows());
    setReason("");
  });
  const parsed = rows.map((r) => ({ cents: centsOf(r.amount), dueDate: r.dueDate }));
  const total = parsed.reduce((s, r) => s + (typeof r.cents === "number" ? r.cents : 0), 0);
  let problem: string | null = null;
  if (parsed.some((r) => typeof r.cents !== "number" || r.cents <= 0)) problem = "Every line needs an amount.";
  else if (parsed.some((r) => !/^\d{4}-\d{2}-\d{2}$/.test(r.dueDate))) problem = "Every line needs a due date.";
  else if (total !== remainder) problem = `The lines add up to ${formatCents(total)}; they must add up to the ${formatCents(remainder)} still open.`;
  else if (reason.trim().length < 3) problem = "Say why the schedule changes.";
  const dirty = reason !== "" || JSON.stringify(rows.map(({ amount, dueDate }) => ({ amount, dueDate }))) !== JSON.stringify(startRows().map(({ amount, dueDate }) => ({ amount, dueDate })));

  const save = async () => {
    const body = { reason: reason.trim(), rows: parsed.map((r) => ({ amountCents: r.cents as number, dueDate: r.dueDate })) };
    if (await form.run((key) => ledgerApi.reschedule(invoice.invoiceId, key, body))) {
      onSaved();
      onClose();
    }
  };
  const set = (i: number, patch: Partial<Row>) => setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));

  return (
    <SideDrawer
      open={open}
      title="Change schedule"
      subtitle={`Invoice ${invoice.invoiceNumber}: ${formatCents(remainder)} still open. Paid lines stay as they are.`}
      dirty={dirty && !form.busy}
      onClose={onClose}
      width={560}
      actions={
        <Button variant="contained" disabled={form.busy || Boolean(problem)} onClick={save}>
          {form.busy ? "Saving…" : "Save schedule"}
        </Button>
      }
    >
      <WriteError error={form.error} writeType={null} />
      <Box sx={{ display: "grid", gap: 1.5 }}>
        {rows.map((r, i) => (
          <Box key={r.key} sx={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 1, alignItems: "start" }}>
            <MoneyInput label={`Line ${i + 1} amount`} value={r.amount} onChange={(v) => set(i, { amount: v })} />
            <DateInput label={`Line ${i + 1} due`} value={r.dueDate} onChange={(v) => set(i, { dueDate: v })} />
            <IconButton aria-label={`Remove line ${i + 1}`} disabled={rows.length === 1} onClick={() => setRows((rs) => rs.filter((_, j) => j !== i))} sx={{ mt: 0.5 }}>
              <DeleteOutlineIcon fontSize="small" />
            </IconButton>
          </Box>
        ))}
        <Box>
          <Button
            size="small"
            startIcon={<AddIcon />}
            disabled={rows.length >= 120}
            onClick={() => {
              setRows((rs) => [...rs, { key: nextKey, amount: "", dueDate: "" }]);
              setNextKey((k) => k + 1);
            }}
          >
            Add line
          </Button>
        </Box>
        <FormGrid>
          <Box className="span">
            <TextInput label="Reason" required value={reason} onChange={setReason} helperText="e.g. vendor agreed to 3 installments." />
          </Box>
        </FormGrid>
        <Typography variant="body2" sx={{ color: problem ? tokens.tone.bad.fg : tokens.color.muted }} aria-live="polite">
          {problem ?? `New schedule: ${rows.length} ${rows.length === 1 ? "line" : "lines"} totalling ${formatCents(total)}.`}
        </Typography>
      </Box>
    </SideDrawer>
  );
}
