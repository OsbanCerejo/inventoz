"use strict";

// Returns, release 1 (docs/returns/RETURNS-PLAN.md). Every package that comes back, what was in it, its condition and
// where each item went. Stock rules (section 8):
// - only "back in stock" raises a product's quantity; a sealed item does so the moment it is added (RT-1), anything
//   else waits on the hold shelf until a lead decides (RT-3);
// - the stock change, its History line (Logs, type "return", on the SKU) and the return's own event are saved in one
//   transaction, with the product row locked, the way the manual inbound does it;
// - prices and the average cost are never changed (the unit was already paid for);
// - nothing is deleted except an item removed from a box still being checked, and the event keeps what it was.
// Every change carries a request id, so a double click or a retried request does the work once.

const { QueryTypes, Transaction } = require("sequelize");
const C = require("./constants");
const tracking = require("./tracking");

const httpError = (status, message, code, extra = {}) => Object.assign(new Error(message), { status, code, ...extra });
const bad = (message, field, code = "invalid") => httpError(400, message, code, { field });

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const RETRYABLE = new Set([1213, 1205]);
const errnoOf = (e) => e?.parent?.errno ?? e?.original?.errno ?? e?.errno;
const MAX_QUANTITY = 500;
const PAGE_SIZE = 50;

const text = (value, max, field, label) => {
  if (value === undefined || value === null) return null;
  const t = String(value).trim();
  if (!t) return null;
  if (t.length > max) throw bad(`${label} is too long (${max} characters at most).`, field);
  return t;
};
const wholeNumber = (value, field, label, { min = 1, max = MAX_QUANTITY } = {}) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw bad(`${label} must be a whole number from ${min} to ${max}.`, field);
  return n;
};
const idOf = (value, what = "return") => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw httpError(404, `No such ${what}.`, "not_found");
  return n;
};
const likeText = (value) => `%${String(value).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const dateOnly = (value, field) => {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value))) throw bad("Dates are written YYYY-MM-DD.", field);
  return String(value);
};
const nameOf = (product) =>
  [product.brand, product.itemName, product.shade, product.sizeOz ? `${product.sizeOz} oz` : null].filter((x) => x && String(x).trim()).join(" ");

const createReturnsService = ({ sequelize }) => {
  const select = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, type: QueryTypes.SELECT, transaction });
  const exec = (sql, replacements = {}, transaction) => sequelize.query(sql, { replacements, transaction });
  const insert = async (sql, replacements, transaction) => {
    const [id] = await sequelize.query(sql, { replacements, transaction, type: QueryTypes.INSERT });
    return id;
  };

  const withTransaction = async (fn) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop
        return await sequelize.transaction({ isolationLevel: Transaction.ISOLATION_LEVELS.READ_COMMITTED }, fn);
      } catch (error) {
        if (attempt >= 3 || !RETRYABLE.has(errnoOf(error))) throw error;
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, 20 + Math.floor(Math.random() * 60) * (attempt + 1)));
      }
    }
  };

  const checkRequestId = (requestId) => {
    if (requestId === undefined || requestId === null || requestId === "") return null;
    if (!REQUEST_ID.test(String(requestId))) throw bad("The request id is not valid.", "requestId");
    return String(requestId);
  };

  const replayOf = async (requestId, transaction) => {
    if (!requestId) return null;
    const [row] = await select("SELECT packageId FROM returnEvents WHERE requestId = :requestId", { requestId }, transaction);
    return row ? row.packageId : null;
  };

  /**
   * Runs a change once per request id. `work(transaction)` returns the package id to answer with. A request id seen
   * before (a double click, a retry after a lost answer) answers with that package as it is now, without doing the
   * work again.
   */
  const command = async (requestId, work) => {
    const rid = checkRequestId(requestId);
    let packageId;
    try {
      packageId = await withTransaction(async (transaction) => {
        const seen = await replayOf(rid, transaction);
        if (seen) return seen;
        return work(transaction, rid);
      });
    } catch (error) {
      // Two copies of one request at the same moment: the second one's event hits the unique request id.
      if (rid && errnoOf(error) === 1062 && /requestId/.test(String(error?.parent?.sqlMessage || error?.message))) {
        packageId = await replayOf(rid);
        if (!packageId) throw error;
      } else throw error;
    }
    return detail(packageId);
  };

  const addEvent = (transaction, { packageId, itemId = null, action, details = null, userId = null, requestId = null }) =>
    exec(
      `INSERT INTO returnEvents (packageId, itemId, action, details, requestId, userId, createdAt)
       VALUES (:packageId, :itemId, :action, :details, :requestId, :userId, NOW(3))`,
      { packageId, itemId, action, details: details ? JSON.stringify(details) : null, requestId, userId },
      transaction
    );

  const lockPackage = async (id, transaction) => {
    const [pkg] = await select("SELECT * FROM returnPackages WHERE id = :id FOR UPDATE", { id }, transaction);
    if (!pkg) throw httpError(404, "No such return.", "not_found");
    return pkg;
  };
  /** The package an item belongs to, read without a lock: packages are always locked before their items. */
  const packageOfItem = async (itemId, transaction) => {
    const [row] = await select("SELECT packageId FROM returnItems WHERE id = :id", { id: idOf(itemId, "item") }, transaction);
    if (!row) throw httpError(404, "No such item.", "not_found");
    return row.packageId;
  };
  const lockItem = async (id, transaction) => {
    const [item] = await select("SELECT * FROM returnItems WHERE id = :id FOR UPDATE", { id }, transaction);
    if (!item) throw httpError(404, "No such item.", "not_found");
    return item;
  };

  const PRODUCT_COLUMNS = "sku, alternativeSku, brand, itemName, sizeOz, sizeMl, shade, `condition`, upc, image, quantity, location, isActive";
  const productView = (p) => ({
    sku: p.sku,
    alternativeSku: p.alternativeSku || null,
    brand: p.brand,
    itemName: p.itemName,
    name: nameOf(p),
    sizeOz: p.sizeOz || null,
    sizeMl: p.sizeMl || null,
    shade: p.shade || null,
    condition: p.condition || null,
    upc: p.upc || null,
    image: p.image || null,
    quantity: Number.parseInt(p.quantity, 10) || 0,
    location: p.location || null,
    active: !!Number(p.isActive),
  });
  const findProduct = async (sku, transaction, { lock = false } = {}) => {
    const [p] = await select(`SELECT ${PRODUCT_COLUMNS} FROM Products WHERE sku = :sku${lock ? " FOR UPDATE" : ""}`, { sku }, transaction);
    return p || null;
  };

  /** Raises (or lowers) a product's stock with its History line, inside the caller's transaction. */
  const changeStock = async (transaction, { sku, delta, userId, pkg, itemId, action, condition, note }) => {
    const p = await findProduct(sku, transaction, { lock: true });
    if (!p) throw httpError(404, `No product with SKU ${sku}.`, "product_not_found", { field: "sku" });
    if (delta > 0 && !Number(p.isActive)) {
      throw httpError(409, `${p.sku} is turned off. Turn it back on first, or choose another SKU.`, "product_inactive", { field: "sku" });
    }
    const before = Number.parseInt(p.quantity, 10) || 0;
    const after = before + delta;
    if (after < 0) {
      throw httpError(
        409,
        `Only ${before} of ${p.sku} are in stock now, so ${-delta} can't be taken back out. Check the shelf and correct the stock on the product page first.`,
        "not_enough_stock"
      );
    }
    await exec("UPDATE Products SET quantity = :quantity WHERE sku = :sku", { quantity: String(after), sku: p.sku }, transaction);
    await exec(
      `INSERT INTO Logs (timestamp, type, action, entityType, entityId, changes, previousState, newState, userId, metaData, createdAt, updatedAt)
       VALUES (NOW(), 'return', :action, 'return', :sku, :changes, :previousState, :newState, :userId, :metaData, NOW(), NOW())`,
      {
        action,
        sku: p.sku,
        changes: JSON.stringify({ quantity: { from: before, to: after } }),
        previousState: JSON.stringify({ quantity: before }),
        newState: JSON.stringify({ quantity: after, return: pkg.returnNumber, condition: C.labelOf(C.CONDITIONS, condition), ...(note ? { note } : {}) }),
        userId: userId ? String(userId) : null,
        metaData: JSON.stringify({ source: "returns", packageId: pkg.id, returnNumber: pkg.returnNumber, itemId, delta }),
      },
      transaction
    );
    return { sku: p.sku, before, after };
  };

  // ---------------------------------------------------------------- reading

  const userName = (alias) => `COALESCE(NULLIF(${alias}.name, ''), ${alias}.username)`;

  const packageView = (r) => ({
    id: r.id,
    returnNumber: r.returnNumber,
    trackingNumber: r.trackingNumber,
    carrier: r.carrier,
    noTrackingReason: r.noTrackingReason,
    noTrackingLabel: r.noTrackingReason ? C.labelOf(C.NO_TRACKING_REASONS, r.noTrackingReason) : null,
    channel: r.channel,
    channelLabel: C.labelOf(C.CHANNELS, r.channel),
    orderNumber: r.orderNumber,
    buyer: r.buyer,
    customerReason: r.customerReason,
    notes: r.notes,
    status: r.status,
    statusLabel: C.labelOf(C.STATUSES, r.status),
    receivedAt: r.receivedAt,
    receivedByName: r.receivedByName || null,
    openedAt: r.openedAt,
    openedByName: r.openedByName || null,
    finishedAt: r.finishedAt,
    finishedByName: r.finishedByName || null,
  });

  const itemView = (r) => ({
    id: r.id,
    packageId: r.packageId,
    sku: r.sku,
    productName: r.productName,
    description: r.description,
    image: r.image || null,
    quantity: r.quantity,
    condition: r.itemCondition,
    conditionLabel: C.labelOf(C.CONDITIONS, r.itemCondition),
    outcome: r.outcome,
    outcomeLabel: C.labelOf(C.OUTCOMES, r.outcome),
    stockSku: r.stockSku,
    stockQuantity: r.stockQuantity,
    decidedAt: r.decidedAt,
    decidedByName: r.decidedByName || null,
    decisionNote: r.decisionNote,
    splitFromId: r.splitFromId,
    createdAt: r.createdAt,
    createdByName: r.createdByName || null,
  });

  const detail = async (id) => {
    const packageId = idOf(id);
    const [row] = await select(
      `SELECT p.*, ${userName("ur")} AS receivedByName, ${userName("uo")} AS openedByName, ${userName("uf")} AS finishedByName
       FROM returnPackages p
       LEFT JOIN Users ur ON ur.id = p.receivedBy
       LEFT JOIN Users uo ON uo.id = p.openedBy
       LEFT JOIN Users uf ON uf.id = p.finishedBy
       WHERE p.id = :packageId`,
      { packageId }
    );
    if (!row) throw httpError(404, "No such return.", "not_found");
    const items = await select(
      `SELECT i.*, pr.image, ${userName("uc")} AS createdByName, ${userName("ud")} AS decidedByName
       FROM returnItems i
       LEFT JOIN Products pr ON pr.sku = i.sku
       LEFT JOIN Users uc ON uc.id = i.createdBy
       LEFT JOIN Users ud ON ud.id = i.decidedBy
       WHERE i.packageId = :packageId
       ORDER BY i.id`,
      { packageId }
    );
    const events = await select(
      `SELECT e.id, e.itemId, e.action, e.details, e.createdAt, ${userName("u")} AS userName
       FROM returnEvents e LEFT JOIN Users u ON u.id = e.userId
       WHERE e.packageId = :packageId
       ORDER BY e.id`,
      { packageId }
    );
    return {
      ...packageView(row),
      items: items.map(itemView),
      events: events.map((e) => ({
        id: e.id,
        itemId: e.itemId,
        action: e.action,
        details: typeof e.details === "string" ? JSON.parse(e.details) : e.details,
        at: e.createdAt,
        userName: e.userName || null,
      })),
    };
  };

  const meta = () => ({
    channels: C.CHANNELS,
    conditions: C.CONDITIONS,
    outcomes: C.OUTCOMES,
    decisions: C.DECISIONS,
    noTrackingReasons: C.NO_TRACKING_REASONS,
    statuses: C.STATUSES,
  });

  const summary = async () => {
    const [r] = await select(
      `SELECT
         (SELECT COUNT(*) FROM returnPackages WHERE status = 'waiting') AS waiting,
         (SELECT COUNT(*) FROM returnPackages WHERE status = 'open') AS beingChecked,
         (SELECT COUNT(*) FROM returnItems WHERE outcome = 'held') AS heldLines,
         (SELECT COALESCE(SUM(quantity), 0) FROM returnItems WHERE outcome = 'held') AS heldUnits,
         (SELECT MIN(receivedAt) FROM returnPackages WHERE status = 'waiting') AS oldestWaitingAt,
         (SELECT MIN(createdAt) FROM returnItems WHERE outcome = 'held') AS oldestHeldAt`
    );
    return {
      waiting: Number(r.waiting),
      beingChecked: Number(r.beingChecked),
      heldLines: Number(r.heldLines),
      heldUnits: Number(r.heldUnits),
      oldestWaitingAt: r.oldestWaitingAt,
      oldestHeldAt: r.oldestHeldAt,
    };
  };

  /** Search and list. q: a tracking number, return number, order number, buyer, SKU or product name. */
  const list = async (query = {}) => {
    const where = [];
    const params = {};
    const q = text(query.q, 120, "q", "The search");
    if (q) {
      const ret = /^RET-?(\d{1,9})$/i.exec(q.replace(/\s+/g, ""));
      if (ret) {
        where.push("p.returnNumber = :returnNumber");
        params.returnNumber = `RET-${ret[1].padStart(5, "0")}`;
      } else {
        const parts = ["p.orderNumber = :q", "p.orderNumber LIKE :like", "p.buyer LIKE :like", "p.customerReason LIKE :like"];
        params.q = q;
        params.like = likeText(q);
        const key = tracking.keyOf(q);
        if (key && key.length >= 6) {
          parts.push(tracking.sameLabelSql("p.trackingKey"));
          params.trackingKey = key;
        }
        parts.push("EXISTS (SELECT 1 FROM returnItems i WHERE i.packageId = p.id AND (i.sku = :q OR i.stockSku = :q OR i.productName LIKE :like OR i.description LIKE :like))");
        where.push(`(${parts.join(" OR ")})`);
      }
    }
    if (query.status) {
      if (!C.STATUS_CODES.has(query.status)) throw bad("Unknown status.", "status");
      where.push("p.status = :status");
      params.status = query.status;
    }
    if (query.channel) {
      if (!C.CHANNEL_CODES.has(query.channel)) throw bad("Unknown channel.", "channel");
      where.push("p.channel = :channel");
      params.channel = query.channel;
    }
    const from = dateOnly(query.from, "from");
    const to = dateOnly(query.to, "to");
    if (from) {
      where.push("p.receivedAt >= :from");
      params.from = `${from} 00:00:00`;
    }
    if (to) {
      where.push("p.receivedAt < DATE_ADD(:to, INTERVAL 1 DAY)");
      params.to = to;
    }
    const page = Math.max(1, Number.parseInt(query.page, 10) || 1);
    const order = query.sort === "oldest" ? "p.receivedAt ASC, p.id ASC" : "p.receivedAt DESC, p.id DESC";
    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const rows = await select(
      `SELECT p.*, ${userName("u")} AS receivedByName,
         (SELECT COUNT(*) FROM returnItems i WHERE i.packageId = p.id) AS lineCount,
         (SELECT COALESCE(SUM(i.quantity), 0) FROM returnItems i WHERE i.packageId = p.id AND i.outcome <> 'missing') AS units,
         (SELECT COALESCE(SUM(i.quantity), 0) FROM returnItems i WHERE i.packageId = p.id AND i.outcome = 'held') AS heldUnits,
         (SELECT COALESCE(SUM(i.quantity), 0) FROM returnItems i WHERE i.packageId = p.id AND i.outcome = 'restocked') AS restockedUnits,
         (SELECT COALESCE(SUM(i.quantity), 0) FROM returnItems i WHERE i.packageId = p.id AND i.outcome = 'missing') AS missingUnits
       FROM returnPackages p LEFT JOIN Users u ON u.id = p.receivedBy
       ${filter}
       ORDER BY ${order}
       LIMIT ${PAGE_SIZE} OFFSET ${(page - 1) * PAGE_SIZE}`,
      params
    );
    const [{ total }] = await select(`SELECT COUNT(*) AS total FROM returnPackages p ${filter}`, params);
    return {
      page,
      pageSize: PAGE_SIZE,
      total: Number(total),
      rows: rows.map((r) => ({
        ...packageView(r),
        lineCount: Number(r.lineCount),
        units: Number(r.units),
        heldUnits: Number(r.heldUnits),
        restockedUnits: Number(r.restockedUnits),
        missingUnits: Number(r.missingUnits),
      })),
    };
  };

  /** Items on the hold shelf, oldest first (RT-1: everything that isn't sealed waits here for a lead). */
  const holdShelf = async () => {
    const rows = await select(
      `SELECT i.*, pr.image, pr.quantity AS stockNow, ${userName("uc")} AS createdByName,
         p.returnNumber, p.channel, p.trackingNumber, p.receivedAt, p.status AS packageStatus,
         TIMESTAMPDIFF(DAY, i.createdAt, NOW(3)) AS daysWaiting
       FROM returnItems i
       JOIN returnPackages p ON p.id = i.packageId
       LEFT JOIN Products pr ON pr.sku = i.sku
       LEFT JOIN Users uc ON uc.id = i.createdBy
       WHERE i.outcome = 'held'
       ORDER BY i.createdAt ASC, i.id ASC
       LIMIT 1000`
    );
    return rows.map((r) => ({
      ...itemView(r),
      stockNow: r.stockNow === null || r.stockNow === undefined ? null : Number.parseInt(r.stockNow, 10) || 0,
      daysWaiting: Number(r.daysWaiting) || 0,
      returnNumber: r.returnNumber,
      channel: r.channel,
      channelLabel: C.labelOf(C.CHANNELS, r.channel),
      trackingNumber: r.trackingNumber,
      receivedAt: r.receivedAt,
      packageStatus: r.packageStatus,
    }));
  };

  /**
   * Products for the scan station and the hold shelf. An exact SKU, other SKU or UPC first (a scan); otherwise
   * products whose SKU, name, brand or UPC contain the text. `relatedTo`: the other versions of one product (same
   * brand, name, size and shade under another SKU), for putting an opened item back under the Unsealed SKU.
   */
  const products = async (query = {}) => {
    const relatedTo = text(query.relatedTo, 255, "relatedTo", "The SKU");
    if (relatedTo) {
      const base = await findProduct(relatedTo);
      if (!base) return { matches: [], related: [] };
      const related = await select(
        `SELECT ${PRODUCT_COLUMNS} FROM Products
         WHERE isActive = 1 AND sku <> :sku AND brand = :brand AND itemName = :itemName
           AND COALESCE(sizeOz, '') = COALESCE(:sizeOz, '') AND COALESCE(shade, '') = COALESCE(:shade, '')
         ORDER BY sku LIMIT 20`,
        { sku: base.sku, brand: base.brand, itemName: base.itemName, sizeOz: base.sizeOz || "", shade: base.shade || "" }
      );
      return { matches: [productView(base)], related: related.map(productView) };
    }
    const q = text(query.q, 120, "q", "The search");
    if (!q) return { matches: [], related: [] };
    const exact = await select(
      `SELECT ${PRODUCT_COLUMNS} FROM Products
       WHERE isActive = 1 AND (sku = :q OR alternativeSku = :q OR upc = :q OR upc = :digits)
       ORDER BY sku LIMIT 20`,
      { q, digits: q.replace(/\D/g, "") || q }
    );
    if (exact.length || q.length < 2) return { exact: true, matches: exact.map(productView), related: [] };
    const like = await select(
      `SELECT ${PRODUCT_COLUMNS} FROM Products
       WHERE isActive = 1 AND (sku LIKE :like OR itemName LIKE :like OR brand LIKE :like OR upc LIKE :like OR CONCAT(brand, ' ', itemName) LIKE :like)
       ORDER BY brand, itemName, sku LIMIT 25`,
      { like: likeText(q) }
    );
    return { exact: false, matches: like.map(productView), related: [] };
  };

  // ---------------------------------------------------------------- receiving (the scan station)

  const sameLabel = async (key, transaction, { exceptId = null } = {}) => {
    if (!key) return [];
    return select(
      `SELECT p.id, p.returnNumber, p.trackingNumber, p.status, p.receivedAt, ${userName("u")} AS receivedByName
       FROM returnPackages p LEFT JOIN Users u ON u.id = p.receivedBy
       WHERE ${tracking.sameLabelSql("p.trackingKey")}${exceptId ? " AND p.id <> :exceptId" : ""}
       ORDER BY p.receivedAt DESC LIMIT 5`,
      { trackingKey: key, exceptId },
      transaction
    );
  };
  const matchView = (m) => ({
    id: m.id,
    returnNumber: m.returnNumber,
    trackingNumber: m.trackingNumber,
    status: m.status,
    statusLabel: C.labelOf(C.STATUSES, m.status),
    receivedAt: m.receivedAt,
    receivedByName: m.receivedByName || null,
  });

  /** A scanned label: is it a box we already have? */
  const scan = async ({ trackingNumber }) => {
    const number = tracking.clean(trackingNumber);
    const key = tracking.keyOf(number);
    if (!key) throw bad("Scan or type the tracking number.", "trackingNumber");
    const matches = await sameLabel(key);
    return { trackingNumber: number, carrier: tracking.carrierOf(key), matches: matches.map(matchView) };
  };

  const readPackageFields = (input, { creating }) => {
    const out = {};
    if (creating || "channel" in input) {
      if (!input.channel || !C.CHANNEL_CODES.has(input.channel)) throw bad("Choose the channel (or Unknown).", "channel");
      out.channel = input.channel;
    }
    for (const [field, max, label] of [
      ["orderNumber", 100, "The order number"],
      ["buyer", 150, "The buyer"],
      ["customerReason", 255, "The customer's reason"],
      ["notes", 2000, "The notes"],
    ]) {
      if (creating || field in input) out[field] = text(input[field], max, field, label);
    }
    if (creating || "trackingNumber" in input || "noTrackingReason" in input) {
      const number = tracking.clean(input.trackingNumber);
      const key = tracking.keyOf(number);
      if (key) {
        out.trackingNumber = number;
        out.trackingKey = key;
        out.carrier = tracking.carrierOf(key);
        out.noTrackingReason = null;
      } else {
        if (!input.noTrackingReason) throw bad("Scan the tracking number, or tick No tracking number and choose why.", "trackingNumber");
        if (!C.NO_TRACKING_CODES.has(input.noTrackingReason)) throw bad("Choose why there is no tracking number.", "noTrackingReason");
        out.trackingNumber = null;
        out.trackingKey = null;
        out.carrier = null;
        out.noTrackingReason = input.noTrackingReason;
      }
    }
    return out;
  };

  const create = ({ requestId, input = {}, userId }) =>
    command(requestId, async (transaction, rid) => {
      const fields = readPackageFields(input, { creating: true });
      if (fields.noTrackingReason === "other" && !fields.notes) throw bad("Say in the notes why there is no tracking number.", "notes");
      if (fields.trackingKey) {
        const matches = await sameLabel(fields.trackingKey, transaction);
        if (matches.length) {
          throw httpError(409, `This tracking number was already received (${matches[0].returnNumber}).`, "already_received", {
            details: { matches: matches.map(matchView) },
          });
        }
      }
      const openNow = input.openNow === true;
      const id = await insert(
        `INSERT INTO returnPackages (trackingNumber, trackingKey, carrier, noTrackingReason, channel, orderNumber, buyer, customerReason, notes,
           status, receivedAt, receivedBy, openedAt, openedBy, createdAt, updatedAt)
         VALUES (:trackingNumber, :trackingKey, :carrier, :noTrackingReason, :channel, :orderNumber, :buyer, :customerReason, :notes,
           :status, NOW(3), :userId, ${openNow ? "NOW(3)" : "NULL"}, :openedBy, NOW(3), NOW(3))`,
        { ...fields, status: openNow ? "open" : "waiting", userId, openedBy: openNow ? userId : null },
        transaction
      );
      const returnNumber = `RET-${String(id).padStart(5, "0")}`;
      await exec("UPDATE returnPackages SET returnNumber = :returnNumber WHERE id = :id", { returnNumber, id }, transaction);
      await addEvent(transaction, {
        packageId: id,
        action: "received",
        details: { returnNumber, trackingNumber: fields.trackingNumber, noTrackingReason: fields.noTrackingReason, channel: fields.channel, openNow },
        userId,
        requestId: rid,
      });
      return id;
    });

  const update = ({ requestId, id, input = {}, userId }) =>
    command(requestId, async (transaction, rid) => {
      const pkg = await lockPackage(idOf(id), transaction);
      const fields = readPackageFields(input, { creating: false });
      const reason = "noTrackingReason" in fields ? fields.noTrackingReason : pkg.noTrackingReason;
      const notes = "notes" in fields ? fields.notes : pkg.notes;
      if (reason === "other" && !notes) throw bad("Say in the notes why there is no tracking number.", "notes");
      if (fields.trackingKey && fields.trackingKey !== pkg.trackingKey) {
        const matches = await sameLabel(fields.trackingKey, transaction, { exceptId: pkg.id });
        if (matches.length) {
          throw httpError(409, `This tracking number belongs to ${matches[0].returnNumber}.`, "already_received", { details: { matches: matches.map(matchView) } });
        }
      }
      const changed = Object.keys(fields).filter((k) => k !== "trackingKey" && k !== "carrier" && (fields[k] ?? null) !== (pkg[k] ?? null));
      if (!changed.length) return pkg.id;
      const sets = Object.keys(fields).map((k) => `${k} = :${k}`);
      await exec(`UPDATE returnPackages SET ${sets.join(", ")}, updatedAt = NOW(3) WHERE id = :id`, { ...fields, id: pkg.id }, transaction);
      await addEvent(transaction, {
        packageId: pkg.id,
        action: "details_changed",
        details: { changes: Object.fromEntries(changed.map((k) => [k, { from: pkg[k] ?? null, to: fields[k] ?? null }])) },
        userId,
        requestId: rid,
      });
      return pkg.id;
    });

  const openBox = async (transaction, pkg, userId, rid) => {
    if (pkg.status !== "waiting") return false;
    await exec("UPDATE returnPackages SET status = 'open', openedAt = NOW(3), openedBy = :userId, updatedAt = NOW(3) WHERE id = :id", { userId, id: pkg.id }, transaction);
    await addEvent(transaction, { packageId: pkg.id, action: "opened", userId, requestId: rid });
    pkg.status = "open";
    return true;
  };

  const open = ({ requestId, id, userId }) =>
    command(requestId, async (transaction, rid) => {
      const pkg = await lockPackage(idOf(id), transaction);
      if (pkg.status === "done") throw httpError(409, `${pkg.returnNumber} is done. A lead can reopen it.`, "done");
      await openBox(transaction, pkg, userId, rid);
      return pkg.id;
    });

  /** One product line from the box. Sealed goes back into stock now (RT-1); missing changes nothing; the rest is held. */
  const addItem = ({ requestId, id, input = {}, userId }) =>
    command(requestId, async (transaction, rid) => {
      const pkg = await lockPackage(idOf(id), transaction);
      if (pkg.status === "done") throw httpError(409, `${pkg.returnNumber} is done. A lead can reopen it to add more.`, "done");
      const condition = C.conditionOf(input.condition);
      if (!condition) throw bad("Choose the item's condition.", "condition");
      const quantity = wholeNumber(input.quantity ?? 1, "quantity", "The quantity");
      const sku = text(input.sku, 255, "sku", "The SKU");
      const description = text(input.description, 255, "description", "The description");
      if (condition.needsSku && !sku) throw bad("Scan the item, or search for its SKU.", "sku");
      if (!sku && !description) throw bad("Scan the item, or describe what came back.", "description");
      let product = null;
      if (sku) {
        product = await findProduct(sku, transaction);
        if (!product) throw httpError(404, `No product with SKU ${sku}.`, "product_not_found", { field: "sku" });
      }
      await openBox(transaction, pkg, userId, null);
      const outcome = condition.goesTo;
      const itemId = await insert(
        `INSERT INTO returnItems (packageId, sku, productName, description, quantity, itemCondition, outcome, stockSku, stockQuantity, createdBy, createdAt, updatedAt)
         VALUES (:packageId, :sku, :productName, :description, :quantity, :itemCondition, :outcome, :stockSku, :stockQuantity, :userId, NOW(3), NOW(3))`,
        {
          packageId: pkg.id,
          sku: product ? product.sku : null,
          productName: product ? nameOf(product) : null,
          description,
          quantity,
          itemCondition: condition.code,
          outcome,
          stockSku: outcome === "restocked" ? product.sku : null,
          stockQuantity: outcome === "restocked" ? quantity : null,
          userId,
        },
        transaction
      );
      let stock = null;
      if (outcome === "restocked") {
        stock = await changeStock(transaction, { sku: product.sku, delta: quantity, userId, pkg, itemId, action: "restock", condition: condition.code });
      }
      await addEvent(transaction, {
        packageId: pkg.id,
        itemId,
        action: "item_added",
        details: { sku: product ? product.sku : null, description, quantity, condition: condition.code, outcome, stock },
        userId,
        requestId: rid,
      });
      return pkg.id;
    });

  /**
   * Takes a line out of a box that is still being checked (scanned by mistake). A sealed line already put back into
   * stock is taken back out of stock with it. Lines a lead decided can't be removed: undo them instead.
   */
  const removeItem = ({ requestId, id, itemId, userId }) =>
    command(requestId, async (transaction, rid) => {
      const pkg = await lockPackage(idOf(id), transaction);
      const item = await lockItem(idOf(itemId, "item"), transaction);
      if (item.packageId !== pkg.id) throw httpError(404, "No such item.", "not_found");
      if (pkg.status === "done") throw httpError(409, `${pkg.returnNumber} is done. A lead can reopen it.`, "done");
      if (item.decidedAt) throw httpError(409, "A lead already decided this item. Ask them to undo it on the return's page.", "decided");
      let stock = null;
      if (item.outcome === "restocked") {
        stock = await changeStock(transaction, {
          sku: item.stockSku,
          delta: -item.stockQuantity,
          userId,
          pkg,
          itemId: item.id,
          action: "restock_removed",
          condition: item.itemCondition,
          note: "Removed from the return (added by mistake)",
        });
      }
      await exec("DELETE FROM returnItems WHERE id = :id", { id: item.id }, transaction);
      await addEvent(transaction, {
        packageId: pkg.id,
        itemId: item.id,
        action: "item_removed",
        details: { sku: item.sku, description: item.description, quantity: item.quantity, condition: item.itemCondition, outcome: item.outcome, stock },
        userId,
        requestId: rid,
      });
      return pkg.id;
    });

  const finish = ({ requestId, id, userId }) =>
    command(requestId, async (transaction, rid) => {
      const pkg = await lockPackage(idOf(id), transaction);
      if (pkg.status === "done") return pkg.id;
      const [{ n }] = await select("SELECT COUNT(*) AS n FROM returnItems WHERE packageId = :id", { id: pkg.id }, transaction);
      if (!Number(n)) throw httpError(409, "Add what was in the box first (use Missing / empty box if it was empty).", "no_items");
      await exec("UPDATE returnPackages SET status = 'done', finishedAt = NOW(3), finishedBy = :userId, updatedAt = NOW(3) WHERE id = :id", { userId, id: pkg.id }, transaction);
      await addEvent(transaction, { packageId: pkg.id, action: "finished", userId, requestId: rid });
      return pkg.id;
    });

  const reopen = ({ requestId, id, userId }) =>
    command(requestId, async (transaction, rid) => {
      const pkg = await lockPackage(idOf(id), transaction);
      if (pkg.status !== "done") return pkg.id;
      await exec("UPDATE returnPackages SET status = 'open', finishedAt = NULL, finishedBy = NULL, updatedAt = NOW(3) WHERE id = :id", { id: pkg.id }, transaction);
      await addEvent(transaction, { packageId: pkg.id, action: "reopened", userId, requestId: rid });
      return pkg.id;
    });

  // ---------------------------------------------------------------- the hold shelf (leads)

  /**
   * A lead decides a held item: back into stock (its own SKU or another, e.g. the Unsealed one), throw away, or send to
   * market. Deciding fewer than the line's quantity splits the line, so the rest stays on the shelf.
   */
  const decide = ({ requestId, itemId, input = {}, userId }) =>
    command(requestId, async (transaction, rid) => {
      const pkg = await lockPackage(await packageOfItem(itemId, transaction), transaction);
      const item = await lockItem(idOf(itemId, "item"), transaction);
      if (item.packageId !== pkg.id) throw httpError(409, "The item moved while it was being decided. Refresh and try again.", "moved");
      if (item.outcome !== "held") {
        throw httpError(409, `This item is no longer on the hold shelf (${C.labelOf(C.OUTCOMES, item.outcome)}). Refresh to see it.`, "not_held");
      }
      const outcome = input.outcome;
      if (!C.DECISIONS.includes(outcome)) throw bad("Choose what happens to the item.", "outcome");
      const quantity = wholeNumber(input.quantity ?? item.quantity, "quantity", "The quantity", { max: item.quantity });
      const note = text(input.note, 255, "note", "The note");
      let stockSku = null;
      let unitCost = null;
      let product = null;
      if (outcome === "restocked") {
        const sku = text(input.sku, 255, "sku", "The SKU") || item.sku;
        if (!sku) throw bad("Choose the SKU it goes back under.", "sku");
        product = await findProduct(sku, transaction);
        if (!product) throw httpError(404, `No product with SKU ${sku}.`, "product_not_found", { field: "sku" });
        stockSku = product.sku;
      } else if (item.sku) {
        // The cost of what left, for the value thrown away (shown only to people who may see vendor prices, RT-8).
        const [cost] = await select("SELECT averagePrice FROM Products WHERE sku = :sku", { sku: item.sku }, transaction);
        unitCost = cost && cost.averagePrice !== null && cost.averagePrice !== undefined ? cost.averagePrice : null;
      }

      let decidedId = item.id;
      if (quantity < item.quantity) {
        await exec("UPDATE returnItems SET quantity = quantity - :quantity, updatedAt = NOW(3) WHERE id = :id", { quantity, id: item.id }, transaction);
        // Copied inside MySQL, so the new line keeps the time it came back to the millisecond (how long it has waited).
        decidedId = await insert(
          `INSERT INTO returnItems (packageId, sku, productName, description, quantity, itemCondition, outcome, splitFromId, createdBy, createdAt, updatedAt)
           SELECT packageId, sku, productName, description, :quantity, itemCondition, 'held', id, createdBy, createdAt, NOW(3)
           FROM returnItems WHERE id = :id`,
          { quantity, id: item.id },
          transaction
        );
        await addEvent(transaction, { packageId: pkg.id, itemId: item.id, action: "item_split", details: { quantity, newItemId: decidedId, left: item.quantity - quantity }, userId });
      }
      await exec(
        `UPDATE returnItems SET outcome = :outcome, stockSku = :stockSku, stockQuantity = :stockQuantity, unitCost = :unitCost,
           decidedAt = NOW(3), decidedBy = :userId, decisionNote = :note, updatedAt = NOW(3)
         WHERE id = :id`,
        { outcome, stockSku, stockQuantity: stockSku ? quantity : null, unitCost, userId, note, id: decidedId },
        transaction
      );
      let stock = null;
      if (outcome === "restocked") {
        stock = await changeStock(transaction, { sku: stockSku, delta: quantity, userId, pkg, itemId: decidedId, action: "restock", condition: item.itemCondition, note });
      }
      await addEvent(transaction, {
        packageId: pkg.id,
        itemId: decidedId,
        action: "decided",
        details: { outcome, quantity, sku: item.sku, stockSku, sameSku: stockSku ? stockSku === item.sku : null, note, stock },
        userId,
        requestId: rid,
      });
      return pkg.id;
    });

  /** A lead puts a decided item back on the hold shelf; stock put back is taken out again. */
  const undo = ({ requestId, itemId, input = {}, userId }) =>
    command(requestId, async (transaction, rid) => {
      const pkg = await lockPackage(await packageOfItem(itemId, transaction), transaction);
      const item = await lockItem(idOf(itemId, "item"), transaction);
      if (item.packageId !== pkg.id) throw httpError(409, "The item moved while it was being undone. Refresh and try again.", "moved");
      if (!C.DECISIONS.includes(item.outcome)) throw httpError(409, "Only an item that was put back, thrown away or sent to market can be undone.", "not_decided");
      const reason = text(input.reason, 255, "reason", "The reason");
      if (!reason) throw bad("Say why it is being undone.", "reason");
      let stock = null;
      if (item.outcome === "restocked") {
        stock = await changeStock(transaction, {
          sku: item.stockSku,
          delta: -item.stockQuantity,
          userId,
          pkg,
          itemId: item.id,
          action: "restock_undone",
          condition: item.itemCondition,
          note: reason,
        });
      }
      await exec(
        `UPDATE returnItems SET outcome = 'held', stockSku = NULL, stockQuantity = NULL, unitCost = NULL,
           decidedAt = NULL, decidedBy = NULL, decisionNote = NULL, updatedAt = NOW(3)
         WHERE id = :id`,
        { id: item.id },
        transaction
      );
      await addEvent(transaction, {
        packageId: pkg.id,
        itemId: item.id,
        action: "undone",
        details: { was: item.outcome, stockSku: item.stockSku, quantity: item.quantity, reason, stock },
        userId,
        requestId: rid,
      });
      return pkg.id;
    });

  return { meta, summary, list, detail, holdShelf, products, scan, create, update, open, addItem, removeItem, finish, reopen, decide, undo };
};

module.exports = { createReturnsService };
