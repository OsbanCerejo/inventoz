const express = require("express");
const app = express();
app.set('trust proxy', true);
const cors = require("cors");
require("dotenv").config();
// Must run before any cron file, mailer or marketplace client is loaded. Does nothing unless an
// INVENTOZ_* switch is set (local development, tests, restore rehearsal). See core/runtime/sideEffectGuard.js.
require("./core/runtime/sideEffectGuard").install();
const { Sequelize } = require("sequelize");
const db = require("./models");
const schemaGuard = require("./core/schema/schemaGuard");
const stockUpdateCron = require("./cron/stockUpdate");
const orderProcessingCron = require("./cron/orderProcessing");
const invoiceTrackerPaymentReminderCron = require("./cron/invoiceTrackerPaymentReminders");
const customerServiceOverdueCron = require("./cron/customerServiceOverdue");
const tiktokAnalyticsSummaryCron = require("./cron/tiktokAnalyticsSummary");
const purchasingControlsCron = require("./cron/purchasingControls");
const skuChangeFollowUpCron = require("./cron/skuChangeFollowUp");
// Security history: nightly check that no entry was edited or removed (checkpoint 1).
const securityHistoryCheckCron = require("./cron/securityHistoryCheck");
const tiktokAnalyticsSummary = require("./Services/TikTokAnalyticsSummary");
const { aggregateSalesSummary } = require("./cron/salesSummary");
const path = require("path");
const { installAsyncErrors, answerAsyncErrors } = require("./core/http/asyncErrors");
const { zipAnswers } = require("./core/http/zipAnswers");

// A request that fails unexpectedly answers "try again" instead of stopping the server (core/http/asyncErrors.js).
installAsyncErrors();

app.use(express.json({ limit: '5mb' }));

const validateCriticalEnv = () => {
  if (process.env.NODE_ENV !== "production") return;
  const requiredVars = ["JWT_SECRET", "JWT_REFRESH_SECRET"];
  const missing = requiredVars.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    throw new Error(`Missing required production env variables: ${missing.join(", ")}`);
  }
};

validateCriticalEnv();

// CORS configuration for allowed domains
// The list lives in utils/allowedOrigins.js (the sign-in routes check the staff-app part of it too).
const allowedOrigins = require("./utils/allowedOrigins").allowedOrigins();

const allowedOriginSet = new Set(allowedOrigins);

