// General: the vendor's details, aliases, tax ID, status (deactivate / reactivate) and purchasing profile.
import { useCallback, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Box, Button, Chip, Typography } from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import EditIcon from "@mui/icons-material/Edit";
import { StatusChip, formatCents, tokens } from "../../ui";
import { usePurchasingAccess } from "../../context";
import { useLoad } from "../../shared/useLoad";
import { DetailList, Panel } from "../../shared/Panel";
import { ErrorState, LoadingState } from "../../shared/states";
import { ActionDrawer } from "../../shared/ActionDrawer";
import { RevealDrawer } from "../../shared/RevealDrawer";
import { formatDate, formatDateTime } from "../../shared/dates";
import { vendorApi } from "../vendorApi";
import { labelOf } from "../useLookups";
import { PAYMENT_METHOD_LABELS, vendorStatus } from "../format";
import { VendorEditDrawer } from "../drawers/VendorEditDrawer";
import { ProfileDrawer } from "../drawers/ProfileDrawer";
import { AliasDrawer, TaxIdDrawer } from "../drawers/GeneralDrawers";
import type { VendorTabProps } from "../VendorDetail";
import type { Alias, Lookups } from "../types";

type Open = null | "edit" | "profile" | "alias" | "tax" | "reveal" | "deactivate" | "reactivate" | { removeAlias: Alias };

