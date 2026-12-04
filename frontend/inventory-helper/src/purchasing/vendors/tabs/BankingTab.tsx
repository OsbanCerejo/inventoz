// Banking: the vendor's bank accounts, masked. New or changed details are a request that someone other than the
// person who entered them approves. Full numbers show only after a reason is given, and every look is recorded.
import { useCallback, useState } from "react";
import { Alert, Box, Button, Typography } from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import { DataTable, StatusChip, tokens, type Column } from "../../ui";
import { usePurchasingAccess } from "../../context";
import { useLoad } from "../../shared/useLoad";
import { ErrorState } from "../../shared/states";
import { DetailList, Panel } from "../../shared/Panel";
import { ActionDrawer } from "../../shared/ActionDrawer";
import { RevealDrawer } from "../../shared/RevealDrawer";
import { formatDate, formatDateTime } from "../../shared/dates";
import { vendorApi } from "../vendorApi";
import { PAYMENT_METHOD_LABELS, bankStatus, verificationStatus } from "../format";
import { BankRequestDrawer, VerifyDrawer } from "../drawers/BankDrawers";
import type { VendorTabProps } from "../VendorDetail";
import type { BankAccount, BankAuditRow } from "../types";

const AUDIT_LABELS: Record<string, string> = {
  request: "Change requested",
  approve: "Approved",
  supersede: "Replaced by newer details",
  reject: "Rejected",
  verify: "Verified with the vendor",
  verify_failed: "Verification failed",
  deactivate: "Deactivated",
  reveal: "Full details viewed",
};

const masked = (a: BankAccount): string => a.accountNumberMasked ?? a.ibanMasked ?? "—";
const methodsText = (a: BankAccount): string => (a.paymentMethods?.length ? a.paymentMethods.map((m) => PAYMENT_METHOD_LABELS[m] ?? m).join(", ") : "—");

type Open =
  | null
  | { kind: "request"; replaces: BankAccount | null }
  | { kind: "approve" | "reject" | "verify" | "deactivate" | "reveal"; account: BankAccount };