const corsOptions = {
  origin: (origin, callback) => {
    // Allow non-browser requests or same-origin requests with no Origin header
    if (!origin) {
      return callback(null, true);
    }

    if (allowedOriginSet.has(origin)) {
      return callback(null, true);
    }

    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'],
  // Idempotency-Key: Purchasing commands and receipts replay instead of running twice when retried.
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin', 'Idempotency-Key'],
  optionsSuccessStatus: 204,
};

app.use(cors(corsOptions));
app.options('*', cors(corsOptions));

// JSON answers go out zipped to browsers that accept it. ZIP_ANSWERS=off turns it off (core/http/zipAnswers.js).
app.use(zipAnswers());

// Permissions redesign, checkpoints 2 and 3: the new access rules. Shadow mode watches each finished request and
// counts where the new rules would answer differently (off until the owner turns it on; it never changes an answer).
// The owner's Access review, Roles and Security history are at /api/access. The switch (checkpoint 3) lets the new
// rules decide for the people the owner switches over; today's checks decide for everyone else (Off at deploy).
const access = require("./core/access").createAccess({
  purchasing: require("./modules/purchasing").featureFlags,
  opexLevelOf: require("./modules/opex").levelOf,
});
app.use(access.shadow.middleware);

// Database connection is handled in models/index.js
const sequelize = db.sequelize;

// Authentication routes
const authRouter = require("./routes/auth");
app.use("/auth", authRouter);

//Routers
const productRouter = require("./routes/Products");
app.use("/products", productRouter);

const productDetailsRouter = require("./routes/ProductDetails");
app.use("/productDetails", productDetailsRouter);

const inboundRouter = require("./routes/Inbound");
app.use("/inbound", inboundRouter);

const salesRouter = require("./routes/Sales");
app.use("/sales", salesRouter);

const brandsRouter = require("./routes/Brands");
app.use("/brands", brandsRouter);

const ordersRouter = require("./routes/Orders");
app.use("/orders", ordersRouter);

const sephoraRouter = require("./routes/Sephora");
app.use("/sephora", sephoraRouter);

const logsRouter = require("./routes/Logs");
app.use("/logs", logsRouter);

const listingsRouter = require("./routes/Listings");
app.use("/listings", listingsRouter);

const ebayApiRouter = require("./routes/EbayAPI");
app.use("/ebayAPI", ebayApiRouter);

const ebayOrdersRouter = require("./routes/EbayOrders");
app.use("/ebayOrders", ebayOrdersRouter);

const whatnotRouter = require("./routes/whatnot");
app.use("/whatnot", whatnotRouter);

const whatnotFulfillmentRouter = require("./routes/whatnotFulfillment");
app.use("/whatnot/fulfillment", whatnotFulfillmentRouter);

const whatnotAnalyticsRouter = require("./routes/whatnotAnalytics");
app.use("/whatnot/analytics", whatnotAnalyticsRouter);

const tiktokAnalyticsRouter = require("./routes/tiktokAnalytics");
app.use("/tiktok/analytics", tiktokAnalyticsRouter);

const tiktokRouter = require("./routes/tiktok");
app.use("/tiktok", tiktokRouter);

const tiktokFulfillmentRouter = require("./routes/tiktokFulfillment");
app.use("/tiktok/fulfillment", tiktokFulfillmentRouter);

const priceListRouter = require("./routes/priceList");
app.use("/api/price-list", priceListRouter);

const usersRouter = require("./routes/Users");
app.use("/api/users", usersRouter);

const barcodeScanRouter = require("./routes/BarcodeScan");
app.use("/api/barcode-scan", barcodeScanRouter);

const productVendorPricesRouter = require("./routes/ProductVendorPrices");
app.use("/product-vendor-prices", productVendorPricesRouter);

const invoiceTrackerRouter = require("./routes/InvoiceTracker");
app.use("/invoice-tracker", invoiceTrackerRouter);

const hbaOrdersRouter = require("./routes/HbaOrders");
app.use("/hba-orders", hbaOrdersRouter);

const hbaAnalyticsRouter = require("./routes/HbaAnalytics");
app.use("/hba-analytics", hbaAnalyticsRouter);

const customerServiceRouter = require("./routes/CustomerService");
app.use("/customer-service", customerServiceRouter);

const operationsCostRouter = require("./routes/OperationsCost");
app.use("/operations-cost", operationsCostRouter);

const fragranceNotesRouter = require("./routes/FragranceNotes");
app.use("/fragrance-notes", fragranceNotesRouter);

const skuMergeRouter = require("./routes/SkuMerge");
app.use("/sku-merge", skuMergeRouter);

// Change a SKU everywhere: the owner only (docs/sku-change/SKU-CHANGE-PLAN.md)
const skuChangeRouter = require("./routes/SkuChange");
app.use("/sku-changes", skuChangeRouter);

const checklistRouter = require("./routes/Checklist");
app.use("/api/checklist", checklistRouter);

// Returns: customer returns coming back into the warehouse (docs/returns/RETURNS-PLAN.md)
const returnsRouter = require("./routes/Returns");
app.use("/returns", returnsRouter);

// Purchasing (new section, separate from the Invoice Tracker). Every route checks the schema guard,
// its feature flag and the user's permission on the server. All areas start off.
const purchasing = require("./modules/purchasing");
app.use("/api/purchasing", purchasing.router);

// Operating Expenses (new; the old /operations-cost module is unchanged). Every route checks the schema guard and the
// module's own access list, which admins don't bypass. Closed to everyone until its owner is added (docs/opex/GO-LIVE.md).
app.use("/api/opex", require("./modules/opex").router);

// Access review (checkpoint 2): owner only; everything saved there is a draft until checkpoint 3.
app.use("/api/access", access.router);

// Count what fetches /uploads (folder, referring site, kind of client, status; no IPs or user ids) so the
// owner can see 14 days of use before /uploads stops being public (R1.1). Never affects a request.
// UPLOADS_ACCESS_COUNTS=off turns it off. Reading the counts: docs/purchasing/runbooks/uploads-access.md.
if (process.env.UPLOADS_ACCESS_COUNTS !== 'off') {
  const uploadsAccess = require("./core/uploadsAccess").createUploadsAccessCounter({ sequelize: db.sequelize }).start();
  app.use('/uploads', uploadsAccess.middleware);
}

// /uploads is closed (R1.1, Phase 0 security): files are opened only through signed-in routes. Everything here answers
// 404 except folders named in UPLOADS_PUBLIC_FOLDERS (never the financial ones). See core/uploadsAccess/closedUploads.js.
{
  const { mountClosedUploads, publicFoldersFrom } = require("./core/uploadsAccess/closedUploads");
  const { publicFolders } = mountClosedUploads(app, {
    uploadsDir: path.join(__dirname, 'uploads'),
    publicFolders: publicFoldersFrom(process.env.UPLOADS_PUBLIC_FOLDERS),
  });
  if (publicFolders.length) console.log(`/uploads: still public folders: ${publicFolders.join(", ")}`);
}
app.use(express.static(path.join(__dirname, 'public', 'hba-site')));
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'hba-site', 'index.html'));
});
app.get('/hba-site', (req, res) => {
  res.redirect(301, '/');
});
app.get('/hba-site/*', (req, res) => {
  res.redirect(301, '/');
});

// Health check endpoint (no database required)
app.get('/health', (req, res) => {
  res.json({ 
    status: 'OK',
    timestamp: new Date().toISOString(),
    environment: process.env.NODE_ENV || 'development',
    buildId: process.env.APP_BUILD_ID || process.env.SOURCE_VERSION || process.env.npm_package_version || "development",
  });
});

