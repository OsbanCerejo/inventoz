"use strict";

// Merging a duplicate vendor (source) into the vendor that stays (target). Both rows are locked in id order.
// Invoices are repointed (and take the target's name), contacts, addresses, notes, documents and aliases move,
// the source's name becomes an alias of the target, and the source is kept as history with status "merged".
// Agreements and credit confirmations stay on the source as history; bank accounts move as inactive and
// unverified, never trusted automatically. A source with ledger rows is refused (that case comes later).
// The preview runs the same checks and lists what would move without changing anything.

const { httpError, withTransaction, runCommand, recordEvent } = require("../shared/db");
const v = require("./validate");
const { vendorCodeFor } = require("./names");
const { BUMP_UPDATED_AT, iso } = require("./common");

const LEDGER_TABLES = ["vendorTransactions", "invoiceObligations", "paymentHolds", "invoiceTerms"];

const createMergeService = ({ sequelize, vendorService, bankingAudit }) => {
  const q = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction });

  const lockPair = async (sourceId, targetId, transaction) => {
    const rows = {};
    for (const id of [sourceId, targetId].sort((a, b) => a - b)) {
      // eslint-disable-next-line no-await-in-loop
      const [found] = await q(
        "SELECT id, vendorCode, name, normalizedName, status, mergedIntoVendorId, updatedAt FROM invoiceTrackerVendors WHERE id = :id FOR UPDATE",
        { id },
        transaction
      );
      if (!found.length) throw httpError(404, `Vendor ${id} not found.`, "vendor_not_found");
      rows[id] = found[0];
    }
    return { source: rows[sourceId], target: rows[targetId] };
  };

  /** What would move, and why the merge would be refused. Reads only (inside the caller's transaction). */
  const plan = async (sourceId, targetId, transaction, { lock }) => {
    if (sourceId === targetId) throw v.bad("targetVendorId", "A vendor can't be merged into itself.", "same_vendor");
    const { source, target } = lock
      ? await lockPair(sourceId, targetId, transaction)
      : await (async () => {
          const [rows] = await q("SELECT id, vendorCode, name, normalizedName, status, mergedIntoVendorId, updatedAt FROM invoiceTrackerVendors WHERE id IN (:ids)", { ids: [sourceId, targetId] }, transaction);
          const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
          if (!byId[sourceId]) throw httpError(404, `Vendor ${sourceId} not found.`, "vendor_not_found");
          if (!byId[targetId]) throw httpError(404, `Vendor ${targetId} not found.`, "vendor_not_found");
          return { source: byId[sourceId], target: byId[targetId] };
        })();

    const blockers = [];
    // A merged source may be merged again into the same target: that sweeps up invoices the Invoice Tracker
    // attached to the old name after the first merge.
    const sweep = source.status === "merged";
    if (sweep && Number(source.mergedIntoVendorId) !== Number(target.id)) {
      blockers.push({ code: "source_merged", message: "The source was already merged into a different vendor." });
    }
    if (target.status === "merged") blockers.push({ code: "target_merged", message: "The target vendor was itself merged; merge into the vendor it was merged into." });
    if (target.status === "inactive") blockers.push({ code: "target_inactive", message: "The target vendor is inactive. Reactivate it first." });

    const ledger = {};
    for (const table of LEDGER_TABLES) {
      // eslint-disable-next-line no-await-in-loop
      const [[{ n }]] = await q(`SELECT COUNT(*) AS n FROM ${table} WHERE vendorId = :id`, { id: source.id }, transaction);
      ledger[table] = Number(n);
    }
    if (Object.values(ledger).some((n) => n > 0)) {
      blockers.push({ code: "source_has_ledger_rows", message: "The source vendor has payments, obligations, holds or captured terms. Merging those is not supported yet.", ledger });
    }

    const [invoices] = await q(
      "SELECT id, invoiceNumber, vendorName, orderDate, isArchived FROM invoiceTrackerInvoices WHERE vendorId = :id ORDER BY id",
      { id: source.id },
      transaction
    );
    const [invoiceConflicts] = await q(
      `SELECT s.id AS sourceInvoiceId, t.id AS targetInvoiceId, s.invoiceNumber
         FROM invoiceTrackerInvoices s JOIN invoiceTrackerInvoices t ON t.invoiceNumber = s.invoiceNumber AND t.vendorId = :targetId
        WHERE s.vendorId = :sourceId AND s.isArchived = 0 AND t.isArchived = 0 ORDER BY s.id`,
      { sourceId: source.id, targetId: target.id },
      transaction
    );
    if (invoiceConflicts.length) {
      blockers.push({
        code: "invoice_number_conflict",
        message: "Both vendors have an open invoice with the same number. Archive or renumber one of them first.",
        conflicts: invoiceConflicts,
      });
    }
    const [contacts] = await q("SELECT id, name, isPrimary, status FROM vendorContacts WHERE vendorId = :id ORDER BY id", { id: source.id }, transaction);
    const [[targetPrimary]] = await q("SELECT COUNT(*) AS n FROM vendorContacts WHERE vendorId = :id AND isPrimary = 1", { id: target.id }, transaction);
    const [addresses] = await q("SELECT id, addressType, isDefault, status FROM vendorAddresses WHERE vendorId = :id ORDER BY id", { id: source.id }, transaction);
    const [targetDefaults] = await q("SELECT addressType FROM vendorAddresses WHERE vendorId = :id AND isDefault = 1 AND status = 'active'", { id: target.id }, transaction);
    const targetDefaultTypes = new Set(targetDefaults.map((r) => r.addressType));
    const [[notes]] = await q("SELECT COUNT(*) AS n FROM vendorNotes WHERE vendorId = :id", { id: source.id }, transaction);
    const [documents] = await q(
      "SELECT id, ownerType, ownerId, kind FROM purchasingDocuments WHERE vendorId = :id AND ownerType IN ('vendor','invoice','bank_account') ORDER BY id",
      { id: source.id },
      transaction
    );
    const [aliases] = await q("SELECT id, alias FROM vendorAliases WHERE vendorId = :id ORDER BY id", { id: source.id }, transaction);
    const [bankAccounts] = await q("SELECT id, status, verificationStatus FROM vendorBankAccounts WHERE vendorId = :id ORDER BY id", { id: source.id }, transaction);
    const [[agreements]] = await q("SELECT COUNT(*) AS n FROM vendorAgreements WHERE vendorId = :id", { id: source.id }, transaction);
    const [[confirmations]] = await q("SELECT COUNT(*) AS n FROM vendorCreditConfirmations WHERE vendorId = :id", { id: source.id }, transaction);

    return {
      source: { id: source.id, vendorCode: vendorCodeFor(source), name: source.name, status: source.status, normalizedName: source.normalizedName, updatedAt: iso(source.updatedAt) },
      target: { id: target.id, vendorCode: vendorCodeFor(target), name: target.name, status: target.status },
      sweep,
      canMerge: blockers.length === 0,
      blockers,
      willMove: {
        invoices: invoices.map((i) => ({ id: i.id, invoiceNumber: i.invoiceNumber, vendorName: i.vendorName, orderDate: i.orderDate, isArchived: Boolean(i.isArchived) })),
        contacts: contacts.map((c) => ({ id: c.id, name: c.name, status: c.status, losesPrimary: Boolean(c.isPrimary) && Number(targetPrimary.n) > 0 })),
        addresses: addresses.map((a) => ({ id: a.id, addressType: a.addressType, status: a.status, losesDefault: Boolean(a.isDefault) && targetDefaultTypes.has(a.addressType) })),
        notes: Number(notes.n),
        documents: documents.map((d) => ({ id: d.id, ownerType: d.ownerType, ownerId: d.ownerId, kind: d.kind })),
        aliases: aliases.map((a) => a.alias),
        newAlias: sweep ? null : source.name,
        bankAccounts: bankAccounts.map((b) => ({ id: b.id, status: b.status, becomes: { status: ["active", "pending_approval"].includes(b.status) ? "inactive" : b.status, verificationStatus: "unverified" } })),
      },
      staysAsHistory: { agreements: Number(agreements.n), creditConfirmations: Number(confirmations.n) },
      ledger,
    };
  };

  const preview = (sourceId, targetVendorId) => {
    const targetId = v.integer(targetVendorId, "targetVendorId", { min: 1, required: true });
    return withTransaction(sequelize, (transaction) => plan(Number(sourceId), targetId, transaction, { lock: false }));
  };

  const event = (transaction, actor, requestId, reasonText, e) =>
    recordEvent(sequelize, transaction, { userId: actor?.id, requestId, reason: reasonText, ...e });

  const doMerge = async (sourceId, targetId, reasonText, actor, transaction, requestId) => {
    const p = await plan(sourceId, targetId, transaction, { lock: true });
    if (!p.canMerge) {
      const error = httpError(409, p.blockers.map((b) => b.message).join(" "), p.blockers[0].code);
      error.details = { blockers: p.blockers };
      throw error;
    }
    const { source, target } = p;
    const userId = actor?.id || null;
    const base = { entityType: "vendor", entityId: source.id, vendorId: source.id };

    // 1. Invoices: same rows, new vendor id and name. updatedAt moves so an Invoice Tracker page opened before
    //    the merge must reload before saving (its optimistic check refuses the stale copy).
    const invoiceIds = p.willMove.invoices.map((i) => i.id);
    if (invoiceIds.length) {
      await q(
        "UPDATE invoiceTrackerInvoices SET vendorId = :targetId, vendorName = :targetName, updatedAt = GREATEST(NOW(), updatedAt + INTERVAL 1 SECOND) WHERE vendorId = :sourceId",
        { targetId: target.id, targetName: target.name, sourceId: source.id },
        transaction
      );
    }
    await event(transaction, actor, requestId, reasonText, { ...base, action: "vendor.merge.invoices_moved", invoiceId: null, after: { targetVendorId: target.id, invoiceIds, vendorName: target.name } });
    for (const inv of p.willMove.invoices) {
      // eslint-disable-next-line no-await-in-loop
      await event(transaction, actor, requestId, reasonText, {
        action: "invoice.vendor_changed_by_merge",
        entityType: "invoice",
        entityId: inv.id,
        vendorId: target.id,
        invoiceId: inv.id,
        before: { vendorId: source.id, vendorName: inv.vendorName },
        after: { vendorId: target.id, vendorName: target.name },
      });
    }

    // 2. Contacts (subscriptions and roles follow them). The target keeps its own primary contact.
    const contactIds = p.willMove.contacts.map((c) => c.id);
    if (contactIds.length) {
      const [[tp]] = await q("SELECT COUNT(*) AS n FROM vendorContacts WHERE vendorId = :id AND isPrimary = 1", { id: target.id }, transaction);
      await q(
        `UPDATE vendorContacts SET vendorId = :targetId, ${Number(tp.n) > 0 ? "isPrimary = 0," : ""} lastUpdatedBy = :userId, updatedAt = NOW() WHERE vendorId = :sourceId`,
        { targetId: target.id, sourceId: source.id, userId },
        transaction
      );
    }
    await event(transaction, actor, requestId, reasonText, { ...base, action: "vendor.merge.contacts_moved", after: { targetVendorId: target.id, contactIds } });

    // 3. Addresses. A source default of a type the target already has a default for stops being a default first,
    //    so the database's one-default-per-type key is never violated.
    const addressIds = p.willMove.addresses.map((a) => a.id);
    const lostDefaults = p.willMove.addresses.filter((a) => a.losesDefault).map((a) => a.id);
    if (lostDefaults.length) await q("UPDATE vendorAddresses SET isDefault = 0, updatedAt = NOW() WHERE id IN (:ids)", { ids: lostDefaults }, transaction);
    if (addressIds.length) {
      await q("UPDATE vendorAddresses SET vendorId = :targetId, lastUpdatedBy = :userId, updatedAt = NOW() WHERE vendorId = :sourceId", { targetId: target.id, sourceId: source.id, userId }, transaction);
    }
    await event(transaction, actor, requestId, reasonText, { ...base, action: "vendor.merge.addresses_moved", after: { targetVendorId: target.id, addressIds, defaultsCleared: lostDefaults } });

    // 4. Notes.
    const [noteRows] = await q("SELECT id FROM vendorNotes WHERE vendorId = :sourceId", { sourceId: source.id }, transaction);
    if (noteRows.length) await q("UPDATE vendorNotes SET vendorId = :targetId WHERE vendorId = :sourceId", { targetId: target.id, sourceId: source.id }, transaction);
    await event(transaction, actor, requestId, reasonText, { ...base, action: "vendor.merge.notes_moved", after: { targetVendorId: target.id, noteIds: noteRows.map((n) => n.id) } });

    // 5. Documents of the vendor, its invoices and its bank accounts (agreement documents stay with the agreements).
    const documentIds = p.willMove.documents.map((d) => d.id);
    if (documentIds.length) {
      await q(
        "UPDATE purchasingDocuments SET vendorId = :targetId, ownerId = IF(ownerType = 'vendor', :targetId, ownerId) WHERE id IN (:ids)",
        { targetId: target.id, ids: documentIds },
        transaction
      );
    }
    await event(transaction, actor, requestId, reasonText, { ...base, action: "vendor.merge.documents_moved", after: { targetVendorId: target.id, documentIds } });

    // 6. Bank accounts: moved, but inactive and unverified; someone must review and approve them again.
    const bankIds = p.willMove.bankAccounts.map((b) => b.id);
    if (bankIds.length) {
      await q(
        `UPDATE vendorBankAccounts SET vendorId = :targetId,
                status = IF(status IN ('active','pending_approval'), 'inactive', status),
                verificationStatus = 'unverified', isDefault = 0,
                effectiveTo = IF(status IN ('active','pending_approval') AND effectiveTo IS NULL, CURDATE(), effectiveTo),
                updatedAt = NOW()
          WHERE vendorId = :sourceId`,
        { targetId: target.id, sourceId: source.id },
        transaction
      );
      for (const bankId of bankIds) {
        // eslint-disable-next-line no-await-in-loop
        await bankingAudit(transaction, { vendorId: target.id, bankAccountId: bankId, action: "merge_move", userId, reason: `Moved from vendor ${source.id} by merge: ${reasonText}`.slice(0, 500) });
      }
    }
    await event(transaction, actor, requestId, reasonText, {
      ...base,
      action: "vendor.merge.bank_accounts_moved",
      after: { targetVendorId: target.id, bankAccountIds: bankIds, status: "inactive", verificationStatus: "unverified" },
    });

    // 7. Aliases, then the source's own name becomes an alias of the target.
    const [aliasRows] = await q("SELECT id, alias FROM vendorAliases WHERE vendorId = :sourceId", { sourceId: source.id }, transaction);
    if (aliasRows.length) await q("UPDATE vendorAliases SET vendorId = :targetId WHERE vendorId = :sourceId", { targetId: target.id, sourceId: source.id }, transaction);
    await event(transaction, actor, requestId, reasonText, { ...base, action: "vendor.merge.aliases_moved", after: { targetVendorId: target.id, aliases: aliasRows.map((a) => a.alias) } });
    // 8. The source stays as history (marked merged first, so its old name is free to become an alias).
    if (!p.sweep) {
      await q(
        `UPDATE invoiceTrackerVendors SET status = 'merged', mergedIntoVendorId = :targetId, lastUpdatedBy = :userId, ${BUMP_UPDATED_AT} WHERE id = :sourceId`,
        { targetId: target.id, sourceId: source.id, userId },
        transaction
      );
    }
    const [[targetFull]] = await q("SELECT id, normalizedName FROM invoiceTrackerVendors WHERE id = :id", { id: target.id }, transaction);
    let newAlias = null;
    if (!p.sweep && source.normalizedName !== targetFull.normalizedName) {
      newAlias = await vendorService.insertAlias(targetFull, source.name, actor, transaction, { requestId, viaMerge: true });
    }

    await event(transaction, actor, requestId, reasonText, {
      ...base,
      action: p.sweep ? "vendor.merge_swept" : "vendor.merged",
      before: { status: source.status },
      after: { status: "merged", mergedIntoVendorId: target.id },
    });
    await event(transaction, actor, requestId, reasonText, {
      action: "vendor.merge_received",
      entityType: "vendor",
      entityId: target.id,
      vendorId: target.id,
      after: {
        sourceVendorId: source.id,
        invoices: invoiceIds.length,
        contacts: contactIds.length,
        addresses: addressIds.length,
        notes: noteRows.length,
        documents: documentIds.length,
        bankAccounts: bankIds.length,
        aliases: aliasRows.length + (newAlias ? 1 : 0),
      },
    });
    return {
      sourceVendorId: source.id,
      targetVendorId: target.id,
      sweep: p.sweep,
      moved: {
        invoiceIds,
        contactIds,
        addressIds,
        noteIds: noteRows.map((n) => n.id),
        documentIds,
        bankAccountIds: bankIds,
        aliases: aliasRows.map((a) => a.alias),
        newAlias: newAlias ? newAlias.alias : null,
      },
    };
  };

  /** Merges `sourceId` into `targetVendorId`. A reason is required; idempotent with a request id. */
  const merge = (sourceId, body = {}, actor, { requestId } = {}) => {
    const targetId = v.integer(body.targetVendorId, "targetVendorId", { min: 1, required: true });
    const reasonText = v.reason(body.reason);
    const source = Number(sourceId);
    const work = (t) => doMerge(source, targetId, reasonText, actor, t, requestId);
    if (requestId) return runCommand(sequelize, { requestId, command: "vendor.merge", payload: { sourceId: source, targetId, reason: reasonText }, userId: actor?.id }, work);
    return withTransaction(sequelize, work).then((r) => ({ ...r, replayed: false }));
  };

  return { preview, merge };
};

module.exports = { createMergeService, LEDGER_TABLES };
