// "Show old data" (Release 5.1, decisions OD-1 to OD-11). Old = entered before the cut-off day (Dec 8, 2026, New York
// time), which is everything that came from the Invoice Tracker. One system-wide setting in Purchasing Settings decides
// whether lists, totals, reports and exports include it. Every scoped answer from the server carries
// `oldData: { hidden, before }`, and rows carry `old` when the server knows the cut-off. These pieces say so on screen.
import { Alert, Typography } from "@mui/material";
import { StatusChip, tokens } from "../ui";
import { formatDate, shortDay } from "./dates";

export interface OldDataScope {
  /** Old data is left out of this answer. */
  hidden: boolean;
  /** The cut-off day, "YYYY-MM-DD": entered before it = old. */
  before: string;
}

const DEFAULT_BEFORE = "2026-12-08";

/** The grey tag on an old row while old data is shown (OD-11). */
export function OldTag({ before }: { before?: string | null }) {
  const day = formatDate(before || DEFAULT_BEFORE);
  return <StatusChip tone="neutral" label={`Before ${shortDay(before)}`} title={`Entered before ${day}, from the Invoice Tracker`} />;
}

/** Above a list, total or report while old data is hidden (OD-8): says what is left out and where to change it. */
export function OldDataHiddenNote({ oldData, extra }: { oldData: OldDataScope | null | undefined; extra?: string }) {
  if (!oldData?.hidden) return null;
  return (
    <Alert severity="info" data-testid="old-data-hidden" sx={{ py: 0 }}>
      Old data is hidden: invoices entered before {formatDate(oldData.before)}, and payments that belong only to them, are left out here. Admins can
      show them again in Purchasing Settings.{extra ? ` ${extra}` : ""}
    </Alert>
  );
}

/** Under a search that matched only hidden old records (OD-9). */
export function HiddenSearchLine({
  count,
  oldData,
  noun = "invoice",
}: {
  count: number | null | undefined;
  oldData: OldDataScope | null | undefined;
  noun?: string;
}) {
  if (!oldData?.hidden || !count) return null;
  return (
    <Typography variant="body2" data-testid="old-data-search" sx={{ color: tokens.color.muted }}>
      {count} {noun}
      {count === 1 ? "" : "s"} from before {shortDay(oldData.before)} {count === 1 ? "matches" : "match"}; old data is hidden (Purchasing Settings).
    </Typography>
  );
}

/** On an old record's own page (OD-10): it opens by link, and says it is old. */
export function OldRecordNote({ old, oldData }: { old: boolean | undefined; oldData: OldDataScope | null | undefined }) {
  if (!old) return null;
  const day = shortDay(oldData?.before);
  return (
    <Alert severity="info" data-testid="old-record" sx={{ py: 0 }}>
      Entered before {day}.{oldData?.hidden ? " Old data is hidden in lists." : " It came from the Invoice Tracker."}
    </Alert>
  );
}
