"use strict";

// Helpers for the Purchasing browser tests: users and permissions, feature flags and write authority (all by SQL
// on the throw-away *_test database), an API client that signs in like the app, and page actions the generic
// browser helper doesn't have (native selects, the vendor picker, file uploads, downloads, screenshots).
// Every name, number and file here is invented.

const path = require("path");
const fs = require("fs");

// Screenshots go to E2E_SCREENSHOTS when set (for example a scratch folder), else next to the e2e build.
const SHOTS = process.env.E2E_SCREENSHOTS || path.join(__dirname, "..", ".build", "screenshots");

/** Creates a user and grants the listed permission keys (UserPermissions rows, as the admin screen does). */
const createUser = async (db, { name, email, password, role = "listing", grants = [] }) => {
  const username = email.split("@")[0].replace(/[^a-z0-9_]/gi, "_");
  const user = await db.User.create({ name, username, email, password, role, isActive: true });
  await grant(db, user.id, grants);
  return user;
};

const grant = async (db, userId, keys) => {
  for (const key of keys) {
    // eslint-disable-next-line no-await-in-loop
    const [rows] = await db.sequelize.query("SELECT id FROM Permissions WHERE `key` = ?", { replacements: [key] });
    if (!rows.length) throw new Error(`Unknown permission ${key}`);
    // eslint-disable-next-line no-await-in-loop
    await db.sequelize.query("INSERT INTO UserPermissions (userId, permissionId, allowed, createdAt, updatedAt) VALUES (?, ?, 1, NOW(), NOW())", {
      replacements: [userId, rows[0].id],
    });
  }
};

/** Turns areas (or the vendor_banking capability) on for everyone permitted. */
const setFlags = (db, areas, mode = "write", audience = "permitted") =>
  db.sequelize.query("UPDATE purchasingFeatureFlags SET mode = :mode, audience = :audience WHERE area IN (:areas)", { replacements: { mode, audience, areas } });

/** Moves money writes to Purchasing ("service") or back to the Invoice Tracker ("legacy_route"). Test database only. */
const setAuthority = (db, owner, types = ["payments.record", "credits.refunds_holds"]) =>
  db.sequelize.query("UPDATE purchasingAuthority SET owner = :owner WHERE writeType IN (:types)", { replacements: { owner, types } });

/** Signs in through the real login route and returns a small client for the API's own answers. */
const apiClient = async (apiUrl, { email, password }) => {
  const res = await fetch(`${apiUrl}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  if (!res.ok) throw new Error(`login failed for ${email}: ${res.status}`);
  const { token } = await res.json();
  const call = async (method, p, body, headers = {}) => {
    const r = await fetch(`${apiUrl}${p}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const type = r.headers.get("content-type") || "";
    const data = type.includes("json") ? await r.json() : await r.text();
    return { status: r.status, body: data, headers: r.headers };
  };
  const ok = async (method, p, body, headers) => {
    const r = await call(method, p, body, headers);
    if (r.status >= 400) throw new Error(`${method} ${p} → ${r.status} ${JSON.stringify(r.body)}`);
    return r.body;
  };
  return {
    token,
    call,
    get: (p) => ok("GET", `/api/purchasing${p}`),
    post: (p, body, headers) => ok("POST", `/api/purchasing${p}`, body, headers),
    raw: (method, p, body, headers) => call(method, `/api/purchasing${p}`, body, headers),
    /** Calls outside /api/purchasing (the Invoice Tracker). */
    app: (method, p, body) => ok(method, p, body),
  };
};

/** The way the screens format cents (UI kit formatCents): $1,234.50, negatives with a true minus sign. */
const money = (cents) => {
  const abs = Math.abs(cents);
  return `${cents < 0 ? "−" : ""}$${Math.floor(abs / 100).toLocaleString("en-US")}.${String(abs % 100).padStart(2, "0")}`;
};

const js = (s) => JSON.stringify(s);

/** Chooses an option of the native select whose label is `label` (by option text, or value). */
const select = async (page, label, optionText) => {
  const ok = await page.evaluate(`(() => {
    const want = ${js(label)}, opt = ${js(optionText)};
    const l = [...document.querySelectorAll('label')].find((x) => x.innerText.trim().replace(/\\s*\\*$/, '') === want && x.htmlFor);
    const el = l && document.getElementById(l.htmlFor);
    if (!el || el.tagName !== 'SELECT') return 'no select';
    const o = [...el.options].find((x) => x.text.trim() === opt || x.value === opt) || [...el.options].find((x) => x.text.includes(opt));
    if (!o) return 'no option: ' + [...el.options].map((x) => x.text).join(' | ');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, o.value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true; })()`);
  if (ok !== true) throw new Error(`select "${label}" → "${optionText}": ${ok}`);
};

