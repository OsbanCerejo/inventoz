"use strict";

// Change a SKU everywhere (docs/sku-change/SKU-CHANGE-PLAN.md). The routes are in routes/SkuChange.js, mounted at
// /sku-changes, for the owner only.

const summaryRuns = require("../../core/summaryRuns");
const { createLinkedProducts } = require("./linked");
const { createSkuChangeService } = require("./SkuChangeService");
const { createFollowUp } = require("./followUp");

const SOON_MS = [60 * 1000, 15 * 60 * 1000];

/**
 * The service and its follow-up for one database. `jobs`: false on a copy that must not do anything by itself.
 * `onChanged` hears of every change made (the TikTok analytics pages keep their answers for three minutes).
 */
const createSkuChange = ({ sequelize, searchDb, jobs = true, onChanged = () => {}, linked = createLinkedProducts({ sequelize }), summaries = summaryRuns, log = console }) => {
  let followUp = null;
  const service = createSkuChangeService({
    sequelize,
    searchDb,
    linked,
    summaries,
    log,
    onChanged: (changes) => {
      if (jobs) for (const ms of SOON_MS) setTimeout(() => followUp.run({ ids: changes.map((c) => c.id) }), ms).unref();
      onChanged(changes);
    },
  });
  followUp = createFollowUp({ service, sequelize, log });
  return { service, followUp };
};

module.exports = { createSkuChange, createSkuChangeService, createFollowUp, createLinkedProducts };
