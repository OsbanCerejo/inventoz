"use strict";

// The credit-limit preview (Part A of docs/purchasing/build/CREDIT-BUCKET-PLAN.md): for every vendor with a credit limit
// in force today, what the bucket rule would change if it were switched on (or, once on, what it would still change:
// normally nothing). Read only: nothing here writes. Shown to admins in Purchasing Settings.
//
// It reads what the rule itself reads (creditLimitData.js) and works it out with the same calculation
// (creditBucket.planVendor), so the preview shows exactly what switching on does.

const { select } = require("./core");
const { todayNY, isDate } = require("./dates");
const { httpError } = require("../shared/db");
const vendorTerms = require("./vendorTerms");
const { COUNT_FROM, previewVendor } = require("./creditBucket");
const { loadCreditLimitData } = require("./creditLimitData");

const createCreditBucketPreview = ({ sequelize, today = () => todayNY() }) => {
  const q = (sql, replacements = {}) => select(sequelize, sql, replacements);

  return async ({ asOf } = {}) => {
    if (asOf !== undefined && asOf !== null && asOf !== "" && !isDate(asOf)) throw httpError(400, "asOf must be a date like 2026-12-11.", "bad_date");
    const d = asOf || today();
    const facilities = await vendorTerms.getCreditFacilities(sequelize, d);
    const limited = [...facilities].filter(([, f]) => f.creditLimitCents !== null);
    const result = { asOf: d, countFrom: COUNT_FROM, vendors: [] };
    if (!limited.length) return result;
    const vendorIds = limited.map(([id]) => id);

    const vendors = await q("SELECT id, vendorCode, name FROM invoiceTrackerVendors WHERE id IN (:vendorIds)", { vendorIds });
    const data = await loadCreditLimitData(sequelize, null, vendorIds);
    const said = await vendorTerms.latestConfirmations(sequelize, vendorIds, d);

    const byVendor = new Map(vendors.map((v) => [v.id, v]));
    limited.forEach(([vendorId, facility]) => {
      const v = byVendor.get(vendorId);
      if (!v) return;
      const { counted, notCounted, free } = data.get(vendorId);
      const preview = previewVendor({
        limitCents: facility.creditLimitCents,
        asOf: d,
        invoices: counted,
        free,
        notCounted,
        vendorSaid: said.get(vendorId) || null,
      });
      const enteredBy = new Map(counted.map((i) => [i.invoiceId, i.enteredOn]));
      result.vendors.push({
        vendorId,
        vendorCode: v.vendorCode || `V${String(v.id).padStart(5, "0")}`,
        vendorName: v.name,
        agreementId: facility.agreementId,
        ...preview,
        invoices: preview.invoices.map((r) => ({ ...r, enteredOn: enteredBy.get(r.invoiceId) || null })),
      });
    });
    // Vendors whose money or dates would change first, then by name.
    result.vendors.sort((a, b) => Number(b.changedInvoices > 0 || b.moneyToApply.length > 0) - Number(a.changedInvoices > 0 || a.moneyToApply.length > 0) || a.vendorName.localeCompare(b.vendorName));
    return result;
  };
};

module.exports = { createCreditBucketPreview };
