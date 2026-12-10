"use strict";

// Price List speed (Dec 10, 2026): an index on skuSalesSummary by month.
// The Reorder list (and its count on the tab) sums the last 3 full months of sales for every SKU. Without an index
// starting with the month, MySQL read every row of skuSalesSummary (every SKU, every month ever summed), so the list
// got slower each month. With (year, month, sku, qty) it reads only those 3 months, from the index alone.
// Adding the index changes no data. Safe to run again: it is added only when missing.

const TABLE = "skuSalesSummary";
const INDEX = "idx_sku_sales_summary_month";

const hasIndex = async (queryInterface) => {
  const [rows] = await queryInterface.sequelize.query(`SHOW INDEX FROM \`${TABLE}\` WHERE Key_name = '${INDEX}'`);
  return rows.length > 0;
};

module.exports = {
  async up(queryInterface) {
    if (!(await hasIndex(queryInterface))) {
      await queryInterface.sequelize.query(`ALTER TABLE \`${TABLE}\` ADD INDEX ${INDEX} (year, month, sku, qty)`);
    }
  },

  async down(queryInterface) {
    if (await hasIndex(queryInterface)) {
      await queryInterface.sequelize.query(`ALTER TABLE \`${TABLE}\` DROP INDEX ${INDEX}`);
    }
  },
};
