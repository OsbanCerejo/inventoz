"use strict";

// VendorService: the vendor as a first-class record on invoiceTrackerVendors (same table, same ids as the
// Invoice Tracker). Create, search, update with optimistic concurrency, duplicates and aliases, deactivation,
// the purchasing profile and the CSV export.

const { httpError, withTransaction, runCommand, recordEvent } = require("../shared/db");
const { toDecimal } = require("../shared/money");
const { normalizeEmail } = require("../../../core/contact/email");
const v = require("./validate");
const { normalizeVendorName, displayVendorName, similarityKeys, vendorCodeFor, codeSql, checkCustomCode } = require("./names");
const { vendorColumns, BUMP_UPDATED_AT, lockVendor, requireVendor, assertNotMerged, serializeVendor, iso } = require("./common");
const od = require("../shared/oldData");

const PAYMENT_METHODS = ["ach", "wire", "check", "card", "zelle", "paypal", "cash", "other"];
const CREATE_STATUSES = ["prospective", "active"];
const LIST_STATUSES = ["prospective", "active", "inactive", "merged"];
const SORTS = {
  name: "v.name",
  code: codeSql("v"),
  status: "v.status",
  createdAt: "v.createdAt",
  updatedAt: "v.updatedAt",
};

const isDupEntry = (error, key) => {
  const code = error?.parent?.code || error?.original?.code;
  if (code !== "ER_DUP_ENTRY") return false;
  return key ? String(error?.parent?.sqlMessage || error?.message || "").includes(key) : true;
};

const conflict = (status, message, code, details) => {
  const error = httpError(status, message, code);
  error.details = details;
  return error;
};

const summary = (row) => ({
  id: Number(row.id),
  vendorCode: vendorCodeFor(row),
  name: row.name,
  status: row.status,
  mergedIntoVendorId: row.mergedIntoVendorId ?? null,
});

// Fields a client may set, with their checks. Status changes beyond prospective/active have their own actions.
const FIELD_PARSERS = {
  legalName: (x) => v.text(x, "legalName", { max: 255, collapse: true }),
  categoryCode: (x) => v.text(x, "categoryCode", { max: 40 }),
  businessType: (x) => v.text(x, "businessType", { max: 64 }),
  website: (x) => {
    const out = v.text(x, "website", { max: 255 });
    if (out && !/^(https?:\/\/)?[^\s/]+\.[^\s]+$/i.test(out)) throw v.bad("website", "website must look like example.com.");
    return out;
  },
  ourAccountNumber: (x) => v.text(x, "ourAccountNumber", { max: 64 }),
  relationshipStartDate: (x) => v.date(x, "relationshipStartDate"),
  notes: (x) => v.text(x, "notes", { max: 10000 }),
  registrationInfo: (x) => v.text(x, "registrationInfo", { max: 255 }),
  taxClassification: (x) => v.text(x, "taxClassification", { max: 64 }),
  invoiceEmail: (x) => normalizeEmail(x, { field: "invoiceEmail" }),
  remittanceEmail: (x) => normalizeEmail(x, { field: "remittanceEmail" }),
  preferredPaymentMethod: (x) => v.oneOf(x, "preferredPaymentMethod", PAYMENT_METHODS),
  currency: (x) => {
    const out = v.text(x, "currency", { max: 3, required: true }).toUpperCase();
    if (!/^[A-Z]{3}$/.test(out)) throw v.bad("currency", "currency must be a 3-letter code such as USD.");
    return out;
  },
  billingInstructions: (x) => v.text(x, "billingInstructions", { max: 5000 }),
  billingContactId: (x) => (x === null || x === undefined || x === "" ? null : v.integer(x, "billingContactId", { min: 1 })),
  remittanceContactId: (x) => (x === null || x === undefined || x === "" ? null : v.integer(x, "remittanceContactId", { min: 1 })),
};
const META_KEYS = new Set(["expectedUpdatedAt", "confirmNotDuplicate", "requestId"]);
const SENSITIVE_INPUT = new Set(["taxId", "taxIdEncrypted", "taxIdLast4"]);