app.get('/meta/version', (req, res) => {
  res.json({
    buildId: process.env.APP_BUILD_ID || process.env.SOURCE_VERSION || process.env.npm_package_version || "development",
    environment: process.env.NODE_ENV || 'development',
    timestamp: new Date().toISOString(),
  });
});

// Test endpoint for CORS debugging
app.get('/test-cors', (req, res) => {
  res.json({ 
    message: 'CORS test successful',
    timestamp: new Date().toISOString(),
    origin: req.headers.origin
  });
});

// After the last route: answers requests that failed unexpectedly (see installAsyncErrors above).
app.use(answerAsyncErrors);

// Start server even if database connection fails
const startServer = () => {
  // Use a single, predictable port; configure this in EasyPanel
  const port = Number(process.env.PORT) || 3000;

  console.log(`Environment variables:`);
  console.log(`- PORT: ${process.env.PORT || 'not set'}`);
  console.log(`- NODE_ENV: ${process.env.NODE_ENV || 'not set'}`);
  console.log(`- DB_HOST: ${process.env.DB_HOST || 'not set'}`);
  console.log(`Attempting to start server on port ${port}...`);

  const server = app
    .listen(port, '0.0.0.0', () => {
      console.log(`✅ Server is running on port ${port}`);
      console.log(`Environment: ${process.env.NODE_ENV || 'development'}`);
      console.log(`Server URL: http://0.0.0.0:${port}`);
      // Checkpoint 3: a person switched over to the new rules is refused any route without a rule (fail closed). The
      // tests keep that list empty; this says so at start-up too.
      try {
        const { listRoutes } = require("./core/access/routeTable");
        const routePolicies = require("./core/access/routePolicies");
        const missing = listRoutes(app).filter((r) => !routePolicies.get(r.key)).map((r) => r.key);
        console.log(
          missing.length
            ? `Access rules: ${missing.length} route(s) have no rule; switched people are refused them: ${missing.join(", ")}`
            : `Access rules: every route has a rule. Switch: ${String(process.env.ACCESS_ENFORCE || "").toLowerCase() === "off" ? "forced off (ACCESS_ENFORCE=off)" : "as set on the Access review page"}.`
        );
      } catch (error) {
        console.error("Access rules check failed:", error.message);
      }
    })
    .on('error', (err) => {
      console.error('Server error:', err);
      process.exit(1);
    });

  // Handle graceful shutdown
  process.on('SIGTERM', () => {
    console.log('SIGTERM received, shutting down gracefully...');
    server.close(() => {
      console.log('Server closed');
      process.exit(0);
    });
  });

  process.on('SIGINT', () => {
    console.log('SIGINT received, shutting down gracefully...');
    server.close(() => {
      console.log('Server closed');
      process.exit(0);
    });
  });
};

// Try to connect to database, but start server regardless
sequelize
  .authenticate()
  .then(() => {
    console.log("Connection to Database has been established successfully.");
    // The schema guard replaces sequelize.sync(): it never creates or alters tables. Migrations are
    // applied by the owner as an explicit step (docs/purchasing/runbooks/migrations.md). Legacy
    // features run either way; Purchasing routes answer 503 while the schema is not current.
    return schemaGuard.check(db.sequelize, { models: db });
  })
  .then((schemaReport) => {
    console.log(`Schema guard: ${schemaGuard.describe(schemaReport)}`);
    // Initialize cron jobs
    console.log("Initializing cron jobs...");
    // stockUpdateCron;
    // orderProcessingCron;
    // invoiceTrackerPaymentReminderCron;
    customerServiceOverdueCron;
    tiktokAnalyticsSummaryCron;
    purchasingControlsCron;
    skuChangeFollowUpCron;

    // Channel-independent notifications (core/notifications). Off unless explicitly switched on, and never
    // in an environment where INVENTOZ_JOBS or INVENTOZ_SIDE_EFFECTS is off. Existing reminder emails are
    // unaffected either way.
    if (require("./core/runtime/sideEffectGuard").status().jobs && process.env.NOTIFICATIONS_WORKER === "on") {
      require("./core/notifications").createNotificationService({ sequelize: db.sequelize }).startWorker();
      console.log("Notifications worker started");
    }

    // Bring the TikTok analytics summary tables up to date (builds them on the first start after
    // the migration). Waits 2 minutes so it does not overlap the startup sales summary; opening an
    // analytics page earlier starts it right away.
    setTimeout(() => { tiktokAnalyticsSummary.ensureFresh(); }, 2 * 60 * 1000);

    // Run sales summary aggregation once on startup, then nightly at 2AM
    aggregateSalesSummary();

    startServer();
  })
  .catch((err) => {
    console.error("Unable to connect to the database:", err);
    console.log("Starting server without database connection...");
    startServer();
  });
