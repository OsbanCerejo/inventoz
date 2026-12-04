// Documents: files filed under the vendor (contracts, W-9s, statements...). Each kind has a sensitivity that decides
// who may open it; files someone may not open are counted, not listed. Opening sensitive files is recorded.
import { useCallback, useRef, useState } from "react";
import { Alert, Box, Button, LinearProgress, Typography } from "@mui/material";
import UploadFileIcon from "@mui/icons-material/UploadFile";
import { DataTable, SideDrawer, StatusChip, tokens, type Column } from "../../ui";
import { toApiError, type ApiError } from "../../http";
import { usePurchasingAccess } from "../../context";
import type { Access } from "../../access";
import { useLoad } from "../../shared/useLoad";
import { ErrorState } from "../../shared/states";
import { Panel } from "../../shared/Panel";
import { ActionDrawer } from "../../shared/ActionDrawer";
import { FormGrid, SelectField } from "../../shared/fields";
import { formatDateTime } from "../../shared/dates";
import { openBlob } from "../../shared/download";
import { useOpenReset } from "../../shared/useOpenReset";
import { documentApi } from "../vendorApi";
import { ACCEPTED_FILES, DOCUMENT_KINDS, MAX_FILE_BYTES, SENSITIVITY, documentKindLabel, fileSize } from "../format";
import type { VendorTabProps } from "../VendorDetail";
import type { PurchasingDocument, Sensitivity } from "../types";

const READ_PERMISSION: Record<Sensitivity, [string, string]> = {
  normal: ["purchasingDocuments", "view"],
  financial: ["purchasingDocuments", "financial"],
  tax: ["purchasingDocuments", "financial"],
  banking: ["vendorBanking", "view"],
};
const mayRead = (access: Access, s: Sensitivity) => access.can(...READ_PERMISSION[s]) && (s !== "banking" || access.capability("vendor_banking", "read"));
const mayWrite = (access: Access, s: Sensitivity) =>
  access.write("vendors") && access.can("purchasingDocuments", "upload") && mayRead(access, s) && (s !== "banking" || access.capability("vendor_banking", "write"));

export function DocumentsTab({ vendor, reloadVendor }: VendorTabProps) {
  const access = usePurchasingAccess();
  const loader = useCallback(() => documentApi.byVendor(vendor.id), [vendor.id]);
  const docs = useLoad(loader);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [deleting, setDeleting] = useState<PurchasingDocument | null>(null);
  const [opening, setOpening] = useState<number | null>(null);
  const [openError, setOpenError] = useState<ApiError | null>(null);
  const notMerged = vendor.status !== "merged";
  const kinds = DOCUMENT_KINDS.filter((k) => mayWrite(access, k.sensitivity));
  const canUpload = notMerged && kinds.length > 0;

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
  const changed = () => {
    docs.reload();
    reloadVendor();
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
    { key: "kind", label: "Kind", render: (d) => documentKindLabel(d.kind) },
    { key: "sens", label: "Sensitivity", render: (d) => <StatusChip tone={SENSITIVITY[d.sensitivity].tone} label={SENSITIVITY[d.sensitivity].label} title={SENSITIVITY[d.sensitivity].help} /> },
    { key: "when", label: "Uploaded", render: (d) => <Box sx={{ whiteSpace: "nowrap" }}>{formatDateTime(d.uploadedAt)}</Box> },
    {
      key: "act",
      label: "",
      render: (d) => (
        <Box sx={{ display: "flex", gap: 0.5, justifyContent: "flex-end" }}>
          <Button size="small" disabled={opening === d.id} onClick={() => open(d)} aria-label={`Open ${d.originalName}`}>
            {opening === d.id ? "Opening…" : "Open"}
          </Button>
          {notMerged && mayWrite(access, d.sensitivity) && (
            <Button size="small" color="error" onClick={() => setDeleting(d)} aria-label={`Delete ${d.originalName}`}>
              Delete
            </Button>
          )}
        </Box>
      ),
    },
  ];

  const hidden = docs.data?.hiddenCount ?? 0;
  return (
    <Panel
      title="Documents"
      subtitle="Contracts, tax forms, statements and other files. Who can open each depends on its sensitivity."
      flush
      actions={
        canUpload && (
          <Button size="small" variant="contained" startIcon={<UploadFileIcon />} onClick={() => setUploadOpen(true)}>
            Upload document
          </Button>
        )
      }
    >
      <Box sx={{ p: 1.5 }}>
        {openError && (
          <Alert severity="error" sx={{ mb: 1.5 }} onClose={() => setOpenError(null)} role="alert">
            {openError.message}
          </Alert>
        )}
        {hidden > 0 && (
          <Alert severity="info" sx={{ mb: 1.5 }}>
            {hidden === 1 ? "1 more document is" : `${hidden} more documents are`} filed here that you don't have permission to open.
          </Alert>
        )}
        {docs.error && <ErrorState error={docs.error} onRetry={docs.reload} title="Documents could not be loaded." />}
        {!(docs.error && !docs.data) && (
          <DataTable
            caption="Documents"
            rows={docs.data?.items ?? []}
            columns={columns}
            rowKey={(d) => d.id}
            loading={docs.loading && !docs.data}
            empty={canUpload ? "No documents yet. Upload the W-9, contracts and price lists here." : "No documents you can open."}
          />
        )}
      </Box>
      <UploadDrawer open={uploadOpen} vendorId={vendor.id} kinds={kinds} onClose={() => setUploadOpen(false)} onSaved={changed} />
      <ActionDrawer
        open={deleting !== null}
        title="Delete document"
        subtitle={deleting?.originalName}
        description="The document is removed from this list. The file and the reason are kept for the history."
        confirmLabel="Delete"
        danger
        onClose={() => setDeleting(null)}
        onConfirm={async (reason) => {
          if (deleting) {
            await documentApi.remove(deleting.id, reason);
            changed();
          }
        }}
      />
    </Panel>
  );
}

