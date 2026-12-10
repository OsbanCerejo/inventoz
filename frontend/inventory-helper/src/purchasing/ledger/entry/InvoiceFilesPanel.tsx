// Release 4 (decision R4-5): an invoice's files in private storage, the same ones the Invoice Tracker shows: the
// invoice file and the payment proofs (the old ones were copied over before the opening). Opening one is recorded.
// A removal keeps the file and the reason for the history. Shown once invoice entry is open in Purchasing; before,
// files are added in the Invoice Tracker.
import { useCallback, useState } from "react";
import { Alert, Box, Button, LinearProgress, Typography } from "@mui/material";
import UploadFileIcon from "@mui/icons-material/UploadFile";
import { DataTable, SideDrawer, tokens, type Column } from "../../ui";
import { toApiError, type ApiError } from "../../http";
import { usePurchasingAccess } from "../../context";
import { useLoad } from "../../shared/useLoad";
import { ErrorState } from "../../shared/states";
import { Panel } from "../../shared/Panel";
import { ActionDrawer } from "../../shared/ActionDrawer";
import { SelectField } from "../../shared/fields";
import { formatDateTime } from "../../shared/dates";
import { openBlob } from "../../shared/download";
import { useOpenReset } from "../../shared/useOpenReset";
import { documentApi } from "../../vendors/vendorApi";
import { fileSize } from "../../vendors/format";
import type { PurchasingDocument } from "../../vendors/types";
import { entryApi, type InvoiceFileKind } from "./entryApi";

const KINDS: Array<{ value: InvoiceFileKind; label: string }> = [
  { value: "vendor_invoice", label: "Invoice file" },
  { value: "payment_proof", label: "Payment proof" },
  { value: "packing_slip", label: "Packing slip" },
];
/** The kinds the Invoice Tracker shows too (invoices/invoiceFiles.js); a packing slip is kept in Purchasing only. */
const SHOWN_IN_TRACKER = new Set<string>(["vendor_invoice", "payment_proof"]);
const kindLabel = (k: string) => KINDS.find((x) => x.value === k)?.label ?? k;
// The Invoice Tracker takes these; Purchasing's private storage checks the content too.
const ACCEPTED = ".pdf,.png,.jpg,.jpeg,.webp";
const MAX_BYTES = 20 * 1024 * 1024;

export function InvoiceFilesPanel({ invoiceId, archived }: { invoiceId: number; archived: boolean }) {
  const access = usePurchasingAccess();
  const mayRead = access.can("purchasingDocuments", "financial");
  const mayWrite = !archived && mayRead && access.write("invoices") && access.can("purchasingDocuments", "upload");
  const loader = useCallback(() => entryApi.files(invoiceId), [invoiceId]);
  const files = useLoad(mayRead ? loader : null);
  const [uploading, setUploading] = useState(false);
  const [removing, setRemoving] = useState<PurchasingDocument | null>(null);
  const [opening, setOpening] = useState<number | null>(null);
  const [openError, setOpenError] = useState<ApiError | null>(null);

  const open = async (d: PurchasingDocument) => {
    setOpening(d.id);
    setOpenError(null);
    try {
      openBlob(await documentApi.download(d.id), d.originalName, d.mimeType);
    } catch (e) {
      setOpenError(toApiError(e));
    } finally {
      setOpening(null);
    }
  };

  const columns: Column<PurchasingDocument>[] = [
    {
      key: "name",
      label: "File",
      render: (d) => (
        <Box sx={{ minWidth: 160 }}>
          <Typography variant="body2" sx={{ fontWeight: 600, overflowWrap: "anywhere" }}>
            {d.originalName}
          </Typography>
          <Typography variant="caption" sx={{ color: tokens.color.muted }}>
            {fileSize(d.sizeBytes)}
          </Typography>
        </Box>
      ),
    },
    { key: "kind", label: "Kind", render: (d) => kindLabel(d.kind) },
    { key: "when", label: "Added", render: (d) => <Box sx={{ whiteSpace: "nowrap" }}>{formatDateTime(d.uploadedAt)}</Box> },
    {
      key: "act",
      label: "",
      render: (d) => (
        <Box sx={{ display: "flex", gap: 0.5, justifyContent: "flex-end" }}>
          <Button size="small" disabled={opening === d.id} onClick={() => open(d)} aria-label={`Open ${d.originalName}`}>
            {opening === d.id ? "Opening…" : "Open"}
          </Button>
          {mayWrite && (
            <Button size="small" color="error" onClick={() => setRemoving(d)} aria-label={`Remove ${d.originalName}`}>
              Remove
            </Button>
          )}
        </Box>
      ),
    },
  ];

  return (
    <Panel
      title="Files"
      subtitle="The invoice file, payment proofs and packing slips. The Invoice Tracker shows the invoice file and payment proofs too."
      flush
      actions={
        mayWrite && (
          <Button size="small" variant="contained" startIcon={<UploadFileIcon />} onClick={() => setUploading(true)}>
            Add file
          </Button>
        )
      }
    >
      <Box sx={{ p: 1.5 }}>
        {!mayRead ? (
          <Alert severity="info">You don&apos;t have permission to open invoice files. Ask an administrator if you need it.</Alert>
        ) : (
          <>
            {openError && (
              <Alert severity="error" sx={{ mb: 1.5 }} onClose={() => setOpenError(null)} role="alert">
                {openError.message}
              </Alert>
            )}
            {files.error && <ErrorState error={files.error} onRetry={files.reload} title="The files could not be loaded." />}
            {!(files.error && !files.data) && (
              <DataTable
                caption="Files"
                rows={files.data?.items ?? []}
                columns={columns}
                rowKey={(d) => d.id}
                loading={files.loading && !files.data}
                empty={mayWrite ? "No files yet. Add the vendor's invoice, payment proofs and packing slips here." : "No files."}
              />
            )}
          </>
        )}
      </Box>
      <UploadFileDrawer open={uploading} invoiceId={invoiceId} onClose={() => setUploading(false)} onSaved={files.reload} />
      <ActionDrawer
        open={removing !== null}
        title="Remove file"
        subtitle={removing?.originalName}
        description={
          removing && SHOWN_IN_TRACKER.has(removing.kind)
            ? "The file is removed from this invoice here and in the Invoice Tracker. The file and the reason are kept for the history."
            : "The file is removed from this invoice. The file and the reason are kept for the history."
        }
        confirmLabel="Remove"
        danger
        reasonHelp="At least 5 characters. Kept in the invoice's history."
        onClose={() => setRemoving(null)}
        onConfirm={async (reason) => {
          if (removing) {
            await documentApi.remove(removing.id, reason);
            files.reload();
          }
        }}
      />
    </Panel>
  );
}

