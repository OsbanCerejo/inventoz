"use strict";

// What scripts and tests use from the invoices package (exported through modules/purchasing/index.js on `invoices`).
// - createInvoiceEntryOpening({ sequelize }): the opening step (plan, apply, verify), scripts/purchasing/open-invoice-entry.js.
// - legacyFiles: the Invoice Tracker's old files and their copies in private storage (R4-5).

const { createAuthorityRegistry } = require("../flags/authorityRegistry");
const { createLedgerQueries } = require("../ledger/queries");
const { todayNY } = require("../ledger/dates");
const { createDocumentService } = require("../documents/documentService");
const entryOpening = require("./entryOpening");
const legacyFiles = require("./legacyFiles");
const { createFileCopy } = require("./fileCopy");

/** Opening invoice entry in Purchasing (Release 4) on the given database. */
const createInvoiceEntryOpening = ({ sequelize, today = () => todayNY() } = {}) => {
  const authority = createAuthorityRegistry({ sequelize });
  const query = createLedgerQueries({ sequelize, today });
  return {
    plan: () => entryOpening.plan(sequelize, { query, today: today() }),
    apply: ({ approvalRef, reason, actor }) =>
      entryOpening.apply(sequelize, { authority, query, approvalRef, reason, today: today(), ...(actor ? { actor } : {}) }),
    verify: () => entryOpening.verify(sequelize, { query, today: today() }),
  };
};

/**
 * Copying the Invoice Tracker's old files into private storage (R4-5): plan, apply, verify. `uploadsDir` is where to
 * look for an original whose stored path doesn't exist on this server (default: none, only the stored path).
 */
const createInvoiceFileCopy = ({ sequelize, uploadsDir = null, root = null } = {}) =>
  createFileCopy({ sequelize, documents: createDocumentService({ sequelize, root }), uploadsDir });

module.exports = {
  createInvoiceEntryOpening,
  createInvoiceFileCopy,
  INVOICE_ENTRY_WRITE_TYPES: entryOpening.WRITE_TYPES,
  legacyFiles: {
    list: (sequelize, options) => legacyFiles.listLegacyFiles(sequelize, options),
    pending: (sequelize, options) => legacyFiles.pendingCopies(sequelize, options),
    stale: (sequelize, options) => legacyFiles.staleCopies(sequelize, options),
  },
};
