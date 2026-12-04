// Contacts: everyone at the vendor, with roles, phones in readable form and their message subscriptions.
import { useCallback, useState } from "react";
import { Box, Button, Typography } from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import { DataTable, StatusChip, tokens, type Column } from "../../ui";
import { useLoad } from "../../shared/useLoad";
import { ErrorState } from "../../shared/states";
import { Panel } from "../../shared/Panel";
import { vendorApi } from "../vendorApi";
import { labelOf } from "../useLookups";
import { CHANNEL_LABELS, formatPhone } from "../format";
import { ContactDrawer } from "../drawers/ContactDrawer";
import { SubscriptionsDrawer } from "../drawers/SubscriptionsDrawer";
import type { VendorTabProps } from "../VendorDetail";
import type { Contact, Lookups } from "../types";

export function ContactsTab({ vendor, canEdit, reloadVendor, lookups }: VendorTabProps & { lookups: Lookups }) {
  const loader = useCallback(() => vendorApi.contacts(vendor.id), [vendor.id]);
  const contacts = useLoad(loader);
  // The contact being edited stays set while the panel slides closed, so its title doesn't flicker.
  const [editOpen, setEditOpen] = useState(false);
  const [editing, setEditing] = useState<Contact | null>(null);
  const edit = (c: Contact | null) => {
    setEditing(c);
    setEditOpen(true);
  };
  const [subsFor, setSubsFor] = useState<number | null>(null);

  const saved = (c: Contact) => {
    const list = contacts.data ?? [];
    const exists = list.some((x) => x.id === c.id);
    // A new primary clears the old one on the server; reload to show that, and the vendor's counts.
    if (c.isPrimary || !exists || c.status === "inactive") contacts.reload();
    else contacts.setData(list.map((x) => (x.id === c.id ? c : x)));
    reloadVendor();
  };

  const columns: Column<Contact>[] = [
    {
      key: "name",
      label: "Name",
      render: (c) => (
        <Box sx={{ minWidth: 140 }}>
          <Box sx={{ display: "flex", gap: 0.75, alignItems: "center", flexWrap: "wrap" }}>
            <Typography variant="body2" sx={{ fontWeight: 600 }}>
              {c.name}
            </Typography>
            {c.isPrimary && <StatusChip tone="info" label="Primary" />}
            {c.status === "inactive" && <StatusChip tone="neutral" label="Inactive" />}
          </Box>
          {(c.jobTitle || c.department) && (
            <Typography variant="caption" sx={{ color: tokens.color.muted }}>
              {[c.jobTitle, c.department].filter(Boolean).join(", ")}
            </Typography>
          )}
        </Box>
      ),
    },
    {
      key: "roles",
      label: "Roles",
      render: (c) => (c.roles.length ? c.roles.map((r) => labelOf(lookups.contactRoles, r)).join(", ") : "—"),
    },
    { key: "email", label: "Email", render: (c) => (c.email ? <Box component="span" sx={{ overflowWrap: "anywhere" }}>{c.email}</Box> : "—") },
    {
      key: "phones",
      label: "Phones",
      render: (c) => {
        const lines = [
          c.officePhone ? `Office ${formatPhone(c.officePhone, c.officePhoneExt)}` : null,
          c.mobile ? `Mobile ${formatPhone(c.mobile)}` : null,
          c.whatsapp ? `WhatsApp ${formatPhone(c.whatsapp)}` : null,
        ].filter(Boolean) as string[];
        return lines.length ? (
          <Box sx={{ whiteSpace: "nowrap" }}>
            {lines.map((l) => (
              <Box key={l}>{l}</Box>
            ))}
          </Box>
        ) : (
          "—"
        );
      },
    },
    { key: "pref", label: "Prefers", render: (c) => (c.preferredChannel ? CHANNEL_LABELS[c.preferredChannel] : "—") },
    {
      key: "subs",
      label: "Subscriptions",
      render: (c) => {
        const active = c.subscriptions.filter((s) => s.status === "subscribed").length;
        return (
          <Button
            size="small"
            onClick={(e) => {
              e.stopPropagation();
              setSubsFor(c.id);
            }}
            aria-label={`Subscriptions of ${c.name}`}
          >
            {active === 0 ? "None" : `${active} active`}
          </Button>
        );
      },
    },
  ];

  const subsContact = contacts.data?.find((c) => c.id === subsFor) ?? null;

  return (
    <Panel
      title="Contacts"
      subtitle="People at the vendor. At most one is the primary contact."
      flush
      actions={
        canEdit && (
          <Button size="small" variant="contained" startIcon={<AddIcon />} onClick={() => edit(null)}>
            Add contact
          </Button>
        )
      }
    >
      <Box sx={{ p: 1.5 }}>
        {contacts.error && <ErrorState error={contacts.error} onRetry={contacts.reload} title="Contacts could not be loaded." />}
        {!(contacts.error && !contacts.data) && (
          <DataTable
            caption="Contacts"
            rows={contacts.data ?? []}
            columns={columns}
            rowKey={(c) => c.id}
            loading={contacts.loading && !contacts.data}
            onRowClick={canEdit ? (c) => edit(c) : undefined}
            empty={canEdit ? "No contacts yet. Add the people you order from and pay." : "No contacts yet."}
          />
        )}
        {canEdit && (contacts.data?.length ?? 0) > 0 && (
          <Typography variant="caption" sx={{ color: tokens.color.muted, display: "block", mt: 1 }}>
            Select a contact to edit it.
          </Typography>
        )}
      </Box>
      <ContactDrawer
        open={editOpen}
        vendorId={vendor.id}
        contact={editing}
        lookups={lookups}
        onClose={() => setEditOpen(false)}
        onSaved={saved}
      />
      <SubscriptionsDrawer
        open={subsFor !== null}
        vendorId={vendor.id}
        contact={subsContact}
        canEdit={canEdit}
        onClose={() => setSubsFor(null)}
        onSaved={(c) => contacts.setData((contacts.data ?? []).map((x) => (x.id === c.id ? c : x)))}
      />
    </Panel>
  );
}