function UploadFileDrawer({ open, invoiceId, onClose, onSaved }: { open: boolean; invoiceId: number; onClose: () => void; onSaved: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [kind, setKind] = useState<"" | InvoiceFileKind>("");
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setFile(null);
    setKind("");
    setProgress(null);
    setError(null);
  });
  const tooBig = file !== null && file.size > MAX_BYTES;
  const busy = progress !== null;

  const save = async () => {
    if (!file || !kind) return;
    setProgress(0);
    setError(null);
    try {
      await entryApi.uploadFile(invoiceId, file, kind, setProgress);
      onSaved();
      onClose();
    } catch (e) {
      setError(toApiError(e, { write: true }));
    } finally {
      setProgress(null);
    }
  };

  return (
    <SideDrawer
      open={open}
      title="Add file"
      dirty={(file !== null || kind !== "") && !busy}
      onClose={onClose}
      width={460}
      actions={
        <Button variant="contained" disabled={busy || !file || !kind || tooBig} onClick={save}>
          {busy ? "Uploading…" : "Add file"}
        </Button>
      }
    >
      {error && (
        <Alert severity="error" sx={{ mb: 2 }} role="alert">
          {error.message}
        </Alert>
      )}
      <Box sx={{ display: "grid", gap: 2 }}>
        <SelectField label="Kind" required value={kind} onChange={(v) => setKind(v as typeof kind)} options={KINDS} emptyLabel="Choose" />
        <Box>
          <Button variant="outlined" component="label" startIcon={<UploadFileIcon />} disabled={busy}>
            Choose file
            <input hidden type="file" aria-label="File" accept={ACCEPTED} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </Button>
          <Typography variant="body2" sx={{ mt: 1, overflowWrap: "anywhere" }}>
            {file ? `${file.name} (${fileSize(file.size)})` : "PDF, PNG, JPEG or WebP, up to 20 MB."}
          </Typography>
          {tooBig && (
            <Typography variant="caption" sx={{ color: tokens.tone.bad.fg }}>
              This file is larger than 20 MB.
            </Typography>
          )}
        </Box>
        {kind === "vendor_invoice" && (
          <Typography variant="caption" sx={{ color: tokens.color.muted }}>
            The Invoice Tracker shows the newest invoice file. Earlier ones stay listed here.
          </Typography>
        )}
        {kind === "packing_slip" && (
          <Typography variant="caption" sx={{ color: tokens.color.muted }}>
            The packing slip that came with the shipment. It is kept here only; the Invoice Tracker doesn&apos;t show it.
          </Typography>
        )}
        {busy && <LinearProgress variant="determinate" value={Math.round((progress ?? 0) * 100)} aria-label="Upload progress" />}
      </Box>
    </SideDrawer>
  );
}
