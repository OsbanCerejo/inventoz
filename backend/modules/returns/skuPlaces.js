"use strict";

// Where Returns stores a SKU, for "Change a SKU everywhere" (the fields are explained in modules/skuChange/places.js).

module.exports = [
  { table: "returnItems", key: ["id"], label: "Returns", recent: "createdAt", fields: { sku: { kind: "sku", own: true }, stockSku: { kind: "sku", own: true }, productName: "typed", description: "typed", decisionNote: "typed" } },
  { table: "returnPackages", key: ["id"], label: "Returns", fields: { customerReason: "typed", notes: "typed" } },
  { table: "returnEvents", key: ["id"], label: "Returns", recent: "createdAt", fields: { details: "json" } },
];
