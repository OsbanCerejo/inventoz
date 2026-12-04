"use strict";

// A small headless-Chrome driver over the DevTools protocol (Node 24's built-in WebSocket). No downloads:
// it uses the Chrome already installed. Drives the real app the way an employee does.

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const CHROME_CANDIDATES = [
  process.env.E2E_CHROME,
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
].filter(Boolean);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const launch = async ({ width = 1366, height = 900 } = {}) => {
  const chrome = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
  if (!chrome) throw new Error("No Chrome or Edge found for browser tests (set E2E_CHROME)");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "inventoz-e2e-chrome-"));
  const port = 9300 + Math.floor(Math.random() * 500);
  const proc = spawn(
    chrome,
    ["--headless=new", `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--disable-extensions", "about:blank"],
    { stdio: "ignore" }
  );
  let wsUrl;
  for (let i = 0; i < 80 && !wsUrl; i += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = list.find((t) => t.type === "page");
      if (page) wsUrl = page.webSocketDebuggerUrl;
    } catch (e) {
      /* not up yet */
    }
    // eslint-disable-next-line no-await-in-loop
    if (!wsUrl) await sleep(250);
  }
  if (!wsUrl) {
    proc.kill();
    throw new Error("Chrome did not start");
  }

  const ws = new WebSocket(wsUrl);
  let nextId = 0;
  const pending = new Map();
  const errors = [];
  const responses = [];
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message));
      else resolve(msg.result);
      return;
    }
    if (msg.method === "Runtime.exceptionThrown") {
      errors.push(`exception: ${msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text}`);
    }
    if (msg.method === "Runtime.consoleAPICalled" && msg.params.type === "error") {
      errors.push(`console.error: ${msg.params.args.map((a) => a.value ?? a.description).join(" ")}`);
    }
    if (msg.method === "Network.responseReceived") {
      responses.push({ url: msg.params.response.url, status: msg.params.response.status });
    }
  };
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      nextId += 1;
      pending.set(nextId, { resolve, reject });
      ws.send(JSON.stringify({ id: nextId, method, params }));
    });
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Network.enable");
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });

  const evaluate = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };

  /** Waits until `expression` (a JS expression string) is truthy; returns its value. */
  const waitFor = async (expression, { timeout = 15000, label = expression } = {}) => {
    const end = Date.now() + timeout;
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const value = await evaluate(`(() => { try { return ${expression}; } catch (e) { return null; } })()`).catch(() => null);
      if (value) return value;
      if (Date.now() > end) throw new Error(`Timed out waiting for: ${label}`);
      // eslint-disable-next-line no-await-in-loop
      await sleep(150);
    }
  };

  const js = (s) => JSON.stringify(s);
  const page = {
    errors,
    responses,
    send,
    evaluate,
    waitFor,
    goto: async (url) => {
      await send("Page.navigate", { url });
      await waitFor("document.readyState === 'complete'", { label: `load ${url}` });
    },
    resize: (w, h) => send("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 1, mobile: false }),
    /** Visible text of the page body. */
    text: () => evaluate("document.body.innerText"),
    waitForText: (s, opts) => waitFor(`document.body && document.body.innerText.includes(${js(s)})`, { label: `text "${s}"`, ...opts }),
    /** Clicks the first visible button/link/tab/menu item whose text or aria-label matches exactly or contains `label`. */
    clickText: async (label, { exact = false } = {}) => {
      const ok = await evaluate(`(() => {
        const want = ${js(label)}, exact = ${exact};
        const els = [...document.querySelectorAll('button, a, [role=tab], [role=menuitem], [role=option], [role=button], label')];
        const vis = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
        const match = (el) => { const t = (el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim(); return exact ? t === want : t.includes(want); };
        const el = els.find((e) => vis(e) && match(e));
        if (!el) return false; el.scrollIntoView({ block: 'center' }); el.click(); return true; })()`);
      if (!ok) throw new Error(`Nothing clickable labelled "${label}"`);
    },
    /** Types into the input found by its label text, placeholder, name or aria-label (React-safe). */
    fill: async (field, value) => {
      const ok = await evaluate(`(() => {
        const want = ${js(field)};
        const inputs = [...document.querySelectorAll('input, textarea')];
        const byLabel = [...document.querySelectorAll('label')].find((l) => l.innerText.trim().replace(/\\s*\\*$/, '') === want);
        let el = byLabel && (byLabel.htmlFor ? document.getElementById(byLabel.htmlFor) : byLabel.querySelector('input,textarea'));
        el = el || inputs.find((i) => i.placeholder === want || i.name === want || i.getAttribute('aria-label') === want);
        if (!el) return false;
        const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${js(value)});
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return true; })()`);
      if (!ok) throw new Error(`No input "${field}"`);
    },
    pressEnter: async () => {
      await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
      await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    },
    screenshot: async (file) => {
      const r = await send("Page.captureScreenshot", { format: "png" });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(r.data, "base64"));
    },
    /** No sideways page scroll at the current width. */
    horizontalOverflow: () => evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth"),
    close: async () => {
      try {
        ws.close();
      } catch (e) {
        /* ignore */
      }
      proc.kill();
      await sleep(300);
      fs.rmSync(profile, { recursive: true, force: true });
    },
  };
  return page;
};

module.exports = { launch, sleep };
