const express = require("express");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const xlsx = require("xlsx");
const JSZip = require("jszip");
const { Op, QueryTypes } = require("sequelize");
const {
  sequelize,
  PriceListUpload,
  PriceListOffer,
  PriceListCartItem,
  PriceListVendorSetting,
  PriceListProductLink,
  Products,
} = require("../models");
const { auth } = require("../middleware/auth");
const { checkPermission } = require("../middleware/permissions");
const PermissionService = require("../Services/PermissionService");
const stock = require("../Services/PriceListStock");
const history = require("../Services/PriceListHistory");
const {
  sanitizeString,
  normalizeName,
  displayName,
  cleanMapping,
  readWorkbook,
  offersFromWorkbook,
  previewWorkbook,
} = require("../Services/PriceListFileParser");

// Price List: vendors' latest lists, a search across them, and one shared team cart grouped by vendor.
//
// A new list from a vendor replaces that vendor's previous one and re-checks only that vendor's cart lines: a changed
// price is applied and the old one kept as previousPrice ("was $18.50"); an item the new list no longer has stays in
// the cart marked missingFromListAt. Other vendors' lines are never touched.
//
// Each vendor's file columns are confirmed by a person on its first upload and remembered (priceListVendorSettings);
// later files with the same headings are read without asking.
//
// Step 2: offers are matched to our products (by a link made by hand, else by UPC) to show our stock, sales and, for
// users with the pricing permission, what we last paid; the Reorder list suggests what to buy (Services/PriceListStock).

const router = express.Router();

const UPLOAD_DIR = path.join(__dirname, "../uploads/pricelists");
// Find and compare sends this many products (cards) at a time; the page asks for the next ones while scrolling.
const SEARCH_CARDS = 200;
// "Link to our product" from a card that isn't matched links every vendor's item on it; a card holds a few vendors.
const MAX_LINK_OFFERS = 50;
const INSERT_CHUNK = 2000;

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    if (!fs.existsSync(UPLOAD_DIR)) {
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    }
    cb(null, UPLOAD_DIR);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `${uniqueSuffix}${path.extname(file.originalname)}`);
  },
});

const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    const allowedTypes = [".xlsx", ".xls", ".csv"];
    const ext = path.extname(file.originalname).toLowerCase();
    if (!allowedTypes.includes(ext)) {
      cb(new Error("Only Excel and CSV files are allowed"));
      return;
    }
    cb(null, true);
  },
});

const removeFile = (filePath) => {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (error) {
    console.error("Price list: could not remove file", error.message);
  }
};

const parseJson = (value) => {
  if (!value) return null;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(value);
  } catch (error) {
    return null;
  }
};

const toList = (value) => {
  if (value === undefined || value === null || value === "") return [];
  return (Array.isArray(value) ? value : [value]).map((v) => sanitizeString(v)).filter(Boolean);
};

const escapeLike = (value) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

// The Purchasing vendor list (invoiceTrackerVendors, the one vendor table). status arrived with Purchasing
// Release 2; without it every vendor counts as usable.
const purchasingVendors = async ({ normalized = null, transaction } = {}) => {
  const where = normalized ? "WHERE normalizedName = :normalized" : "";
  const run = (columns) =>
    sequelize.query(`SELECT ${columns} FROM invoiceTrackerVendors ${where} ORDER BY name`, {
      replacements: { normalized },
      type: QueryTypes.SELECT,
      transaction,
    });
  try {
    return await run("id, name, status");
  } catch (error) {
    return run("id, name");
  }
};

/** Cost figures (last price paid, average cost) only for users who may see pricing, as on the product page. */
const canSeeCost = (req) => PermissionService.hasResourceAction(req.user, "pricing", "view");

const usable = (vendor) => !vendor.status || ["active", "prospective"].includes(vendor.status);

const isSameVendor = (normalized) => (row) => normalizeName(row.vendorName) === normalized;

const getCartSummary = async () => {
  const [uploads, cartItems, settings] = await Promise.all([
    PriceListUpload.findAll({
      where: { isActive: true, status: "completed" },
      attributes: ["id", "vendorName", "originalName", "productCount", "createdAt"],
      order: [
        ["vendorName", "ASC"],
        ["createdAt", "DESC"],
      ],
    }),
    PriceListCartItem.findAll({
      order: [
        ["vendorName", "ASC"],
        ["productName", "ASC"],
      ],
    }),
    PriceListVendorSetting.findAll({ attributes: ["normalizedVendorName", "columnMapping"] }),
  ]);
  const columnsSaved = new Set(
    settings.filter((s) => cleanMapping(s.columnMapping)).map((s) => s.normalizedVendorName)
  );
  return {
    uploads: uploads.map((u) => ({
      id: u.id,
      vendorName: u.vendorName,
      originalName: u.originalName,
      productCount: u.productCount,
      createdAt: u.createdAt,
      columnsSaved: columnsSaved.has(normalizeName(u.vendorName)),
    })),
    cartItems,
    cartHasItems: cartItems.length > 0,
  };
};