// Release 5.1: the invoice counts on the vendor list, the vendor page and the CSV follow "Show old data" (OD-4: vendors
// stay, their counts include new invoices only while old data is hidden). Given no oldData, everything counts.
const createVendorService = ({ sequelize, oldData = null }) => {
  const q = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction });
  const scopeOf = async () => (oldData ? oldData.scope() : od.SHOW_ALL);

  const refuseUnknown = (body, allowed) => {
    Object.keys(body || {}).forEach((key) => {
      if (SENSITIVE_INPUT.has(key)) {
        throw v.bad(key, "The tax id has its own protected endpoint: PUT /vendors/:id/tax-id.", "use_tax_id_endpoint");
      }
      if (!allowed.has(key)) throw v.bad(key, `Unknown field: ${key}.`, "unknown_field");
    });
  };

  const parseFields = (body) => {
    const out = {};
    Object.keys(FIELD_PARSERS).forEach((key) => {
      if (v.has(body, key)) out[key] = FIELD_PARSERS[key](body[key]);
    });
    return out;
  };

  const checkCategory = async (code, transaction) => {
    if (!code) return;
    const [rows] = await q("SELECT code FROM vendorCategories WHERE code = :code AND isActive = 1", { code }, transaction);
    if (!rows.length) throw v.bad("categoryCode", "Unknown vendor category.", "unknown_category");
  };

  const checkContactOfVendor = async (vendorId, contactId, field, transaction) => {
    if (!contactId) return;
    const [rows] = await q("SELECT id FROM vendorContacts WHERE id = :contactId AND vendorId = :vendorId AND status = 'active'", { contactId, vendorId }, transaction);
    if (!rows.length) throw v.bad(field, `${field} must be an active contact of this vendor.`, "invalid_contact");
  };

  const checkCodeFree = async (code, vendorId, transaction) => {
    if (!code) return;
    const [rows] = await q(
      `SELECT id, vendorCode, name, status, mergedIntoVendorId FROM invoiceTrackerVendors v WHERE ${codeSql("v")} = :code AND id <> :vendorId`,
      { code, vendorId: vendorId || 0 },
      transaction
    );
    if (rows.length) throw conflict(409, "This vendor code is already used.", "vendor_code_taken", { existing: summary(rows[0]) });
  };

  /**
   * Duplicate control for a name. exact: the same normalized name, or another vendor's alias.
   * similar: same letters and digits (accents folded), or the same once "Inc", "LLC"... are removed.
   */
  const findDuplicates = async (name, { excludeVendorId = null, transaction } = {}) => {
    const normalized = normalizeVendorName(name);
    const [exactRows] = await q(
      "SELECT id, vendorCode, name, status, mergedIntoVendorId FROM invoiceTrackerVendors WHERE normalizedName = :normalized AND id <> :exclude",
      { normalized, exclude: excludeVendorId || 0 },
      transaction
    );
    const [aliasRows] = await q(
      `SELECT v.id, v.vendorCode, v.name, v.status, v.mergedIntoVendorId, a.alias
         FROM vendorAliases a JOIN invoiceTrackerVendors v ON v.id = a.vendorId
        WHERE a.normalizedAlias = :normalized AND a.vendorId <> :exclude`,
      { normalized, exclude: excludeVendorId || 0 },
      transaction
    );
    const exact = exactRows.length
      ? { ...summary(exactRows[0]), matchedOn: "name" }
      : aliasRows.length
        ? { ...summary(aliasRows[0]), matchedOn: "alias", alias: aliasRows[0].alias }
        : null;

    const keys = new Set(similarityKeys(name));
    const [all] = await q(
      "SELECT id, vendorCode, name, status, mergedIntoVendorId FROM invoiceTrackerVendors WHERE id <> :exclude AND status <> 'merged'",
      { exclude: excludeVendorId || 0 },
      transaction
    );
    const [aliases] = await q("SELECT vendorId, alias FROM vendorAliases WHERE vendorId <> :exclude", { exclude: excludeVendorId || 0 }, transaction);
    const byId = new Map(all.map((r) => [Number(r.id), r]));
    const similar = new Map();
    all.forEach((r) => {
      if (similarityKeys(r.name).some((k) => keys.has(k))) similar.set(Number(r.id), { ...summary(r), matchedOn: "similar_name", matchedText: r.name });
    });
    aliases.forEach((a) => {
      const owner = byId.get(Number(a.vendorId));
      if (owner && !similar.has(Number(owner.id)) && similarityKeys(a.alias).some((k) => keys.has(k))) {
        similar.set(Number(owner.id), { ...summary(owner), matchedOn: "similar_alias", matchedText: a.alias });
      }
    });
    if (exact) similar.delete(exact.id);
    return { normalizedName: normalized, exact, possibleDuplicates: [...similar.values()].sort((a, b) => a.id - b.id) };
  };

  const assertNoDuplicate = async (name, { excludeVendorId, confirmNotDuplicate, transaction }) => {
    const found = await findDuplicates(name, { excludeVendorId, transaction });
    if (found.exact) {
      throw conflict(409, `A vendor with this name already exists (${found.exact.vendorCode} ${found.exact.name}).`, "duplicate_vendor", {
        existing: found.exact,
      });
    }
    if (found.possibleDuplicates.length && confirmNotDuplicate !== true) {
      throw conflict(409, "Vendors with a similar name exist. Check them, then confirm this is a different vendor.", "possible_duplicate", {
        possibleDuplicates: found.possibleDuplicates,
      });
    }
    return found;
  };

  const loadAliases = async (vendorIds, transaction) => {
    if (!vendorIds.length) return new Map();
    const [rows] = await q(
      "SELECT id, vendorId, alias, normalizedAlias, createdBy, createdAt FROM vendorAliases WHERE vendorId IN (:vendorIds) ORDER BY alias",
      { vendorIds },
      transaction
    );
    const map = new Map();
    rows.forEach((r) => {
      const list = map.get(Number(r.vendorId)) || [];
      list.push({ id: r.id, alias: r.alias, normalizedAlias: r.normalizedAlias, createdBy: r.createdBy, createdAt: iso(r.createdAt) });
      map.set(Number(r.vendorId), list);
    });
    return map;
  };

  /** Inserts one alias after the uniqueness rules: not a name or alias of another vendor, not this vendor's name. */
  const insertAlias = async (vendor, rawAlias, actor, transaction, { requestId, viaMerge = false } = {}) => {
    const alias = v.text(rawAlias, "alias", { max: 255, collapse: true, required: true });
    const normalizedAlias = normalizeVendorName(alias);
    if (!viaMerge && normalizedAlias === vendor.normalizedName) {
      throw v.bad("alias", "An alias can't be the vendor's own name.", "alias_is_name");
    }
    const [nameRows] = await q(
      "SELECT id, vendorCode, name, status, mergedIntoVendorId FROM invoiceTrackerVendors WHERE normalizedName = :n AND id <> :vendorId AND status <> 'merged'",
      { n: normalizedAlias, vendorId: vendor.id },
      transaction
    );
    if (nameRows.length) {
      throw conflict(409, "This alias is another vendor's name.", "alias_conflict", { existing: summary(nameRows[0]) });
    }
    const [aliasRows] = await q(
      `SELECT a.vendorId, v.vendorCode, v.name, v.status, v.mergedIntoVendorId, v.id
         FROM vendorAliases a JOIN invoiceTrackerVendors v ON v.id = a.vendorId WHERE a.normalizedAlias = :n`,
      { n: normalizedAlias },
      transaction
    );
    if (aliasRows.length) {
      if (Number(aliasRows[0].vendorId) === Number(vendor.id)) {
        if (viaMerge) return null;
        throw conflict(409, "This vendor already has this alias.", "alias_exists", {});
      }
      throw conflict(409, "This alias belongs to another vendor.", "alias_conflict", { existing: summary(aliasRows[0]) });
    }
    let inserted;
    try {
      [inserted] = await q(
        "INSERT INTO vendorAliases (vendorId, alias, normalizedAlias, createdBy) VALUES (:vendorId, :alias, :normalizedAlias, :userId)",
        { vendorId: vendor.id, alias, normalizedAlias, userId: actor?.id || null },
        transaction
      );
    } catch (error) {
      if (isDupEntry(error)) throw conflict(409, "This alias belongs to another vendor.", "alias_conflict", {});
      throw error;
    }
    await recordEvent(sequelize, transaction, {
      userId: actor?.id,
      action: viaMerge ? "vendor.alias_added_by_merge" : "vendor.alias_added",
      entityType: "vendor_alias",
      entityId: inserted,
      vendorId: vendor.id,
      after: { alias, normalizedAlias },
      requestId,
    });
    return { id: inserted, alias, normalizedAlias };
  };

  const get = async (vendorId, { transaction } = {}) => {
    const row = await requireVendor(sequelize, vendorId, { transaction });
    const aliases = (await loadAliases([Number(row.id)], transaction)).get(Number(row.id)) || [];
    const scope = await scopeOf();
    const [[counts]] = await q(
      `SELECT
         (SELECT COUNT(*) FROM invoiceTrackerInvoices i WHERE i.vendorId = :id${od.andIf(scope, od.newInvoice("i"))}) AS invoices,
         (SELECT COUNT(*) FROM vendorContacts WHERE vendorId = :id AND status = 'active') AS activeContacts,
         (SELECT COUNT(*) FROM vendorAddresses WHERE vendorId = :id AND status = 'active') AS activeAddresses,
         (SELECT COUNT(*) FROM vendorNotes WHERE vendorId = :id AND deletedAt IS NULL) AS notes,
         (SELECT COUNT(*) FROM purchasingDocuments WHERE vendorId = :id AND deletedAt IS NULL) AS documents`,
      { id: row.id, ...od.params(scope) },
      transaction
    );
    const [merged] = await q("SELECT id, vendorCode, name FROM invoiceTrackerVendors WHERE mergedIntoVendorId = :id ORDER BY id", { id: row.id }, transaction);
    return serializeVendor(row, {
      aliases,
      counts: Object.fromEntries(Object.entries(counts).map(([k, n]) => [k, Number(n)])),
      mergedFrom: merged.map((m) => ({ id: m.id, vendorCode: vendorCodeFor(m), name: m.name })),
    });
  };

  const list = async (query = {}) => {
    const where = [];
    const scope = await scopeOf();
    const repl = { ...od.params(scope) };
    const status = String(query.status || "").trim();
    if (status && status !== "all") {
      const wanted = status.split(",").map((s) => s.trim()).filter(Boolean);
      wanted.forEach((s) => v.oneOf(s, "status", LIST_STATUSES));
      where.push("v.status IN (:statuses)");
      repl.statuses = wanted;
    } else if (!status) {
      where.push("v.status <> 'merged'");
    }
    if (query.category) {
      where.push("v.categoryCode = :category");
      repl.category = String(query.category);
    }
    const text = String(query.q || "").trim().replace(/\s+/g, " ");
    if (text) {
      if (text.length > 200) throw v.bad("q", "The search text is too long.");
      repl.like = `%${v.escapeLike(text)}%`;
      repl.likeNorm = `%${v.escapeLike(normalizeVendorName(text))}%`;
      where.push(`(v.name LIKE :like OR v.normalizedName LIKE :likeNorm OR v.legalName LIKE :like OR ${codeSql("v")} LIKE :like
        OR EXISTS (SELECT 1 FROM vendorAliases a WHERE a.vendorId = v.id AND a.normalizedAlias LIKE :likeNorm)
        OR EXISTS (SELECT 1 FROM vendorContacts c WHERE c.vendorId = v.id AND c.email LIKE :like))`);
    }
    const page = v.integer(query.page ?? 1, "page", { min: 1, max: 100000 });
    const pageSize = v.integer(query.pageSize ?? 25, "pageSize", { min: 1, max: 100 });
    const sortKey = query.sort ? v.oneOf(String(query.sort), "sort", Object.keys(SORTS)) : "name";
    const dir = String(query.dir || "asc").toLowerCase() === "desc" ? "DESC" : "ASC";
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const [[{ total }]] = await q(`SELECT COUNT(*) AS total FROM invoiceTrackerVendors v ${whereSql}`, repl);
    const [rows] = await q(
      `SELECT ${vendorColumns("v")}, (v.taxIdEncrypted IS NOT NULL) AS hasTaxId,
              (SELECT COUNT(*) FROM invoiceTrackerInvoices i WHERE i.vendorId = v.id${od.andIf(scope, od.newInvoice("i"))}) AS invoiceCount
         FROM invoiceTrackerVendors v ${whereSql}
        ORDER BY ${SORTS[sortKey]} ${dir}, v.id ${dir}
        LIMIT :limit OFFSET :offset`,
      { ...repl, limit: pageSize, offset: (page - 1) * pageSize }
    );
    const aliases = await loadAliases(rows.map((r) => Number(r.id)));
    return {
      items: rows.map((r) => serializeVendor(r, { aliases: (aliases.get(Number(r.id)) || []).map((a) => a.alias), invoiceCount: Number(r.invoiceCount) })),
      total: Number(total),
      page,
      pageSize,
      sort: sortKey,
      dir: dir.toLowerCase(),
    };
  };

  const doCreate = async (input, actor, transaction, requestId) => {
    const name = v.text(input.name, "name", { max: 255, collapse: true, required: true });
    const fields = parseFields(input);
    if (fields.billingContactId || fields.remittanceContactId) {
      throw v.bad("billingContactId", "Add contacts after creating the vendor, then choose the billing and remittance contacts.");
    }
    const status = v.oneOf(input.status ?? "active", "status", CREATE_STATUSES);
    const vendorCode = v.has(input, "vendorCode") ? checkCustomCode(input.vendorCode) : null;
    const aliasList = input.aliases === undefined || input.aliases === null ? [] : input.aliases;
    if (!Array.isArray(aliasList) || aliasList.length > 50) throw v.bad("aliases", "aliases must be a list (50 at most).");

    await checkCategory(fields.categoryCode, transaction);
    await assertNoDuplicate(name, { confirmNotDuplicate: input.confirmNotDuplicate, transaction });
    await checkCodeFree(vendorCode, null, transaction);

    const columns = { ...fields, name: displayVendorName(name), normalizedName: normalizeVendorName(name), vendorCode, status };
    if (columns.currency === undefined) delete columns.currency;
    const keys = Object.keys(columns);
    let vendorId;
    try {
      [vendorId] = await q(
        `INSERT INTO invoiceTrackerVendors (${keys.join(", ")}, createdBy, lastUpdatedBy, createdAt, updatedAt)
         VALUES (${keys.map((k) => `:${k}`).join(", ")}, :userId, :userId, NOW(), NOW())`,
        { ...columns, userId: actor?.id || null },
        transaction
      );
    } catch (error) {
      if (isDupEntry(error, "itv_vendor_code")) throw conflict(409, "This vendor code is already used.", "vendor_code_taken", {});
      if (isDupEntry(error)) throw conflict(409, "A vendor with this name already exists.", "duplicate_vendor", {});
      throw error;
    }
    const vendor = await lockVendor(sequelize, vendorId, transaction);
    for (const alias of aliasList) {
      // eslint-disable-next-line no-await-in-loop
      await insertAlias(vendor, alias, actor, transaction, { requestId });
    }
    const created = await get(vendorId, { transaction });
    await recordEvent(sequelize, transaction, {
      userId: actor?.id,
      action: "vendor.created",
      entityType: "vendor",
      entityId: vendorId,
      vendorId,
      after: { ...columns, vendorCode: created.vendorCode, aliases: created.aliases.map((a) => a.alias) },
      requestId,
    });
    return { vendor: created };
  };

  /** Creates a vendor. Only the name is required. Idempotent when a request id is given. */
  const create = async (input = {}, actor, { requestId } = {}) => {
    const allowed = new Set([...Object.keys(FIELD_PARSERS), "name", "status", "vendorCode", "aliases", ...META_KEYS]);
    refuseUnknown(input, allowed);
    if (requestId) {
      return runCommand(sequelize, { requestId, command: "vendor.create", payload: input, userId: actor?.id }, (t) => doCreate(input, actor, t, requestId));
    }
    const result = await withTransaction(sequelize, (t) => doCreate(input, actor, t, null));
    return { ...result, replayed: false };
  };

  /**
   * Creates a vendor inside the caller's transaction, with the same checks as create() (Release 4: an invoice saved
   * with a new vendor's name; a new shipper with its category). Only the name, the category and confirmNotDuplicate are taken.
   */
  const createWithin = (input, actor, transaction) =>
    doCreate(
      { name: input?.name, confirmNotDuplicate: input?.confirmNotDuplicate === true, ...(input?.categoryCode ? { categoryCode: input.categoryCode } : {}) },
      actor,
      transaction,
      null
    );

  const assertFresh = (row, expectedUpdatedAt) => {
    const expected = v.timestamp(expectedUpdatedAt, "expectedUpdatedAt");
    if (!expected) throw v.bad("expectedUpdatedAt", "expectedUpdatedAt (the updatedAt you loaded) is required.", "expected_updated_at_required");
    if (new Date(row.updatedAt).getTime() !== expected.getTime()) {
      throw conflict(409, "This vendor was changed by someone else. Reload it and try again.", "stale_vendor", { currentUpdatedAt: iso(row.updatedAt) });
    }
  };

  /** Updates profile fields with optimistic concurrency. A rename keeps the old name as an alias. */
  const update = async (vendorId, input = {}, actor, { requestId } = {}) => {
    const allowed = new Set([...Object.keys(FIELD_PARSERS), "name", "status", "vendorCode", ...META_KEYS]);
    refuseUnknown(input, allowed);
    return withTransaction(sequelize, async (transaction) => {
      const row = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(row);
      assertFresh(row, input.expectedUpdatedAt);
      const changes = parseFields(input);
      if (v.has(input, "name")) {
        const name = v.text(input.name, "name", { max: 255, collapse: true, required: true });
        changes.name = displayVendorName(name);
        changes.normalizedName = normalizeVendorName(name);
      }
      if (v.has(input, "status")) {
        const status = v.oneOf(input.status, "status", CREATE_STATUSES, { required: true });
        if (row.status === "inactive" && status !== "inactive") {
          throw httpError(409, "This vendor is inactive. Reactivate it (with a reason) instead.", "use_reactivate");
        }
        changes.status = status;
      }
      if (v.has(input, "vendorCode")) changes.vendorCode = checkCustomCode(input.vendorCode, { vendorId: row.id });

      const before = {};
      const after = {};
      Object.keys(changes).forEach((k) => {
        const old = row[k] instanceof Date ? iso(row[k]) : row[k];
        if (old !== changes[k]) {
          before[k] = old ?? null;
          after[k] = changes[k];
        } else {
          delete changes[k];
        }
      });
      if (!Object.keys(changes).length) return { vendor: await get(vendorId, { transaction }), changed: false };

      if (changes.categoryCode) await checkCategory(changes.categoryCode, transaction);
      await checkContactOfVendor(row.id, changes.billingContactId, "billingContactId", transaction);
      await checkContactOfVendor(row.id, changes.remittanceContactId, "remittanceContactId", transaction);
      if (changes.vendorCode) await checkCodeFree(changes.vendorCode, row.id, transaction);
      const renamed = changes.normalizedName !== undefined && changes.normalizedName !== row.normalizedName;
      if (renamed) await assertNoDuplicate(changes.name, { excludeVendorId: row.id, confirmNotDuplicate: input.confirmNotDuplicate, transaction });
      if (changes.normalizedName === row.normalizedName) delete changes.normalizedName;

      const sets = Object.keys(changes).map((k) => `${k} = :${k}`);
      try {
        await q(
          `UPDATE invoiceTrackerVendors SET ${sets.join(", ")}, lastUpdatedBy = :userId, ${BUMP_UPDATED_AT} WHERE id = :vendorId`,
          { ...changes, userId: actor?.id || null, vendorId: row.id },
          transaction
        );
      } catch (error) {
        if (isDupEntry(error, "itv_vendor_code")) throw conflict(409, "This vendor code is already used.", "vendor_code_taken", {});
        if (isDupEntry(error)) throw conflict(409, "A vendor with this name already exists.", "duplicate_vendor", {});
        throw error;
      }
      if (renamed) {
        // Renamed to one of its own aliases: that alias is now the name, so it goes.
        const [own] = await q("SELECT id, alias FROM vendorAliases WHERE vendorId = :vendorId AND normalizedAlias = :n", { vendorId: row.id, n: changes.normalizedName }, transaction);
        if (own.length) {
          await q("DELETE FROM vendorAliases WHERE id = :id", { id: own[0].id }, transaction);
          await recordEvent(sequelize, transaction, {
            userId: actor?.id,
            action: "vendor.alias_removed",
            entityType: "vendor_alias",
            entityId: own[0].id,
            vendorId: row.id,
            before: { alias: own[0].alias },
            reason: "The vendor was renamed to this alias.",
            requestId,
          });
        }
        // The old name stays findable: it becomes an alias (unless it already is one).
        const [has] = await q("SELECT id FROM vendorAliases WHERE normalizedAlias = :n", { n: row.normalizedName }, transaction);
        if (!has.length) await insertAlias({ ...row, normalizedName: changes.normalizedName }, row.name, actor, transaction, { requestId });
      }
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.updated",
        entityType: "vendor",
        entityId: row.id,
        vendorId: row.id,
        before,
        after,
        requestId,
      });
      return { vendor: await get(vendorId, { transaction }), changed: true };
    });
  };

  const addAlias = (vendorId, alias, actor) =>
    withTransaction(sequelize, async (transaction) => {
      const row = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(row);
      const created = await insertAlias(row, alias, actor, transaction);
      return { alias: created, vendor: await get(vendorId, { transaction }) };
    });

  const removeAlias = (vendorId, aliasId, actor, reasonText) =>
    withTransaction(sequelize, async (transaction) => {
      const row = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(row);
      const [rows] = await q("SELECT id, alias, normalizedAlias FROM vendorAliases WHERE id = :aliasId AND vendorId = :vendorId", { aliasId, vendorId: row.id }, transaction);
      if (!rows.length) throw httpError(404, "Alias not found.", "not_found");
      await q("DELETE FROM vendorAliases WHERE id = :aliasId", { aliasId }, transaction);
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.alias_removed",
        entityType: "vendor_alias",
        entityId: aliasId,
        vendorId: row.id,
        before: { alias: rows[0].alias, normalizedAlias: rows[0].normalizedAlias },
        reason: reasonText || null,
      });
      return { vendor: await get(vendorId, { transaction }) };
    });

  /** Deactivation keeps everything (invoices, contacts, history); Purchasing refuses new invoices for the vendor. */
  const deactivate = (vendorId, { reason: why } = {}, actor) => {
    const reasonText = v.reason(why);
    return withTransaction(sequelize, async (transaction) => {
      const row = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(row);
      if (row.status === "inactive") throw httpError(409, "This vendor is already inactive.", "already_inactive");
      await q(
        `UPDATE invoiceTrackerVendors SET status = 'inactive', deactivatedAt = NOW(), deactivatedBy = :userId, deactivationReason = :reason,
                lastUpdatedBy = :userId, ${BUMP_UPDATED_AT} WHERE id = :vendorId`,
        { userId: actor?.id || null, reason: reasonText, vendorId: row.id },
        transaction
      );
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.deactivated",
        entityType: "vendor",
        entityId: row.id,
        vendorId: row.id,
        before: { status: row.status },
        after: { status: "inactive" },
        reason: reasonText,
      });
      return { vendor: await get(vendorId, { transaction }) };
    });
  };

  const reactivate = (vendorId, { reason: why } = {}, actor) => {
    const reasonText = v.reason(why);
    return withTransaction(sequelize, async (transaction) => {
      const row = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(row);
      if (row.status !== "inactive") throw httpError(409, "Only an inactive vendor can be reactivated.", "not_inactive");
      await q(
        `UPDATE invoiceTrackerVendors SET status = 'active', deactivatedAt = NULL, deactivatedBy = NULL, deactivationReason = NULL,
                lastUpdatedBy = :userId, ${BUMP_UPDATED_AT} WHERE id = :vendorId`,
        { userId: actor?.id || null, vendorId: row.id },
        transaction
      );
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.reactivated",
        entityType: "vendor",
        entityId: row.id,
        vendorId: row.id,
        before: { status: "inactive", deactivatedAt: iso(row.deactivatedAt), deactivationReason: row.deactivationReason },
        after: { status: "active" },
        reason: reasonText,
      });
      return { vendor: await get(vendorId, { transaction }) };
    });
  };

  /**
   * For Purchasing writes that attach something new to a vendor (an invoice, a payment): refuses an unknown,
   * inactive or merged vendor. Prospective vendors are usable. The Invoice Tracker does not call this.
   */
  const assertVendorUsable = async (vendorId, { transaction } = {}) => {
    const n = Number(vendorId);
    if (!Number.isInteger(n) || n <= 0) throw httpError(404, "Vendor not found.", "vendor_not_found");
    const [rows] = await q("SELECT id, vendorCode, name, status, mergedIntoVendorId FROM invoiceTrackerVendors WHERE id = :n", { n }, transaction);
    if (!rows.length) throw httpError(404, "Vendor not found.", "vendor_not_found");
    const row = rows[0];
    if (row.status === "inactive") throw conflict(409, `Vendor ${row.name} is inactive. Reactivate it before adding new invoices.`, "vendor_inactive", { vendor: summary(row) });
    if (row.status === "merged") {
      throw conflict(409, `Vendor ${row.name} was merged into another vendor. Use that vendor.`, "vendor_merged", {
        vendor: summary(row),
        mergedIntoVendorId: row.mergedIntoVendorId,
      });
    }
    return summary(row);
  };

  // ---- purchasing profile ----
  const PROFILE_PARSERS = {
    minOrderValueCents: (x) => v.cents(x, "minOrderValueCents"),
    minOrderQty: (x) => v.integer(x, "minOrderQty", { min: 0, max: 100000000 }),
    leadTimeDays: (x) => v.integer(x, "leadTimeDays", { min: 0, max: 3650 }),
    casePackNotes: (x) => v.text(x, "casePackNotes", { max: 255 }),
    shippingTerms: (x) => v.text(x, "shippingTerms", { max: 255 }),
    freightArrangement: (x) => v.text(x, "freightArrangement", { max: 255 }),
    returnPolicy: (x) => v.text(x, "returnPolicy", { max: 10000 }),
    brandsSupplied: (x) => v.text(x, "brandsSupplied", { max: 10000 }),
    categoriesSupplied: (x) => v.text(x, "categoriesSupplied", { max: 10000 }),
    priceListNotes: (x) => v.text(x, "priceListNotes", { max: 10000 }),
    purchasingNotes: (x) => v.text(x, "purchasingNotes", { max: 10000 }),
  };
  const serializeProfile = (vendorId, r) => ({
    vendorId: Number(vendorId),
    minOrderValueCents: r ? v.centsFromDb(r.minOrderValue) : null,
    minOrderQty: r?.minOrderQty ?? null,
    leadTimeDays: r?.leadTimeDays ?? null,
    casePackNotes: r?.casePackNotes ?? null,
    shippingTerms: r?.shippingTerms ?? null,
    freightArrangement: r?.freightArrangement ?? null,
    returnPolicy: r?.returnPolicy ?? null,
    brandsSupplied: r?.brandsSupplied ?? null,
    categoriesSupplied: r?.categoriesSupplied ?? null,
    priceListNotes: r?.priceListNotes ?? null,
    purchasingNotes: r?.purchasingNotes ?? null,
    lastUpdatedBy: r?.lastUpdatedBy ?? null,
    updatedAt: r ? iso(r.updatedAt) : null,
  });

  const getProfile = async (vendorId, { transaction } = {}) => {
    await requireVendor(sequelize, vendorId, { transaction });
    const [rows] = await q("SELECT * FROM vendorPurchasingProfiles WHERE vendorId = :vendorId", { vendorId }, transaction);
    return serializeProfile(vendorId, rows[0]);
  };

  const putProfile = (vendorId, input = {}, actor) => {
    Object.keys(input).forEach((k) => {
      if (!PROFILE_PARSERS[k] && k !== "requestId") throw v.bad(k, `Unknown field: ${k}.`, "unknown_field");
    });
    const parsed = {};
    Object.keys(PROFILE_PARSERS).forEach((k) => {
      if (v.has(input, k)) parsed[k] = PROFILE_PARSERS[k](input[k]);
    });
    return withTransaction(sequelize, async (transaction) => {
      const row = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(row);
      const before = await getProfile(row.id, { transaction });
      const cols = { ...parsed };
      if (v.has(cols, "minOrderValueCents")) {
        cols.minOrderValue = cols.minOrderValueCents === null ? null : toDecimal(cols.minOrderValueCents);
        delete cols.minOrderValueCents;
      }
      const keys = Object.keys(cols);
      await q(
        `INSERT INTO vendorPurchasingProfiles (vendorId${keys.map((k) => `, ${k}`).join("")}, lastUpdatedBy, updatedAt)
         VALUES (:vendorId${keys.map((k) => `, :${k}`).join("")}, :userId, NOW())
         ON DUPLICATE KEY UPDATE ${[...keys.map((k) => `${k} = VALUES(${k})`), "lastUpdatedBy = VALUES(lastUpdatedBy)", "updatedAt = NOW()"].join(", ")}`,
        { ...cols, vendorId: row.id, userId: actor?.id || null },
        transaction
      );
      const after = await getProfile(row.id, { transaction });
      const diffBefore = {};
      const diffAfter = {};
      Object.keys(parsed).forEach((k) => {
        if (before[k] !== after[k]) {
          diffBefore[k] = before[k];
          diffAfter[k] = after[k];
        }
      });
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.profile_updated",
        entityType: "vendor_profile",
        entityId: row.id,
        vendorId: row.id,
        before: diffBefore,
        after: diffAfter,
      });
      return { profile: after };
    });
  };

  // ---- export ----
  const csvCell = (value) => {
    if (value === null || value === undefined) return "";
    let s = String(value);
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // spreadsheet formula injection
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };

  /** CSV of the vendor list. Identifiers appear masked only (tax id: last four); no bank details at all. */
  const exportCsv = async (query = {}) => {
    const header = ["vendorCode", "name", "legalName", "status", "categoryCode", "invoiceEmail", "remittanceEmail", "preferredPaymentMethod", "currency", "taxIdMasked", "aliases", "invoiceCount"];
    const lines = [header.join(",")];
    let page = 1;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const result = await list({ ...query, page, pageSize: 100 });
      result.items.forEach((r) =>
        lines.push(
          [r.vendorCode, r.name, r.legalName, r.status, r.categoryCode, r.invoiceEmail, r.remittanceEmail, r.preferredPaymentMethod, r.currency, r.taxIdMasked, r.aliases.join("; "), r.invoiceCount]
            .map(csvCell)
            .join(",")
        )
      );
      if (page * 100 >= result.total) break;
      page += 1;
    }
    return `${lines.join("\r\n")}\r\n`;
  };

  const categories = async () => {
    const [rows] = await q("SELECT code, label, isActive, sortOrder FROM vendorCategories ORDER BY sortOrder, label");
    return rows.map((r) => ({ code: r.code, label: r.label, isActive: Boolean(r.isActive) }));
  };

  return {
    list,
    get,
    create,
    createWithin,
    update,
    findDuplicates,
    addAlias,
    removeAlias,
    insertAlias,
    deactivate,
    reactivate,
    assertVendorUsable,
    getProfile,
    putProfile,
    exportCsv,
    categories,
    PAYMENT_METHODS,
  };
};

module.exports = { createVendorService, PAYMENT_METHODS };