export function BankingTab({ vendor, reloadVendor }: VendorTabProps) {
  const access = usePurchasingAccess();
  const notMerged = vendor.status !== "merged";
  const capWrite = access.capability("vendor_banking", "write") && access.write("vendors") && notMerged;
  const canRequest = capWrite && access.can("vendorBanking", "edit");
  const canApprove = capWrite && access.can("vendorBanking", "approve");
  const canView = access.can("vendorBanking", "view");

  const loader = useCallback(() => vendorApi.bankAccounts(vendor.id), [vendor.id]);
  const accounts = useLoad(loader);
  const auditLoader = useCallback(() => vendorApi.bankAudit(vendor.id), [vendor.id]);
  const audit = useLoad(canView ? auditLoader : null);
  const [open, setOpen] = useState<Open>(null);
  const close = () => setOpen(null);
  const changed = () => {
    accounts.reload();
    if (canView) audit.reload();
    reloadVendor();
  };

  const mine = (a: BankAccount) => access.userId !== null && a.requestedBy === access.userId;
  const who = (userId: number | null) => (userId === null ? "Someone" : userId === access.userId ? "You" : "Another user");
  const list = accounts.data ?? [];
  const pending = list.filter((a) => a.status === "pending_approval");
  const accountName = (id: number | null) => {
    const a = id ? list.find((x) => x.id === id) : null;
    return a ? `${a.bankName} ${masked(a)}` : id ? `Account ${id}` : "—";
  };

  const columns: Column<BankAccount>[] = [
    {
      key: "bank",
      label: "Bank",
      render: (a) => (
        <Box sx={{ minWidth: 150 }}>
          <Box sx={{ display: "flex", gap: 0.75, alignItems: "center", flexWrap: "wrap" }}>
            <Typography variant="body2" sx={{ fontWeight: 600 }}>
              {a.bankName}
            </Typography>
            {a.isDefault && a.status === "active" && <StatusChip tone="info" label="Default" />}
          </Box>
          <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block" }}>
            {[a.label, a.beneficiaryName].filter(Boolean).join(" · ")}
          </Typography>
        </Box>
      ),
    },
    {
      key: "account",
      label: "Account",
      render: (a) => (
        <Box sx={{ fontFamily: tokens.font.mono, whiteSpace: "nowrap" }} aria-label={`Account ${masked(a)}`}>
          <div>{masked(a)}</div>
          <Typography variant="caption" sx={{ color: tokens.color.muted, fontFamily: "inherit" }}>
            {a.routingNumberMasked ? `Routing ${a.routingNumberMasked}` : a.swiftBic ? `SWIFT ${a.swiftBic}` : ""}
          </Typography>
        </Box>
      ),
    },
    { key: "methods", label: "Pays by", render: (a) => methodsText(a) },
    {
      key: "status",
      label: "Status",
      render: (a) => (
        <Box sx={{ display: "flex", gap: 0.5, flexWrap: "wrap" }}>
          <StatusChip {...bankStatus[a.status]} />
          {a.status !== "rejected" && a.status !== "superseded" && (
            <StatusChip {...verificationStatus[a.verificationStatus]} title={a.verificationMethod ? `${a.verificationMethod}${a.verifiedOn ? `, ${formatDate(a.verifiedOn)}` : ""}` : undefined} />
          )}
        </Box>
      ),
    },
    {
      key: "when",
      label: "Dates",
      render: (a) => (
        <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted, minWidth: 130 }}>
          {a.status === "pending_approval"
            ? `${mine(a) ? "Entered by you" : a.requestedByName ? `Entered by ${a.requestedByName}` : "Entered by another user"}${a.requestedAt ? `, ${formatDateTime(a.requestedAt)}` : ""}`
            : a.status === "rejected"
              ? `Rejected ${formatDateTime(a.rejectedAt)}${a.rejectionReason ? `: ${a.rejectionReason}` : ""}`
              : `${a.effectiveFrom ? `From ${formatDate(a.effectiveFrom)}` : a.approvedAt ? `Approved ${formatDateTime(a.approvedAt)}${a.approvedByName ? ` by ${a.approvedByName}` : ""}` : ""}${a.effectiveTo ? ` to ${formatDate(a.effectiveTo)}` : ""}`}
        </Typography>
      ),
    },
    {
      key: "act",
      label: "",
      render: (a) => {
        const buttons: Array<{ label: string; kind: Exclude<Open, null>["kind"]; color?: "error"; variant?: "contained" }> = [];
        if (a.status === "pending_approval" && canApprove && !mine(a)) buttons.push({ label: "Approve", kind: "approve", variant: "contained" });
        if (a.status === "pending_approval" && canApprove) buttons.push({ label: "Reject", kind: "reject", color: "error" });
        if ((a.status === "pending_approval" || a.status === "active") && canApprove) buttons.push({ label: "Verify", kind: "verify" });
        if (canView && a.status !== "rejected") buttons.push({ label: "Show details", kind: "reveal" });
        if (a.status === "active" && canRequest) buttons.push({ label: "Replace", kind: "request" });
        if (a.status === "active" && canRequest) buttons.push({ label: "Deactivate", kind: "deactivate", color: "error" });
        return (
          <Box sx={{ display: "flex", gap: 0.5, flexWrap: "wrap", justifyContent: "flex-end", minWidth: 120 }}>
            {a.status === "pending_approval" && mine(a) && (
              <Typography variant="caption" sx={{ color: tokens.color.muted, alignSelf: "center" }}>
                Someone else must approve
              </Typography>
            )}
            {buttons.map((b) => (
              <Button
                key={b.kind}
                size="small"
                color={b.color}
                variant={b.variant ?? "text"}
                aria-label={`${b.label} ${a.bankName} ${masked(a)}`}
                onClick={() => setOpen(b.kind === "request" ? { kind: "request", replaces: a } : { kind: b.kind, account: a })}
              >
                {b.label}
              </Button>
            ))}
          </Box>
        );
      },
    },
  ];

  const auditColumns: Column<BankAuditRow>[] = [
    { key: "when", label: "When", render: (r) => <Box sx={{ whiteSpace: "nowrap" }}>{formatDateTime(r.occurredAt)}</Box> },
    { key: "what", label: "What", render: (r) => AUDIT_LABELS[r.action] ?? r.action },
    { key: "account", label: "Account", render: (r) => accountName(r.bankAccountId) },
    { key: "who", label: "Who", render: (r) => who(r.userId) },
    { key: "why", label: "Reason", render: (r) => <Box sx={{ minWidth: 160 }}>{r.reason || "—"}</Box> },
  ];

  const current = open && open.kind !== "request" ? open.account : null;
  const activeDefault = list.find((a) => a.status === "active" && a.isDefault) ?? null;

  return (
    <Box sx={{ display: "grid", gap: 2 }}>
      <Panel
        title="Bank accounts"
        subtitle="Numbers are masked. Changes take effect only after a second person approves them."
        flush
        actions={
          canRequest && (
            <Button size="small" variant="contained" startIcon={<AddIcon />} onClick={() => setOpen({ kind: "request", replaces: null })}>
              Request bank details
            </Button>
          )
        }
      >
        <Box sx={{ p: 1.5 }}>
          {pending.length > 0 && (
            <Alert severity="warning" sx={{ mb: 1.5 }}>
              {pending.length === 1 ? "1 request is" : `${pending.length} requests are`} waiting for approval. Payments keep using the current details until it is approved.
            </Alert>
          )}
          {accounts.error && <ErrorState error={accounts.error} onRetry={accounts.reload} title="Bank accounts could not be loaded." />}
          {!(accounts.error && !accounts.data) && (
            <DataTable
              caption="Bank accounts"
              rows={list}
              columns={columns}
              rowKey={(a) => a.id}
              loading={accounts.loading && !accounts.data}
              empty={canRequest ? "No bank details on file. Request them once confirmed with the vendor by phone." : "No bank details on file."}
            />
          )}
          {!canView && list.length > 0 && (
            <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block", mt: 1 }}>
              Full numbers and the banking history need the permission to view bank details.
            </Typography>
          )}
        </Box>
      </Panel>

      {canView && (
        <Panel title="Banking history" subtitle="Every request, approval, verification and look at full details." flush>
          <Box sx={{ p: 1.5 }}>
            {audit.error && <ErrorState error={audit.error} onRetry={audit.reload} title="The banking history could not be loaded." />}
            {!(audit.error && !audit.data) && (
              <DataTable
                caption="Banking history"
                rows={audit.data ?? []}
                columns={auditColumns}
                rowKey={(r) => r.id}
                loading={audit.loading && !audit.data}
                empty="Nothing recorded yet."
                maxHeight={360}
              />
            )}
          </Box>
        </Panel>
      )}

      <BankRequestDrawer
        open={open?.kind === "request"}
        vendorId={vendor.id}
        replaces={open?.kind === "request" ? open.replaces : null}
        onClose={close}
        onSaved={changed}
      />
      <VerifyDrawer open={open?.kind === "verify"} vendorId={vendor.id} account={open?.kind === "verify" ? open.account : null} onClose={close} onSaved={changed} />
      <ActionDrawer
        open={open?.kind === "approve"}
        title="Approve bank details"
        subtitle={current ? `${current.bankName} ${masked(current)}` : undefined}
        description={
          current?.supersedesId
            ? "Once approved, payments use these details and the account they replace stops being used."
            : activeDefault && current?.isDefault
              ? "Once approved, these become the default account for payments."
              : "Once approved, these details can be used for payments."
        }
        confirmLabel="Approve"
        reason="optional"
        reasonLabel="Note"
        reasonHelp="Optional, e.g. confirmed by phone with the vendor's controller."
        onClose={close}
        onConfirm={async (reason) => {
          if (current) {
            await vendorApi.approveBank(vendor.id, current.id, reason);
            changed();
          }
        }}
      >
        {current && (
          <DetailList
            items={[
              { label: "Bank", value: current.bankName },
              { label: "Beneficiary", value: current.beneficiaryName },
              { label: "Account", value: masked(current) },
              { label: "Routing", value: current.routingNumberMasked },
              { label: "SWIFT/BIC", value: current.swiftBic },
              { label: "Verification", value: verificationStatus[current.verificationStatus].label },
            ]}
          />
        )}
        {current?.verificationStatus !== "verified" && (
          <Alert severity="warning" sx={{ my: 2 }}>
            These details haven't been verified with the vendor. Call them on a number you already had before approving.
          </Alert>
        )}
      </ActionDrawer>
      <ActionDrawer
        open={open?.kind === "reject"}
        title="Reject bank details"
        subtitle={current ? `${current.bankName} ${masked(current)}` : undefined}
        description="The request is closed and never used. The current details stay as they are."
        confirmLabel="Reject"
        danger
        onClose={close}
        onConfirm={async (reason) => {
          if (current) {
            await vendorApi.rejectBank(vendor.id, current.id, reason);
            changed();
          }
        }}
      />
      <ActionDrawer
        open={open?.kind === "deactivate"}
        title="Deactivate bank account"
        subtitle={current ? `${current.bankName} ${masked(current)}` : undefined}
        description="Payments can no longer use this account. Its history stays."
        confirmLabel="Deactivate"
        danger
        onClose={close}
        onConfirm={async (reason) => {
          if (current) {
            await vendorApi.deactivateBank(vendor.id, current.id, reason);
            changed();
          }
        }}
      />
      <RevealDrawer
        open={open?.kind === "reveal"}
        title="Show full bank details"
        subtitle={current ? `${current.bankName} ${masked(current)}` : undefined}
        onClose={() => {
          close();
          if (canView) audit.reload();
        }}
        onReveal={async (reason) => {
          if (!current) return null;
          const { bankAccount: b } = await vendorApi.revealBank(vendor.id, current.id, reason);
          return (
            <DetailList
              items={[
                { label: "Bank", value: b.bankName },
                { label: "Beneficiary", value: b.beneficiaryName },
                { label: "Account number", value: b.accountNumber && <Box component="span" sx={{ fontFamily: tokens.font.mono }}>{b.accountNumber}</Box> },
                { label: "Routing number", value: b.routingNumber && <Box component="span" sx={{ fontFamily: tokens.font.mono }}>{b.routingNumber}</Box> },
                { label: "IBAN", value: b.iban && <Box component="span" sx={{ fontFamily: tokens.font.mono }}>{b.iban}</Box> },
                { label: "SWIFT/BIC", value: b.swiftBic },
                { label: "Bank address", value: b.bankAddress },
                { label: "Intermediary", value: b.intermediary },
                { label: "Instructions", value: b.instructions },
              ]}
            />
          );
        }}
      />
    </Box>
  );
}
