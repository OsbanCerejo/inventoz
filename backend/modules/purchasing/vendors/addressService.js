"use strict";

// Vendor addresses: any number per vendor, typed, at most one active default per type. The database refuses a
// second default (unique generated key); the service unsets the old default first, in the same transaction.

const { httpError, withTransaction, recordEvent } = require("../shared/db");
const v = require("./validate");
const { lockVendor, requireVendor, assertNotMerged, iso } = require("./common");

const ADDRESS_TYPES = ["corporate", "billing", "remit_to", "warehouse", "shipping", "returns", "other"];

const createAddressService = ({ sequelize }) => {
  const q = (sql, replacements, transaction) => sequelize.query(sql, { replacements, transaction });

  const FIELDS = {
    addressType: (x) => v.oneOf(x, "addressType", ADDRESS_TYPES, { required: true }),
    label: (x) => v.text(x, "label", { max: 120 }),
    line1: (x) => v.text(x, "line1", { max: 255, required: true }),
    line2: (x) => v.text(x, "line2", { max: 255 }),
    city: (x) => v.text(x, "city", { max: 120 }),
    region: (x) => v.text(x, "region", { max: 120 }),
    postalCode: (x) => v.text(x, "postalCode", { max: 32 }),
    countryCode: (x) => {
      const out = (v.text(x, "countryCode", { max: 2, required: true }) || "").toUpperCase();
      if (!/^[A-Z]{2}$/.test(out)) throw v.bad("countryCode", "countryCode must be a 2-letter country code such as US.");
      return out;
    },
    contactId: (x) => (x === null || x === undefined || x === "" ? null : v.integer(x, "contactId", { min: 1 })),
    isDefault: (x) => (v.bool(x, "isDefault") ? 1 : 0),
    status: (x) => v.oneOf(x, "status", ["active", "inactive"], { required: true }),
  };

  const parse = (body, { forCreate }) => {
    Object.keys(body || {}).forEach((k) => {
      if (!FIELDS[k] && k !== "requestId") throw v.bad(k, `Unknown field: ${k}.`, "unknown_field");
    });
    const out = {};
    Object.keys(FIELDS).forEach((k) => {
      if (v.has(body, k)) out[k] = FIELDS[k](body[k]);
    });
    if (forCreate) {
      if (!v.has(body, "addressType")) FIELDS.addressType(undefined);
      if (!v.has(body, "line1")) FIELDS.line1(undefined);
    }
    return out;
  };

  const serialize = (r) => ({
    id: r.id,
    vendorId: r.vendorId,
    addressType: r.addressType,
    label: r.label,
    line1: r.line1,
    line2: r.line2,
    city: r.city,
    region: r.region,
    postalCode: r.postalCode,
    countryCode: r.countryCode,
    contactId: r.contactId,
    isDefault: Boolean(r.isDefault),
    status: r.status,
    createdBy: r.createdBy,
    lastUpdatedBy: r.lastUpdatedBy,
    createdAt: iso(r.createdAt),
    updatedAt: iso(r.updatedAt),
  });

  const list = async (vendorId) => {
    await requireVendor(sequelize, vendorId);
    const [rows] = await q("SELECT * FROM vendorAddresses WHERE vendorId = :vendorId ORDER BY status, addressType, isDefault DESC, id", { vendorId });
    return rows.map(serialize);
  };

  const checkContact = async (vendorId, contactId, transaction) => {
    if (!contactId) return;
    const [rows] = await q("SELECT id FROM vendorContacts WHERE id = :contactId AND vendorId = :vendorId", { contactId, vendorId }, transaction);
    if (!rows.length) throw v.bad("contactId", "contactId must be a contact of this vendor.", "invalid_contact");
  };

  const unsetDefault = (vendorId, addressType, exceptId, transaction) =>
    q(
      "UPDATE vendorAddresses SET isDefault = 0, updatedAt = NOW() WHERE vendorId = :vendorId AND addressType = :addressType AND isDefault = 1 AND id <> :exceptId",
      { vendorId, addressType, exceptId: exceptId || 0 },
      transaction
    );

  const create = (vendorId, body = {}, actor) => {
    const cols = parse(body, { forCreate: true });
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(vendor);
      await checkContact(vendor.id, cols.contactId, transaction);
      if (cols.isDefault && cols.status === "inactive") throw v.bad("isDefault", "An inactive address can't be a default.");
      if (cols.isDefault) await unsetDefault(vendor.id, cols.addressType, 0, transaction);
      const keys = Object.keys(cols);
      const [addressId] = await q(
        `INSERT INTO vendorAddresses (vendorId${keys.map((k) => `, ${k}`).join("")}, createdBy, lastUpdatedBy, createdAt, updatedAt)
         VALUES (:vendorId${keys.map((k) => `, :${k}`).join("")}, :userId, :userId, NOW(), NOW())`,
        { ...cols, vendorId: vendor.id, userId: actor?.id || null },
        transaction
      );
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.address_added",
        entityType: "vendor_address",
        entityId: addressId,
        vendorId: vendor.id,
        after: cols,
      });
      const [[row]] = await q("SELECT * FROM vendorAddresses WHERE id = :addressId", { addressId }, transaction);
      return { address: serialize(row) };
    });
  };

  const update = (vendorId, addressId, body = {}, actor) => {
    const cols = parse(body, { forCreate: false });
    return withTransaction(sequelize, async (transaction) => {
      const vendor = await lockVendor(sequelize, vendorId, transaction);
      assertNotMerged(vendor);
      const [rows] = await q("SELECT * FROM vendorAddresses WHERE id = :addressId AND vendorId = :vendorId FOR UPDATE", { addressId, vendorId: vendor.id }, transaction);
      if (!rows.length) throw httpError(404, "Address not found.", "address_not_found");
      const row = rows[0];
      if (v.has(cols, "contactId")) await checkContact(vendor.id, cols.contactId, transaction);
      const next = { ...row, ...cols };
      if (next.status === "inactive" && next.isDefault) {
        if (cols.isDefault) throw v.bad("isDefault", "An inactive address can't be a default.");
        cols.isDefault = 0;
        next.isDefault = 0;
      }
      const before = {};
      const after = {};
      Object.keys(cols).forEach((k) => {
        if (row[k] !== cols[k]) {
          before[k] = row[k] ?? null;
          after[k] = cols[k];
        } else delete cols[k];
      });
      if (!Object.keys(cols).length) return { address: serialize(row), changed: false };
      if (next.isDefault && next.status === "active") await unsetDefault(vendor.id, next.addressType, row.id, transaction);
      await q(
        `UPDATE vendorAddresses SET ${Object.keys(cols).map((k) => `${k} = :${k}`).join(", ")}, lastUpdatedBy = :userId, updatedAt = NOW() WHERE id = :addressId`,
        { ...cols, userId: actor?.id || null, addressId: row.id },
        transaction
      );
      await recordEvent(sequelize, transaction, {
        userId: actor?.id,
        action: "vendor.address_updated",
        entityType: "vendor_address",
        entityId: row.id,
        vendorId: vendor.id,
        before,
        after,
      });
      const [[fresh]] = await q("SELECT * FROM vendorAddresses WHERE id = :addressId", { addressId: row.id }, transaction);
      return { address: serialize(fresh), changed: true };
    });
  };

  return { list, create, update, ADDRESS_TYPES };
};

module.exports = { createAddressService, ADDRESS_TYPES };
