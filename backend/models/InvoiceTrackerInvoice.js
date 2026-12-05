module.exports = (sequelize, DataTypes) => {
  const InvoiceTrackerInvoice = sequelize.define(
    "InvoiceTrackerInvoice",
    {
      id: {
        type: DataTypes.INTEGER,
        primaryKey: true,
        autoIncrement: true,
      },
      vendorName: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      vendorId: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      invoiceNumber: {
        type: DataTypes.STRING,
        allowNull: false,
      },
      orderDate: {
        type: DataTypes.DATEONLY,
        allowNull: false,
      },
      shipmentStatus: {
        type: DataTypes.ENUM("order_placed", "shipped", "received"),
        allowNull: false,
        defaultValue: "order_placed",
      },
      itemCheckStatus: {
        type: DataTypes.ENUM("not_checked", "working_on_it", "verified", "missing_items"),
        allowNull: false,
        defaultValue: "not_checked",
      },
      inboundStatus: {
        type: DataTypes.ENUM("pending", "partial", "done"),
        allowNull: false,
        defaultValue: "pending",
      },
      skipQuantityOnInbound: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      paymentStatus: {
        type: DataTypes.ENUM("paid", "unpaid", "credit", "partial"),
        allowNull: false,
        defaultValue: "unpaid",
      },
      paymentDueBy: {
        type: DataTypes.DATEONLY,
        allowNull: true,
      },
      partialPaymentAmount: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: true,
      },
      miscellaneousAmount: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0,
      },
      shippingAmount: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0,
      },
      receivedDate: {
        type: DataTypes.DATEONLY,
        allowNull: true,
      },
      trackingInfo: {
        type: DataTypes.TEXT,
        allowNull: true,
      },
      paymentDate: {
        type: DataTypes.DATEONLY,
        allowNull: true,
      },
      paymentProofImagePath: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      paymentProofOriginalName: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      paymentProofUploadedAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      paymentProofUploadedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      invoiceAttachmentPath: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      invoiceAttachmentOriginalName: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      invoiceAttachmentMimeType: {
        type: DataTypes.STRING,
        allowNull: true,
      },
      invoiceAttachmentUploadedAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      invoiceAttachmentUploadedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      isArchived: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
      },
      archivedAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      archivedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      reopenedAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      reopenedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      inboundCompletedAt: {
        type: DataTypes.DATE,
        allowNull: true,
      },
      inboundCompletedBy: {
        type: DataTypes.INTEGER,
        allowNull: true,
      },
      notes: {
        type: DataTypes.TEXT,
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
      // Milliseconds (Release 2, migration 060): the edit dialog's stale-save check compares updatedAt
      // exactly. Without the (3), Sequelize writes whole seconds and two saves in one second look identical.
      updatedAt: {
        type: DataTypes.DATE(3),
        allowNull: false,
      },
    },
    {
      tableName: "invoiceTrackerInvoices",
      timestamps: true,
    }
  );

  InvoiceTrackerInvoice.associate = (models) => {
    InvoiceTrackerInvoice.belongsTo(models.InvoiceTrackerVendor, {
      foreignKey: "vendorId",
      as: "vendor",
    });
    InvoiceTrackerInvoice.hasMany(models.InvoiceTrackerInvoiceItem, {
      foreignKey: "invoiceId",
      as: "items",
      onDelete: "CASCADE",
    });
    InvoiceTrackerInvoice.hasMany(models.InvoiceTrackerInboundRow, {
      foreignKey: "invoiceId",
      as: "inboundRows",
      onDelete: "CASCADE",
    });
    InvoiceTrackerInvoice.hasMany(models.InvoiceTrackerInboundBatch, {
      foreignKey: "invoiceId",
      as: "inboundBatches",
      onDelete: "CASCADE",
    });
    InvoiceTrackerInvoice.hasMany(models.InvoiceTrackerPaymentReminderLog, {
      foreignKey: "invoiceId",
      as: "paymentReminderLogs",
      onDelete: "CASCADE",
    });
    InvoiceTrackerInvoice.hasMany(models.InvoiceTrackerPaymentProof, {
      foreignKey: "invoiceId",
      as: "paymentProofs",
      onDelete: "CASCADE",
    });
    InvoiceTrackerInvoice.hasMany(models.InvoiceTrackerPartialPayment, {
      foreignKey: "invoiceId",
      as: "partialPayments",
      onDelete: "CASCADE",
    });
    InvoiceTrackerInvoice.belongsTo(models.User, {
      foreignKey: "createdBy",
      as: "creator",
    });
    InvoiceTrackerInvoice.belongsTo(models.User, {
      foreignKey: "lastUpdatedBy",
      as: "updater",
    });
    InvoiceTrackerInvoice.belongsTo(models.User, {
      foreignKey: "archivedBy",
      as: "archiver",
    });
    InvoiceTrackerInvoice.belongsTo(models.User, {
      foreignKey: "inboundCompletedBy",
      as: "inboundCompleter",
    });
    InvoiceTrackerInvoice.belongsTo(models.User, {
      foreignKey: "paymentProofUploadedBy",
      as: "paymentProofUploader",
    });
    InvoiceTrackerInvoice.belongsTo(models.User, {
      foreignKey: "invoiceAttachmentUploadedBy",
      as: "invoiceAttachmentUploader",
    });
  };

  return InvoiceTrackerInvoice;
};
