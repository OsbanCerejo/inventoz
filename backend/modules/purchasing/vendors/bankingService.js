"use strict";

// Vendor bank details. Every identifier is encrypted (core/crypto, AES-256-GCM, key from the environment) and
// shown as its last four. A change is a request (pending_approval) that someone else approves (maker-checker,
// also a CHECK in the database). Every change and every reveal writes a vendorBankingAudit row and an event;
// neither ever holds a full value, and no error message or log line repeats one.

const { httpError, withTransaction, recordEvent } = require("../shared/db");
const cipher = require("../../../core/crypto/fieldCipher");
const v = require("./validate");
const { lockVendor, requireVendor, assertNotMerged, iso, parseJson } = require("./common");

const CONTEXT = {
  accountNumber: "vendorBankAccounts.accountNumber",
  routingNumber: "vendorBankAccounts.routingNumber",
  iban: "vendorBankAccounts.iban",
  intermediary: "vendorBankAccounts.intermediary",
  instructions: "vendorBankAccounts.instructions",
};
const ACCOUNT_TYPES = ["checking", "savings", "business_checking", "business_savings", "other"];
const PAYMENT_METHODS = ["ach", "wire", "check", "zelle", "other"];

const conflict = (status, message, code, details) => Object.assign(httpError(status, message, code), { details });

/** ABA routing number: 9 digits with the 3-7-1 checksum. */
const validRouting = (d) => {
  if (!/^[0-9]{9}$/.test(d)) return false;
  const n = d.split("").map(Number);
  return (3 * (n[0] + n[3] + n[6]) + 7 * (n[1] + n[4] + n[7]) + (n[2] + n[5] + n[8])) % 10 === 0;
};

/** IBAN: 15–34 characters, country letters, check digits, mod-97 = 1. */
const validIban = (iban) => {
  if (!/^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$/.test(iban)) return false;
  const moved = iban.slice(4) + iban.slice(0, 4);
  let rem = 0;
  for (const ch of moved) {
    const val = /[A-Z]/.test(ch) ? String(ch.charCodeAt(0) - 55) : ch;
    for (const digit of val) rem = (rem * 10 + Number(digit)) % 97;
  }
  return rem === 1;
};

const digitsOnly = (value, field) => {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  if (typeof value !== "string" && typeof value !== "number") throw v.bad(field, `${field} must be text.`, "invalid_bank_details");
  const out = String(value).replace(/[\s-]/g, "");
  if (!/^[0-9]+$/.test(out)) throw v.bad(field, `${field} may contain digits only.`, "invalid_bank_details");
  return out;
};

