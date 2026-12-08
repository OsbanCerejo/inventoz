"use strict";

// Opening receiving in Purchasing (Release 5, stage S5). One step moves two write types from the Invoice Tracker's
// routes (`legacy_route`) to ReceivingService:
//   receiving.stock_inbound   stock, Inbound records, batches, the receiving lines and their counts
//   cost.acquisition          the vendor price rows and the average cost written by a receipt
// The Invoice Tracker's receipt has called ReceivingService since Release 1 (R1.2), and since Release 5 its other
// receiving steps do too, so both screens keep working (decision R5-1 A). From the opening on the service applies
// Release 5's rules: R5-4 ("Verify all" keeps counted lines), R5-5 (only items added later are received without stock),
// the audit trail, and Purchasing's receiving page may write.
//
// - plan() only reads; it is the dry-run report. Blockers: invoice entry isn't open in Purchasing yet (Release 4: items
//   added later are invoice lines); migration 100 isn't applied; a write type is missing, owned by something other than
//   the Invoice Tracker, or only one of the two moved; a control check fails. It also lists what is being received now
//   and the invoices where R5-5's old rule may have kept an invoice's own lines out of stock (for the owner to check;
//   fixing them is a separate repair).
// - apply() needs the owner's approval reference and a reason, refuses while there are blockers, and moves the two in
//   one transaction with audit rows and an event. Forward only: there is no command to close it again. Running it again
//   after it succeeded changes nothing.
// - verify() only reads: the two are owned by the service, the control checks pass.
//
// Who may receive in Purchasing is separate: the permission receiving.receive is granted to nobody, and admins pass
// every permission check (decision R5-2 A).

const { httpError, recordEvent } = require("../shared/db");

const WRITE_TYPES = Object.freeze(["receiving.stock_inbound", "cost.acquisition"]);
const ENTRY_TYPES = ["invoice.header_lines", "invoice.shipment_tracking"];
const STAGE = "S5";
const OPEN_ACTOR = Object.freeze({ id: null, role: "admin", name: "receiving opening" });
const EXAMPLES = 10;

const select = async (sequelize, sql, replacements, transaction) => (await sequelize.query(sql, { replacements, transaction }))[0];

