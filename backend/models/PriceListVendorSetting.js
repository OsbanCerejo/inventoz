'use strict';
const { Model } = require('sequelize');

// One row per Price List vendor: the columns confirmed for its files and its link to the Purchasing vendor list.
// Created by migration 20261209_pricelist_010_vendor_settings_and_cart_checks.js.
module.exports = (sequelize, DataTypes) => {
  class PriceListVendorSetting extends Model {
    static associate() {}
  }

  PriceListVendorSetting.init(
    {
      vendorName: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      normalizedVendorName: {
        type: DataTypes.STRING,
        allowNull: false,
        unique: true,
      },
      vendorId: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      // { price, name, upc, qty, brand }: the column headings as the vendor's file spells them. Price is required.
      columnMapping: {
        type: DataTypes.JSON,
        allowNull: true,
      },
      columnsSavedAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      columnsSavedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
    },
    {
      sequelize,
      modelName: 'PriceListVendorSetting',
      tableName: 'priceListVendorSettings',
      timestamps: true,
    }
  );

  return PriceListVendorSetting;
};