/** Types into the vendor picker (an autocomplete) and picks the vendor whose name starts the option text. */
const pickVendor = async (page, label, name) => {
  await page.fill(label, name.slice(0, Math.min(name.length, 12)));
  await page.waitFor(`[...document.querySelectorAll('[role=option]')].some((o) => o.innerText.startsWith(${js(name)}))`, { label: `vendor option ${name}` });
  const ok = await page.evaluate(`(() => { const o = [...document.querySelectorAll('[role=option]')].find((x) => x.innerText.startsWith(${js(name)})); if (!o) return false; o.click(); return true; })()`);
  if (!ok) throw new Error(`No vendor option ${name}`);
  await page.waitFor(`[...document.querySelectorAll('input')].some((i) => i.value.startsWith(${js(name)}))`, { label: `vendor ${name} chosen` });
};

/** Puts an invented file into the file input with this aria-label (as if chosen in the file dialog). */
const chooseFile = async (page, inputLabel, { name, type, content }) => {
  const ok = await page.evaluate(`(() => {
    const input = document.querySelector('input[type=file][aria-label=' + ${js(js(inputLabel))} + ']');
    if (!input) return false;
    const dt = new DataTransfer();
    dt.items.add(new File([${js(content)}], ${js(name)}, { type: ${js(type)} }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return true; })()`);
  if (!ok) throw new Error(`No file input ${inputLabel}`);
};

/**
 * Records files the page hands to the browser (saveBlob/openBlob make an object URL from a Blob). After an
 * export or "Open", `downloads(page)` returns [{ type, text }] for each Blob.
 */
const captureDownloads = (page) =>
  page.evaluate(`(() => {
    if (window.__e2eDownloads) { window.__e2eDownloads.length = 0; return true; }
    window.__e2eDownloads = [];
    const make = URL.createObjectURL.bind(URL);
    URL.createObjectURL = (blob) => { const entry = { type: blob.type, text: null }; window.__e2eDownloads.push(entry); blob.text().then((t) => { entry.text = t; }); return make(blob); };
    window.open = () => null;
    HTMLAnchorElement.prototype.click = function () { window.__e2eLastDownloadName = this.download || null; };
    return true; })()`);
const downloads = async (page, count = 1) => {
  await page.waitFor(`window.__e2eDownloads && window.__e2eDownloads.length >= ${count} && window.__e2eDownloads.every((d) => d.text !== null)`, { label: "download" });
  return page.evaluate("window.__e2eDownloads.map((d) => ({ type: d.type, text: d.text, name: window.__e2eLastDownloadName }))");
};

const shot = async (page, name) => {
  const file = path.join(SHOTS, `${name}.png`);
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot(file);
  return file;
};

/** Visible text inside the first element matching `selector` (or "" when absent). */
const textOf = (page, selector) => page.evaluate(`(document.querySelector(${js(selector)}) || { innerText: '' }).innerText`);

/** Text of each row of the table with this caption (aria-label), cells joined by " | ". */
const rowsOf = (page, caption) =>
  page.evaluate(`(() => {
    const t = [...document.querySelectorAll('table')].find((x) => (x.getAttribute('aria-label') || (x.querySelector('caption') || {}).innerText || '').trim() === ${js(caption)});
    if (!t) return null;
    return [...t.querySelectorAll('tbody tr')].map((r) => [...r.querySelectorAll('td')].map((c) => c.innerText.replace(/\\s+/g, ' ').trim()).join(' | '));
  })()`);

const clickIn = async (page, selector, label) => {
  const ok = await page.evaluate(`(() => {
    const root = document.querySelector(${js(selector)}); if (!root) return false;
    const el = [...root.querySelectorAll('button, a, [role=button]')].find((e) => (e.getAttribute('aria-label') || e.textContent || '').replace(/\\s+/g, ' ').trim() === ${js(label)});
    if (!el) return false; el.scrollIntoView({ block: 'center' }); el.click(); return true; })()`);
  if (!ok) throw new Error(`Nothing labelled "${label}" in ${selector}`);
};

/** Like page.fill, but only looks inside `root` (for example the open side panel, when the page has a field of the same name). */
const fillIn = async (page, root, label, value) => {
  const ok = await page.evaluate(`(() => {
    const scope = document.querySelector(${js(root)}); if (!scope) return 'no ' + ${js(root)};
    const l = [...scope.querySelectorAll('label')].find((x) => x.innerText.trim().replace(/\\s*\\*$/, '') === ${js(label)});
    const el = l && (l.htmlFor ? document.getElementById(l.htmlFor) : l.querySelector('input,textarea'));
    if (!el) return 'no field';
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${js(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true; })()`);
  if (ok !== true) throw new Error(`fill "${label}" in ${root}: ${ok}`);
};

