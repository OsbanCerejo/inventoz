// For a vendor with a credit limit while "Credit limit decides what is due" is on (Release 5.5 Part B): money goes
// onto its oldest unpaid invoices first (CB-1), unless the vendor asked for an invoice to be paid (CB-7: "this invoice
// only", with a reason). Used by the payment, credit and "apply to invoices" forms. Invoices entered before Dec 1
// aren't covered (CB-8): money put on them stays there, as before. The logic is in creditRule.ts.
import { useCallback, useEffect, useState } from "react";
import { Alert, Box, Checkbox, FormControlLabel, Typography } from "@mui/material";
import { formatCents, tokens } from "../ui";
import { TextInput } from "../shared/fields";
import { useLoad } from "../shared/useLoad";
import { ledgerApi, type WhereMoneyGoes } from "./ledgerApi";
import type { CreditRule } from "./creditRule";

/**
 * The notice, the "this invoice only" tick box with its reason, and, while money goes oldest first, where the rest
 * (restCents) would go. `what` is "payment" or "credit". Nothing when the rule doesn't cover the vendor.
 */
export function CreditRuleBox({ rule, vendorId, restCents, what }: { rule: CreditRule; vendorId: number | null; restCents: number | null; what: "payment" | "credit" }) {
  if (!rule.active || !vendorId) return null;
  return (
    <Box sx={{ mb: 2 }}>
      <Alert severity="info" sx={{ mb: 1 }}>
        This vendor has a credit limit of {formatCents(rule.limitCents ?? 0)}. Its money goes onto the oldest unpaid invoices first, so what doesn&apos;t fit in the
        limit is paid first.
      </Alert>
      <FormControlLabel
        control={<Checkbox checked={rule.onlyThis} onChange={(e) => rule.setOnlyThis(e.target.checked)} />}
        label="Pay this invoice only (vendor asked)"
      />
      {rule.onlyThis ? (
        <Box sx={{ mt: 1 }}>
          <TextInput
            label="Reason"
            required
            value={rule.reason}
            onChange={rule.setReason}
            multiline
            minRows={2}
            helperText={`Why the vendor wants this paid first. Kept with the ${what}. The amounts you put on invoices below stay there.`}
            error={Boolean(rule.problem) && rule.reason.trim() !== ""}
          />
        </Box>
      ) : (
        <WhereMoneyGoesList vendorId={vendorId} restCents={restCents} what={what} />
      )}
    </Box>
  );
}

/** Asks the server where restCents would go, a moment after the amount stops changing. */
function WhereMoneyGoesList({ vendorId, restCents, what }: { vendorId: number; restCents: number | null; what: "payment" | "credit" }) {
  const [amount, setAmount] = useState<number | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setAmount(restCents !== null && restCents > 0 ? restCents : null), 300);
    return () => clearTimeout(t);
  }, [restCents]);
  const loader = useCallback(() => ledgerApi.whereMoneyGoes(vendorId, amount as number), [vendorId, amount]);
  const state = useLoad<WhereMoneyGoes>(amount ? loader : null);
  const data = state.data && state.data.active ? state.data : null;
  return (
    <Box sx={{ mt: 1 }} aria-live="polite">
      <Typography variant="subtitle2">Where this money goes</Typography>
      {!amount ? (
        <Typography variant="body2" sx={{ color: tokens.color.muted }}>
          Enter the amount to see which invoices it pays.
        </Typography>
      ) : state.error ? (
        <Typography variant="body2" sx={{ color: tokens.tone.bad.fg }}>
          Could not work out where it goes. It is still saved oldest first.
        </Typography>
      ) : !data ? (
        <Typography variant="body2" sx={{ color: tokens.color.muted }}>
          Working it out…
        </Typography>
      ) : (
        <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
          {data.to.map((t) => (
            <li key={t.invoiceId}>
              <Typography variant="body2">
                Invoice {t.invoiceNumber}: {formatCents(t.amountCents)}
                {t.paidInFull ? " (paid in full)" : ""}
              </Typography>
            </li>
          ))}
          {data.leftCents > 0 && (
            <li>
              <Typography variant="body2">
                Kept as {what === "credit" ? "credit" : "an advance"}: {formatCents(data.leftCents)}
              </Typography>
            </li>
          )}
          {!data.to.length && data.leftCents === 0 && (
            <li>
              <Typography variant="body2">Nothing open to pay.</Typography>
            </li>
          )}
        </Box>
      )}
    </Box>
  );
}
