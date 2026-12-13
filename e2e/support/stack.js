"use strict";

// Starts the whole app for browser tests: a fresh *_test database, the real backend (backend/index.js) in a
// child process with every side effect off, and a production build of the frontend served locally.
// Nothing here can reach production: the database is local and named *_test (refused otherwise), outbound
// network, email and jobs are off in the backend, and the backend gets only the variables set below.

const path = require("path");
const fs = require("fs");
const os = require("os");
const http = require("http");
const net = require("net");
const { spawn, spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..", "..");
const BACKEND = path.join(ROOT, "backend");
const FRONTEND = path.join(ROOT, "frontend", "inventory-helper");

// The backend's test harness validates TEST_DATABASE_URL (local, *_test) and sets DB_* and side-effect switches.
const env = require(path.join(BACKEND, "test", "support", "env.js"));
const { prepareDatabase, loadModels } = require(path.join(BACKEND, "test", "support", "db.js"));

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const waitForHttp = async (url, { timeout = 60000 } = {}) => {
  const end = Date.now() + timeout;
  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const r = await fetch(url);
      if (r.ok) return;
    } catch (e) {
      /* not up yet */
    }
    if (Date.now() > end) throw new Error(`${url} did not come up`);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 300));
  }
};

const buildFrontend = (apiBase, outDir) => {
  const r = spawnSync(process.platform === "win32" ? "npx.cmd" : "npx", ["vite", "build", "--outDir", outDir, "--emptyOutDir"], {
    cwd: FRONTEND,
    // Built exactly as production builds it (NODE_ENV=production), not with the test runner's NODE_ENV.
    env: { ...process.env, NODE_ENV: "production", VITE_API_BASE_URL: apiBase, VITE_APP_BUILD_ID: "e2e" },
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (r.status !== 0) throw new Error(`Frontend build failed:\n${r.stdout}\n${r.stderr}`);
};

const serveStatic = (dir, port) =>
  new Promise((resolve) => {
    const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".json": "application/json", ".woff2": "font/woff2" };
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(req.url.split("?")[0]);
      let file = path.join(dir, urlPath);
      if (!file.startsWith(dir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dir, "index.html"); // SPA fallback
      res.writeHead(200, { "content-type": types[path.extname(file)] || "application/octet-stream" });
      fs.createReadStream(file).pipe(res);
    });
    server.listen(port, "127.0.0.1", () => resolve(server));
  });

/**
 * start({ seed, host, backendEnv }) → { apiUrl, appUrl, db, stop }. `seed(db)` runs after the database is reset and
 * before the backend starts. `host` is the name the browser uses for both servers (default 127.0.0.1; "localhost" for
 * security keys, which need a site name, not an address); they always listen on 127.0.0.1. `backendEnv` adds variables
 * for the backend (for example MFA_ENFORCEMENT).
 */
const start = async ({ seed, host = "127.0.0.1", backendEnv: extraEnv = {} } = {}) => {
  await prepareDatabase();
  const db = loadModels();
  if (seed) await seed(db);

  const apiPort = await freePort();
  const appPort = await freePort();
  const apiUrl = `http://${host}:${apiPort}`;
  const appUrl = `http://${host}:${appPort}`;
  const apiLocal = `http://127.0.0.1:${apiPort}`;

  const outDir = path.join(ROOT, "e2e", ".build", "dist");
  buildFrontend(apiUrl, outDir);

  // Documents uploaded by the tests go to a temporary folder, never into the project's uploads folder.
  const docsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "e2e-purchasing-docs-"));
  const backendEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    NODE_PATH: process.env.NODE_PATH,
    NODE_ENV: "test",
    PORT: String(apiPort),
    DATABASE_URL: env.url,
    DB_HOST: env.host,
    DB_NAME: env.database,
    DB_USERNAME: env.user,
    DB_PASSWORD: env.password,
    INVENTOZ_SIDE_EFFECTS: "off",
    JWT_SECRET: process.env.JWT_SECRET,
    JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
    CORS_ORIGIN: appUrl,
    APP_BUILD_ID: "e2e",
    PURCHASING_FLAG_CACHE_MS: "0",
    PURCHASING_AUTHORITY_CACHE_MS: "0",
    PURCHASING_DOCUMENT_ROOT: docsRoot,
    // Security keys answer only for the page's own site (checkpoint 1).
    WEBAUTHN_ORIGINS: appUrl,
    WEBAUTHN_RP_ID: host,
    ...(process.env.PURCHASING_ENCRYPTION_KEY ? { PURCHASING_ENCRYPTION_KEY: process.env.PURCHASING_ENCRYPTION_KEY } : {}),
    ...extraEnv,
  };
  const logs = [];
  const backend = spawn(process.execPath, ["index.js"], { cwd: BACKEND, env: backendEnv, stdio: ["ignore", "pipe", "pipe"] });
  backend.stdout.on("data", (d) => logs.push(d.toString()));
  backend.stderr.on("data", (d) => logs.push(d.toString()));
  await waitForHttp(`${apiLocal}/health`);
  // The schema guard runs after the database connects; wait until Purchasing answers (401 without login).
  for (let i = 0; i < 100; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const r = await fetch(`${apiLocal}/api/purchasing/features`).catch(() => null);
    if (r && r.status === 401) break;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((res) => setTimeout(res, 200));
  }
  const server = await serveStatic(outDir, appPort);

  const stop = async () => {
    backend.kill();
    await new Promise((r) => server.close(r));
    await db.sequelize.close();
    fs.rmSync(docsRoot, { recursive: true, force: true });
  };
  return { apiUrl, appUrl, db, logs, stop };
};

/** Logs in through the real login page. */
const login = async (page, appUrl, { email, password }) => {
  await page.goto(`${appUrl}/login`);
  await page.waitForText("Sign in");
  await page.fill("Email Address", email);
  await page.fill("Password", password);
  await page.clickText("Sign In", { exact: true });
  await page.waitFor("!location.pathname.startsWith('/login')", { label: "leave the login page" });
};

module.exports = { start, login };