const capQuantity = (desiredQuantity, availableQty) => {
  if (availableQty === null || availableQty === undefined) {
    return { quantity: desiredQuantity, warning: null };
  }
  if (desiredQuantity <= availableQty) {
    return { quantity: desiredQuantity, warning: null };
  }
  return {
    quantity: availableQty,
    warning: `Quantity capped to available stock (${availableQty}).`,
  };
};

/**
 * Puts an offer in the shared cart (inside the caller's transaction): adds to the line already there for the same
 * vendor item, else makes a new line, capped at what the vendor has. Returns { warning } when it was capped.
 */
const addOfferToCart = async ({ offer, requestedQuantity, userId, transaction }) => {
  const existingItem = await PriceListCartItem.findOne({
    where: { vendorName: offer.vendorName, identityKey: offer.identityKey },
    transaction,
  });
  const currentQuantity = existingItem ? Number(existingItem.quantity || 0) : 0;
  const { quantity, warning } = capQuantity(currentQuantity + requestedQuantity, offer.availableQty);

  if (existingItem) {
    existingItem.upc = offer.upc;
    existingItem.brand = offer.brand;
    existingItem.productName = offer.productName;
    existingItem.price = offer.price;
    existingItem.availableQty = offer.availableQty;
    existingItem.missingFromListAt = null;
    existingItem.quantity = quantity;
    existingItem.sourceUploadId = offer.priceListUploadId;
    existingItem.lastUpdatedBy = userId;
    await existingItem.save({ transaction });
  } else {
    await PriceListCartItem.create(
      {
        vendorName: offer.vendorName,
        identityKey: offer.identityKey,
        upc: offer.upc,
        brand: offer.brand,
        productName: offer.productName,
        price: offer.price,
        availableQty: offer.availableQty,
        quantity,
        sourceUploadId: offer.priceListUploadId,
        createdBy: userId,
        lastUpdatedBy: userId,
      },
      { transaction }
    );
  }
  return { warning };
};

/**
 * Re-checks the cart lines of one vendor against that vendor's new list (inside the upload's transaction).
 * A line is found by its identity (vendor + UPC, or vendor + name), else by UPC, else by name.
 */
const recheckVendorCart = async ({ normalized, vendorName, uploadId, offers, userId, now, transaction }) => {
  const lines = (await PriceListCartItem.findAll({ transaction })).filter(isSameVendor(normalized));
  const result = { lines: lines.length, priceChanged: 0, missing: 0 };
  if (lines.length === 0) return result;

  const byIdentity = new Map();
  const byUpc = new Map();
  const byName = new Map();
  offers.forEach((offer) => {
    if (!byIdentity.has(offer.identityKey)) byIdentity.set(offer.identityKey, offer);
    if (offer.upc && !byUpc.has(offer.upc)) byUpc.set(offer.upc, offer);
    const name = normalizeName(offer.productName);
    if (name && !byName.has(name)) byName.set(name, offer);
  });
  const takenKeys = new Set(lines.map((line) => line.identityKey));

  for (const line of lines) {
    const offer =
      byIdentity.get(line.identityKey) ||
      (line.upc ? byUpc.get(line.upc) : null) ||
      byName.get(normalizeName(line.productName)) ||
      null;
    line.vendorName = vendorName;
    line.lastUpdatedBy = userId;
    if (!offer) {
      if (!line.missingFromListAt) line.missingFromListAt = now;
      result.missing += 1;
    } else {
      const oldPrice = Number(line.price);
      const newPrice = Number(offer.price);
      if (oldPrice !== newPrice) {
        line.previousPrice = oldPrice;
        line.price = newPrice;
        line.priceChangedAt = now;
        result.priceChanged += 1;
      }
      // Matched by UPC or name after the vendor's file changed shape: take the new identity unless another line has it.
      if (offer.identityKey !== line.identityKey && !takenKeys.has(offer.identityKey)) {
        takenKeys.delete(line.identityKey);
        takenKeys.add(offer.identityKey);
        line.identityKey = offer.identityKey;
      }
      line.missingFromListAt = null;
      line.upc = offer.upc;
      line.brand = offer.brand;
      line.productName = offer.productName;
      line.availableQty = offer.availableQty;
      line.sourceUploadId = uploadId;
    }
    // eslint-disable-next-line no-await-in-loop
    await line.save({ transaction });
  }
  return result;
};

