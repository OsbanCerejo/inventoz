'use strict';
const { Model } = require('sequelize');

// A vendor's price-list item linked by hand to one of our products. Keyed by the offer's identityKey, so the link
// outlives the vendor's next list. Created by migration 20261209_pricelist_020_product_links.js.
module.exports = (sequelize, DataTypes) => {
  class PriceListProductLink extends Model {
    static associate() {}
  }

  PriceListProductLink.init(
    {
      identityKey: {
        type: DataTypes.STRING,
        allowNull: false,
        unique: true,
      },
      normalizedVendorName: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      vendorName: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      productName: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      upc: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      sku: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      linkedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
    },
    {
      sequelize,
      modelName: 'PriceListProductLink',
      tableName: 'priceListProductLinks',
      timestamps: true,
    }
  );

  return PriceListProductLink;
};