const parseRequest = (body) => {
  const allowed = new Set([
    "label",
    "bankName",
    "beneficiaryName",
    "bankAddress",
    "accountNumber",
    "routingNumber",
    "iban",
    "swiftBic",
    "accountType",
    "currency",
    "paymentMethods",
    "intermediary",
    "instructions",
    "isDefault",
    "effectiveFrom",
    "replacesId",
    "reason",
    "requestId",
  ]);
  Object.keys(body || {}).forEach((k) => {
    if (!allowed.has(k)) throw v.bad(k, `Unknown field: ${k}.`, "unknown_field");
  });
  const accountNumber = digitsOnly(body.accountNumber, "accountNumber");
  if (accountNumber && (accountNumber.length < 5 || accountNumber.length > 17)) {
    throw v.bad("accountNumber", "accountNumber must have 5 to 17 digits.", "invalid_bank_details");
  }
  const routingNumber = digitsOnly(body.routingNumber, "routingNumber");
  if (routingNumber && !validRouting(routingNumber)) throw v.bad("routingNumber", "routingNumber is not a valid 9-digit ABA routing number.", "invalid_bank_details");
  let iban = null;
  if (body.iban !== null && body.iban !== undefined && String(body.iban).trim() !== "") {
    if (typeof body.iban !== "string") throw v.bad("iban", "iban must be text.", "invalid_bank_details");
    iban = body.iban.replace(/\s/g, "").toUpperCase();
    if (!validIban(iban)) throw v.bad("iban", "iban is not a valid IBAN.", "invalid_bank_details");
  }
  let swiftBic = v.text(body.swiftBic, "swiftBic", { max: 11 });
  if (swiftBic) {
    swiftBic = swiftBic.toUpperCase();
    if (!/^[A-Z]{4}[A-Z]{2}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(swiftBic)) throw v.bad("swiftBic", "swiftBic must be an 8 or 11 character SWIFT/BIC code.", "invalid_bank_details");
  }
  if (!accountNumber && !iban) throw v.bad("accountNumber", "An account number or an IBAN is required.", "invalid_bank_details");
  if (accountNumber && !routingNumber && !swiftBic) throw v.bad("routingNumber", "A routing number or a SWIFT/BIC code is required with an account number.", "invalid_bank_details");
  let paymentMethods = null;
  if (body.paymentMethods !== undefined && body.paymentMethods !== null) {
    if (!Array.isArray(body.paymentMethods)) throw v.bad("paymentMethods", "paymentMethods must be a list.");
    paymentMethods = [...new Set(body.paymentMethods.map((m) => v.oneOf(m, "paymentMethods", PAYMENT_METHODS, { required: true })))];
  }
  const currency = (v.text(body.currency, "currency", { max: 3 }) || "USD").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw v.bad("currency", "currency must be a 3-letter code such as USD.");
  return {
    label: v.text(body.label, "label", { max: 120 }),
    bankName: v.text(body.bankName, "bankName", { max: 160, required: true, collapse: true }),
    beneficiaryName: v.text(body.beneficiaryName, "beneficiaryName", { max: 160, required: true, collapse: true }),
    bankAddress: v.text(body.bankAddress, "bankAddress", { max: 2000 }),
    accountNumber,
    routingNumber,
    iban,
    swiftBic,
    accountType: v.oneOf(body.accountType, "accountType", ACCOUNT_TYPES),
    currency,
    paymentMethods,
    intermediary: v.text(body.intermediary, "intermediary", { max: 2000 }),
    instructions: v.text(body.instructions, "instructions", { max: 5000 }),
    isDefault: v.bool(body.isDefault, "isDefault", { defaultValue: false }) ? 1 : 0,
    effectiveFrom: v.date(body.effectiveFrom, "effectiveFrom"),
    replacesId: body.replacesId === null || body.replacesId === undefined ? null : v.integer(body.replacesId, "replacesId", { min: 1 }),
    reason: v.text(body.reason, "reason", { max: 500 }),
  };
};

/** The only shape bank accounts leave the service in (except reveal): last four, never a full value. */
const serializeMasked = (r) => ({
  id: r.id,
  vendorId: r.vendorId,
  label: r.label,
  bankName: r.bankName,
  beneficiaryName: r.beneficiaryName,
  bankAddress: r.bankAddress,
  accountNumberLast4: r.accountNumberLast4,
  accountNumberMasked: cipher.mask(r.accountNumberLast4),
  routingNumberLast4: r.routingNumberLast4,
  routingNumberMasked: cipher.mask(r.routingNumberLast4),
  ibanLast4: r.ibanLast4,
  ibanMasked: cipher.mask(r.ibanLast4),
  swiftBic: r.swiftBic,
  accountType: r.accountType,
  currency: r.currency,
  paymentMethods: parseJson(r.paymentMethods),
  hasIntermediary: r.intermediaryEnc !== null && r.intermediaryEnc !== undefined,
  hasInstructions: r.instructionsEnc !== null && r.instructionsEnc !== undefined,
  keyVersion: r.keyVersion,
  isDefault: Boolean(r.isDefault),
  status: r.status,
  verificationStatus: r.verificationStatus,
  verifiedOn: r.verifiedOn,
  verifiedBy: r.verifiedBy,
  verificationMethod: r.verificationMethod,
  effectiveFrom: r.effectiveFrom,
  effectiveTo: r.effectiveTo,
  supersedesId: r.supersedesId,
  requestedBy: r.requestedBy,
  requestedByName: r.requestedByName ?? null,
  requestedAt: iso(r.requestedAt),
  approvedBy: r.approvedBy,
  approvedByName: r.approvedByName ?? null,
  approvedAt: iso(r.approvedAt),
  rejectedBy: r.rejectedBy,
  rejectedAt: iso(r.rejectedAt),
  rejectionReason: r.rejectionReason,
  createdAt: iso(r.createdAt),
  updatedAt: iso(r.updatedAt),
});