router.get("/dashboard", auth, checkPermission("pricelist", "view"), async (req, res) => {
  try {
    const summary = await getCartSummary();
    res.json(summary);
  } catch (error) {
    console.error("Error fetching price list dashboard:", error);
    res.status(500).json({ error: "Failed to fetch price list data" });
  }
});

// The vendors an upload can be for: the Purchasing vendor list (active and prospective) plus every vendor with a
// list here, one entry per name (matched case- and space-insensitively).
router.get("/vendors", auth, checkPermission("pricelist", "view"), async (req, res) => {
  try {
    const [vendors, uploads, settings] = await Promise.all([
      purchasingVendors(),
      PriceListUpload.findAll({
        where: { isActive: true, status: "completed" },
        attributes: ["id", "vendorName", "originalName", "productCount", "createdAt"],
      }),
      PriceListVendorSetting.findAll({ attributes: ["normalizedVendorName", "vendorName", "columnMapping"] }),
    ]);
    const entries = new Map();
    const entryFor = (name) => {
      const key = normalizeName(name);
      if (!entries.has(key)) {
        entries.set(key, { name: displayName(name), inPurchasing: false, priceList: null, columnsSaved: false });
      }
      return entries.get(key);
    };
    vendors.filter(usable).forEach((v) => {
      const entry = entryFor(v.name);
      entry.name = displayName(v.name);
      entry.inPurchasing = true;
    });
    uploads.forEach((u) => {
      entryFor(u.vendorName).priceList = {
        id: u.id,
        originalName: u.originalName,
        productCount: u.productCount,
        createdAt: u.createdAt,
      };
    });
    settings.forEach((s) => {
      if (cleanMapping(s.columnMapping) && entries.has(s.normalizedVendorName)) {
        entries.get(s.normalizedVendorName).columnsSaved = true;
      }
    });
    const list = [...entries.values()].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
    res.json(list);
  } catch (error) {
    console.error("Error listing price list vendors:", error);
    res.status(500).json({ error: "Failed to load vendors" });
  }
});

// Brands found in the active lists, for the search filter.
router.get("/brands", auth, checkPermission("pricelist", "view"), async (req, res) => {
  try {
    const rows = await sequelize.query(
      `SELECT DISTINCT o.brand AS brand
         FROM priceListOffers o
         JOIN priceListUploads u ON u.id = o.priceListUploadId
        WHERE u.isActive = 1 AND u.status = 'completed' AND o.brand IS NOT NULL AND o.brand <> ''
        ORDER BY o.brand
        LIMIT 5000`,
      { type: QueryTypes.SELECT }
    );
    res.json(rows.map((r) => r.brand));
  } catch (error) {
    console.error("Error listing price list brands:", error);
    res.status(500).json({ error: "Failed to load brands" });
  }
});

/**
 * Find and compare. Products A to Z by the name their card shows (Dec 17, 2026), each with every matching vendor's offer,
 * cheapest first. Words must all appear (in UPC, brand, name or vendor); vendors and brand narrow it further.
 * Query: query, vendors[], brand, offset (how many products to skip). Answers SEARCH_CARDS products at a time:
 *   { total (matching offers), products (cards in all), limit, offset, nextOffset (null when these are the last), offers }
 */
router.get("/search", auth, checkPermission("pricelist", "view"), async (req, res) => {
  try {
    const query = sanitizeString(req.query.query);
    const vendors = toList(req.query.vendors);
    const brand = sanitizeString(req.query.brand);
    if (!query && vendors.length === 0 && !brand) {
      return res.json({ offers: [], total: 0, products: 0, limit: SEARCH_CARDS, offset: 0, nextOffset: null });
    }
    const offset = Math.max(0, Math.floor(Number(req.query.offset)) || 0);

    const tokens = normalizeName(query).split(" ").filter(Boolean);
    const conditions = tokens.map((token) => ({ searchText: { [Op.like]: `%${escapeLike(token)}%` } }));
    if (vendors.length > 0) conditions.push({ vendorName: { [Op.in]: vendors } });
    if (brand) conditions.push({ brand: { [Op.like]: `%${escapeLike(brand)}%` } });
    const onActiveList = (attributes) => [
      { model: PriceListUpload, as: "upload", required: true, where: { isActive: true, status: "completed" }, attributes },
    ];

    // The order needs every match (a card's name can come from our product); only this page's offers are read in full.
    const matching = await PriceListOffer.findAll({
      where: { [Op.and]: conditions },
      include: onActiveList([]),
      attributes: ["id", "vendorName", "upc", "brand", "productName", "price", "identityKey"],
      raw: true,
    });
    const cards = await stock.cardsByName({ sequelize, offers: matching });
    const pageIds = cards.slice(offset, offset + SEARCH_CARDS).flatMap((card) => card.offerIds);
    const found = new Map(
      (pageIds.length > 0
        ? await PriceListOffer.findAll({ where: { id: { [Op.in]: pageIds } }, include: onActiveList(["createdAt"]) })
        : []
      ).map((offer) => [offer.id, offer])
    );
    const offers = pageIds.map((id) => found.get(id)).filter(Boolean);

    const [matches, changes] = await Promise.all([
      stock.matchOffers({ sequelize, offers, withCost: await canSeeCost(req), withImage: true }),
      history.priceChanges({ sequelize, offers }),
    ]);
    res.json({
      total: matching.length,
      products: cards.length,
      limit: SEARCH_CARDS,
      offset,
      nextOffset: offset + SEARCH_CARDS < cards.length ? offset + SEARCH_CARDS : null,
      offers: offers.map((offer) => ({
        id: offer.id,
        vendorName: offer.vendorName,
        upc: offer.upc,
        brand: offer.brand,
        productName: offer.productName,
        price: Number(offer.price),
        availableQty: offer.availableQty,
        identityKey: offer.identityKey,
        listDate: offer.upload?.createdAt ?? null,
        priceChange: changes.get(offer.id) || null,
        linkId: matches.get(offer.id)?.linkId ?? null,
        ours: matches.get(offer.id)?.ours ?? [],
      })),
    });
  } catch (error) {
    console.error("Error searching price list offers:", error);
    res.status(500).json({ error: "Failed to search price lists" });
  }
});

