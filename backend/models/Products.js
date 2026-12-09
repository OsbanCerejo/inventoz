module.exports = (sequelize, DataTypes) => {
  const Products = sequelize.define(
    "Products",
    {
      sku: {
        type: DataTypes.STRING,
        allowNull: false,
        primaryKey: true,
      },
      alternativeSku: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      brand: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      itemName: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      quantity: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      location: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      sizeOz: {
        type: DataTypes.INTEGER,
        allowNull: false,
      },
      sizeMl: {
        type: DataTypes.INTEGER,
        allowNull: false,
      },
      strength: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      shade: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      formulation: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      category: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      type: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      // The column is varchar(255): a UPC is text (leading zeros kept), not a number.
      upc: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      warehouseLocations: {
        type: DataTypes.STRING,
        allowNull: true
      },
      batch: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      condition: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      verified: {
        type: DataTypes.BOOLEAN,
        allowNull: true,
      },
      listed: {
        type: DataTypes.BOOLEAN,
        allowNull: true,
      },
      final: {
        type: DataTypes.BOOLEAN,
        allowNull: true,
      },
      image: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      trackQuantity: {
        type: DataTypes.BOOLEAN,
        allowNull: true,
        defaultValue: false,
      },
      refillChecklist: {
        type: DataTypes.BOOLEAN,
        allowNull: true,
        defaultValue: false,
      },
      minimumQuantity: {
        type: DataTypes.INTEGER,
        allowNull: true,
        defaultValue: null,
      },
      lowStockAlertSent: {
        type: DataTypes.BOOLEAN,
        allowNull: true,
        defaultValue: false,
      },
      averagePrice: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: true,
        defaultValue: null,
      },
      hbaEnabled: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      hbaQuantity: {
        type: DataTypes.INTEGER,
        allowNull: true,
        defaultValue: null,
      },
      hbaPrice: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: true,
        defaultValue: null,
      },
      hbaMoq: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 1,
      },
      hbaStepCount: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 1,
      },
      hbaCondition: {
        type: DataTypes.STRING,
        allowNull: true,
        defaultValue: null,
      },
      hbaNewArrival: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      retailPrice: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: true,
        defaultValue: null,
      },
      lastPriceUpdate: {
        type: DataTypes.DATE,
        allowNull: true,
        defaultValue: null,
      },
      isActive: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: true,
      },
    },
    {
      timestamps: false,
      defaultScope: {
        where: { isActive: true },
      },
      scopes: {
        all: {},
        inactive: { where: { isActive: false } },
      },
    }
  );

  Products.associate = (models) => {
    Products.hasMany(models.Inbound, { foreignKey: "sku" });
    Products.hasOne(models.ProductDetails, { foreignKey: "sku" });
    Products.hasOne(models.Listings, {foreignKey: "sku"});
  };

  return Products;
};