function UploadDrawer({ open, vendorId, kinds, onClose, onSaved }: { open: boolean; vendorId: number; kinds: typeof DOCUMENT_KINDS; onClose: () => void; onSaved: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [kind, setKind] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const input = useRef<HTMLInputElement | null>(null);
  useOpenReset(open, () => {
    setFile(null);
    setKind("");
    setProgress(null);
    setError(null);
  });
  const tooBig = file !== null && file.size > MAX_FILE_BYTES;
  const busy = progress !== null;
  const sensitivity = DOCUMENT_KINDS.find((k) => k.value === kind)?.sensitivity;

  const save = async () => {
    if (!file) return;
    setProgress(0);
    setError(null);
    try {
      await documentApi.upload({ file, ownerType: "vendor", ownerId: vendorId, kind }, setProgress);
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
      title="Upload document"
      dirty={(file !== null || kind !== "") && !busy}
      onClose={onClose}
      width={480}
      actions={
        <Button variant="contained" disabled={busy || !file || !kind || tooBig} onClick={save}>
          {busy ? "Uploading…" : "Upload"}
        </Button>
      }
    >
      {error && (
        <Alert severity="error" sx={{ mb: 2 }} role="alert">
          {error.message}
        </Alert>
      )}
      <FormGrid>
        <Box className="span">
          <Button variant="outlined" component="label" startIcon={<UploadFileIcon />} disabled={busy}>
            Choose file
            <input
              ref={input}
              hidden
              type="file"
              aria-label="File"
              accept={ACCEPTED_FILES}
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                setError(null);
              }}
            />
          </Button>
          <Typography variant="body2" sx={{ mt: 1, overflowWrap: "anywhere" }} aria-live="polite">
            {file ? `${file.name} (${fileSize(file.size)})` : "No file chosen. PDF, images, Word, Excel, CSV or text, up to 20 MB."}
          </Typography>
          {tooBig && (
            <Typography variant="body2" sx={{ color: tokens.tone.bad.fg }}>
              This file is larger than 20 MB.
            </Typography>
          )}
        </Box>
        <Box className="span">
          <SelectField label="Kind" required value={kind} onChange={setKind} emptyLabel="Choose a kind" options={kinds.map((k) => ({ value: k.value, label: `${k.label} (${SENSITIVITY[k.sensitivity].label.toLowerCase()})` }))} />
        </Box>
      </FormGrid>
      {sensitivity && (
        <Alert severity={sensitivity === "normal" ? "info" : "warning"} sx={{ mt: 2 }}>
          {SENSITIVITY[sensitivity].label} document. Who can open it: {SENSITIVITY[sensitivity].help.charAt(0).toLowerCase() + SENSITIVITY[sensitivity].help.slice(1)}.
        </Alert>
      )}
      {busy && <LinearProgress variant="determinate" value={Math.round((progress ?? 0) * 100)} sx={{ mt: 2 }} aria-label="Upload progress" />}
    </SideDrawer>
  );
}