/**
 * Price history for one search card. Query: keys[] (the card's vendor items, at most history.MAX_KEYS), upc (the
 * card's UPC), skus[] (our products on the card). What we paid comes only with the pricing permission.
 */
router.get("/history", auth, checkPermission("pricelist", "view"), async (req, res) => {
  try {
    const keys = toList(req.query.keys).map(sanitizeString).filter(Boolean);
    const skus = toList(req.query.skus).map(sanitizeString).filter(Boolean);
    if (keys.length > history.MAX_KEYS || skus.length > history.MAX_KEYS) {
      return res.status(400).json({ error: `Ask for at most ${history.MAX_KEYS} items at a time.` });
    }
    const upc = sanitizeString(req.query.upc) || null;
    if (keys.length === 0 && skus.length === 0 && !upc) return res.status(400).json({ error: "Say which item to show." });
    res.json(await history.historyFor({ sequelize, keys, upc, skus, withCost: await canSeeCost(req) }));
  } catch (error) {
    console.error("Error loading price history:", error);
    res.status(500).json({ error: "Failed to load the price history" });
  }
});

/** The Reorder list: our products to buy, each with the vendor offers for it. Query: weeks (1-26, default 4). */
router.get("/reorder", auth, checkPermission("pricelist", "view"), async (req, res) => {
  try {
    res.json(await stock.buildReorder({ sequelize, weeks: req.query.weeks, withCost: await canSeeCost(req) }));
  } catch (error) {
    console.error("Error building the reorder list:", error);
    res.status(500).json({ error: "Failed to build the reorder list" });
  }
});

/** How many products the Reorder list holds, for the tab's count: { weeks, total }. Query: weeks. */
router.get("/reorder/count", auth, checkPermission("pricelist", "view"), async (req, res) => {
  try {
    res.json(await stock.reorderCount({ sequelize, weeks: req.query.weeks }));
  } catch (error) {
    console.error("Error counting the reorder list:", error);
    res.status(500).json({ error: "Failed to count the reorder list" });
  }
});

/** Our products for the "Link to our product" picker. Query: query (SKU, UPC, brand or name). */
router.get("/products", auth, checkPermission("pricelist", "view"), async (req, res) => {
  try {
    const rows = await stock.findProducts({ sequelize, query: sanitizeString(req.query.query) });
    res.json({ products: rows.map((row) => stock.shapeProduct(row, { sales: new Map(), paid: new Map(), withCost: false })) });
  } catch (error) {
    console.error("Error looking up products for a price list link:", error);
    res.status(500).json({ error: "Failed to look up products" });
  }
});

/**
 * Link vendors' items to one of our products. Body: sku, and offerId (one item) or offerIds (every vendor's item on a
 * card that isn't matched, up to MAX_LINK_OFFERS). Each item's link is kept for its own vendor and replaces an
 * earlier link for that item. Items no longer on an active list are skipped; 404 when none is.
 */
