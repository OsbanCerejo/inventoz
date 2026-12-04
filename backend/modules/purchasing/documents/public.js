"use strict";

// What other packages may use from the documents package (exported through modules/purchasing/index.js as
// `documents`). Any package stores and reads private documents through the DocumentService; the HTTP routes
// apply the access rules in documents/access.js.

const {
  createDocumentService,
  sensitivityForKind,
  resolveDocumentRoot,
  DOCUMENT_KINDS,
  ALLOWED_MIME_TYPES,
  MAX_BYTES,
} = require("./documentService");
const { createDocumentAccess } = require("./access");

let defaultService = null;
/** The DocumentService on the application's Sequelize (models/), created on first use. */
const documentService = () => {
  if (!defaultService) {
    // eslint-disable-next-line global-require
    defaultService = createDocumentService({ sequelize: require("../../../models").sequelize });
  }
  return defaultService;
};

module.exports = {
  createDocumentService,
  createDocumentAccess,
  documentService,
  sensitivityForKind,
  resolveDocumentRoot,
  DOCUMENT_KINDS,
  ALLOWED_MIME_TYPES,
  MAX_BYTES,
};
