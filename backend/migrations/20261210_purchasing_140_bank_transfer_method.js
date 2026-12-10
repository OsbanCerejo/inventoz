"use strict";

// Dec 10 (owner request): "Bank transfer" as a payment method in Purchasing, next to ACH, Wire, Check and the others.
// Payments keep their method in vendorTransactions.method, which a CHECK constraint (vt_method, migration 020) limits
// to the known methods; this widens that list by one. No row changes. Deploy the backend with it: the new code
// accepts the method, the database must too.

const OLD = ["ach", "wire", "check", "card", "zelle", "cash", "other"];
const NEW = [...OLD, "bank_transfer"];

const checkOf = (methods) => `CHECK (method IS NULL OR method IN (${methods.map((m) => `'${m}'`).join(",")}))`;

module.exports = {
  NEW,

  async up(queryInterface) {
    await queryInterface.sequelize.query(`ALTER TABLE vendorTransactions DROP CHECK vt_method, ADD CONSTRAINT vt_method ${checkOf(NEW)}`);
  },

  async down(queryInterface) {
    const [[row]] = await queryInterface.sequelize.query("SELECT COUNT(*) AS n FROM vendorTransactions WHERE method = 'bank_transfer'");
    if (Number(row.n) > 0) {
      throw new Error(`${row.n} payment(s) were recorded as Bank transfer. Change their method before undoing this step.`);
    }
    await queryInterface.sequelize.query(`ALTER TABLE vendorTransactions DROP CHECK vt_method, ADD CONSTRAINT vt_method ${checkOf(OLD)}`);
  },
};
