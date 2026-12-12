// Release 4: adding or editing an invoice in Purchasing (decision R4-1: the same rules as the Invoice Tracker, through
// the same service). The vendor is chosen from Purchasing's vendors; lines need a SKU, quantity and price; money is
// typed as text and sent as whole cents. An edit sends only what changed, with the save stamp it loaded, so a change
// someone made meanwhile is never overwritten. Once receiving has started the vendor, lines, shipment status and item
// check are locked (decision R4-4); items that arrived but weren't on the invoice are added on its receiving page.
// When the due date typed on a new invoice and the vendor's terms give different dates, the server refuses the first
// save with both dates (decision R2-4); the form then asks which one the schedule uses and sends the answer.
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Box, Button, Checkbox, FormControlLabel, IconButton, Radio, RadioGroup, TextField, Typography } from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import DeleteOutlineIcon from "@mui/icons-material/DeleteOutline";
import { SideDrawer, formatCents, tokens } from "../../ui";
import { toApiError, type ApiError } from "../../http";
import { DateInput, FormGrid, MoneyInput, SelectField, TextInput } from "../../shared/fields";
import { LoadingState, SaveError } from "../../shared/states";
import { formatDate, todayIso } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { VendorPicker, type VendorOption } from "../VendorPicker";
import { ITEM_CHECK_STATUSES, SHIPMENT_STATUSES, entryApi, type EntryInvoice } from "./entryApi";
import {
  LOCKED_WORDS,
  billComparison,
  changesFrom,
  check,
  draftOf,
  emptyDraft,
  lineTotalCents,
  listWords,
  madeUpNumber,
  newLine,
  totals,
  type Draft,
  type LineDraft,
} from "./entryForm";

export type FormTarget = { kind: "new" } | { kind: "edit"; invoiceId: number };

/** The two dates of a refused first save (due_date_choice_needed), as the server sends them. */
interface DueDateAsk {
  typedDueDate: string;
  termsLabel: string;
  termsDueDates: Array<{ dueDate: string | null; dueNote: string | null }>;
}

const dueAskOf = (e: ApiError): DueDateAsk | null => {
  const b = e.body;
  if (e.code !== "due_date_choice_needed" || typeof b.typedDueDate !== "string" || typeof b.termsLabel !== "string" || !Array.isArray(b.termsDueDates)) return null;
  return { typedDueDate: b.typedDueDate, termsLabel: b.termsLabel, termsDueDates: b.termsDueDates as DueDateAsk["termsDueDates"] };
};

const termsDates = (a: DueDateAsk): string => a.termsDueDates.map((r) => (r.dueDate ? formatDate(r.dueDate) : r.dueNote || "No date yet")).join(", ");

// Changing any of these can change either date, so an answer given before no longer applies.
const DUE_DATE_INPUTS: Array<keyof Draft> = ["vendorId", "orderDate", "dueDate", "shipmentStatus", "receivedDate"];