/** Whether migration 100 is applied: the receiving permission and the stockOnReceipt column exist. */
const migrationApplied = async (sequelize, transaction) => {
  const [column] = await select(
    sequelize,
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) = 'invoicetrackerinboundrows' AND COLUMN_NAME = 'stockOnReceipt'`,
    {},
    transaction
  );
  const [permission] = await select(sequelize, "SELECT COUNT(*) AS n FROM Permissions WHERE `key` = 'receiving.receive'", {}, transaction);
  return Number(column.n) === 1 && Number(permission.n) === 1;
};

/** What is being received right now (not archived): for the report only. */
const inProgress = async (sequelize, transaction) => {
  const [row] = await select(
    sequelize,
    `SELECT
        SUM(i.inboundStatus = 'partial') AS partlyReceived,
        SUM(i.inboundStatus = 'pending' AND EXISTS (
              SELECT 1 FROM invoiceTrackerInboundRows r WHERE r.invoiceId = i.id AND r.resolutionStatus = 'resolved')) AS countedNotReceived,
        SUM(i.inboundStatus <> 'done' AND i.skipQuantityOnInbound = 1) AS recordOnlyOpen,
        (SELECT COUNT(*) FROM invoiceTrackerInboundRows r JOIN invoiceTrackerInvoices j ON j.id = r.invoiceId
          WHERE j.isArchived = 0 AND r.resolutionStatus = 'resolved' AND r.resolutionType = 'mismatch') AS countedWithDifference
       FROM invoiceTrackerInvoices i WHERE i.isArchived = 0`,
    {},
    transaction
  );
  return {
    partlyReceived: Number(row.partlyReceived || 0),
    countedNotReceived: Number(row.countedNotReceived || 0),
    recordOnlyOpen: Number(row.recordOnlyOpen || 0),
    countedWithDifference: Number(row.countedWithDifference || 0),
  };
};

/**
 * Invoices where the old rule (before R5-5) may have kept the invoice's own lines out of stock: record-only now, with
 * items added later, and own lines received since the first item was added, or still waiting. Whether the invoice was
 * record-only from the start can't be told from the data, so these are for the owner to check, not to change here.
 */
const r55Candidates = async (sequelize, transaction) => {
  const rows = await select(
    sequelize,
    `SELECT i.id, i.vendorName, i.invoiceNumber, i.inboundStatus,
            SUM(r.addedRetroactively = 0 AND r.resolutionStatus <> 'inbounded') AS ownWaiting,
            SUM(r.addedRetroactively = 0 AND r.resolutionStatus = 'inbounded' AND r.inboundedAt >= f.firstLater) AS ownReceivedSince,
            SUM(r.addedRetroactively = 0 AND r.resolutionStatus = 'inbounded' AND r.inboundedAt < f.firstLater) AS ownReceivedBefore
       FROM invoiceTrackerInvoices i
       JOIN (SELECT invoiceId, MIN(createdAt) AS firstLater FROM invoiceTrackerInboundRows WHERE addedRetroactively = 1 GROUP BY invoiceId) f
         ON f.invoiceId = i.id
       JOIN invoiceTrackerInboundRows r ON r.invoiceId = i.id
      WHERE i.isArchived = 0 AND i.skipQuantityOnInbound = 1
      GROUP BY i.id, i.vendorName, i.invoiceNumber, i.inboundStatus
     HAVING ownWaiting > 0 OR ownReceivedSince > 0
      ORDER BY i.id`,
    {},
    transaction
  );
  return rows.map((r) => ({
    invoiceId: r.id,
    vendorName: r.vendorName,
    invoiceNumber: r.invoiceNumber,
    inboundStatus: r.inboundStatus,
    ownWaiting: Number(r.ownWaiting || 0),
    ownReceivedSince: Number(r.ownReceivedSince || 0),
    ownReceivedBefore: Number(r.ownReceivedBefore || 0),
  }));
};

const plan = async (sequelize, { transaction = null, query = null, today = null } = {}) => {
  const rows = await select(
    sequelize,
    "SELECT writeType, owner, stage, approvalRef FROM purchasingAuthority WHERE writeType IN (:types) ORDER BY writeType",
    { types: [...WRITE_TYPES, ...ENTRY_TYPES] },
    transaction
  );
  const byType = new Map(rows.map((r) => [r.writeType, r]));
  const authority = WRITE_TYPES.map((t) => {
    const r = byType.get(t);
    return { writeType: t, owner: r ? r.owner : null, stage: r ? r.stage : null, approvalRef: r ? r.approvalRef || null : null };
  });
  const opened = authority.every((a) => a.owner === "service");
  const entryOpen = ENTRY_TYPES.every((t) => byType.get(t) && byType.get(t).owner === "service");
  const migrated = await migrationApplied(sequelize, transaction);
  const candidates = await r55Candidates(sequelize, transaction);
  const receiving = await inProgress(sequelize, transaction);

  const blockers = [];
  if (!opened) {
    authority.forEach((a) => {
      if (!a.owner) blockers.push(`No write-authority row for ${a.writeType}. Run the migrations.`);
      else if (a.owner === "service") blockers.push(`${a.writeType} already moved to Purchasing on its own. Find out who changed it before opening.`);
      else if (a.owner !== "legacy_route") blockers.push(`${a.writeType} is owned by "${a.owner}", not the Invoice Tracker. Find out who changed it before opening.`);
    });
    if (!entryOpen) blockers.push("Invoice entry isn't open in Purchasing yet (Release 4). Open it first: items added later are invoice lines.");
    if (!migrated) blockers.push("Migration 20261208_purchasing_100_receiving isn't applied. Run the migrations first.");
  }
  let controls = null;
  if (query) {
    const c = await query.controls({ ...(today ? { today } : {}), transaction });
    controls = { ok: c.ok, failed: c.checks.filter((x) => !x.ok).map((x) => ({ key: x.key, name: x.name, detail: x.detail })), count: c.checks.length };
    if (!opened) controls.failed.forEach((x) => blockers.push(`control ${x.key} failed: ${x.name} (${x.detail})`));
  }
  return {
    writeTypes: WRITE_TYPES,
    stage: STAGE,
    opened,
    authority,
    entryOpen,
    migrated,
    receiving,
    r55: { count: candidates.length, examples: candidates.slice(0, EXAMPLES), all: candidates },
    controls,
    blockers,
  };
};

/** After opening (or any time later), read-only: a list of problems, empty when all is well. */
const verify = async (sequelize, { transaction = null, query = null, today = null } = {}) => {
  const problems = [];
  const rows = await select(sequelize, "SELECT writeType, owner FROM purchasingAuthority WHERE writeType IN (:types)", { types: WRITE_TYPES }, transaction);
  const byType = new Map(rows.map((r) => [r.writeType, r.owner]));
  WRITE_TYPES.forEach((t) => {
    if (byType.get(t) !== "service") problems.push(`${t} is not owned by Purchasing`);
  });
  if (!(await migrationApplied(sequelize, transaction))) problems.push("migration 20261208_purchasing_100_receiving is not applied");
  if (query) {
    const c = await query.controls({ ...(today ? { today } : {}), transaction });
    c.checks.filter((x) => !x.ok).forEach((x) => problems.push(`control ${x.key} failed: ${x.name} (${x.detail})`));
  }
  return problems;
};

/**
 * Opens receiving. `authority` is the write-authority registry; `query` the ledger reads (control checks).
 * Refuses without an approval reference and a reason, and while the plan has blockers.
 */
const apply = async (sequelize, { authority, query = null, approvalRef, reason, actor = OPEN_ACTOR, today = null }) => {
  const ref = String(approvalRef || "").trim();
  if (!ref) throw httpError(400, "Opening receiving needs the owner's approval reference.", "approval_required");
  const why = String(reason || "").trim();
  if (why.length < 5) throw httpError(400, "Opening receiving needs a reason of at least 5 characters.", "reason_required");

  const first = await plan(sequelize, { today });
  if (first.opened) return { applied: false, alreadyOpen: true, problems: await verify(sequelize, { query, today }) };

  return sequelize.transaction(async (transaction) => {
    // The authority rows are the lock: a second run waits here and then finds them open.
    await select(sequelize, "SELECT writeType FROM purchasingAuthority WHERE writeType IN (:types) ORDER BY writeType FOR UPDATE", { types: WRITE_TYPES }, transaction);
    const p = await plan(sequelize, { transaction, query, today });
    if (p.opened) throw httpError(409, "Receiving was opened while this was starting. Nothing was changed.", "already_open");
    if (p.blockers.length) {
      throw httpError(409, `${p.blockers.length} problem(s) must be fixed before opening. Nothing was changed.`, "opening_blocked", p.blockers);
    }
    for (const writeType of WRITE_TYPES) {
      // eslint-disable-next-line no-await-in-loop
      await authority.transfer(writeType, { to: "service", stage: STAGE, approvalRef: ref, reason: why, transaction }, actor);
    }
    const problems = await verify(sequelize, { transaction, query, today });
    if (problems.length) {
      throw httpError(409, `The opening didn't check out (${problems.length} problem(s)). Nothing was changed.`, "opening_verification_failed", problems);
    }
    await recordEvent(sequelize, transaction, {
      userId: actor.id,
      action: "receiving.opened",
      entityType: "authority",
      entityId: "receiving",
      before: Object.fromEntries(p.authority.map((a) => [a.writeType, { owner: a.owner, stage: a.stage }])),
      after: { writeTypes: WRITE_TYPES, owner: "service", stage: STAGE, approvalRef: ref, r55Candidates: p.r55.count },
      reason: why,
    });
    return { applied: true, alreadyOpen: false, writeTypes: WRITE_TYPES, stage: STAGE, approvalRef: ref };
  });
};

/** Opening receiving in Purchasing (Release 5) on the given database, for the script and the tests. */
const createReceivingOpening = ({ sequelize, today = null } = {}) => {
  // eslint-disable-next-line global-require
  const { createAuthorityRegistry } = require("../flags/authorityRegistry");
  // eslint-disable-next-line global-require
  const { createLedgerQueries } = require("../ledger/queries");
  // eslint-disable-next-line global-require
  const { todayNY } = require("../ledger/dates");
  const day = today || (() => todayNY());
  const authority = createAuthorityRegistry({ sequelize });
  const query = createLedgerQueries({ sequelize, today: day });
  return {
    plan: () => plan(sequelize, { query, today: day() }),
    apply: ({ approvalRef, reason, actor }) => apply(sequelize, { authority, query, approvalRef, reason, today: day(), ...(actor ? { actor } : {}) }),
    verify: () => verify(sequelize, { query, today: day() }),
  };
};

module.exports = { plan, apply, verify, createReceivingOpening, WRITE_TYPES, STAGE };
