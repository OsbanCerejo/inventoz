"use strict";

// Builds every vendor service on one Sequelize instance.

const { createVendorService } = require("./vendorService");
const { createContactService } = require("./contactService");
const { createAddressService } = require("./addressService");
const { createAgreementService } = require("./agreementService");
const { createTaxIdService } = require("./taxIdService");
const { createBankingService } = require("./bankingService");
const { createMergeService } = require("./mergeService");
const { createNotesService } = require("./notesService");

const createVendorServices = ({ sequelize, oldData = null }) => {
  const vendors = createVendorService({ sequelize, oldData });
  const banking = createBankingService({ sequelize });
  return {
    vendors,
    contacts: createContactService({ sequelize }),
    addresses: createAddressService({ sequelize }),
    agreements: createAgreementService({ sequelize }),
    taxIds: createTaxIdService({ sequelize }),
    banking,
    merge: createMergeService({ sequelize, vendorService: vendors, bankingAudit: banking.audit }),
    notes: createNotesService({ sequelize }),
  };
};

module.exports = { createVendorServices };