export function InvoiceFormDrawer({
  open,
  target,
  onClose,
  onSaved,
}: {
  open: boolean;
  target: FormTarget;
  onClose: () => void;
  onSaved: (invoice: EntryInvoice) => void;
}) {
  const isNew = target.kind === "new";
  const invoiceId = target.kind === "edit" ? target.invoiceId : null;
  const [loaded, setLoaded] = useState<EntryInvoice | null>(null);
  const [loadError, setLoadError] = useState<ApiError | null>(null);
  const [draft, setDraft] = useState<Draft>(() => emptyDraft(todayIso()));
  const [vendor, setVendor] = useState<VendorOption | null>(null);
  const [shown, setShown] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const [dirty, setDirty] = useState(false);
  const [dueAsk, setDueAsk] = useState<DueDateAsk | null>(null);
  const [dueChoice, setDueChoice] = useState<"" | "typed" | "terms">("");
  const dueAskRef = useRef<HTMLDivElement | null>(null);

  // The question appears at the top of the panel; bring it into view when it is asked.
  useEffect(() => {
    if (dueAsk) dueAskRef.current?.scrollIntoView({ block: "nearest" });
  }, [dueAsk]);

  const load = useCallback(async () => {
    if (invoiceId === null) return;
    setLoaded(null);
    setLoadError(null);
    setError(null);
    setShown({});
    try {
      const inv = await entryApi.invoice(invoiceId);
      setLoaded(inv);
      setDraft(draftOf(inv));
      setVendor(inv.vendorId ? { id: inv.vendorId, name: inv.vendorName ?? `Vendor ${inv.vendorId}`, vendorCode: "" } : null);
      setDirty(false);
    } catch (e) {
      setLoadError(toApiError(e));
    }
  }, [invoiceId]);

  useOpenReset(open, () => {
    setShown({});
    setError(null);
    setBusy(false);
    setDirty(false);
    setDueAsk(null);
    setDueChoice("");
    if (isNew) {
      setLoaded(null);
      setLoadError(null);
      setDraft(emptyDraft(todayIso()));
      setVendor(null);
    }
  });
  useEffect(() => {
    if (open && !isNew) void load();
  }, [open, isNew, load]);

  const locked = new Set(loaded?.lockedFields ?? []);
  const set = (changes: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...changes }));
    setDirty(true);
    // The bill's total and its reason stop showing a problem once they are typed again (Release 5.2).
    const retyped = (["billTotal", "billReason"] as const).filter((k) => k in changes);
    if (retyped.length) setShown((s) => Object.fromEntries(Object.entries(s).filter(([k]) => !retyped.includes(k as "billTotal" | "billReason"))));
    if (DUE_DATE_INPUTS.some((k) => k in changes)) {
      setDueAsk(null);
      setDueChoice("");
    }
  };
  const setLine = (key: string, changes: Partial<LineDraft>) => set({ lines: draft.lines.map((l) => (l.key === key ? { ...l, ...changes, itemName: changes.sku !== undefined ? null : l.itemName } : l)) });
  const t = totals(draft);
  // Release 5.2: the bill's total against what the items add up to (quiet words here; the alert is on the invoice page).
  const billBefore = loaded?.billTotalCents ?? null;
  const bill = billComparison(draft, t.totalCents);
  const billChanged = !isNew && bill !== null && bill.billCents !== billBefore;
  const checked = check(draft, { isNew, billBefore });
  const changes = !isNew && loaded && checked.body ? changesFrom(checked.body, loaded) : null;
  const nothingChanged = !isNew && changes !== null && Object.keys(changes).length === 0;
  const problem = (key: string) => shown[key];

  const save = async () => {
    if (!checked.body) {
      setShown(checked.problems);
      return;
    }
    setShown({});
    setBusy(true);
    setError(null);
    try {
      const body = dueAsk && dueChoice ? { ...checked.body, dueDateChoice: dueChoice } : checked.body;
      const res = isNew ? await entryApi.create(body) : await entryApi.update(invoiceId as number, changes ?? {});
      setDirty(false);
      onSaved(res.invoice);
      onClose();
    } catch (e) {
      const err = toApiError(e, { write: true });
      const ask = isNew ? dueAskOf(err) : null;
      if (ask) {
        // Nothing was saved: ask which date to use, then the next "Add invoice" sends the answer.
        setDueAsk(ask);
        setDueChoice("");
      } else {
        setError(err);
      }
    } finally {
      setBusy(false);
    }
  };

  const stale = error?.code === "STALE_INVOICE";
  const title = isNew ? "New invoice" : "Edit invoice";
  const subtitle = loaded ? `Invoice ${loaded.invoiceNumber}${loaded.vendorName ? ` · ${loaded.vendorName}` : ""}` : undefined;

  let content;
  if (!isNew && loadError) {
    content = (
      <Alert severity="error" role="alert" action={<Button color="inherit" size="small" onClick={() => void load()}>Try again</Button>}>
        {loadError.status === 404 ? "This invoice was not found." : loadError.message}
      </Alert>
    );
  } else if (!isNew && !loaded) {
    content = <LoadingState label="Loading invoice" />;
  } else if (loaded?.isArchived) {
    content = <Alert severity="info">This invoice is archived. Restore it to change it.</Alert>;
  } else {
    content = (
      <>
        <SaveError error={error} />
        {isNew && dueAsk && (
          <Alert ref={dueAskRef} severity="warning" sx={{ mb: 2 }} role="alert" data-testid="due-date-choice">
            <Typography sx={{ fontWeight: 600, mb: 0.5 }}>Which due date should the payment schedule use?</Typography>
            <Typography variant="body2">
              The due date you typed and this vendor&apos;s payment terms give different dates. Choose one, then click &quot;Add invoice&quot; again.
            </Typography>
            <RadioGroup aria-label="Which due date" value={dueChoice} onChange={(e) => setDueChoice(e.target.value as "typed" | "terms")}>
              <FormControlLabel value="typed" control={<Radio size="small" />} label={`The due date on the invoice: ${formatDate(dueAsk.typedDueDate)}`} />
              <FormControlLabel value="terms" control={<Radio size="small" />} label={`The vendor's terms (${dueAsk.termsLabel}): ${termsDates(dueAsk)}`} />
            </RadioGroup>
          </Alert>
        )}
        {stale && (
          <Alert severity="warning" sx={{ mb: 2 }} action={<Button color="inherit" size="small" onClick={() => void load()}>Load the saved invoice</Button>}>
            Someone saved this invoice after you opened it. Load what is saved now, then make your change again.
          </Alert>
        )}
        {locked.size > 0 && (
          <Alert severity="info" sx={{ mb: 2 }} data-testid="receiving-locks">
            Receiving has started for this invoice, so its {listWords([...locked].map((f) => LOCKED_WORDS[f]))} can&apos;t change. Items that arrived but
            weren&apos;t on the invoice are added on its receiving page with &quot;Add items found later&quot;.
          </Alert>
        )}
        <FormGrid>
          <Box className="span">
            <VendorPicker
              value={vendor}
              onChange={(v) => {
                setVendor(v);
                set({ vendorId: v ? v.id : null });
              }}
              required
              disabled={locked.has("vendor")}
              helperText={problem("vendor") ?? (loaded?.vendorStatus === "inactive" ? "This vendor is inactive. Choose an active vendor to save." : undefined)}
            />
          </Box>
          <Box>
            {isNew && draft.noNumber ? (
              // Dec 12: the server makes the number; what was typed is kept in case the box is unticked.
              <TextInput
                label="Invoice number"
                value={madeUpNumber(draft.orderDate) ?? "From the order date"}
                onChange={() => undefined}
                disabled
                helperText="Made when you save. If this vendor already has one with this order date, it ends in -2, -3 and so on."
                inputProps={{ "data-testid": "made-up-number" }}
              />
            ) : (
              <TextInput label="Invoice number" required value={draft.invoiceNumber} onChange={(v) => set({ invoiceNumber: v })} error={Boolean(problem("invoiceNumber"))} helperText={problem("invoiceNumber")} inputProps={{ maxLength: 255 }} />
            )}
            {isNew && (
              <FormControlLabel
                sx={{ mt: 0.5 }}
                control={<Checkbox size="small" checked={draft.noNumber} onChange={(e) => set({ noNumber: e.target.checked })} />}
                label={<Typography variant="body2">The vendor gave no invoice number</Typography>}
              />
            )}
          </Box>
          <DateInput label="Order date" required value={draft.orderDate} onChange={(v) => set({ orderDate: v })} error={Boolean(problem("orderDate"))} helperText={problem("orderDate")} />
          {isNew ? (
            <DateInput
              label="Due date on the invoice"
              value={draft.dueDate}
              onChange={(v) => set({ dueDate: v })}
              error={Boolean(problem("dueDate"))}
              helperText={problem("dueDate") ?? "Leave empty if none. The payment schedule is set up from the vendor's terms."}
            />
          ) : (
            <TextInput label="Due date on the invoice" value={draft.dueDate || "None"} onChange={() => undefined} disabled helperText="Due dates are changed in the payment schedule." />
          )}
          <SelectField label="Shipment" value={draft.shipmentStatus} onChange={(v) => set({ shipmentStatus: v })} options={SHIPMENT_STATUSES} disabled={locked.has("shipmentStatus")} />
          <SelectField label="Item check" value={draft.itemCheckStatus} onChange={(v) => set({ itemCheckStatus: v })} options={ITEM_CHECK_STATUSES} disabled={locked.has("itemCheckStatus")} />
          {draft.shipmentStatus === "received" ? (
            <DateInput label="Received on" required value={draft.receivedDate} onChange={(v) => set({ receivedDate: v })} error={Boolean(problem("receivedDate"))} helperText={problem("receivedDate")} />
          ) : (
            <Box sx={{ display: { xs: "none", sm: "block" } }} aria-hidden />
          )}
          <MoneyInput label="Shipping" value={draft.shipping} onChange={(v) => set({ shipping: v })} error={Boolean(problem("shipping"))} />
          <MoneyInput label="Other charges" value={draft.misc} onChange={(v) => set({ misc: v })} error={Boolean(problem("misc"))} />
          <TextInput className="span" label="Tracking" value={draft.trackingInfo} onChange={(v) => set({ trackingInfo: v })} inputProps={{ maxLength: 4000 }} />
          <TextInput className="span" label="Notes" value={draft.notes} onChange={(v) => set({ notes: v })} multiline minRows={2} inputProps={{ maxLength: 5000 }} />
        </FormGrid>

        <Box sx={{ mt: 2 }}>
          <FormGrid>
            <MoneyInput
              label="Invoice total (from the bill)"
              required={isNew || billBefore !== null}
              value={draft.billTotal}
              onChange={(v) => set({ billTotal: v })}
              error={Boolean(problem("billTotal"))}
              helperText={
                problem("billTotal") ?? (isNew || billBefore !== null ? "What the vendor's invoice says. Items can be added later." : "None typed yet. Add it if you have the bill.")
              }
              inputProps={{ "data-testid": "bill-total" }}
            />
            {billChanged ? (
              <TextInput
                label={billBefore === null ? "Why add the bill's total now" : "Why the bill's total changed"}
                required
                value={draft.billReason}
                onChange={(v) => set({ billReason: v })}
                error={Boolean(problem("billReason"))}
                helperText={problem("billReason") ?? (billBefore === null ? "Kept with the invoice's history." : `Was ${formatCents(billBefore)}. Kept with the invoice's history.`)}
                inputProps={{ maxLength: 500, "data-testid": "bill-reason" }}
              />
            ) : (
              <Box sx={{ display: { xs: "none", sm: "block" } }} aria-hidden />
            )}
          </FormGrid>
        </Box>

        <Typography variant="subtitle2" component="h3" sx={{ mt: 3, mb: 1 }}>
          Items
        </Typography>
        <Box sx={{ display: "grid", gap: 1.5 }} role="list" aria-label="Invoice lines">
          {draft.lines.map((l, i) => {
            const lineTotal = lineTotalCents(l);
            const lockedLine = locked.has("items");
            return (
              <Box key={l.key} role="listitem" sx={{ display: "grid", gap: 1, gridTemplateColumns: { xs: "1fr 1fr", sm: "2fr 1fr 1.2fr auto" }, alignItems: "start", p: 1, border: `1px solid ${tokens.color.line}`, borderRadius: `${tokens.radius}px` }}>
                <Box sx={{ gridColumn: { xs: "1 / -1", sm: "auto" } }}>
                  <TextField
                    label={`Line ${i + 1} SKU`}
                    size="small"
                    fullWidth
                    value={l.sku}
                    onChange={(e) => setLine(l.key, { sku: e.target.value })}
                    disabled={lockedLine}
                    error={Boolean(problem(`line:${l.key}:sku`))}
                    helperText={problem(`line:${l.key}:sku`) ?? (l.itemName || (l.sku.trim() ? "The name is filled in from the product when saved." : " "))}
                    inputProps={{ maxLength: 255 }}
                  />
                </Box>
                <TextField
                  label="Quantity"
                  size="small"
                  value={l.quantity}
                  onChange={(e) => setLine(l.key, { quantity: e.target.value })}
                  disabled={lockedLine}
                  error={Boolean(problem(`line:${l.key}:quantity`))}
                  helperText={problem(`line:${l.key}:quantity`) ?? " "}
                  inputProps={{ inputMode: "numeric" }}
                />
                <MoneyInput
                  label="Unit price"
                  value={l.price}
                  onChange={(v) => setLine(l.key, { price: v })}
                  disabled={lockedLine}
                  error={Boolean(problem(`line:${l.key}:price`))}
                  helperText={problem(`line:${l.key}:price`) ?? (lineTotal !== null ? `Line ${formatCents(lineTotal)}` : " ")}
                />
                {!lockedLine && (
                  <IconButton aria-label={`Remove line ${i + 1}`} onClick={() => set({ lines: draft.lines.filter((x) => x.key !== l.key) })} sx={{ mt: 0.5 }}>
                    <DeleteOutlineIcon />
                  </IconButton>
                )}
                {l.addedLater && (
                  <Typography variant="caption" sx={{ gridColumn: "1 / -1", color: tokens.color.muted }}>
                    Added later, after receiving.
                  </Typography>
                )}
              </Box>
            );
          })}
        </Box>
        {!locked.has("items") && (
          <Button startIcon={<AddIcon />} size="small" sx={{ mt: 1 }} onClick={() => set({ lines: [...draft.lines, newLine()] })}>
            Add line
          </Button>
        )}

        <Box sx={{ mt: 2, p: 1.5, bgcolor: tokens.color.surface, border: `1px solid ${tokens.color.line}`, borderRadius: `${tokens.radius}px`, display: "grid", gap: 0.5 }} aria-label="Totals">
          {[
            ["Items", t.itemsCents],
            ["Shipping", t.shippingCents],
            ["Other charges", t.miscCents],
          ].map(([label, cents]) => (
            <Box key={label as string} sx={{ display: "flex", justifyContent: "space-between", typography: "body2" }}>
              <span>{label}</span>
              <span>{formatCents(cents as number)}</span>
            </Box>
          ))}
          <Box sx={{ display: "flex", justifyContent: "space-between", fontWeight: 600 }}>
            <span>{bill ? "Items, shipping and other charges" : "Total"}</span>
            <span data-testid="form-total">{formatCents(t.totalCents)}</span>
          </Box>
          {bill && (
            <>
              <Box sx={{ display: "flex", justifyContent: "space-between", fontWeight: 600 }}>
                <span>Invoice total (from the bill)</span>
                <span data-testid="form-bill-total">{formatCents(bill.billCents)}</span>
              </Box>
              <Typography variant="body2" sx={{ color: tokens.color.muted }} data-testid="form-bill-compare">
                {bill.differenceCents === 0
                  ? "The items add up to the bill's total."
                  : bill.differenceCents < 0
                    ? `Items still to add: ${formatCents(-bill.differenceCents)}.`
                    : `The items come to ${formatCents(bill.differenceCents)} more than the bill.`}
                {bill.differenceCents !== 0 && " The bill's total is what is owed. If they still differ once the shipment is received and checked, the invoice is marked to check."}
              </Typography>
            </>
          )}
        </Box>
        {Object.keys(shown).length > 0 && (
          <Alert severity="warning" sx={{ mt: 2 }} role="alert">
            Fix the highlighted fields, then save again.
          </Alert>
        )}
      </>
    );
  }

  const canSave = !busy && (isNew ? !(dueAsk && !dueChoice) : loaded !== null && !loaded.isArchived && !nothingChanged);
  return (
    <SideDrawer
      open={open}
      title={title}
      subtitle={subtitle}
      dirty={dirty && !busy}
      onClose={onClose}
      width={760}
      actions={
        <Button variant="contained" disabled={!canSave} onClick={save}>
          {busy ? "Saving…" : isNew ? "Add invoice" : nothingChanged ? "No changes" : "Save changes"}
        </Button>
      }
    >
      {content}
    </SideDrawer>
  );
}
