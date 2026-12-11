// Settings (admins only): who sees each Purchasing area and the bank-details capability, and, read only, which
// kinds of change are still recorded in the Invoice Tracker. Replaces switching areas on through the API.
import { useCallback, useMemo, useState } from "react";
import { Alert, AlertTitle, Box, Button, Typography } from "@mui/material";
import { DataTable, StatusChip, tokens, type Column } from "../ui";
import { Panel, SectionHeader } from "../shared/Panel";
import { ErrorState, LoadingState } from "../shared/states";
import { formatDate, formatDateTime, shortDay } from "../shared/dates";
import { useLoad } from "../shared/useLoad";
import { usePurchasingAccess } from "../context";
import { AUDIENCE_LABELS, MODE_LABELS, MODE_TONE, OWNER_TEXT, SETTING_ROWS, WRITE_TYPE_LABELS, type SettingRow } from "./format";
import { settingsApi, type AppUser, type AuthorityRow, type Flag, type KeyState } from "./settingsApi";
import { FlagDrawer } from "./FlagDrawer";
import { OldDataDrawer } from "./OldDataDrawer";
import { CreditLimitPreview } from "./CreditLimitPreview";

type Row = SettingRow & { flag: Flag | null };

export default function SettingsPage({ onChanged }: { onChanged: () => void }) {
  const access = usePurchasingAccess();
  const flagsLoader = useCallback(() => settingsApi.flags(), []);
  const settings = useLoad(flagsLoader);
  const usersLoader = useCallback(() => settingsApi.users(), []);
  const users = useLoad<AppUser[]>(usersLoader);
  // The row stays set while the panel slides shut, so its title doesn't blank out.
  const [target, setTarget] = useState<{ row: SettingRow; off: boolean } | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const openDrawer = (row: SettingRow, off: boolean) => {
    setTarget({ row, off });
    setDrawerOpen(true);
  };
  const [saved, setSaved] = useState<string | null>(null);
  const [oldOpen, setOldOpen] = useState(false);

  // The server reports a missing encryption key only on bank-details requests, which need Vendors and bank
  // details to be on for this admin. Checked then; otherwise the page explains what to expect.
  const keyFromServer = settings.data?.environment.encryption;
  const canAsk = !keyFromServer && access.read("vendors") && access.capability("vendor_banking", "read");
  const keyLoader = useCallback(() => settingsApi.bankingKey(), []);
  const probe = useLoad<KeyState>(canAsk ? keyLoader : null);
  const keyState: KeyState = keyFromServer ? (keyFromServer.available ? "available" : "missing") : probe.data ?? "unknown";

  const byId = useMemo(() => new Map((users.data ?? []).map((u) => [u.id, u])), [users.data]);
  const who = (id: number) => (id === access.userId ? "you" : byId.get(id)?.name ?? `user ${id}`);
  // Rows nobody has changed yet were written by the database update that created them.
  const by = (flag: Flag): string => {
    const userId = flag.lastChange?.userId ?? flag.updatedBy;
    const reason = flag.lastChange?.reason;
    return `${userId === null ? "Initial setting" : `By ${who(userId)}`}${reason ? `: ${reason}` : ""}`;
  };

  if (settings.error && !settings.data) {
    return (
      <ErrorState
        error={settings.error}
        onRetry={settings.reload}
        title={settings.error.status === 403 ? "Only admins can change Purchasing settings." : "The settings could not be loaded."}
      />
    );
  }
  if (!settings.data) return <LoadingState label="Loading settings" />;
  const s = settings.data;
  const rows: Row[] = SETTING_ROWS.map((r) => ({ ...r, flag: s.flags[r.key] ?? null }));
  const banking = s.flags.vendor_banking;

  const columns: Column<Row>[] = [
    {
      key: "area",
      label: "Area",
      render: (r) => (
        <Box sx={{ minWidth: 130, maxWidth: 220 }}>
          <Typography variant="body2" sx={{ fontWeight: 600 }}>
            {r.label}
          </Typography>
          <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block" }}>
            {r.about}
          </Typography>
        </Box>
      ),
    },
    {
      key: "state",
      label: "State",
      render: (r) => (r.flag ? <StatusChip tone={MODE_TONE[r.flag.mode]} label={MODE_LABELS[r.flag.mode]} /> : <StatusChip tone="bad" label="Missing" title="The setting row is missing on the server. Run the migrations." />),
    },
    {
      key: "who",
      label: "Who sees it",
      render: (r) =>
        !r.flag ? (
          "—"
        ) : r.flag.mode === "off" ? (
          <Box sx={{ minWidth: 110 }}>
            <Typography variant="body2" sx={{ color: tokens.color.muted }}>
              Nobody
            </Typography>
            <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block" }}>
              When on: {AUDIENCE_LABELS[r.flag.audience].toLowerCase()}
            </Typography>
          </Box>
        ) : r.flag.audience === "named" ? (
          <Box sx={{ minWidth: 110 }}>{r.flag.namedUserIds.map((id) => byId.get(id)?.name ?? `User ${id}`).join(", ")}</Box>
        ) : (
          <Box sx={{ minWidth: 110 }}>{AUDIENCE_LABELS[r.flag.audience]}</Box>
        ),
    },
    {
      key: "changed",
      label: "Last change",
      render: (r) =>
        !r.flag?.updatedAt ? (
          "—"
        ) : (
          <Box sx={{ maxWidth: 260 }}>
            <Typography variant="body2" sx={{ whiteSpace: "nowrap" }}>
              {formatDateTime(r.flag.lastChange?.at ?? r.flag.updatedAt)}
            </Typography>
            <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block" }}>
              {by(r.flag)}
            </Typography>
          </Box>
        ),
    },
    {
      key: "act",
      label: "",
      render: (r) =>
        r.flag ? (
          <Box sx={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 0.25 }}>
            <Button size="small" aria-label={`Change ${r.label}`} onClick={() => openDrawer(r, false)}>
              Change
            </Button>
            {r.flag.mode !== "off" && (
              <Button size="small" color="error" aria-label={`Turn off ${r.label}`} onClick={() => openDrawer(r, true)}>
                Turn off
              </Button>
            )}
          </Box>
        ) : null,
    },
  ];

  const authorityRows: AuthorityRow[] = Object.values(s.writeAuthority).sort((a, b) =>
    (WRITE_TYPE_LABELS[a.writeType] ?? a.writeType).localeCompare(WRITE_TYPE_LABELS[b.writeType] ?? b.writeType)
  );
  const authorityColumns: Column<AuthorityRow>[] = [
    { key: "job", label: "What", render: (a) => <Box sx={{ minWidth: 160 }}>{WRITE_TYPE_LABELS[a.writeType] ?? a.writeType}</Box> },
    { key: "owner", label: "Where it is recorded", render: (a) => <StatusChip tone={OWNER_TEXT[a.owner]?.tone ?? "neutral"} label={OWNER_TEXT[a.owner]?.text ?? a.owner} /> },
    { key: "stage", label: "Stage", render: (a) => a.stage ?? "—" },
    { key: "when", label: "Since", render: (a) => <Box sx={{ whiteSpace: "nowrap" }}>{a.changedAt ? formatDateTime(a.changedAt) : "From the start"}</Box> },
  ];
  const stillLegacy = authorityRows.filter((a) => a.owner === "legacy_route");

  return (
    <Box sx={{ display: "grid", gap: 2 }}>
      <SectionHeader
        title="Settings"
        description="Who sees each part of Purchasing, and whether they can make changes. Every change needs a reason and is recorded. Only admins see this page."
      />
      {!s.environment.enabled && (
        <Alert severity="warning">
          <AlertTitle>Purchasing is turned off on this server</AlertTitle>
          The server setting PURCHASING_ENABLED is off, so every area stays hidden whatever is chosen here. Changes are saved and apply once it is turned back on.
        </Alert>
      )}
      {s.environment.enabled && !s.environment.writes && (
        <Alert severity="warning">
          <AlertTitle>Changes in Purchasing are paused on this server</AlertTitle>
          The server setting PURCHASING_WRITES is off: areas can be looked at, but nothing can be changed in them until it is turned back on.
        </Alert>
      )}
      {saved && (
        <Alert severity="success" onClose={() => setSaved(null)}>
          {saved}
        </Alert>
      )}

      <Panel title="Areas" subtitle="An area that is off is hidden and its requests are refused; nothing is deleted. Turning an area off never needs a review step." flush>
        <Box sx={{ p: 1.5 }}>
          {settings.error && <ErrorState error={settings.error} onRetry={settings.reload} title="The settings could not be refreshed." />}
          <DataTable caption="Areas" rows={rows} columns={columns} rowKey={(r) => r.key} maxHeight="none" />
          {users.error && (
            <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block", mt: 1 }}>
              Names of people could not be loaded, so user numbers are shown instead.
            </Typography>
          )}
        </Box>
      </Panel>

      {s.oldData && (
        <Panel
          title="Old data"
          subtitle={`Invoices entered before ${formatDate(s.oldData.before)} came from the Invoice Tracker. Hide them for a clean slate; nothing is deleted.`}
        >
          <Box sx={{ display: "flex", alignItems: "flex-start", gap: 2, flexWrap: "wrap" }} data-testid="old-data-setting">
            <Box sx={{ flex: 1, minWidth: 220 }}>
              <StatusChip tone={s.oldData.show ? "neutral" : "info"} label={s.oldData.show ? "Old data shown" : "Old data hidden"} />
              <Typography variant="body2" sx={{ mt: 1 }}>
                {s.oldData.show
                  ? `Everyone sees invoices entered before ${formatDate(s.oldData.before)}, tagged "Before ${shortDay(s.oldData.before)}".`
                  : `Lists, receiving, totals, vendor balances, statements, reports and exports leave out invoices entered before ${formatDate(s.oldData.before)} and what belongs only to them. They still open from a link.`}
              </Typography>
              <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block", mt: 0.5 }}>
                {s.oldData.lastChange
                  ? `${formatDateTime(s.oldData.lastChange.at)}. ${s.oldData.lastChange.userId === null ? "Changed" : `By ${who(s.oldData.lastChange.userId)}`}${s.oldData.lastChange.reason ? `: ${s.oldData.lastChange.reason}` : ""}`
                  : "Not changed yet: shown, as when Release 5.1 was installed."}
              </Typography>
            </Box>
            <Button variant="outlined" size="small" onClick={() => setOldOpen(true)}>
              {s.oldData.show ? "Hide old data" : "Show old data"}
            </Button>
          </Box>
        </Panel>
      )}

      <CreditLimitPreview />

      <Panel title="Bank details" subtitle="Bank details also need the server's encryption key.">
        {keyState === "missing" ? (
          <Alert severity="warning" data-testid="banking-key">
            <AlertTitle>The encryption key isn&apos;t set on this server</AlertTitle>
            Bank details stay off until it is set: they can&apos;t be read or saved without it, so the Banking tab would only show an error. Ask whoever runs the
            server to set it, then check again here.
          </Alert>
        ) : keyState === "available" ? (
          <Alert severity="success" data-testid="banking-key">
            The encryption key is set. Bank details can be read and saved once they are on.
          </Alert>
        ) : (
          <Alert severity="info" data-testid="banking-key">
            {banking && banking.mode !== "off"
              ? "The encryption key could not be checked yet (it is checked when a vendor exists and Vendors is on for you)."
              : "Whether the key is set can only be checked once Vendors and bank details are on for you. Without the key, bank details stay off."}
          </Alert>
        )}
        {canAsk && (
          <Button size="small" sx={{ mt: 1 }} disabled={probe.loading} onClick={probe.reload}>
            {probe.loading ? "Checking…" : "Check again"}
          </Button>
        )}
      </Panel>

      <Panel
        title="Who records what"
        subtitle="Read only. Moving a kind of change from the Invoice Tracker to Purchasing is a separate, approved cutover; it isn't done on this page."
        flush
      >
        <Box sx={{ p: 1.5 }}>
          {stillLegacy.length > 0 && (
            <Typography variant="body2" sx={{ mb: 1.5 }}>
              Still done in the Invoice Tracker: {stillLegacy.map((a) => WRITE_TYPE_LABELS[a.writeType] ?? a.writeType).join(", ")}.
            </Typography>
          )}
          <DataTable caption="Write authority" rows={authorityRows} columns={authorityColumns} rowKey={(a) => a.writeType} empty="Nothing reported." maxHeight="none" />
        </Box>
      </Panel>

      <FlagDrawer
        open={drawerOpen}
        row={target?.row ?? null}
        flag={target ? s.flags[target.row.key] ?? null : null}
        users={users.data ?? []}
        usersError={users.error}
        startOff={target?.off ?? false}
        onClose={() => setDrawerOpen(false)}
        onSaved={() => {
          if (target) setSaved(`${target.row.label} saved.`);
          settings.reload();
          onChanged();
        }}
      />
      <OldDataDrawer
        open={oldOpen}
        setting={s.oldData ?? null}
        onClose={() => setOldOpen(false)}
        onSaved={(show) => {
          setSaved(show ? "Old data is shown again." : "Old data is hidden.");
          settings.reload();
          onChanged();
        }}
      />
    </Box>
  );
}