export function GeneralTab({ vendor, onVendor, reloadVendor, canEdit, lookups }: VendorTabProps & { lookups: Lookups }) {
  const access = usePurchasingAccess();
  const navigate = useNavigate();
  const [open, setOpen] = useState<Open>(null);
  const contactsLoader = useCallback(() => vendorApi.contacts(vendor.id), [vendor.id]);
  const contacts = useLoad(contactsLoader);
  const profileLoader = useCallback(() => vendorApi.profile(vendor.id), [vendor.id]);
  const profile = useLoad(profileLoader);

  const close = () => setOpen(null);
  const openVendor = (id: number) => {
    setOpen(null);
    navigate(`/purchasing/vendors/${id}`);
  };
  const contactName = (id: number | null) => (id ? contacts.data?.find((c) => c.id === id)?.name ?? `Contact ${id}` : null);
  const canStatus = access.write("vendors") && access.can("vendors", "merge") && vendor.status !== "merged";
  const canRevealTax = access.can("vendorTax", "view") && vendor.hasTaxId;
  const p = profile.data;

  return (
    <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "1fr", md: "minmax(0, 3fr) minmax(0, 2fr)" }, alignItems: "start" }}>
      <Panel
        title="Vendor details"
        actions={
          canEdit && (
            <Button size="small" variant="outlined" startIcon={<EditIcon />} onClick={() => setOpen("edit")}>
              Edit details
            </Button>
          )
        }
      >
        <DetailList
          items={[
            { label: "Vendor code", value: <Box component="span" sx={{ fontFamily: tokens.font.mono }}>{vendor.vendorCode}{vendor.hasCustomCode ? "" : " (automatic)"}</Box> },
            { label: "Name", value: vendor.name },
            { label: "Legal name", value: vendor.legalName },
            { label: "Category", value: labelOf(lookups.categories, vendor.categoryCode) },
            { label: "Business type", value: vendor.businessType },
            { label: "Invoice email", value: vendor.invoiceEmail },
            { label: "Remittance email", value: vendor.remittanceEmail },
            { label: "Website", value: vendor.website },
            { label: "Preferred payment", value: vendor.preferredPaymentMethod ? PAYMENT_METHOD_LABELS[vendor.preferredPaymentMethod] ?? vendor.preferredPaymentMethod : null },
            { label: "Currency", value: vendor.currency },
            { label: "Billing contact", value: contactName(vendor.billingContactId) },
            { label: "Remittance contact", value: contactName(vendor.remittanceContactId) },
            { label: "Customer since", value: vendor.relationshipStartDate ? formatDate(vendor.relationshipStartDate) : null },
            { label: "Our account number", value: vendor.ourAccountNumber },
            { label: "Registration", value: vendor.registrationInfo },
            { label: "Billing instructions", value: vendor.billingInstructions },
            { label: "Notes", value: vendor.notes },
          ]}
        />
      </Panel>

      <Box sx={{ display: "grid", gap: 2, minWidth: 0 }}>
        <Panel title="Status">
          <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexWrap: "wrap" }}>
            <StatusChip {...vendorStatus[vendor.status]} />
            {vendor.status === "inactive" && vendor.deactivationReason && (
              <Typography variant="body2" sx={{ color: tokens.color.muted }}>
                {vendor.deactivationReason}
              </Typography>
            )}
          </Box>
          <Typography variant="caption" sx={{ display: "block", color: tokens.color.muted, mt: 1 }}>
            Created {formatDateTime(vendor.createdAt)} · Last changed {formatDateTime(vendor.updatedAt)}
          </Typography>
          {vendor.mergedFrom.length > 0 && (
            <Typography variant="body2" sx={{ mt: 1 }}>
              Merged into this vendor: {vendor.mergedFrom.map((m) => `${m.vendorCode} ${m.name}`).join(", ")}
            </Typography>
          )}
          {canStatus && (
            <Box sx={{ mt: 1.5 }}>
              {vendor.status === "inactive" ? (
                <Button size="small" variant="outlined" onClick={() => setOpen("reactivate")}>
                  Reactivate vendor
                </Button>
              ) : (
                <Button size="small" variant="outlined" color="error" onClick={() => setOpen("deactivate")}>
                  Deactivate vendor
                </Button>
              )}
            </Box>
          )}
        </Panel>

        <Panel
          title="Aliases"
          subtitle="Other names on invoices. Each finds this vendor."
          actions={
            canEdit && (
              <Button size="small" startIcon={<AddIcon />} onClick={() => setOpen("alias")}>
                Add alias
              </Button>
            )
          }
        >
          {vendor.aliases.length === 0 ? (
            <Typography variant="body2" sx={{ color: tokens.color.muted }}>
              No aliases.
            </Typography>
          ) : (
            <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>
              {vendor.aliases.map((a) => (
                <Chip key={a.id} label={a.alias} size="small" onDelete={canEdit ? () => setOpen({ removeAlias: a }) : undefined} aria-label={`Alias ${a.alias}`} />
              ))}
            </Box>
          )}
        </Panel>

        <Panel
          title="Tax ID"
          actions={
            <>
              {canRevealTax && (
                <Button size="small" onClick={() => setOpen("reveal")}>
                  Show full tax ID
                </Button>
              )}
              {canEdit && (
                <Button size="small" onClick={() => setOpen("tax")}>
                  {vendor.hasTaxId ? "Change" : "Add tax ID"}
                </Button>
              )}
            </>
          }
        >
          <DetailList
            items={[
              { label: "Tax ID", value: vendor.hasTaxId ? <Box component="span" sx={{ fontFamily: tokens.font.mono }}>{vendor.taxIdMasked}</Box> : "Not on file" },
              { label: "Classification", value: vendor.taxClassification },
            ]}
          />
        </Panel>
      </Box>

      <Box sx={{ gridColumn: "1 / -1", minWidth: 0 }}>
        <Panel
          title="Purchasing profile"
          subtitle="Minimums, lead time, shipping and returns."
          actions={
            canEdit &&
            p && (
              <Button size="small" variant="outlined" startIcon={<EditIcon />} onClick={() => setOpen("profile")}>
                Edit profile
              </Button>
            )
          }
        >
          {profile.error && !p ? (
            <ErrorState error={profile.error} onRetry={profile.reload} title="The purchasing profile could not be loaded." />
          ) : !p ? (
            <LoadingState label="Loading profile" />
          ) : (
            <Box sx={{ display: "grid", gap: 2, gridTemplateColumns: { xs: "1fr", md: "1fr 1fr" } }}>
              <DetailList
                items={[
                  { label: "Minimum order value", value: p.minOrderValueCents === null ? null : formatCents(p.minOrderValueCents) },
                  { label: "Minimum order quantity", value: p.minOrderQty },
                  { label: "Lead time", value: p.leadTimeDays === null ? null : `${p.leadTimeDays} day${p.leadTimeDays === 1 ? "" : "s"}` },
                  { label: "Case pack", value: p.casePackNotes },
                  { label: "Shipping terms", value: p.shippingTerms },
                  { label: "Freight", value: p.freightArrangement },
                ]}
              />
              <DetailList
                items={[
                  { label: "Brands supplied", value: p.brandsSupplied },
                  { label: "Categories supplied", value: p.categoriesSupplied },
                  { label: "Return policy", value: p.returnPolicy },
                  { label: "Price list notes", value: p.priceListNotes },
                  { label: "Purchasing notes", value: p.purchasingNotes },
                ]}
              />
            </Box>
          )}
        </Panel>
      </Box>

      <VendorEditDrawer
        open={open === "edit"}
        vendor={vendor}
        contacts={contacts.data ?? []}
        lookups={lookups}
        onClose={close}
        onSaved={onVendor}
        onReload={reloadVendor}
        onOpenVendor={openVendor}
      />
      {p && <ProfileDrawer open={open === "profile"} vendorId={vendor.id} profile={p} onClose={close} onSaved={profile.setData} />}
      <AliasDrawer open={open === "alias"} vendor={vendor} onClose={close} onSaved={onVendor} onOpenVendor={openVendor} />
      <TaxIdDrawer open={open === "tax"} vendor={vendor} onClose={close} onSaved={reloadVendor} />
      <RevealDrawer
        open={open === "reveal"}
        title="Show full tax ID"
        subtitle={`${vendor.vendorCode} ${vendor.name}`}
        onClose={close}
        onReveal={async (reason) => {
          const res = await vendorApi.revealTaxId(vendor.id, reason);
          return (
            <DetailList items={[{ label: "Tax ID", value: <Box component="span" sx={{ fontFamily: tokens.font.mono, fontSize: "1.1rem" }}>{res.taxId}</Box> }]} />
          );
        }}
      />
      <ActionDrawer
        open={open === "deactivate"}
        title="Deactivate vendor"
        subtitle={`${vendor.vendorCode} ${vendor.name}`}
        description="The vendor, its invoices and its history are kept. Purchasing won't accept new invoices or payments for it until it is reactivated. The Invoice Tracker is not affected."
        confirmLabel="Deactivate"
        danger
        onClose={close}
        onConfirm={async (reason) => onVendor((await vendorApi.deactivate(vendor.id, reason)).vendor)}
      />
      <ActionDrawer
        open={open === "reactivate"}
        title="Reactivate vendor"
        subtitle={`${vendor.vendorCode} ${vendor.name}`}
        description="The vendor becomes active again and can receive new invoices and payments."
        confirmLabel="Reactivate"
        onClose={close}
        onConfirm={async (reason) => onVendor((await vendorApi.reactivate(vendor.id, reason)).vendor)}
      />
      <ActionDrawer
        open={typeof open === "object" && open !== null && "removeAlias" in open}
        title="Remove alias"
        subtitle={typeof open === "object" && open !== null && "removeAlias" in open ? `“${open.removeAlias.alias}”` : undefined}
        description="Invoices typed with this name will no longer find this vendor. Invoices already linked keep their vendor."
        confirmLabel="Remove alias"
        danger
        reason="optional"
        onClose={close}
        onConfirm={async (reason) => {
          if (typeof open === "object" && open !== null && "removeAlias" in open) onVendor((await vendorApi.removeAlias(vendor.id, open.removeAlias.id, reason)).vendor);
        }}
      />
    </Box>
  );
}