router.post("/links", auth, checkPermission("pricelist", "edit"), async (req, res) => {
  try {
    const ids = [...new Set((Array.isArray(req.body.offerIds) ? req.body.offerIds : [req.body.offerId]).map(Number))].filter(
      (id) => Number.isInteger(id) && id > 0
    );
    if (ids.length > MAX_LINK_OFFERS) {
      return res.status(400).json({ error: `Link at most ${MAX_LINK_OFFERS} items at a time.` });
    }
    const sku = sanitizeString(req.body.sku);
    const offers =
      ids.length > 0
        ? await PriceListOffer.findAll({
            where: { id: { [Op.in]: ids } },
            include: [{ model: PriceListUpload, as: "upload", required: true, where: { isActive: true, status: "completed" }, attributes: [] }],
            order: [["id", "ASC"]],
          })
        : [];
    if (offers.length === 0) {
      return res.status(404).json({ error: `${ids.length > 1 ? "Those items are" : "That item is"} no longer on an active price list.` });
    }
    const product = sku ? await Products.findOne({ where: { sku }, attributes: ["sku", "brand", "itemName"] }) : null;
    if (!product) return res.status(404).json({ error: `No active product with SKU ${sku || "(blank)"}.` });

    const links = await sequelize.transaction(async (transaction) => {
      const saved = [];
      for (const offer of offers) {
        const values = {
          identityKey: offer.identityKey,
          normalizedVendorName: normalizeName(offer.vendorName),
          vendorName: offer.vendorName,
          productName: offer.productName,
          upc: offer.upc || null,
          sku: product.sku,
          linkedBy: req.user?.id || null,
        };
        // eslint-disable-next-line no-await-in-loop
        const existing = await PriceListProductLink.findOne({ where: { identityKey: offer.identityKey }, transaction });
        // eslint-disable-next-line no-await-in-loop
        saved.push(existing ? await existing.update(values, { transaction }) : await PriceListProductLink.create(values, { transaction }));
      }
      return saved;
    });
    const skipped = ids.length - offers.length;
    let message =
      offers.length === 1
        ? `Linked ${offers[0].vendorName}'s "${offers[0].productName}" to ${product.sku}.`
        : `Linked ${offers.length} vendors' items (${[...new Set(offers.map((o) => o.vendorName))].join(", ")}) to ${product.sku}.`;
    if (skipped > 0) message += ` ${skipped} no longer on an active list ${skipped === 1 ? "was" : "were"} skipped.`;
    const shaped = links.map((link) => ({ id: link.id, identityKey: link.identityKey, sku: link.sku }));
    res.json({ message, link: shaped[0], links: shaped });
  } catch (error) {
    console.error("Error linking a price list item:", error);
    res.status(500).json({ error: "Failed to link the item" });
  }
});

/** Remove a link made by hand; the item goes back to matching by UPC. */
router.delete("/links/:id", auth, checkPermission("pricelist", "edit"), async (req, res) => {
  try {
    const link = await PriceListProductLink.findByPk(Number(req.params.id));
    if (!link) return res.status(404).json({ error: "Link not found." });
    await link.destroy();
    res.json({ message: `Removed the link to ${link.sku}. The item is matched by UPC again.` });
  } catch (error) {
    console.error("Error removing a price list link:", error);
    res.status(500).json({ error: "Failed to remove the link" });
  }
});

/**
 * Upload a vendor's list. Body (multipart): file, vendorName, and optionally
 *   columnMapping — JSON { price, name, upc, qty, brand } confirmed in the column check; saved for the vendor;
 *   review=true — show the column check even when columns are saved.
 * Without a confirmed mapping the answer is { needsMapping: true, reason, preview } and nothing is saved:
 *   reason "first_upload" (no columns saved for this vendor yet), "columns_changed" (this file's headings differ
 *   from the saved ones), "not_detected" (no price column could be suggested), "review" (asked for).
 */