// The audit/event view of an account: masked fields only.
const auditView = (r) => {
  const m = serializeMasked(r);
  return {
    bankName: m.bankName,
    beneficiaryName: m.beneficiaryName,
    accountNumberLast4: m.accountNumberLast4,
    routingNumberLast4: m.routingNumberLast4,
    ibanLast4: m.ibanLast4,
    swiftBic: m.swiftBic,
    currency: m.currency,
    isDefault: m.isDefault,
    status: m.status,
    verificationStatus: m.verificationStatus,
    supersedesId: m.supersedesId,
  };
};

const createBankingService = ({ sequelize }) => {
  const q = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction });

  const audit = (transaction, { vendorId, bankAccountId, action, userId, reason }) =>
    q(
      "INSERT INTO vendorBankingAudit (vendorId, bankAccountId, action, userId, reason) VALUES (:vendorId, :bankAccountId, :action, :userId, :reason)",
      { vendorId, bankAccountId: bankAccountId ?? null, action, userId: userId ?? null, reason: reason ?? null },
      transaction
    );

  const loadAccount = async (vendorId, accountId, transaction, { lock = false } = {}) => {
    const [rows] = await q(`SELECT * FROM vendorBankAccounts WHERE id = :accountId AND vendorId = :vendorId${lock ? " FOR UPDATE" : ""}`, { accountId, vendorId }, transaction);
    if (!rows.length) throw httpError(404, "Bank account not found.", "bank_account_not_found");
    return rows[0];
  };

  const list = async (vendorId) => {
    cipher.assertAvailable();
    await requireVendor(sequelize, vendorId);
    const [rows] = await q(
      `SELECT b.*, ru.name AS requestedByName, au.name AS approvedByName
         FROM vendorBankAccounts b
         LEFT JOIN Users ru ON ru.id = b.requestedBy
         LEFT JOIN Users au ON au.id = b.approvedBy
        WHERE b.vendorId = :vendorId
        ORDER BY FIELD(b.status, 'pending_approval', 'active', 'inactive', 'superseded', 'rejected'), b.isDefault DESC, b.id DESC`,
      { vendorId }
    );
    return rows.map(serializeMasked);
  };

  /** Records a request for new or changed bank details. It does nothing until another user approves it. */
  const requestChange = (vendorId, body = {}, actor) => {
    cipher.assertAvailable();
    const input = parseRequest(body);
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(vendor);
      if (input.replacesId) {
        const replaced = await loadAccount(vendor.id, input.replacesId, transaction, { lock: true });
        if (replaced.status !== "active") throw conflict(409, "Only an active bank account can be replaced.", "bank_account_not_active");
      }
      const last4 = {
        accountNumberLast4: cipher.last4(input.accountNumber),
        routingNumberLast4: cipher.last4(input.routingNumber),
        ibanLast4: cipher.last4(input.iban),
      };
      const [pending] = await q(
        `SELECT id FROM vendorBankAccounts WHERE vendorId = :vendorId AND status = 'pending_approval'
            AND accountNumberLast4 <=> :accountNumberLast4 AND routingNumberLast4 <=> :routingNumberLast4 AND ibanLast4 <=> :ibanLast4`,
        { vendorId: vendor.id, ...last4 },
        transaction
      );
      if (pending.length) {
        throw conflict(409, "A request for these bank details is already waiting for approval.", "duplicate_pending_request", { pendingId: pending[0].id });
      }
      const enc = {};
      let keyVersion;
      ["accountNumber", "routingNumber", "iban", "intermediary", "instructions"].forEach((field) => {
        const out = cipher.encrypt(input[field], { context: CONTEXT[field] });
        enc[`${field}Enc`] = out.blob;
        keyVersion = out.keyVersion;
      });
      const [accountId] = await q(
        `INSERT INTO vendorBankAccounts
           (vendorId, label, bankName, beneficiaryName, bankAddress, accountNumberEnc, accountNumberLast4, routingNumberEnc, routingNumberLast4,
            ibanEnc, ibanLast4, swiftBic, accountType, currency, paymentMethods, intermediaryEnc, instructionsEnc, keyVersion, isDefault,
            status, verificationStatus, effectiveFrom, supersedesId, requestedBy, requestedAt, createdAt, updatedAt)
         VALUES
           (:vendorId, :label, :bankName, :beneficiaryName, :bankAddress, :accountNumberEnc, :accountNumberLast4, :routingNumberEnc, :routingNumberLast4,
            :ibanEnc, :ibanLast4, :swiftBic, :accountType, :currency, :paymentMethods, :intermediaryEnc, :instructionsEnc, :keyVersion, :isDefault,
            'pending_approval', 'unverified', :effectiveFrom, :supersedesId, :userId, CURRENT_TIMESTAMP(3), NOW(), NOW())`,
        {
          vendorId: vendor.id,
          label: input.label,
          bankName: input.bankName,
          beneficiaryName: input.beneficiaryName,
          bankAddress: input.bankAddress,
          ...enc,
          ...last4,
          swiftBic: input.swiftBic,
          accountType: input.accountType,
          currency: input.currency,
          paymentMethods: input.paymentMethods ? JSON.stringify(input.paymentMethods) : null,
          keyVersion,
          isDefault: input.isDefault,
          effectiveFrom: input.effectiveFrom,
          supersedesId: input.replacesId,
          userId: actor?.id || null,
        },
        transaction
      );
      const row = await loadAccount(vendor.id, accountId, transaction);
      await audit(transaction, { vendorId: vendor.id, bankAccountId: accountId, action: "request", userId: actor?.id, reason: input.reason });
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.bank_account_requested",
        entityType: "vendor_bank_account",
        entityId: accountId,
        vendorId: vendor.id,
        after: auditView(row),
        reason: input.reason,
      });
      return { bankAccount: serializeMasked(row) };
    });
  };

  /** Maker-checker: the approver must be a different user from the requester. */
  const approve = (vendorId, accountId, body = {}, actor) => {
    cipher.assertAvailable();
    const reasonText = v.text(body.reason, "reason", { max: 500 });
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(vendor);
      const row = await loadAccount(vendor.id, accountId, transaction, { lock: true });
      if (row.status !== "pending_approval") throw conflict(409, "Only a request waiting for approval can be approved.", "not_pending");
      if (!actor?.id || Number(row.requestedBy) === Number(actor.id)) {
        throw httpError(403, "Bank details must be approved by someone other than the person who entered them.", "same_user_approval");
      }
      const toSupersede = new Set();
      if (row.supersedesId) {
        const [prev] = await q("SELECT id FROM vendorBankAccounts WHERE id = :id AND vendorId = :vendorId AND status = 'active' FOR UPDATE", { id: row.supersedesId, vendorId: vendor.id }, transaction);
        if (!prev.length) throw conflict(409, "The bank account this request replaces is no longer active. Reject this request and enter a new one.", "replaced_not_active");
        toSupersede.add(prev[0].id);
      }
      if (row.isDefault) {
        const [defaults] = await q(
          "SELECT id FROM vendorBankAccounts WHERE vendorId = :vendorId AND status = 'active' AND isDefault = 1 AND id <> :id ORDER BY id FOR UPDATE",
          { vendorId: vendor.id, id: row.id },
          transaction
        );
        defaults.forEach((d) => toSupersede.add(d.id));
      }
      const supersededIds = [...toSupersede].sort((a, b) => a - b);
      // The first active account of a vendor becomes its default even when the request didn't ask for it.
      let makeDefault = Boolean(row.isDefault);
      if (!makeDefault) {
        const [others] = await q(
          "SELECT id FROM vendorBankAccounts WHERE vendorId = :vendorId AND status = 'active' AND isDefault = 1 AND id NOT IN (:ids)",
          { vendorId: vendor.id, ids: [row.id, ...supersededIds] },
          transaction
        );
        makeDefault = others.length === 0;
      }
      for (const oldId of supersededIds) {
        // eslint-disable-next-line no-await-in-loop
        await q("UPDATE vendorBankAccounts SET status = 'superseded', isDefault = 0, effectiveTo = CURDATE(), updatedAt = NOW() WHERE id = :oldId", { oldId }, transaction);
        // eslint-disable-next-line no-await-in-loop
        await audit(transaction, { vendorId: vendor.id, bankAccountId: oldId, action: "supersede", userId: actor.id, reason: `Replaced by bank account ${row.id}` });
        // eslint-disable-next-line no-await-in-loop
        await recordEvent(sequelize, transaction, {
          userId: actor.id,
          action: "vendor.bank_account_superseded",
          entityType: "vendor_bank_account",
          entityId: oldId,
          vendorId: vendor.id,
          before: { status: "active" },
          after: { status: "superseded", supersededById: row.id },
        });
      }
      await q(
        `UPDATE vendorBankAccounts SET status = 'active', isDefault = :makeDefault, approvedBy = :userId, approvedAt = CURRENT_TIMESTAMP(3),
                effectiveFrom = COALESCE(effectiveFrom, CURDATE()), supersedesId = COALESCE(supersedesId, :firstSuperseded), updatedAt = NOW()
          WHERE id = :id`,
        { userId: actor.id, id: row.id, firstSuperseded: supersededIds[0] ?? null, makeDefault: makeDefault ? 1 : 0 },
        transaction
      );
      const fresh = await loadAccount(vendor.id, row.id, transaction);
      await audit(transaction, { vendorId: vendor.id, bankAccountId: row.id, action: "approve", userId: actor.id, reason: reasonText });
      await recordEvent(sequelize, transaction, {
        userId: actor.id,
        action: "vendor.bank_account_approved",
        entityType: "vendor_bank_account",
        entityId: row.id,
        vendorId: vendor.id,
        before: { status: row.status },
        after: { ...auditView(fresh), supersededIds },
        reason: reasonText,
      });
      return { bankAccount: serializeMasked(fresh), supersededIds };
    });
  };

  const reject = (vendorId, accountId, body = {}, actor) => {
    cipher.assertAvailable();
    const reasonText = v.reason(body.reason);
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      const row = await loadAccount(vendor.id, accountId, transaction, { lock: true });
      if (row.status !== "pending_approval") throw conflict(409, "Only a request waiting for approval can be rejected.", "not_pending");
      await q(
        "UPDATE vendorBankAccounts SET status = 'rejected', rejectedBy = :userId, rejectedAt = CURRENT_TIMESTAMP(3), rejectionReason = :reason, isDefault = 0, updatedAt = NOW() WHERE id = :id",
        { userId: actor?.id || null, reason: reasonText, id: row.id },
        transaction
      );
      await audit(transaction, { vendorId: vendor.id, bankAccountId: row.id, action: "reject", userId: actor?.id, reason: reasonText });
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.bank_account_rejected",
        entityType: "vendor_bank_account",
        entityId: row.id,
        vendorId: vendor.id,
        before: { status: row.status },
        after: { status: "rejected" },
        reason: reasonText,
      });
      return { bankAccount: serializeMasked(await loadAccount(vendor.id, row.id, transaction)) };
    });
  };

  /** Records how the details were confirmed with the vendor (for example a call-back to a known number). */
  const verify = (vendorId, accountId, body = {}, actor) => {
    cipher.assertAvailable();
    const result = v.oneOf(body.result ?? "verified", "result", ["verified", "failed"]);
    const method = v.text(body.method, "method", { max: 160, required: true });
    const verifiedOn = v.date(body.verifiedOn, "verifiedOn");
    const reasonText = v.text(body.notes ?? body.reason, "notes", { max: 500 });
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      const row = await loadAccount(vendor.id, accountId, transaction, { lock: true });
      if (!["pending_approval", "active"].includes(row.status)) {
        throw conflict(409, "Only a pending or active bank account can be verified.", "not_verifiable");
      }
      const [[{ d }]] = await q("SELECT DATE_FORMAT(CURDATE(), '%Y-%m-%d') AS d", {}, transaction);
      if (verifiedOn && verifiedOn > d) throw v.bad("verifiedOn", "verifiedOn can't be in the future.", "invalid_date");
      await q(
        "UPDATE vendorBankAccounts SET verificationStatus = :result, verifiedOn = :verifiedOn, verifiedBy = :userId, verificationMethod = :method, updatedAt = NOW() WHERE id = :id",
        { result, verifiedOn: verifiedOn || d, userId: actor?.id || null, method, id: row.id },
        transaction
      );
      await audit(transaction, { vendorId: vendor.id, bankAccountId: row.id, action: result === "verified" ? "verify" : "verify_failed", userId: actor?.id, reason: `${method}${reasonText ? `: ${reasonText}` : ""}`.slice(0, 500) });
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.bank_account_verified",
        entityType: "vendor_bank_account",
        entityId: row.id,
        vendorId: vendor.id,
        before: { verificationStatus: row.verificationStatus },
        after: { verificationStatus: result, verificationMethod: method, verifiedOn: verifiedOn || d },
        reason: reasonText,
      });
      return { bankAccount: serializeMasked(await loadAccount(vendor.id, row.id, transaction)) };
    });
  };

  const deactivate = (vendorId, accountId, body = {}, actor) => {
    cipher.assertAvailable();
    const reasonText = v.reason(body.reason);
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      const row = await loadAccount(vendor.id, accountId, transaction, { lock: true });
      if (row.status !== "active") throw conflict(409, "Only an active bank account can be deactivated (reject a pending request instead).", "bank_account_not_active");
      await q("UPDATE vendorBankAccounts SET status = 'inactive', isDefault = 0, effectiveTo = CURDATE(), updatedAt = NOW() WHERE id = :id", { id: row.id }, transaction);
      await audit(transaction, { vendorId: vendor.id, bankAccountId: row.id, action: "deactivate", userId: actor?.id, reason: reasonText });
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.bank_account_deactivated",
        entityType: "vendor_bank_account",
        entityId: row.id,
        vendorId: vendor.id,
        before: { status: row.status, isDefault: Boolean(row.isDefault) },
        after: { status: "inactive", isDefault: false },
        reason: reasonText,
      });
      return { bankAccount: serializeMasked(await loadAccount(vendor.id, row.id, transaction)) };
    });
  };

  /** The full details of one account. Requires a reason; writes an audit row and an event without the values. */
  const reveal = (vendorId, accountId, body = {}, actor) => {
    cipher.assertAvailable();
    const reasonText = v.reason(body.reason);
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await requireVendor(sequelize, vendorId, { transaction });
      const row = await loadAccount(vendor.id, accountId, transaction);
      const full = {};
      ["accountNumber", "routingNumber", "iban", "intermediary", "instructions"].forEach((field) => {
        full[field] = cipher.decrypt(row[`${field}Enc`], { context: CONTEXT[field] });
      });
      await audit(transaction, { vendorId: vendor.id, bankAccountId: row.id, action: "reveal", userId: actor?.id, reason: reasonText });
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.bank_account_revealed",
        entityType: "vendor_bank_account",
        entityId: row.id,
        vendorId: vendor.id,
        after: { accountNumberLast4: row.accountNumberLast4, ibanLast4: row.ibanLast4 },
        reason: reasonText,
      });
      return { bankAccount: { ...serializeMasked(row), ...full } };
    });
  };

  const auditTrail = async (vendorId, { page = 1, pageSize = 50 } = {}) => {
    cipher.assertAvailable();
    await requireVendor(sequelize, vendorId);
    const p = v.integer(page, "page", { min: 1, max: 100000 });
    const size = v.integer(pageSize, "pageSize", { min: 1, max: 200 });
    const [rows] = await q(
      "SELECT id, vendorId, bankAccountId, action, userId, reason, occurredAt FROM vendorBankingAudit WHERE vendorId = :vendorId ORDER BY occurredAt DESC, id DESC LIMIT :limit OFFSET :offset",
      { vendorId, limit: size, offset: (p - 1) * size }
    );
    return rows.map((r) => ({ ...r, id: Number(r.id), occurredAt: iso(r.occurredAt) }));
  };

  return { list, requestChange, approve, reject, verify, deactivate, reveal, auditTrail, audit };
};

module.exports = { createBankingService, serializeMasked, validRouting, validIban, BANKING_CONTEXT: CONTEXT };
