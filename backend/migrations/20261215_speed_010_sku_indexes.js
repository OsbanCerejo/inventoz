"use strict";

// Speed fixes, group 1 (Dec 15, 2026): three lookups by SKU that read the whole table every time.
//   StockUpdateHistories (sku, status)  every stock change of a verified product looks for its waiting row
//   Inbounds (sku)                      the product page's inbound history
//   whatnotShipmentScans (productSku)   the product page's average Whatnot price
// Adding an index changes no data, and the tables can be read and written while it is added. Safe to run again: each
// one is added only when the table has no index that starts with the same columns.

const INDEXES = [
  { table: "StockUpdateHistories", name: "idx_stock_update_histories_sku_status", columns: ["sku", "status"] },
  { table: "Inbounds", name: "idx_inbounds_sku", columns: ["sku"] },
  { table: "whatnotShipmentScans", name: "idx_whatnot_scans_product_sku", columns: ["productSku"] },
];

/** The table's indexes: name → its columns in order. A column kept only in part (a prefix index) ends the list. */
const indexesOf = async (queryInterface, table) => {
  const [rows] = await queryInterface.sequelize.query(`SHOW INDEX FROM \`${table}\``);
  const out = new Map();
  rows
    .slice()
    .sort((a, b) => Number(a.Seq_in_index) - Number(b.Seq_in_index))
    .forEach((r) => {
      const columns = out.get(r.Key_name) || [];
      if (columns.length === Number(r.Seq_in_index) - 1 && r.Sub_part === null) columns.push(r.Column_name);
      out.set(r.Key_name, columns);
    });
  return out;
};

module.exports = {
  INDEXES,

  async up(queryInterface) {
    for (const { table, name, columns } of INDEXES) {
      const existing = await indexesOf(queryInterface, table); // eslint-disable-line no-await-in-loop
      const covered = [...existing.values()].some((has) => columns.every((c, i) => has[i] === c));
      if (!covered) {
        const list = columns.map((c) => `\`${c}\``).join(", ");
        await queryInterface.sequelize.query(`ALTER TABLE \`${table}\` ADD INDEX \`${name}\` (${list})`); // eslint-disable-line no-await-in-loop
      }
    }
  },

  async down(queryInterface) {
    for (const { table, name } of INDEXES) {
      const existing = await indexesOf(queryInterface, table); // eslint-disable-line no-await-in-loop
      if (existing.has(name)) {
        await queryInterface.sequelize.query(`ALTER TABLE \`${table}\` DROP INDEX \`${name}\``); // eslint-disable-line no-await-in-loop
      }
    }
  },
};