router.post(
  "/upload",
  auth,
  checkPermission("pricelist", "create"),
  upload.single("file"),
  async (req, res) => {
    const filePath = req.file ? req.file.path : null;
    let keepFile = false;
    try {
      if (!req.file) {
        return res.status(400).json({ error: "No file uploaded" });
      }
      let vendorName = displayName(req.body.vendorName);
      if (!vendorName) {
        return res.status(400).json({ error: "Vendor name is required" });
      }
      const normalized = normalizeName(vendorName);
      const review = req.body.review === "true";
      const explicitMapping = cleanMapping(parseJson(req.body.columnMapping));
      if (req.body.columnMapping && !explicitMapping) {
        return res.status(400).json({ error: "Choose the price column." });
      }

      // A vendor in the Purchasing list keeps that list's spelling and is linked to it.
      const match = (await purchasingVendors({ normalized })).find((v) => v.status !== "merged");
      const vendorId = match ? match.id : null;
      if (match) vendorName = displayName(match.name);

      const setting = await PriceListVendorSetting.findOne({ where: { normalizedVendorName: normalized } });
      const savedMapping = cleanMapping(setting ? setting.columnMapping : null);

      let workbook;
      try {
        workbook = readWorkbook(filePath);
      } catch (error) {
        return res.status(400).json({ error: "This file could not be read. Save it as .xlsx or .csv and try again." });
      }

      const askForColumns = (reason) =>
        res.status(200).json({ needsMapping: true, reason, vendorName, preview: previewWorkbook(workbook, { savedMapping }) });

      let mapping = explicitMapping;
      if (!mapping) {
        if (!savedMapping || review) {
          const preview = previewWorkbook(workbook, { savedMapping });
          let reason = "first_upload";
          if (review) reason = "review";
          else if (!preview.suggestions.price) reason = "not_detected";
          return res.status(200).json({ needsMapping: true, reason, vendorName, preview });
        }
        if (!previewWorkbook(workbook, { savedMapping }).savedFits) return askForColumns("columns_changed");
        mapping = savedMapping;
      }

      const { offers, tabs } = offersFromWorkbook(workbook, { vendorName, mapping });
      if (offers.length < 1) {
        if (explicitMapping) {
          return res.status(400).json({ error: "No items with a price were found using those columns." });
        }
        return askForColumns("columns_changed");
      }

      const userId = req.user?.id || null;
      const now = new Date();
      const result = await sequelize.transaction(async (transaction) => {
        const activeUploads = await PriceListUpload.findAll({
          where: { isActive: true },
          attributes: ["id", "vendorName", "filePath"],
          transaction,
        });
        const replaced = activeUploads.filter(isSameVendor(normalized));

        const uploadRecord = await PriceListUpload.create(
          {
            vendorName,
            fileName: req.file.filename,
            originalName: req.file.originalname,
            filePath,
            status: "completed",
            productCount: offers.length,
            uploadedBy: userId,
            isActive: true,
          },
          { transaction }
        );

        for (let i = 0; i < offers.length; i += INSERT_CHUNK) {
          // eslint-disable-next-line no-await-in-loop
          await PriceListOffer.bulkCreate(
            offers.slice(i, i + INSERT_CHUNK).map((offer) => ({ ...offer, priceListUploadId: uploadRecord.id })),
            { transaction }
          );
        }

        if (replaced.length > 0) {
          const replacedIds = replaced.map((item) => item.id);
          await PriceListOffer.destroy({ where: { priceListUploadId: { [Op.in]: replacedIds } }, transaction });
          await PriceListUpload.destroy({ where: { id: { [Op.in]: replacedIds } }, transaction });
        }

        const cart = await recheckVendorCart({
          normalized,
          vendorName,
          uploadId: uploadRecord.id,
          offers,
          userId,
          now,
          transaction,
        });

        const settingValues = { vendorName, normalizedVendorName: normalized };
        if (vendorId) settingValues.vendorId = vendorId;
        if (explicitMapping) {
          settingValues.columnMapping = explicitMapping;
          settingValues.columnsSavedAt = now;
          settingValues.columnsSavedBy = userId;
        }
        const current = await PriceListVendorSetting.findOne({
          where: { normalizedVendorName: normalized },
          transaction,
        });
        if (current) await current.update(settingValues, { transaction });
        else await PriceListVendorSetting.create(settingValues, { transaction });

        return {
          uploadRecord,
          cart,
          previousFiles: replaced.map((item) => item.filePath).filter(Boolean),
          replacedIds: replaced.map((item) => item.id),
        };
      });
      keepFile = true;

      result.previousFiles.forEach(removeFile);

      // Price history is written after the list is saved, so a history problem never stops an upload.
      await history.recordUpload({
        sequelize,
        uploadId: result.uploadRecord.id,
        uploadedAt: result.uploadRecord.createdAt,
        offers,
        previousUploadIds: result.replacedIds,
      });

      const usedTabs = tabs.filter((t) => t.items > 0);
      let message = `Uploaded ${offers.length} item${offers.length === 1 ? "" : "s"} for ${vendorName}`;
      message += usedTabs.length > 1 ? ` from ${usedTabs.length} tabs.` : ".";
      if (result.cart.priceChanged > 0) {
        message += ` ${result.cart.priceChanged} cart line${result.cart.priceChanged === 1 ? "" : "s"} changed price.`;
      }
      if (result.cart.missing > 0) {
        message += ` ${result.cart.missing} cart line${result.cart.missing === 1 ? " is" : "s are"} not on the new list.`;
      }

      const summary = await getCartSummary();
      res.json({
        message,
        upload: {
          id: result.uploadRecord.id,
          vendorName: result.uploadRecord.vendorName,
          originalName: result.uploadRecord.originalName,
          productCount: result.uploadRecord.productCount,
          createdAt: result.uploadRecord.createdAt,
        },
        tabs,
        cartCheck: result.cart,
        ...summary,
      });
    } catch (error) {
      console.error("Error uploading price list:", error);
      res.status(500).json({ error: error.message || "Failed to upload price list" });
    } finally {
      if (!keepFile) removeFile(filePath);
    }
  }
);

