"use strict";

// Effective-dated vendor agreements (terms, credit facilities, ...) and credit confirmations.
//
// A new terms or credit agreement supersedes the newest one of the same kind: that row gets effectiveTo = the day
// before the new effectiveFrom and status "superseded"; nothing else on it changes. A superseded row still governs
// the dates up to its effectiveTo, so "effective on date D" is:
//   status IN ('active','superseded') AND effectiveFrom <= D AND (effectiveTo IS NULL OR effectiveTo >= D)
// (cancelled rows never count).
// Dec 14 (the owner): the agreement in force today, or one that hasn't started, can also be edited in place, with a
// reason; it then reads as if it always said that, and its old values stay in the history (vendor.agreement_edited).
// Moving its start date moves the end of the agreement before it. Ended, replaced and deleted ones stay as they are.
// Dec 15 (the owner): any agreement can be deleted, with a reason. Its row stays as "cancelled" and never counts again;
// the agreement before it takes over its dates (vendor.agreement_deleted).

const { httpError, withTransaction, recordEvent } = require("../shared/db");
const { toDecimal } = require("../shared/money");
const v = require("./validate");
const { validateTerms } = require("./terms");
const { lockVendor, requireVendor, assertNotMerged, iso, parseJson } = require("./common");

const KINDS = ["terms", "credit_facility", "rebate", "pricing", "other"];
const SUPERSEDING_KINDS = new Set(["terms", "credit_facility"]);

const conflict = (message, code, details) => Object.assign(httpError(409, message, code), { details });

/** In force today or not started yet (ended, replaced and deleted agreements stay as they are). */
const isEditable = (row, today) => row.status !== "cancelled" && (!row.effectiveTo || row.effectiveTo >= today);

/** The fields an edit can change, in the order they are reported. */
const EDIT_FIELDS = ["effectiveFrom", "termsJson", "creditLimitCents", "exposureBasis", "creditLimitAction", "reviewOn", "expiresOn", "conditions", "documentId"];

/** JSON with sorted keys, so stored terms (MySQL reorders JSON keys) compare equal to the same terms sent again. */
const stable = (value) => {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
};

const KIND_TEXT = { terms: "terms", credit_facility: "credit" };

/** "YYYY-MM-DD" from a string or a Date (a Date is read as its UTC calendar day). */
const dayOf = (value, field = "onDate") => {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw v.bad(field, `${field} is not a valid date.`, "invalid_date");
    return value.toISOString().slice(0, 10);
  }
  return v.date(value, field, { required: true });
};

