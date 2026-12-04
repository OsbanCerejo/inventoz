"use strict";

// Cost of goods (addendum §15). v0: acquisition cost recorded inside the receiving transaction.
module.exports = { ...require("./CostService"), ...require("./sqlTime") };
