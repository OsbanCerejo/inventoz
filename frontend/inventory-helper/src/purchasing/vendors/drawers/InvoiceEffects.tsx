// What editing or deleting an agreement does to the vendor's invoices, worked out by the server: the ones that get new
// due dates (now and after), and the ones that keep theirs, with why.
import { Box, Typography } from "@mui/material";
import { formatCents, tokens } from "../../ui";
import { formatDate } from "../../shared/dates";
import type { AgreementEditLine, AgreementEffects } from "../types";

const linesText = (lines: AgreementEditLine[]): string =>
  lines.length
    ? lines.map((l) => `${formatCents(l.amountCents)} ${l.dueDate ? `due ${formatDate(l.dueDate)}` : "with no due date yet"}${l.overLimit ? " (over the credit limit)" : ""}`).join("; ")
    : "nothing open";

export function InvoiceEffects({ result }: { result: AgreementEffects }) {
  const kind = result.agreement.kind;
  const moves = kind === "terms" || kind === "credit_facility";
  const n = result.invoices.length;
  return (
    <>
      {moves && (
        <Box>
          <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
            {n === 0 ? "Due dates" : n === 1 ? "1 invoice gets new due dates" : `${n} invoices get new due dates`}
          </Typography>
          {kind === "credit_facility" && result.creditLimit && !result.creditLimit.ruleOn ? (
            <Typography variant="body2">The credit-limit rule is off in Purchasing Settings, so no due dates change.</Typography>
          ) : n === 0 ? (
            <Typography variant="body2">No invoice&apos;s due dates change.</Typography>
          ) : (
            <Box sx={{ display: "grid", gap: 1 }}>
              {result.invoices.map((i) => (
                <Box key={i.invoiceId} sx={{ p: 1.25, border: `1px solid ${tokens.color.line}`, borderRadius: `${tokens.radius}px` }}>
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    Invoice {i.invoiceNumber}
                    {i.orderDate ? `, ordered ${formatDate(i.orderDate)}` : ""}
                  </Typography>
                  <Typography variant="body2" sx={{ color: tokens.color.muted }}>
                    Now: {linesText(i.before)}
                  </Typography>
                  <Typography variant="body2">After: {linesText(i.after)}</Typography>
                </Box>
              ))}
            </Box>
          )}
        </Box>
      )}
      {result.leftAlone.length > 0 && (
        <Box>
          <Typography variant="subtitle2" sx={{ mb: 0.5 }}>
            These keep their dates
          </Typography>
          <Box component="ul" sx={{ m: 0, pl: 2.5 }}>
            {result.leftAlone.map((l) => (
              <li key={l.invoiceId}>
                <Typography variant="body2">
                  Invoice {l.invoiceNumber}: {l.whyText}
                </Typography>
              </li>
            ))}
          </Box>
        </Box>
      )}
      {kind === "terms" && (
        <Typography variant="body2" sx={{ color: tokens.color.muted }}>
          Paid parts keep their dates. Invoices with a due date typed on them, or terms set just for them, don&apos;t use the vendor&apos;s terms and stay as they are.
        </Typography>
      )}
      {!moves && <Typography variant="body2">This kind of agreement doesn&apos;t change any invoice.</Typography>}
    </>
  );
}