const createAgreementService = ({ sequelize }) => {
  const q = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction });

  const serialize = (r) => ({
    id: r.id,
    vendorId: r.vendorId,
    kind: r.kind,
    effectiveFrom: r.effectiveFrom,
    effectiveTo: r.effectiveTo,
    terms: r.kind === "terms" ? parseJson(r.termsJson) : null,
    creditLimitCents: v.centsFromDb(r.creditLimit),
    exposureBasis: r.exposureBasis,
    creditLimitAction: r.creditLimitAction,
    reviewOn: r.reviewOn,
    expiresOn: r.expiresOn,
    conditions: r.conditions,
    documentId: r.documentId,
    supersedesId: r.supersedesId,
    status: r.status,
    createdBy: r.createdBy,
    createdAt: iso(r.createdAt),
    updatedAt: iso(r.updatedAt),
  });

  const today = async (transaction) => (await q("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS d", {}, transaction))[0][0].d;

  const checkDocument = async (vendorId, documentId, transaction) => {
    if (!documentId) return null;
    const [rows] = await q(
      "SELECT id FROM purchasingDocuments WHERE id = :documentId AND vendorId = :vendorId AND deletedAt IS NULL",
      { documentId, vendorId },
      transaction
    );
    if (!rows.length) throw v.bad("documentId", "documentId must be a document of this vendor.", "invalid_document");
    return documentId;
  };

  /** The vendor's agreements, newest first within each kind; deleted ones are left out (they stay in the activity). */
  const list = async (vendorId, { kind } = {}) => {
    await requireVendor(sequelize, vendorId);
    if (kind) v.oneOf(kind, "kind", KINDS);
    const [rows] = await q(
      `SELECT * FROM vendorAgreements WHERE vendorId = :vendorId AND status <> 'cancelled' ${kind ? "AND kind = :kind" : ""} ORDER BY kind, effectiveFrom DESC, id DESC`,
      { vendorId, kind }
    );
    const d = await today();
    return rows.map((r) => ({
      ...serialize(r),
      effectiveToday: r.effectiveFrom <= d && (!r.effectiveTo || r.effectiveTo >= d),
      editable: isEditable(r, d),
    }));
  };

  const parseCreate = (body) => {
    const allowed = new Set(["kind", "effectiveFrom", "termsJson", "creditLimitCents", "exposureBasis", "creditLimitAction", "reviewOn", "expiresOn", "conditions", "documentId", "requestId"]);
    Object.keys(body || {}).forEach((k) => {
      if (!allowed.has(k)) throw v.bad(k, k === "effectiveTo" ? "effectiveTo is set automatically when a newer agreement starts." : `Unknown field: ${k}.`, "unknown_field");
    });
    const kind = v.oneOf(body.kind, "kind", KINDS, { required: true });
    const out = {
      kind,
      effectiveFrom: v.date(body.effectiveFrom, "effectiveFrom", { required: true }),
      reviewOn: v.date(body.reviewOn, "reviewOn"),
      expiresOn: v.date(body.expiresOn, "expiresOn"),
      conditions: v.text(body.conditions, "conditions", { max: 10000 }),
      documentId: body.documentId === null || body.documentId === undefined ? null : v.integer(body.documentId, "documentId", { min: 1 }),
      termsJson: null,
      creditLimit: null,
      exposureBasis: null,
      creditLimitAction: null,
    };
    if (out.expiresOn && out.expiresOn < out.effectiveFrom) throw v.bad("expiresOn", "expiresOn can't be before effectiveFrom.", "invalid_date");
    const creditFields = ["creditLimitCents", "exposureBasis", "creditLimitAction"];
    if (kind === "terms") {
      if (body.termsJson === undefined || body.termsJson === null) throw v.bad("termsJson", "termsJson is required for a terms agreement.", "invalid_terms");
      out.termsJson = validateTerms(body.termsJson);
      creditFields.forEach((k) => {
        if (body[k] !== undefined && body[k] !== null) throw v.bad(k, `${k} belongs on a credit_facility agreement.`);
      });
    } else if (kind === "credit_facility") {
      if (body.termsJson !== undefined && body.termsJson !== null) throw v.bad("termsJson", "termsJson belongs on a terms agreement.");
      out.creditLimitCents = v.cents(body.creditLimitCents, "creditLimitCents", { required: true });
      out.creditLimit = toDecimal(out.creditLimitCents);
      out.exposureBasis = v.oneOf(body.exposureBasis ?? "net", "exposureBasis", ["net", "gross"]);
      out.creditLimitAction = v.oneOf(body.creditLimitAction ?? "warn", "creditLimitAction", ["warn", "require_reason"]);
    } else {
      if (body.termsJson !== undefined && body.termsJson !== null) throw v.bad("termsJson", "termsJson belongs on a terms agreement.");
      creditFields.forEach((k) => {
        if (body[k] !== undefined && body[k] !== null) throw v.bad(k, `${k} belongs on a credit_facility agreement.`);
      });
    }
    return out;
  };

  /** Records a new agreement. Terms and credit agreements supersede the newest one of the same kind. */
  const create = (vendorId, body = {}, actor) => {
    const input = parseCreate(body);
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(vendor);
      await checkDocument(vendor.id, input.documentId, transaction);
      let previous = null;
      if (SUPERSEDING_KINDS.has(input.kind)) {
        const [rows] = await q(
          `SELECT * FROM vendorAgreements WHERE vendorId = :vendorId AND kind = :kind AND status IN ('active','superseded')
            ORDER BY effectiveFrom DESC, id DESC LIMIT 1 FOR UPDATE`,
          { vendorId: vendor.id, kind: input.kind },
          transaction
        );
        previous = rows[0] || null;
        if (previous && previous.effectiveFrom >= input.effectiveFrom) {
          throw conflict(
            `A ${input.kind.replace("_", " ")} agreement already starts on ${previous.effectiveFrom}. A new one must start later (if that one is wrong, edit or delete it first).`,
            "agreement_date_conflict",
            { latest: serialize(previous) }
          );
        }
      }
      const [agreementId] = await q(
        `INSERT INTO vendorAgreements (vendorId, kind, effectiveFrom, termsJson, creditLimit, exposureBasis, creditLimitAction, reviewOn, expiresOn,
                                       conditions, documentId, supersedesId, status, createdBy, createdAt, updatedAt)
         VALUES (:vendorId, :kind, :effectiveFrom, :termsJson, :creditLimit, :exposureBasis, :creditLimitAction, :reviewOn, :expiresOn,
                 :conditions, :documentId, :supersedesId, 'active', :userId, NOW(), NOW())`,
        {
          ...input,
          termsJson: input.termsJson ? JSON.stringify(input.termsJson) : null,
          vendorId: vendor.id,
          supersedesId: previous ? previous.id : null,
          userId: actor?.id || null,
        },
        transaction
      );
      if (previous) {
        const effectiveTo = v.addDays(input.effectiveFrom, -1);
        await q(
          "UPDATE vendorAgreements SET effectiveTo = :effectiveTo, status = 'superseded', updatedAt = NOW() WHERE id = :id",
          { effectiveTo, id: previous.id },
          transaction
        );
        await recordEvent(sequelize, transaction, {
          userId: actor?.id,
          action: "vendor.agreement_superseded",
          entityType: "vendor_agreement",
          entityId: previous.id,
          vendorId: vendor.id,
          before: { status: previous.status, effectiveTo: previous.effectiveTo },
          after: { status: "superseded", effectiveTo, supersededById: agreementId },
        });
      }
      const [[row]] = await q("SELECT * FROM vendorAgreements WHERE id = :agreementId", { agreementId }, transaction);
      const agreement = serialize(row);
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.agreement_created",
        entityType: "vendor_agreement",
        entityId: agreementId,
        vendorId: vendor.id,
        after: agreement,
      });
      return { agreement };
    });
  };

  /**
   * Deletes an agreement recorded by mistake (Dec 15, the owner), with a reason of at least 5 characters: the one in
   * force, one that hasn't started, or an old one. It stops counting for every date, as if it had never been recorded:
   * the row stays as "cancelled" (invoices and history refer to it) and leaves the list. The agreement of the same kind
   * that ended the day before it started takes over its dates (its end becomes the deleted one's end; none: in force
   * again). Runs in `transaction` when given (the caller then moves the invoices that used it, all or nothing).
   * Returns { agreement, replacedBy, agreementIds, reason }: replacedBy is the agreement that takes over, or null.
   */
  const remove = (vendorId, agreementId, body = {}, actor, { transaction: outer = null } = {}) => {
    const reasonText = v.reason(body.reason);
    const work = async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(vendor);
      const [rows] = await q("SELECT * FROM vendorAgreements WHERE id = :agreementId AND vendorId = :vendorId FOR UPDATE", { agreementId, vendorId: vendor.id }, transaction);
      if (!rows.length) throw httpError(404, "Agreement not found.", "agreement_not_found");
      const row = rows[0];
      if (row.status === "cancelled") throw conflict("This agreement was already deleted.", "agreement_deleted");
      await q("UPDATE vendorAgreements SET status = 'cancelled', updatedAt = NOW() WHERE id = :id", { id: row.id }, transaction);

      let replacedBy = null;
      if (SUPERSEDING_KINDS.has(row.kind)) {
        const [[previous]] = await q(
          `SELECT * FROM vendorAgreements WHERE vendorId = :vendorId AND kind = :kind AND status IN ('active','superseded') AND effectiveTo = :dayBefore
            ORDER BY effectiveFrom DESC, id DESC LIMIT 1 FOR UPDATE`,
          { vendorId: vendor.id, kind: row.kind, dayBefore: v.addDays(row.effectiveFrom, -1) },
          transaction
        );
        await q("UPDATE vendorAgreements SET supersedesId = :previousId WHERE supersedesId = :id", { previousId: previous ? previous.id : null, id: row.id }, transaction);
        if (previous) {
          await q(
            "UPDATE vendorAgreements SET status = :status, effectiveTo = :effectiveTo, updatedAt = NOW() WHERE id = :id",
            { status: row.status, effectiveTo: row.effectiveTo, id: previous.id },
            transaction
          );
          await recordEvent(sequelize, transaction, {
            userId: actor?.id,
            action: row.effectiveTo ? "vendor.agreement_end_moved" : "vendor.agreement_restored",
            entityType: "vendor_agreement",
            entityId: previous.id,
            vendorId: vendor.id,
            before: { status: previous.status, effectiveTo: previous.effectiveTo },
            after: { status: row.status, effectiveTo: row.effectiveTo, becauseAgreementId: row.id },
            reason: reasonText,
          });
          replacedBy = serialize({ ...previous, status: row.status, effectiveTo: row.effectiveTo });
        }
      }
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.agreement_deleted",
        entityType: "vendor_agreement",
        entityId: row.id,
        vendorId: vendor.id,
        before: serialize(row),
        after: { status: "cancelled", replacedByAgreementId: replacedBy ? replacedBy.id : null },
        reason: reasonText,
      });
      return {
        agreement: { ...serialize(row), status: "cancelled" },
        replacedBy,
        agreementIds: [row.id, ...(replacedBy ? [replacedBy.id] : [])],
        reason: reasonText,
      };
    };
    return outer ? work(outer) : withTransaction(sequelize, work);
  };

  /** The stored agreement as the edit form sends it (cents, parsed terms), for comparing field by field. */
  const editableValues = (row) => ({
    effectiveFrom: row.effectiveFrom,
    termsJson: row.kind === "terms" ? parseJson(row.termsJson) : null,
    creditLimitCents: v.centsFromDb(row.creditLimit),
    exposureBasis: row.exposureBasis,
    creditLimitAction: row.creditLimitAction,
    reviewOn: row.reviewOn,
    expiresOn: row.expiresOn,
    conditions: row.conditions,
    documentId: row.documentId,
  });

  /**
   * What an edit makes the agreement: each field sent replaces the stored one (null clears it), a field left out
   * keeps its value, and the result is checked exactly like a new agreement. The kind can't change.
   */
  const parseEdit = (row, body) => {
    const allowed = new Set([...EDIT_FIELDS, "kind", "reason", "requestId"]);
    Object.keys(body || {}).forEach((k) => {
      if (!allowed.has(k)) {
        throw v.bad(k, k === "effectiveTo" ? "effectiveTo follows from the start date of the next agreement." : `Unknown field: ${k}.`, "unknown_field");
      }
    });
    if (body.kind !== undefined && body.kind !== row.kind) {
      throw v.bad("kind", "An agreement's kind can't change. Record a new agreement of the other kind instead.", "kind_fixed");
    }
    const stored = editableValues(row);
    const pick = (k) => (body[k] === undefined ? stored[k] : body[k]);
    const merged = {
      kind: row.kind,
      effectiveFrom: pick("effectiveFrom"),
      reviewOn: pick("reviewOn"),
      expiresOn: pick("expiresOn"),
      conditions: pick("conditions"),
      documentId: pick("documentId"),
    };
    if (row.kind === "terms") merged.termsJson = pick("termsJson");
    if (row.kind === "credit_facility") {
      merged.creditLimitCents = pick("creditLimitCents");
      merged.exposureBasis = pick("exposureBasis");
      merged.creditLimitAction = pick("creditLimitAction");
    }
    return parseCreate(merged);
  };

  /**
   * Edits an agreement in place (Dec 14): the one in force today or one that hasn't started yet, with a reason of at
   * least 5 characters. Refused when nothing changes. A new start date must stay after the start of the agreement of
   * the same kind before it (whose end moves to the day before) and before the start of the next one. Runs in
   * `transaction` when given (the caller then moves the invoices that follow it, all or nothing).
   * Returns { agreement, before, changes: [{ field, from, to }], agreementIds, previousMoved }; agreementIds are the
   * agreements whose dates or contents changed (the invoices that use them may follow).
   */
  const update = (vendorId, agreementId, body = {}, actor, { transaction: outer = null } = {}) => {
    const reasonText = v.reason(body.reason);
    const work = async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(vendor);
      const [rows] = await q("SELECT * FROM vendorAgreements WHERE id = :agreementId AND vendorId = :vendorId FOR UPDATE", { agreementId, vendorId: vendor.id }, transaction);
      if (!rows.length) throw httpError(404, "Agreement not found.", "agreement_not_found");
      const row = rows[0];
      const d = await today(transaction);
      if (row.status === "cancelled") throw conflict("This agreement was deleted, so it can't be edited.", "agreement_deleted");
      if (!isEditable(row, d)) {
        throw conflict("This agreement has ended. Only the one in force today, or one that hasn't started yet, can be edited.", "agreement_ended");
      }
      const input = parseEdit(row, body);
      const before = editableValues(row);
      const after = {
        effectiveFrom: input.effectiveFrom,
        termsJson: input.termsJson,
        creditLimitCents: input.kind === "credit_facility" ? input.creditLimitCents : null,
        exposureBasis: input.exposureBasis,
        creditLimitAction: input.creditLimitAction,
        reviewOn: input.reviewOn,
        expiresOn: input.expiresOn,
        conditions: input.conditions,
        documentId: input.documentId,
      };
      const changes = EDIT_FIELDS.filter((f) => stable(before[f]) !== stable(after[f])).map((f) => ({ field: f, from: before[f], to: after[f] }));
      if (!changes.length) throw httpError(400, "Nothing was changed.", "nothing_changed");
      if (after.documentId !== before.documentId) await checkDocument(vendor.id, input.documentId, transaction);

      let previousMoved = null;
      if (after.effectiveFrom !== before.effectiveFrom && SUPERSEDING_KINDS.has(row.kind)) {
        const [siblings] = await q(
          `SELECT * FROM vendorAgreements WHERE vendorId = :vendorId AND kind = :kind AND status IN ('active','superseded') AND id <> :id
            ORDER BY effectiveFrom, id FOR UPDATE`,
          { vendorId: vendor.id, kind: row.kind, id: row.id },
          transaction
        );
        const previous = siblings.filter((s) => s.effectiveFrom < row.effectiveFrom).pop() || null;
        const next = siblings.find((s) => s.effectiveFrom > row.effectiveFrom) || null;
        const what = KIND_TEXT[row.kind];
        if (previous && after.effectiveFrom <= previous.effectiveFrom) {
          throw conflict(
            `The ${what} agreement before this one starts on ${previous.effectiveFrom}, so this one must start after that.`,
            "agreement_date_conflict",
            { previous: serialize(previous) }
          );
        }
        if (next && after.effectiveFrom >= next.effectiveFrom) {
          throw conflict(`The next ${what} agreement starts on ${next.effectiveFrom}, so this one must start before that.`, "agreement_date_conflict", {
            next: serialize(next),
          });
        }
        if (previous) {
          const effectiveTo = v.addDays(after.effectiveFrom, -1);
          await q("UPDATE vendorAgreements SET effectiveTo = :effectiveTo, updatedAt = NOW() WHERE id = :id", { effectiveTo, id: previous.id }, transaction);
          await recordEvent(sequelize, transaction, {
            userId: actor?.id,
            action: "vendor.agreement_end_moved",
            entityType: "vendor_agreement",
            entityId: previous.id,
            vendorId: vendor.id,
            before: { effectiveTo: previous.effectiveTo },
            after: { effectiveTo, becauseAgreementId: row.id },
            reason: reasonText,
          });
          previousMoved = { agreementId: previous.id, effectiveToFrom: previous.effectiveTo, effectiveTo };
        }
      }

      await q(
        `UPDATE vendorAgreements SET effectiveFrom = :effectiveFrom, termsJson = :termsJson, creditLimit = :creditLimit, exposureBasis = :exposureBasis,
                creditLimitAction = :creditLimitAction, reviewOn = :reviewOn, expiresOn = :expiresOn, conditions = :conditions,
                documentId = :documentId, updatedAt = NOW()
          WHERE id = :id`,
        {
          id: row.id,
          effectiveFrom: input.effectiveFrom,
          termsJson: input.termsJson ? JSON.stringify(input.termsJson) : null,
          creditLimit: input.creditLimit,
          exposureBasis: input.exposureBasis,
          creditLimitAction: input.creditLimitAction,
          reviewOn: input.reviewOn,
          expiresOn: input.expiresOn,
          conditions: input.conditions,
          documentId: input.documentId,
        },
        transaction
      );
      const [[fresh]] = await q("SELECT * FROM vendorAgreements WHERE id = :id", { id: row.id }, transaction);
      const agreement = serialize(fresh);
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.agreement_edited",
        entityType: "vendor_agreement",
        entityId: row.id,
        vendorId: vendor.id,
        before: serialize(row),
        after: { ...agreement, changed: changes.map((c) => c.field) },
        reason: reasonText,
      });
      return {
        agreement: { ...agreement, effectiveToday: fresh.effectiveFrom <= d && (!fresh.effectiveTo || fresh.effectiveTo >= d), editable: isEditable(fresh, d) },
        before: serialize(row),
        changes,
        agreementIds: [row.id, ...(previousMoved ? [previousMoved.agreementId] : [])],
        previousMoved,
        reason: reasonText,
      };
    };
    return outer ? work(outer) : withTransaction(sequelize, work);
  };

  const effectiveRow = async (vendorId, kind, onDate, transaction) => {
    const [rows] = await q(
      `SELECT * FROM vendorAgreements
        WHERE vendorId = :vendorId AND kind = :kind AND status IN ('active','superseded')
          AND effectiveFrom <= :onDate AND (effectiveTo IS NULL OR effectiveTo >= :onDate)
        ORDER BY effectiveFrom DESC, id DESC LIMIT 1`,
      { vendorId, kind, onDate },
      transaction
    );
    return rows[0] || null;
  };

  /**
   * The vendor's payment terms in force on `onDate` ("YYYY-MM-DD"), or null when none.
   * Returns { agreementId, vendorId, effectiveFrom, effectiveTo, status, terms }.
   */
  const getEffectiveTerms = async (vendorId, onDate, { transaction } = {}) => {
    const row = await effectiveRow(Number(vendorId), "terms", dayOf(onDate), transaction);
    if (!row) return null;
    return {
      agreementId: row.id,
      vendorId: row.vendorId,
      effectiveFrom: row.effectiveFrom,
      effectiveTo: row.effectiveTo,
      status: row.status,
      terms: parseJson(row.termsJson),
    };
  };

  /**
   * The credit facility in force on `onDate`, or null (none, or expired: expiresOn before onDate).
   * Returns { agreementId, vendorId, creditLimitCents, exposureBasis, creditLimitAction, effectiveFrom, effectiveTo, reviewOn, expiresOn, conditions }.
   */
  const getCreditFacility = async (vendorId, onDate, { transaction } = {}) => {
    const day = dayOf(onDate);
    const row = await effectiveRow(Number(vendorId), "credit_facility", day, transaction);
    if (!row || (row.expiresOn && row.expiresOn < day)) return null;
    return {
      agreementId: row.id,
      vendorId: row.vendorId,
      creditLimitCents: v.centsFromDb(row.creditLimit),
      exposureBasis: row.exposureBasis,
      creditLimitAction: row.creditLimitAction,
      effectiveFrom: row.effectiveFrom,
      effectiveTo: row.effectiveTo,
      reviewOn: row.reviewOn,
      expiresOn: row.expiresOn,
      conditions: row.conditions,
      reviewDue: Boolean(row.reviewOn && row.reviewOn <= day),
    };
  };

  // ---- credit confirmations: what the vendor last said is available ----
  const serializeConfirmation = (r, asOf) => ({
    id: r.id,
    vendorId: r.vendorId,
    availableCreditCents: v.centsFromDb(r.availableCredit),
    confirmedOn: r.confirmedOn,
    source: r.source,
    notes: r.notes,
    documentId: r.documentId,
    createdBy: r.createdBy,
    createdAt: iso(r.createdAt),
    ageDays: asOf ? Math.round((Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${r.confirmedOn}T00:00:00Z`)) / 86400000) : null,
  });

  const addConfirmation = (vendorId, body = {}, actor) => {
    const allowed = new Set(["availableCreditCents", "confirmedOn", "source", "notes", "documentId", "requestId"]);
    Object.keys(body).forEach((k) => {
      if (!allowed.has(k)) throw v.bad(k, `Unknown field: ${k}.`, "unknown_field");
    });
    const input = {
      availableCreditCents: v.cents(body.availableCreditCents, "availableCreditCents", { required: true, allowNegative: true }),
      confirmedOn: v.date(body.confirmedOn, "confirmedOn", { required: true }),
      source: v.text(body.source, "source", { max: 160 }),
      notes: v.text(body.notes, "notes", { max: 5000 }),
      documentId: body.documentId === null || body.documentId === undefined ? null : v.integer(body.documentId, "documentId", { min: 1 }),
    };
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(vendor);
      const d = await today(transaction);
      if (input.confirmedOn > d) throw v.bad("confirmedOn", "confirmedOn can't be in the future.", "invalid_date");
      await checkDocument(vendor.id, input.documentId, transaction);
      const [id] = await q(
        `INSERT INTO vendorCreditConfirmations (vendorId, availableCredit, confirmedOn, source, notes, documentId, createdBy, createdAt)
         VALUES (:vendorId, :availableCredit, :confirmedOn, :source, :notes, :documentId, :userId, NOW())`,
        { ...input, availableCredit: toDecimal(input.availableCreditCents), vendorId: vendor.id, userId: actor?.id || null },
        transaction
      );
      const [[row]] = await q("SELECT * FROM vendorCreditConfirmations WHERE id = :id", { id }, transaction);
      const confirmation = serializeConfirmation(row, d);
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.credit_confirmed",
        entityType: "vendor_credit_confirmation",
        entityId: id,
        vendorId: vendor.id,
        after: { availableCreditCents: confirmation.availableCreditCents, confirmedOn: confirmation.confirmedOn, source: confirmation.source },
      });
      return { confirmation };
    });
  };

  /** The latest confirmation on or before `asOf` (default today), with its age in days, or null. */
  const getLastCreditConfirmation = async (vendorId, { asOf, transaction } = {}) => {
    const day = asOf ? dayOf(asOf, "asOf") : await today(transaction);
    const [rows] = await q(
      "SELECT * FROM vendorCreditConfirmations WHERE vendorId = :vendorId AND confirmedOn <= :day ORDER BY confirmedOn DESC, id DESC LIMIT 1",
      { vendorId: Number(vendorId), day },
      transaction
    );
    return rows[0] ? serializeConfirmation(rows[0], day) : null;
  };

  const listConfirmations = async (vendorId) => {
    await requireVendor(sequelize, vendorId);
    const d = await today();
    const [rows] = await q("SELECT * FROM vendorCreditConfirmations WHERE vendorId = :vendorId ORDER BY confirmedOn DESC, id DESC", { vendorId });
    const items = rows.map((r) => serializeConfirmation(r, d));
    return { items, latest: items[0] || null };
  };

  return { list, create, update, remove, getEffectiveTerms, getCreditFacility, addConfirmation, listConfirmations, getLastCreditConfirmation, KINDS };
};

module.exports = { createAgreementService, KINDS };