/** Like select(), only inside `root`. */
const selectIn = async (page, root, label, optionText) => {
  const ok = await page.evaluate(`(() => {
    const scope = document.querySelector(${js(root)}); if (!scope) return 'no ' + ${js(root)};
    const l = [...scope.querySelectorAll('label')].find((x) => x.innerText.trim().replace(/\\s*\\*$/, '') === ${js(label)} && x.htmlFor);
    const el = l && document.getElementById(l.htmlFor);
    if (!el || el.tagName !== 'SELECT') return 'no select';
    const o = [...el.options].find((x) => x.text.trim() === ${js(optionText)} || x.value === ${js(optionText)});
    if (!o) return 'no option: ' + [...el.options].map((x) => x.text).join(' | ');
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, o.value);
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true; })()`);
  if (ok !== true) throw new Error(`select "${label}" → "${optionText}" in ${root}: ${ok}`);
};

/** The vendor picker inside `root`: types the start of the name and picks the vendor. */
const pickVendorIn = async (page, root, label, name) => {
  await fillIn(page, root, label, name.slice(0, Math.min(name.length, 12)));
  await page.waitFor(`[...document.querySelectorAll('[role=option]')].some((o) => o.innerText.startsWith(${js(name)}))`, { label: `vendor option ${name}` });
  await page.evaluate(`[...document.querySelectorAll('[role=option]')].find((x) => x.innerText.startsWith(${js(name)})).click()`);
  await page.waitFor(`[...document.querySelector(${js(root)}).querySelectorAll('input')].some((i) => i.value.startsWith(${js(name)}))`, { label: `vendor ${name} chosen` });
};

/** The value shown on the headline tile labelled `label` (the first one, or the first inside `root`). */
const kpi = (page, label, root = "body") =>
  page.evaluate(`(() => {
    const scope = document.querySelector(${js(root)}) || document.body;
    const p = [...scope.querySelectorAll('p')].find((x) => x.innerText.trim() === ${js(label)} && x.nextElementSibling);
    return p ? p.nextElementSibling.innerText.trim() : null; })()`);

/** Text of the totals row of the table with this caption. */
const footOf = (page, caption) =>
  page.evaluate(`(() => {
    const t = [...document.querySelectorAll('table')].find((x) => (x.getAttribute('aria-label') || '') === ${js(caption)});
    const r = t && t.querySelector('tfoot tr');
    return r ? [...r.querySelectorAll('td, th')].map((c) => c.innerText.replace(/\\s+/g, ' ').trim()).join(' | ') : null; })()`);

/** A fresh request id for an API write (Idempotency-Key). */
let keySeq = 0;
const requestKey = () => {
  keySeq += 1;
  return `e2e-${Date.now().toString(36)}-${keySeq}`;
};

/** Clicks the button labelled `label` (aria-label or text) in the row of table `caption` whose text includes `rowText`. */
const clickInRow = async (page, caption, rowText, label) => {
  const ok = await page.evaluate(`(() => {
    const t = [...document.querySelectorAll('table')].find((x) => (x.getAttribute('aria-label') || '') === ${js(caption)});
    if (!t) return 'no table';
    const row = [...t.querySelectorAll('tbody tr')].find((r) => r.innerText.includes(${js(rowText)}));
    if (!row) return 'no row';
    const el = [...row.querySelectorAll('button, a, [role=button]')].find((e) => [e.getAttribute('aria-label'), e.textContent].some((s) => (s || '').replace(/\\s+/g, ' ').trim() === ${js(label)}));
    if (!el) return 'no button';
    el.scrollIntoView({ block: 'center' }); el.click(); return true; })()`);
  if (ok !== true) throw new Error(`Row "${rowText}" of ${caption}, "${label}": ${ok}`);
};

/** Text of every link in the main navigation. */
const navLinks = (page) => page.evaluate("[...document.querySelectorAll('nav a')].map((a) => a.innerText.trim()).filter(Boolean)");

/** Waits for the next answer to `urlPart` after `since` responses were seen (page.responses grows as answers arrive). */
const waitResponse = (page, urlPart, since) =>
  (async () => {
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      if (page.responses.slice(since).some((r) => r.url.includes(urlPart))) return;
      // eslint-disable-next-line no-await-in-loop
      await sleep(100);
    }
    throw new Error(`No answer from ${urlPart}`);
  })();

/** The side panel (drawer) currently open. */
const DRAWER = ".MuiDrawer-paper";
const waitDrawerClosed = (page) => page.waitFor(`!document.querySelector(${js(DRAWER)})`, { label: "side panel closed" });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = {
  createUser,
  grant,
  setFlags,
  setAuthority,
  apiClient,
  money,
  select,
  pickVendor,
  chooseFile,
  captureDownloads,
  downloads,
  shot,
  textOf,
  rowsOf,
  clickIn,
  fillIn,
  selectIn,
  pickVendorIn,
  kpi,
  footOf,
  requestKey,
  clickInRow,
  navLinks,
  waitResponse,
  DRAWER,
  waitDrawerClosed,
  sleep,
  SHOTS,
};