router.delete("/uploads/:id", auth, checkPermission("pricelist", "delete"), async (req, res) => {
  try {
    const uploadId = Number(req.params.id);
    const listUpload = await PriceListUpload.findByPk(uploadId);

    if (!listUpload || !listUpload.isActive) {
      return res.status(404).json({ error: "Active vendor pricelist not found." });
    }

    const normalized = normalizeName(listUpload.vendorName);
    const vendorCartCount = (await PriceListCartItem.findAll({ attributes: ["vendorName"] })).filter(
      isSameVendor(normalized)
    ).length;

    if (vendorCartCount > 0) {
      return res.status(409).json({
        error: `Cannot remove ${listUpload.vendorName} while that vendor still has items in the shared cart. Please clear or save those cart lines first.`,
      });
    }

    const { filePath } = listUpload;

    await sequelize.transaction(async (transaction) => {
      await PriceListOffer.destroy({
        where: { priceListUploadId: listUpload.id },
        transaction,
      });
      await listUpload.destroy({ transaction });
    });

    removeFile(filePath);
    await history.forgetUpload({ sequelize, uploadId: listUpload.id });

    const summary = await getCartSummary();
    res.json({
      message: `${listUpload.vendorName} pricelist removed.`,
      ...summary,
    });
  } catch (error) {
    console.error("Error deleting vendor pricelist:", error);
    res.status(500).json({ error: "Failed to delete vendor pricelist" });
  }
});

router.post("/cart/items", auth, checkPermission("pricelist", "edit"), async (req, res) => {
  try {
    const offerId = Number(req.body.offerId);
    const requestedQuantity = Math.max(1, Number(req.body.quantity) || 1);

    const offer = await PriceListOffer.findByPk(offerId, {
      include: [
        {
          model: PriceListUpload,
          as: "upload",
          required: true,
          where: { isActive: true, status: "completed" },
        },
      ],
    });

    if (!offer) {
      return res.status(404).json({ error: "Offer not found in the active price lists." });
    }

    const result = await sequelize.transaction((transaction) =>
      addOfferToCart({ offer, requestedQuantity, userId: req.user?.id || null, transaction })
    );

    const summary = await getCartSummary();
    res.json({
      message: "Item added to cart.",
      warning: result.warning || null,
      ...summary,
    });
  } catch (error) {
    console.error("Error adding item to cart:", error);
    res.status(500).json({ error: "Failed to add item to cart" });
  }
});

const BULK_LIMIT = 500;

/**
 * Adds many offers at once (the Reorder tab's "Add selected"): body { items: [{ offerId, quantity }] }.
 * All lines go in together or none do. An offer no longer on an active list (its vendor uploaded a new one since the
 * page loaded) is skipped and named in the answer; quantities above what the vendor has are capped, as for one item.
 */
router.post("/cart/items/bulk", auth, checkPermission("pricelist", "edit"), async (req, res) => {
  try {
    const raw = Array.isArray(req.body.items) ? req.body.items : [];
    if (raw.length === 0) return res.status(400).json({ error: "Nothing to add: tick at least one row." });
    if (raw.length > BULK_LIMIT) return res.status(400).json({ error: `Add at most ${BULK_LIMIT} lines at a time.` });

    // The same offer twice adds up.
    const wanted = new Map();
    for (const item of raw) {
      const offerId = Number(item?.offerId);
      const quantity = Math.floor(Number(item?.quantity));
      if (!Number.isInteger(offerId) || offerId < 1 || !Number.isFinite(quantity) || quantity < 1) {
        return res.status(400).json({ error: "Each line needs an item and a quantity of at least 1." });
      }
      wanted.set(offerId, (wanted.get(offerId) || 0) + quantity);
    }

    const offers = await PriceListOffer.findAll({
      where: { id: [...wanted.keys()] },
      include: [{ model: PriceListUpload, as: "upload", required: true, where: { isActive: true, status: "completed" } }],
      order: [["id", "ASC"]],
    });
    const skipped = [...wanted.keys()].filter((id) => !offers.some((offer) => offer.id === id));
    if (offers.length === 0) {
      return res.status(404).json({ error: "None of these items are on an active price list any more. Reload the page and try again." });
    }

    const capped = await sequelize.transaction(async (transaction) => {
      const names = [];
      for (const offer of offers) {
        const { warning } = await addOfferToCart({ offer, requestedQuantity: wanted.get(offer.id), userId: req.user?.id || null, transaction });
        if (warning) names.push(`${offer.productName} (${offer.vendorName} has ${offer.availableQty})`);
      }
      return names;
    });

    const vendorCount = new Set(offers.map((offer) => normalizeName(offer.vendorName))).size;
    const warnings = [];
    if (capped.length) warnings.push(`Capped to what the vendor has: ${capped.join("; ")}.`);
    if (skipped.length) {
      warnings.push(`${skipped.length} ${skipped.length === 1 ? "item is" : "items are"} no longer on an active price list and ${skipped.length === 1 ? "was" : "were"} not added. Reload the page to see the new list.`);
    }
    const summary = await getCartSummary();
    res.json({
      message: `Added ${offers.length} ${offers.length === 1 ? "line" : "lines"} from ${vendorCount} ${vendorCount === 1 ? "vendor" : "vendors"} to the cart.`,
      warning: warnings.length ? warnings.join(" ") : null,
      added: offers.length,
      skipped,
      ...summary,
    });
  } catch (error) {
    console.error("Error adding items to cart:", error);
    res.status(500).json({ error: "Failed to add the items to the cart" });
  }
});

