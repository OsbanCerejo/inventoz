"use strict";

// Who may open, upload or delete a Purchasing document. Checked on the server for every request:
//   the owner's area flag (vendors / invoices / payments: read to open, write to upload or delete), then the
//   permission for the document's sensitivity:
//     normal               purchasingDocuments.view
//     financial, tax       purchasingDocuments.financial
//     banking              vendorBanking.view and the vendor_banking capability (read; write to upload or delete)
//   Uploading or deleting also needs purchasingDocuments.upload.

const { httpError } = require("../shared/db");
const { can } = require("../shared/access");

const READ_PERMISSION = Object.freeze({
  normal: ["purchasingDocuments", "view"],
  financial: ["purchasingDocuments", "financial"],
  tax: ["purchasingDocuments", "financial"],
  banking: ["vendorBanking", "view"],
});

const flagRefusal = (decision, area) => {
  const status = decision.reason === "not_in_audience" || decision.reason === "area_off" ? 404 : 403;
  const error = httpError(status, status === 404 ? "This part of Purchasing is not enabled." : "This part of Purchasing is read-only for now. Nothing was saved.", decision.reason);
  error.details = { area };
  return error;
};

const createDocumentAccess = ({ featureFlags }) => {
  const checkFlag = async (user, area, need) => {
    const decision = await featureFlags.evaluate(user, area, need);
    if (!decision.allowed) throw flagRefusal(decision, area);
  };

  const checkPermission = async (user, resource, action) => {
    if (!(await can(user, resource, action))) {
      const error = httpError(403, "You don't have permission for this.", "forbidden");
      error.details = { permission: `${resource}.${action}` };
      throw error;
    }
  };

  /** Throws 404/403 unless `user` may open documents of `sensitivity` owned in `area`. */
  const assertCanRead = async (user, { area, sensitivity }) => {
    await checkFlag(user, area, "read");
    if (sensitivity === "banking") await checkFlag(user, "vendor_banking", "read");
    const [resource, action] = READ_PERMISSION[sensitivity] || READ_PERMISSION.financial;
    await checkPermission(user, resource, action);
  };

  /** Throws unless `user` may upload (or delete) a document of `sensitivity` in `area`. */
  const assertCanWrite = async (user, { area, sensitivity }) => {
    await checkFlag(user, area, "write");
    if (sensitivity === "banking") await checkFlag(user, "vendor_banking", "write");
    await checkPermission(user, "purchasingDocuments", "upload");
    const [resource, action] = READ_PERMISSION[sensitivity] || READ_PERMISSION.financial;
    await checkPermission(user, resource, action);
  };

  /** True/false version for filtering lists. */
  const canRead = async (user, target) => {
    try {
      await assertCanRead(user, target);
      return true;
    } catch (error) {
      if (error.status === 403 || error.status === 404) return false;
      throw error;
    }
  };

  return { assertCanRead, assertCanWrite, canRead, checkFlag };
};

module.exports = { createDocumentAccess, READ_PERMISSION };
