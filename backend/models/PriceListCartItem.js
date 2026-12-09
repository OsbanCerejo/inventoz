'use strict';
const { Model } = require('sequelize');

module.exports = (sequelize, DataTypes) => {
  class PriceListCartItem extends Model {
    static associate(models) {
      PriceListCartItem.belongsTo(models.PriceListUpload, {
        foreignKey: 'sourceUploadId',
        as: 'sourceUpload',
      });
    }
  }

  PriceListCartItem.init(
    {
      vendorName: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      identityKey: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      upc: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      brand: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      productName: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      price: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
      },
      // Set when a newer list from the same vendor changed this line's price: the price before that change.
      previousPrice: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: true,
      },
      priceChangedAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      // Set when the vendor's latest list no longer has this item; cleared if a later list has it again.
      missingFromListAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      availableQty: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      quantity: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 1,
      },
      sourceUploadId: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      createdBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      lastUpdatedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
    },
    {
      sequelize,
      modelName: 'PriceListCartItem',
      tableName: 'priceListCartItems',
      timestamps: true,
    }
  );

  return PriceListCartItem;
};