router.patch("/cart/items/:id", auth, checkPermission("pricelist", "edit"), async (req, res) => {
  try {
    const itemId = Number(req.params.id);
    const requestedQuantity = Math.max(1, Number(req.body.quantity) || 1);
    const item = await PriceListCartItem.findByPk(itemId);

    if (!item) {
      return res.status(404).json({ error: "Cart item not found." });
    }

    const { quantity, warning } = capQuantity(requestedQuantity, item.availableQty);
    item.quantity = quantity;
    item.lastUpdatedBy = req.user?.id || null;
    await item.save();

    const summary = await getCartSummary();
    res.json({
      message: "Cart item updated.",
      warning: warning || null,
      ...summary,
    });
  } catch (error) {
    console.error("Error updating cart item:", error);
    res.status(500).json({ error: "Failed to update cart item" });
  }
});

router.delete("/cart/items/:id", auth, checkPermission("pricelist", "edit"), async (req, res) => {
  try {
    const itemId = Number(req.params.id);
    const item = await PriceListCartItem.findByPk(itemId);
    if (!item) {
      return res.status(404).json({ error: "Cart item not found." });
    }
    await item.destroy();

    const summary = await getCartSummary();
    res.json({
      message: "Cart item deleted.",
      ...summary,
    });
  } catch (error) {
    console.error("Error deleting cart item:", error);
    res.status(500).json({ error: "Failed to delete cart item" });
  }
});

router.delete("/cart/clear", auth, checkPermission("pricelist", "edit"), async (req, res) => {
  try {
    await PriceListCartItem.destroy({ where: {}, truncate: true });

    const summary = await getCartSummary();
    res.json({
      message: "Cart cleared.",
      ...summary,
    });
  } catch (error) {
    console.error("Error clearing price list cart:", error);
    res.status(500).json({ error: "Failed to clear cart" });
  }
});

router.get("/cart/export", auth, checkPermission("pricelist", "view"), async (req, res) => {
  try {
    const cartItems = await PriceListCartItem.findAll({
      order: [
        ["vendorName", "ASC"],
        ["productName", "ASC"],
      ],
    });

    if (cartItems.length < 1) {
      return res.status(400).json({ error: "Cart is empty." });
    }

    const grouped = cartItems.reduce((acc, item) => {
      if (!acc[item.vendorName]) {
        acc[item.vendorName] = [];
      }
      acc[item.vendorName].push(item);
      return acc;
    }, {});

    const zip = new JSZip();

    Object.entries(grouped).forEach(([vendorName, items]) => {
      const rows = items.map((item) => ({
        UPC: item.upc || "",
        BRAND: item.brand || "",
        NAME: item.productName,
        PRICE: Number(item.price || 0),
        AVAILABLE: item.availableQty === null || item.availableQty === undefined ? "" : item.availableQty,
        ORDER_QTY: Number(item.quantity || 0),
      }));
      const workbook = xlsx.utils.book_new();
      const worksheet = xlsx.utils.json_to_sheet(rows);
      xlsx.utils.book_append_sheet(workbook, worksheet, "Order");
      const fileBuffer = xlsx.write(workbook, { type: "buffer", bookType: "xlsx" });
      const safeVendorName = vendorName.replace(/[\\/:*?"<>|]/g, "-");
      zip.file(`${safeVendorName}.xlsx`, fileBuffer);
    });

    const zipBuffer = await zip.generateAsync({ type: "nodebuffer" });
    const today = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename=\"pricelist-cart-${today}.zip\"`);
    res.send(zipBuffer);
  } catch (error) {
    console.error("Error exporting cart:", error);
    res.status(500).json({ error: "Failed to export cart" });
  }
});

module.exports = router;
