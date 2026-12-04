"use strict";

// The receiving code exactly as it was before R1.2, kept only as a reference for the parity tests:
// - legacyInvoiceSubmit: routes/InvoiceTracker.js POST /:id/inbound-submit and its helpers
//   (ensureInboundEligibility, createInvoiceInboundRecord, recomputeInvoiceInboundStatus), minus the
//   response body (the review payload is built by the unchanged buildInboundReviewResponse);
// - legacyInboundPost: routes/Inbound.js POST /.
// The parity tests run one scenario through this reference and the same scenario through the new code on
// a freshly reset database, and require identical rows. Do not "fix" anything here.

const { Op } = require("sequelize");

module.exports = (db) => {
  const {
    InvoiceTrackerInvoice,
    InvoiceTrackerInvoiceItem,
    InvoiceTrackerInboundBatch,
    InvoiceTrackerInboundRow,
    Inbound,
    Logs,
    Products,
    sequelize,
  } = db;
  // eslint-disable-next-line global-require
  const PricingService = require("../../../../Services/PricingService");

  const recomputeInvoiceInboundStatus = async (invoiceId, transaction, actorUserId = null) => {
    const rows = await InvoiceTrackerInboundRow.findAll({
      where: { invoiceId },
      transaction,
    });

    let inboundStatus = "pending";
    let inboundCompletedAt = null;
    let inboundCompletedBy = null;

    if (rows.length > 0) {
      const inboundedCount = rows.filter((row) => row.resolutionStatus === "inbounded").length;
      if (inboundedCount === rows.length) {
        inboundStatus = "done";
        inboundCompletedAt = new Date();
        inboundCompletedBy = actorUserId || null;
      } else if (inboundedCount > 0) {
        inboundStatus = "partial";
      }
    }

    await InvoiceTrackerInvoice.update(
      {
        inboundStatus,
        inboundCompletedAt,
        inboundCompletedBy,
      },
      {
        where: { id: invoiceId },
        transaction,
      }
    );

    return inboundStatus;
  };

  const ensureInboundEligibility = async (invoice, transaction) => {
    if (!invoice || invoice.isArchived) {
      const error = new Error("Invoice not found");
      error.status = 404;
      throw error;
    }
    if (invoice.shipmentStatus !== "received" || !invoice.receivedDate) {
      const error = new Error("Invoice is not eligible for inbound until shipment is marked Received and Received Date is set");
      error.status = 400;
      throw error;
    }
    if (invoice.itemCheckStatus !== "verified") {
      const error = new Error("Invoice is not eligible for inbound until Items Check status is marked Verified");
      error.status = 400;
      throw error;
    }

    const itemCount = await InvoiceTrackerInvoiceItem.count({
      where: { invoiceId: invoice.id },
      transaction,
    });
    if (itemCount === 0) {
      const error = new Error("Invoice must have at least one valid item before starting inbound");
      error.status = 400;
      throw error;
    }
  };

  const createInvoiceInboundRecord = async ({ invoice, row, actor, transaction }) => {
    const actualQty = Number(row.actualQty || 0);
    const compositeSku = `INVTRACK-${invoice.id}-${row.id}`;

    if (actualQty <= 0) {
      return {
        compositeSku: null,
        created: false,
        inboundedQty: 0,
      };
    }

    const product = await Products.findOne({
      where: { sku: row.sku },
      transaction,
      lock: transaction.LOCK.UPDATE,
    });
    if (!product) {
      const error = new Error(`Product not found for SKU ${row.sku}`);
      error.status = 400;
      throw error;
    }

    const [foundInbound, created] = await Inbound.findOrCreate({
      where: { compositeSku },
      defaults: {
        sku: row.sku,
        quantity: String(actualQty),
        date: invoice.receivedDate,
        batch: null,
        vendorInvoiceNumber: invoice.invoiceNumber,
        vendorName: invoice.vendorName,
        compositeSku,
      },
      transaction,
    });

    if (!created) {
      const error = new Error(`This invoice row was already inbounded (${row.sku})`);
      error.status = 409;
      throw error;
    }

    if (!invoice.skipQuantityOnInbound) {
      const currentQuantity = Number(product.quantity || 0);
      await product.update({ quantity: currentQuantity + actualQty }, { transaction });
    }

    return {
      compositeSku,
      created: true,
      inboundRecord: foundInbound,
      inboundedQty: actualQty,
      pricingPayload: {
        sku: row.sku,
        vendorInvoiceNumber: invoice.invoiceNumber,
        vendorName: invoice.vendorName,
        price: row.unitPrice,
        quantity: actualQty,
        inboundCompositeSku: compositeSku,
        notes: `Created from Invoice Tracker invoice ${invoice.invoiceNumber}`,
      },
      logPayload: {
        timestamp: new Date(),
        type: "invoice_tracker_inbound",
        action: "create",
        entityType: "inbound",
        entityId: compositeSku,
        changes: null,
        previousState: null,
        newState: {
          sku: row.sku,
          quantity: actualQty,
          date: invoice.receivedDate,
          vendorName: invoice.vendorName,
          vendorInvoiceNumber: invoice.invoiceNumber,
        },
        userId: actor?.id ? String(actor.id) : null,
        metaData: {
          source: "invoice_tracker",
          invoiceId: invoice.id,
          invoiceInboundRowId: row.id,
        },
      },
    };
  };

  /** The old handler body. Returns { status, body } where body is { message } on success. */
  const legacyInvoiceSubmit = async ({ invoiceId, rowIds: rawRowIds, user }) => {
    const req = { params: { id: invoiceId }, body: { rowIds: rawRowIds }, user };
    const transaction = await sequelize.transaction();
    try {
      const id = Number(req.params.id);
      const rowIds = Array.isArray(req.body?.rowIds)
        ? req.body.rowIds.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0)
        : [];

      if (!Number.isInteger(id) || id <= 0) {
        await transaction.rollback();
        return { status: 400, body: { error: "Invalid invoice id" } };
      }
      if (!rowIds.length) {
        await transaction.rollback();
        return { status: 400, body: { error: "Select at least one resolved row to inbound" } };
      }

      const invoice = await InvoiceTrackerInvoice.findOne({
        where: { id, isArchived: false },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      if (!invoice) {
        await transaction.rollback();
        return { status: 404, body: { error: "Invoice not found" } };
      }

      await ensureInboundEligibility(invoice, transaction);

      const rows = await InvoiceTrackerInboundRow.findAll({
        where: {
          invoiceId: invoice.id,
          id: { [Op.in]: rowIds },
        },
        transaction,
        lock: transaction.LOCK.UPDATE,
      });

      if (rows.length !== rowIds.length) {
        await transaction.rollback();
        return { status: 404, body: { error: "One or more selected rows could not be found" } };
      }

      for (const row of rows) {
        if (row.resolutionStatus !== "resolved") {
          // eslint-disable-next-line no-await-in-loop
          await transaction.rollback();
          return { status: 400, body: { error: `Row ${row.sku} must be resolved before inbounding` } };
        }
      }

      const batch = await InvoiceTrackerInboundBatch.create(
        {
          invoiceId: invoice.id,
          rowCount: rows.length,
          submittedBy: req.user?.id || null,
          submittedAt: new Date(),
        },
        { transaction }
      );

      const postCommitPricingPayloads = [];
      const postCommitLogPayloads = [];

      for (const row of rows) {
        // eslint-disable-next-line no-await-in-loop
        const result = await createInvoiceInboundRecord({
          invoice,
          row,
          actor: req.user,
          transaction,
        });

        // eslint-disable-next-line no-await-in-loop
        await row.update(
          {
            batchId: batch.id,
            resolutionStatus: "inbounded",
            inboundedQty: Number(row.actualQty || 0),
            inboundCompositeSku: result.compositeSku,
            inboundedBy: req.user?.id || null,
            inboundedAt: new Date(),
          },
          { transaction }
        );

        if (result.pricingPayload) {
          postCommitPricingPayloads.push(result.pricingPayload);
        }
        if (result.logPayload) {
          postCommitLogPayloads.push(result.logPayload);
        }
      }

      await recomputeInvoiceInboundStatus(invoice.id, transaction, req.user?.id || null);
      await transaction.commit();

      for (const pricingPayload of postCommitPricingPayloads) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await PricingService.createPriceFromInbound(pricingPayload, req.user);
        } catch (pricingError) {
          console.error("Invoice inbound pricing creation failed:", pricingError);
        }
      }

      for (const logPayload of postCommitLogPayloads) {
        try {
          // eslint-disable-next-line no-await-in-loop
          await Logs.create(logPayload);
        } catch (logError) {
          console.error("Invoice inbound log creation failed:", logError);
        }
      }

      return {
        status: 200,
        body: { message: rows.length === 1 ? "Row inbounded successfully" : "Selected rows inbounded successfully" },
      };
    } catch (error) {
      await transaction.rollback();
      return { status: error.status || 500, body: { error: error.message || "Failed to inbound selected rows" } };
    }
  };

  /** routes/Inbound.js POST / as it was. Returns { status, body }. */
  const legacyInboundPost = async ({ body, user }) => {
    const req = { body, user };
    try {
      const inboundItem = req.body;
      const sku = inboundItem?.sku;
      const compositeSku = inboundItem?.compositeSku;
      const parsedQuantity = Number.parseInt(inboundItem?.quantity, 10);
      const parsedDate = new Date(inboundItem?.date);

      if (!sku || !compositeSku) {
        return { status: 400, body: { error: "sku and compositeSku are required" } };
      }
      if (!Number.isInteger(parsedQuantity) || parsedQuantity <= 0) {
        return { status: 400, body: { error: "quantity must be a positive integer" } };
      }
      if (Number.isNaN(parsedDate.getTime())) {
        return { status: 400, body: { error: "date must be a valid date" } };
      }

      const isAdmin = req.user?.role === "admin";
      const vendorInvoiceNumber = isAdmin ? inboundItem.vendorInvoiceNumber || inboundItem.vendor || null : null;
      const vendorName = isAdmin ? inboundItem.vendorName || inboundItem.vendor || null : null;

      const createResult = await sequelize.transaction(async (transaction) => {
        const product = await Products.findOne({
          where: { sku },
          transaction,
          lock: transaction.LOCK.UPDATE,
        });

        if (!product) {
          const error = new Error("Product not found");
          error.statusCode = 404;
          throw error;
        }

        const inboundDefaults = {
          sku,
          quantity: String(parsedQuantity),
          date: parsedDate,
          batch: inboundItem.batch,
          compositeSku,
          vendorInvoiceNumber,
          vendorName,
        };

        const [found, created] = await Inbound.findOrCreate({
          where: { compositeSku },
          defaults: inboundDefaults,
          transaction,
        });

        if (!created) {
          return { created: false, found };
        }

        const currentProductQuantity = Number.parseInt(product.quantity, 10) || 0;
        const newQuantity = currentProductQuantity + parsedQuantity;
        await product.update({ quantity: newQuantity }, { transaction });

        return { created: true, found, newQuantity };
      });

      if (createResult.created) {
        try {
          await PricingService.createPriceFromInbound(
            {
              sku,
              vendorInvoiceNumber,
              vendorName,
              price: isAdmin ? inboundItem.price : null,
              quantity: parsedQuantity,
              inboundCompositeSku: compositeSku,
              notes: inboundItem.priceNotes,
            },
            req.user
          );
        } catch (pricingError) {
          console.error("Error creating vendor price from inbound:", pricingError.message);
        }

        try {
          await Logs.create({
            type: "inbound",
            action: "create",
            entityType: "inbound",
            entityId: compositeSku,
            changes: null,
            previousState: null,
            newState: {
              ...inboundItem,
              quantity: parsedQuantity,
              vendorInvoiceNumber,
              vendorName,
            },
            userId: req.user ? String(req.user.id) : null,
            metaData: {
              source: "inbound_post",
              createdWithPricing: true,
              stockUpdated: true,
            },
          });
        } catch (logError) {
          console.error("Failed to create inbound log:", logError);
        }
      } else {
        try {
          await Logs.create({
            type: "inbound",
            action: "create",
            entityType: "inbound",
            entityId: compositeSku,
            changes: null,
            previousState: createResult.found,
            newState: inboundItem,
            userId: req.user ? String(req.user.id) : null,
            metaData: {
              source: "inbound_post",
              note: "Duplicate compositeSku, inbound record already existed",
            },
          });
        } catch (logError) {
          console.error("Failed to create inbound duplicate log:", logError);
        }
      }

      return { status: 200, body: createResult.created ? "Created New" : "Already Exists" };
    } catch (error) {
      if (error.statusCode === 404) {
        return { status: 404, body: { error: error.message } };
      }
      return { status: 500, body: { error: "Internal server error" } };
    }
  };

  return { legacyInvoiceSubmit, legacyInboundPost };
};
