// What a contact has agreed to receive, by topic and channel. WhatsApp and SMS need the source and time of the
// contact's consent; coming back after an opt-out needs fresh consent on every channel. Opting out is immediate.
import { useState } from "react";
import { Alert, Box, Button, Divider, Typography } from "@mui/material";
import { DataTable, SideDrawer, StatusChip, tokens, type Column } from "../../ui";
import { toApiError, type ApiError } from "../../http";
import { FormGrid, SelectField, TextInput } from "../../shared/fields";
import { formatDateTime } from "../../shared/dates";
import { useOpenReset } from "../../shared/useOpenReset";
import { vendorApi } from "../vendorApi";
import { CHANNEL_LABELS, TOPICS, topicLabel } from "../format";
import type { Contact, Subscription } from "../types";

const nowLocal = (): string => {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
};

export function SubscriptionsDrawer({
  open,
  vendorId,
  contact,
  canEdit,
  onClose,
  onSaved,
}: {
  open: boolean;
  vendorId: number;
  contact: Contact | null;
  canEdit: boolean;
  onClose: () => void;
  onSaved: (c: Contact) => void;
}) {
  const [topic, setTopic] = useState(TOPICS[0].value);
  const [channel, setChannel] = useState("email");
  const [consentSource, setConsentSource] = useState("");
  const [consentAt, setConsentAt] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  useOpenReset(open, () => {
    setTopic(TOPICS[0].value);
    setChannel("email");
    setConsentSource("");
    setConsentAt("");
    setError(null);
    setBusy(false);
  });

  if (!contact) return null;
  const existing = contact.subscriptions.find((s) => s.topic === topic && s.channel === channel);
  const needsConsent = channel !== "email" || existing?.status === "opted_out";
  const dirty = consentSource.trim() !== "" || consentAt !== "";

  const send = async (body: Record<string, unknown>) => {
    setBusy(true);
    setError(null);
    try {
      const res = await vendorApi.setSubscription(vendorId, contact.id, body);
      onSaved(res.contact);
      setConsentSource("");
      setConsentAt("");
    } catch (e) {
      setError(toApiError(e, { write: true }));
    } finally {
      setBusy(false);
    }
  };

  const subscribe = () =>
    send({
      topic,
      channel,
      status: "subscribed",
      ...(consentSource.trim() ? { consentSource: consentSource.trim() } : {}),
      ...(consentAt ? { consentAt: new Date(consentAt).toISOString() } : {}),
    });

  const columns: Column<Subscription>[] = [
    { key: "topic", label: "Topic", render: (s) => topicLabel(s.topic) },
    { key: "channel", label: "Channel", render: (s) => CHANNEL_LABELS[s.channel] ?? s.channel },
    {
      key: "status",
      label: "Status",
      render: (s) => <StatusChip tone={s.status === "subscribed" ? "ok" : "neutral"} label={s.status === "subscribed" ? "Subscribed" : `Opted out ${formatDateTime(s.optedOutAt)}`} />,
    },
    { key: "consent", label: "Consent", render: (s) => (s.consentSource ? `${s.consentSource}${s.consentAt ? `, ${formatDateTime(s.consentAt)}` : ""}` : "—") },
    {
      key: "act",
      label: "",
      render: (s) =>
        canEdit && s.status === "subscribed" ? (
          <Button size="small" color="error" disabled={busy} onClick={() => send({ topic: s.topic, channel: s.channel, status: "opted_out" })}>
            Opt out
          </Button>
        ) : null,
    },
  ];

  return (
    <SideDrawer open={open} title="Subscriptions" subtitle={`${contact.name}: what this contact agreed to receive.`} dirty={dirty && !busy} onClose={onClose} cancelLabel="Close" width={640}>
      {error && (
        <Alert severity="error" sx={{ mb: 2 }} role="alert">
          {error.message}
        </Alert>
      )}
      <DataTable
        caption="Subscriptions"
        rows={contact.subscriptions}
        columns={columns}
        rowKey={(s) => s.id}
        empty="No subscriptions. Nothing is sent to this contact automatically."
        maxHeight={280}
      />
      {canEdit && contact.status === "active" && (
        <>
          <Divider sx={{ my: 2 }} />
          <Typography sx={{ fontWeight: 600, mb: 1 }}>Add a subscription</Typography>
          <FormGrid>
            <SelectField label="Topic" value={topic} onChange={setTopic} options={TOPICS} />
            <SelectField
              label="Channel"
              value={channel}
              onChange={setChannel}
              options={[
                { value: "email", label: `Email${contact.email ? "" : " (no email on file)"}` },
                { value: "whatsapp", label: `WhatsApp${contact.whatsapp ? "" : " (no number on file)"}` },
                { value: "sms", label: `SMS${contact.mobile ? "" : " (no mobile on file)"}` },
              ]}
            />
            <TextInput
              label={needsConsent ? "Consent source" : "Consent source (optional)"}
              required={needsConsent}
              value={consentSource}
              onChange={setConsentSource}
              helperText="Where the contact agreed, e.g. signed vendor form, email of Nov 15."
            />
            <TextInput
              label={needsConsent ? "Consent date and time" : "Consent date and time (optional)"}
              required={needsConsent}
              type="datetime-local"
              value={consentAt}
              onChange={setConsentAt}
              InputLabelProps={{ shrink: true }}
              inputProps={{ max: nowLocal() }}
            />
          </FormGrid>
          {needsConsent && (
            <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted, mt: 1 }}>
              {channel === "email" ? "This contact opted out before, so fresh consent is needed." : "WhatsApp and SMS need a recorded consent. A stored number alone is not consent."}
            </Typography>
          )}
          <Box sx={{ mt: 1.5 }}>
            <Button variant="contained" disabled={busy || (needsConsent && (!consentSource.trim() || !consentAt))} onClick={subscribe}>
              {busy ? "Saving…" : existing?.status === "subscribed" ? "Update consent" : "Subscribe"}
            </Button>
          </Box>
        </>
      )}
    </SideDrawer>
  );
}
