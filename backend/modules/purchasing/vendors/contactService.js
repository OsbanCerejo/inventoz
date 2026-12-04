"use strict";

// Vendor contacts: many per vendor, several roles each, at most one primary (enforced here under the vendor
// lock), validated emails, phones in E.164. A WhatsApp number is only stored: messaging needs an explicit
// subscription with consent (vendorContactSubscriptions), and getRecipients returns only those.

const { httpError, withTransaction, recordEvent } = require("../shared/db");
const { normalizePhone } = require("../../../core/contact/phone");
const { normalizeEmail } = require("../../../core/contact/email");
const { toSqlDateTime } = require("../../../core/cost/sqlTime");
const v = require("./validate");
const { lockVendor, requireVendor, assertNotMerged, iso } = require("./common");

const CHANNELS = ["email", "phone", "whatsapp", "sms"];
const SUBSCRIPTION_CHANNELS = ["email", "whatsapp", "sms"];
const TOPIC = /^[a-z][a-z0-9_.]{1,63}$/;

const createContactService = ({ sequelize }) => {
  const q = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction });

  const FIELDS = {
    name: (x) => v.text(x, "name", { max: 160, collapse: true, required: true }),
    jobTitle: (x) => v.text(x, "jobTitle", { max: 120 }),
    department: (x) => v.text(x, "department", { max: 120 }),
    email: (x) => normalizeEmail(x, { field: "email" }),
    officePhone: (x) => normalizePhone(x, { field: "officePhone" }),
    officePhoneExt: (x) => {
      const out = v.text(x, "officePhoneExt", { max: 10 });
      if (out && !/^[0-9]{1,10}$/.test(out)) throw v.bad("officePhoneExt", "officePhoneExt must be digits only.", "invalid_phone");
      return out;
    },
    mobile: (x) => normalizePhone(x, { field: "mobile" }),
    whatsapp: (x) => normalizePhone(x, { field: "whatsapp" }),
    preferredChannel: (x) => v.oneOf(x, "preferredChannel", CHANNELS),
    isPrimary: (x) => v.bool(x, "isPrimary"),
    status: (x) => v.oneOf(x, "status", ["active", "inactive"], { required: true }),
    notes: (x) => v.text(x, "notes", { max: 5000 }),
  };
  const COLUMN = { mobile: "mobileE164", whatsapp: "whatsappE164" };

  const parse = (body, { forCreate }) => {
    Object.keys(body || {}).forEach((k) => {
      if (!FIELDS[k] && k !== "roles" && k !== "requestId") throw v.bad(k, `Unknown field: ${k}.`, "unknown_field");
    });
    const out = {};
    Object.keys(FIELDS).forEach((k) => {
      if (v.has(body, k)) out[COLUMN[k] || k] = FIELDS[k](body[k]);
    });
    if (forCreate && !v.has(body, "name")) FIELDS.name(undefined);
    if (out.isPrimary !== undefined) out.isPrimary = out.isPrimary ? 1 : 0;
    let roles;
    if (v.has(body, "roles")) {
      if (!Array.isArray(body.roles) || body.roles.length > 20) throw v.bad("roles", "roles must be a list of role codes.");
      roles = [...new Set(body.roles.map((r) => String(r)))];
    }
    return { cols: out, roles };
  };

  const checkRoles = async (roles, transaction) => {
    if (!roles || !roles.length) return;
    const [rows] = await q("SELECT code FROM contactRoles WHERE code IN (:roles) AND isActive = 1", { roles }, transaction);
    const known = new Set(rows.map((r) => r.code));
    const unknown = roles.filter((r) => !known.has(r));
    if (unknown.length) throw v.bad("roles", `Unknown contact role: ${unknown.join(", ")}.`, "unknown_role");
  };

  const serialize = (r, roles = [], subscriptions = []) => ({
    id: r.id,
    vendorId: r.vendorId,
    name: r.name,
    jobTitle: r.jobTitle,
    department: r.department,
    email: r.email,
    officePhone: r.officePhone,
    officePhoneExt: r.officePhoneExt,
    mobile: r.mobileE164,
    whatsapp: r.whatsappE164,
    preferredChannel: r.preferredChannel,
    isPrimary: Boolean(r.isPrimary),
    status: r.status,
    notes: r.notes,
    roles,
    subscriptions,
    createdBy: r.createdBy,
    lastUpdatedBy: r.lastUpdatedBy,
    createdAt: iso(r.createdAt),
    updatedAt: iso(r.updatedAt),
  });

  const serializeSubscription = (s) => ({
    id: s.id,
    contactId: s.contactId,
    topic: s.topic,
    channel: s.channel,
    status: s.status,
    consentSource: s.consentSource,
    consentAt: iso(s.consentAt),
    optedOutAt: iso(s.optedOutAt),
    createdBy: s.createdBy,
    updatedAt: iso(s.updatedAt),
  });

  const loadContacts = async (vendorId, { contactId, includeInactive = true, transaction } = {}) => {
    const where = ["c.vendorId = :vendorId"];
    if (contactId) where.push("c.id = :contactId");
    if (!includeInactive) where.push("c.status = 'active'");
    const [rows] = await q(`SELECT c.* FROM vendorContacts c WHERE ${where.join(" AND ")} ORDER BY c.isPrimary DESC, c.status, c.name, c.id`, { vendorId, contactId }, transaction);
    if (!rows.length) return [];
    const ids = rows.map((r) => r.id);
    const [roles] = await q("SELECT contactId, roleCode FROM vendorContactRoles WHERE contactId IN (:ids) ORDER BY roleCode", { ids }, transaction);
    const [subs] = await q("SELECT * FROM vendorContactSubscriptions WHERE contactId IN (:ids) ORDER BY topic, channel", { ids }, transaction);
    return rows.map((r) =>
      serialize(
        r,
        roles.filter((x) => x.contactId === r.id).map((x) => x.roleCode),
        subs.filter((s) => s.contactId === r.id).map(serializeSubscription)
      )
    );
  };

  const list = async (vendorId, { includeInactive = true } = {}) => {
    await requireVendor(sequelize, vendorId);
    return loadContacts(vendorId, { includeInactive });
  };

  const findContact = async (vendorId, contactId, transaction, { lock = false } = {}) => {
    const [rows] = await q(`SELECT * FROM vendorContacts WHERE id = :contactId AND vendorId = :vendorId${lock ? " FOR UPDATE" : ""}`, { contactId, vendorId }, transaction);
    if (!rows.length) throw httpError(404, "Contact not found.", "contact_not_found");
    return rows[0];
  };

  const setRoles = async (contactId, roles, transaction) => {
    await q("DELETE FROM vendorContactRoles WHERE contactId = :contactId", { contactId }, transaction);
    if (roles.length) {
      await q(`INSERT INTO vendorContactRoles (contactId, roleCode) VALUES ${roles.map((_, i) => `(:contactId, :r${i})`).join(", ")}`, {
        contactId,
        ...Object.fromEntries(roles.map((r, i) => [`r${i}`, r])),
      }, transaction);
    }
  };

  // Only one primary contact per vendor: the vendor row lock serializes this.
  const clearOtherPrimaries = async (vendorId, keepId, transaction) => {
    await q("UPDATE vendorContacts SET isPrimary = 0, updatedAt = NOW() WHERE vendorId = :vendorId AND isPrimary = 1 AND id <> :keepId", { vendorId, keepId }, transaction);
  };

  const create = (vendorId, body = {}, actor) => {
    const { cols, roles = [] } = parse(body, { forCreate: true });
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(vendor);
      await checkRoles(roles, transaction);
      if (cols.status === "inactive" && cols.isPrimary) throw v.bad("isPrimary", "An inactive contact can't be the primary contact.");
      const keys = Object.keys(cols);
      const [contactId] = await q(
        `INSERT INTO vendorContacts (vendorId${keys.map((k) => `, ${k}`).join("")}, createdBy, lastUpdatedBy, createdAt, updatedAt)
         VALUES (:vendorId${keys.map((k) => `, :${k}`).join("")}, :userId, :userId, NOW(), NOW())`,
        { ...cols, vendorId: vendor.id, userId: actor?.id || null },
        transaction
      );
      if (cols.isPrimary) await clearOtherPrimaries(vendor.id, contactId, transaction);
      await setRoles(contactId, roles, transaction);
      const [contact] = await loadContacts(vendor.id, { contactId, transaction });
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.contact_added",
        entityType: "vendor_contact",
        entityId: contactId,
        vendorId: vendor.id,
        after: { ...cols, roles },
      });
      return { contact };
    });
  };

  const update = (vendorId, contactId, body = {}, actor) => {
    const { cols, roles } = parse(body, { forCreate: false });
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(vendor);
      const row = await findContact(vendor.id, contactId, transaction, { lock: true });
      if (roles) await checkRoles(roles, transaction);
      const nextStatus = cols.status ?? row.status;
      const nextPrimary = cols.isPrimary ?? row.isPrimary;
      if (nextStatus === "inactive" && nextPrimary) {
        if (cols.isPrimary) throw v.bad("isPrimary", "An inactive contact can't be the primary contact.");
        cols.isPrimary = 0; // deactivating the primary contact leaves the vendor without one
      }
      const before = {};
      const after = {};
      Object.keys(cols).forEach((k) => {
        const old = row[k] instanceof Date ? iso(row[k]) : row[k];
        if (old !== cols[k]) {
          before[k] = old ?? null;
          after[k] = cols[k];
        } else delete cols[k];
      });
      if (Object.keys(cols).length) {
        await q(
          `UPDATE vendorContacts SET ${Object.keys(cols).map((k) => `${k} = :${k}`).join(", ")}, lastUpdatedBy = :userId, updatedAt = NOW() WHERE id = :contactId`,
          { ...cols, userId: actor?.id || null, contactId: row.id },
          transaction
        );
        if (cols.isPrimary) await clearOtherPrimaries(vendor.id, row.id, transaction);
      }
      if (roles) {
        const [old] = await q("SELECT roleCode FROM vendorContactRoles WHERE contactId = :id ORDER BY roleCode", { id: row.id }, transaction);
        const oldRoles = old.map((r) => r.roleCode);
        if (oldRoles.join(",") !== [...roles].sort().join(",")) {
          before.roles = oldRoles;
          after.roles = [...roles].sort();
          await setRoles(row.id, roles, transaction);
        }
      }
      if (Object.keys(after).length) {
        await recordEvent(sequelize, transaction, {
          userId: actor?.id,
          action: "vendor.contact_updated",
          entityType: "vendor_contact",
          entityId: row.id,
          vendorId: vendor.id,
          before,
          after,
        });
      }
      const [contact] = await loadContacts(vendor.id, { contactId: row.id, transaction });
      return { contact, changed: Object.keys(after).length > 0 };
    });
  };

  /**
   * Subscribes a contact to a topic on a channel, or records an opt-out. WhatsApp and SMS need the consent
   * source and time; a new subscription after an opt-out needs fresh consent.
   */
  const setSubscription = (vendorId, contactId, body = {}, actor) => {
    const topic = v.text(body.topic, "topic", { max: 64, required: true });
    if (!TOPIC.test(topic)) throw v.bad("topic", "topic must look like payment.reminder (lower case letters, digits, . and _).");
    const channel = v.oneOf(body.channel, "channel", SUBSCRIPTION_CHANNELS, { required: true });
    const status = v.oneOf(body.status ?? "subscribed", "status", ["subscribed", "opted_out"]);
    const consentSource = v.text(body.consentSource, "consentSource", { max: 160 });
    const consentAt = v.timestamp(body.consentAt, "consentAt");
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(vendor);
      const contact = await findContact(vendor.id, contactId, transaction, { lock: true });
      const [existingRows] = await q(
        "SELECT * FROM vendorContactSubscriptions WHERE contactId = :contactId AND topic = :topic AND channel = :channel FOR UPDATE",
        { contactId: contact.id, topic, channel },
        transaction
      );
      const existing = existingRows[0];
      if (status === "subscribed") {
        if (contact.status !== "active") throw httpError(409, "An inactive contact can't be subscribed.", "contact_inactive");
        const address = channel === "email" ? contact.email : channel === "whatsapp" ? contact.whatsappE164 : contact.mobileE164;
        if (!address) throw httpError(409, `This contact has no ${channel === "sms" ? "mobile number" : channel === "whatsapp" ? "WhatsApp number" : "email"}.`, "no_address");
        const needsConsent = channel !== "email" || (existing && existing.status === "opted_out");
        if (needsConsent && (!consentSource || !consentAt)) {
          throw v.bad("consentSource", "Record where and when the contact agreed (consentSource and consentAt).", "consent_required");
        }
      }
      // Times: consentAt is formatted in the connection's zone (Sequelize would use the computer's zone for a
      // Date replacement); the opt-out time comes from the database clock. A subscription keeps its stored consent
      // unless new consent is given; an opt-out never touches the consent record.
      const fields = {
        status,
        consentSource: consentSource ?? null,
        consentAt: toSqlDateTime(sequelize, consentAt),
        optedOut: status === "opted_out" ? 1 : 0,
      };
      const finalConsentSource = status === "subscribed" ? consentSource ?? existing?.consentSource ?? null : existing?.consentSource ?? consentSource ?? null;
      if (existing) {
        await q(
          `UPDATE vendorContactSubscriptions
              SET status = :status,
                  consentSource = IF(:optedOut = 1, consentSource, COALESCE(:consentSource, consentSource)),
                  consentAt = IF(:optedOut = 1, consentAt, COALESCE(:consentAt, consentAt)),
                  optedOutAt = IF(:optedOut = 1, NOW(), NULL),
                  updatedAt = NOW()
            WHERE id = :id`,
          { ...fields, id: existing.id },
          transaction
        );
      } else {
        await q(
          `INSERT INTO vendorContactSubscriptions (contactId, topic, channel, status, consentSource, consentAt, optedOutAt, createdBy, createdAt, updatedAt)
           VALUES (:contactId, :topic, :channel, :status, :consentSource, :consentAt, IF(:optedOut = 1, NOW(), NULL), :userId, NOW(), NOW())`,
          { ...fields, contactId: contact.id, topic, channel, userId: actor?.id || null },
          transaction
        );
      }
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: status === "subscribed" ? "vendor.contact_subscribed" : "vendor.contact_opted_out",
        entityType: "vendor_contact",
        entityId: contact.id,
        vendorId: vendor.id,
        before: existing ? { topic, channel, status: existing.status } : null,
        after: { topic, channel, status, consentSource: finalConsentSource },
      });
      const [out] = await loadContacts(vendor.id, { contactId: contact.id, transaction });
      return { contact: out };
    });
  };

  /**
   * Who to send `topic` on `channel` to: active contacts of the vendor with a subscription that is not opted out
   * and an address for that channel. Never anyone else (a stored WhatsApp number alone is not consent).
   */
  const getRecipients = async (vendorId, topic, channel, { transaction } = {}) => {
    if (!SUBSCRIPTION_CHANNELS.includes(channel)) return [];
    const addressColumn = channel === "email" ? "c.email" : channel === "whatsapp" ? "c.whatsappE164" : "c.mobileE164";
    const [rows] = await q(
      `SELECT c.id AS contactId, c.name, ${addressColumn} AS address, s.consentSource, s.consentAt
         FROM vendorContacts c
         JOIN vendorContactSubscriptions s ON s.contactId = c.id
        WHERE c.vendorId = :vendorId AND c.status = 'active'
          AND s.topic = :topic AND s.channel = :channel AND s.status = 'subscribed'
          AND ${addressColumn} IS NOT NULL AND ${addressColumn} <> ''
        ORDER BY c.isPrimary DESC, c.id`,
      { vendorId, topic, channel },
      transaction
    );
    return rows.map((r) => ({
      contactId: r.contactId,
      name: r.name,
      channel,
      address: r.address,
      recipientType: "vendor_contact",
      consentSource: r.consentSource,
      consentAt: iso(r.consentAt),
    }));
  };

  const roles = async () => {
    const [rows] = await q("SELECT code, label, isActive FROM contactRoles ORDER BY sortOrder, label");
    return rows.map((r) => ({ code: r.code, label: r.label, isActive: Boolean(r.isActive) }));
  };

  return { list, create, update, setSubscription, getRecipients, roles, loadContacts };
};

module.exports = { createContactService, SUBSCRIPTION_CHANNELS };
