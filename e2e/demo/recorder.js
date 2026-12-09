"use strict";

// Records a demo clip of the real app for the staff guide. The page is driven step by step, the way the browser
// tests drive it, with a pretend mouse pointer, a caption and a title card drawn on top. After each small step a
// screenshot is kept together with how long it should show, so the clip plays at a steady, readable pace however
// fast this computer is. encode.js turns the frames into one animated picture.

const fs = require("fs");
const path = require("path");

const js = (s) => JSON.stringify(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The layer drawn over the app: title card, caption, click ring, highlight box and pointer. It ignores the mouse,
// so real clicks reach the app underneath. It is added again whenever a full page load removes it.
const OVERLAY = `(() => {
  if (document.getElementById('demo-layer')) return true;
  const layer = document.createElement('div');
  layer.id = 'demo-layer';
  layer.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;font-family:Roboto,"Segoe UI",Arial,sans-serif;';
  layer.innerHTML = \`
    <div id="demo-title" style="position:absolute;inset:0;display:none;align-items:center;justify-content:center;background:rgba(15,23,42,.6)">
      <div style="background:#fff;border-radius:18px;padding:40px 56px;max-width:68%;box-shadow:0 24px 70px rgba(0,0,0,.4);text-align:center">
        <div id="demo-title-kicker" style="font-size:16px;letter-spacing:.1em;text-transform:uppercase;color:#1565c0;font-weight:700;margin-bottom:12px"></div>
        <div id="demo-title-text" style="font-size:36px;font-weight:700;color:#0f172a;line-height:1.2"></div>
        <div id="demo-title-sub" style="font-size:19px;color:#475569;margin-top:14px;line-height:1.45"></div>
      </div>
    </div>
    <div id="demo-highlight" style="position:absolute;display:none;border:3px solid #f59e0b;border-radius:8px;box-shadow:0 0 0 5px rgba(245,158,11,.28)"></div>
    <div id="demo-caption" style="position:absolute;left:50%;transform:translateX(-50%);display:none;max-width:80%;background:rgba(15,23,42,.93);color:#fff;border-radius:12px;padding:14px 24px;font-size:21px;line-height:1.4;box-shadow:0 10px 32px rgba(0,0,0,.32)">
      <span id="demo-step" style="display:inline-block;background:#1e88e5;color:#fff;border-radius:999px;font-size:15px;font-weight:700;padding:2px 11px;margin-right:12px;vertical-align:2px"></span><span id="demo-caption-text"></span>
    </div>
    <div id="demo-ring" style="position:absolute;display:none;border-radius:50%;border:3px solid rgba(30,136,229,.95);background:rgba(30,136,229,.2)"></div>
    <svg id="demo-cursor" width="26" height="34" viewBox="0 0 26 34" style="position:absolute;left:-60px;top:-60px;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45))">
      <path d="M2 2 L2 26 L8.5 20 L13 31 L17.5 29 L13 18.5 L22 18.5 Z" fill="#fff" stroke="#111" stroke-width="2" stroke-linejoin="round"/>
    </svg>\`;
  document.body.appendChild(layer);
  // While a side panel is open, the caption sits in the free space to its left so it never covers the form.
  window.__demoPlace = () => {
    const c = document.getElementById('demo-caption'); if (!c) return;
    const panel = [...document.querySelectorAll('.MuiDrawer-paper')].find((p) => p.getBoundingClientRect().width > 0);
    const left = panel ? panel.getBoundingClientRect().left : innerWidth;
    const dialog = [...document.querySelectorAll('.MuiDialog-paper')].some((p) => p.getBoundingClientRect().width > 0);
    if (panel && left > 320) { c.style.left = (left / 2) + 'px'; c.style.maxWidth = (left - 48) + 'px'; }
    // A dialog's buttons sit at its bottom right: keep the caption to the left of them.
    else if (dialog) { c.style.left = '330px'; c.style.maxWidth = '600px'; }
    else { c.style.left = '50%'; c.style.maxWidth = '80%'; }
  };
  return true; })()`;

/** Ways to find an element on the page. Each is a JS expression that returns the element (or null). */
const find = {
  css: (selector) => `document.querySelector(${js(selector)})`,
  /** A visible button, link, tab, menu item or option whose text (or aria-label) is `label` (or contains it). */
  text: (label, { within = null, exact = true } = {}) => `(() => {
    const root = ${within ? `document.querySelector(${js(within)})` : "document"}; if (!root) return null;
    const els = [...root.querySelectorAll('button, a, [role=tab], [role=menuitem], [role=option], [role=button], label')];
    const vis = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const norm = (el) => (el.textContent || el.getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
    return els.find((e) => vis(e) && (${exact} ? norm(e) === ${js(label)} || e.getAttribute('aria-label') === ${js(label)} : norm(e).includes(${js(label)}))) || null; })()`,
  /** The input or text box whose label is `label`, or whose placeholder, name or aria-label is. */
  field: (label, { within = null } = {}) => `(() => {
    const root = ${within ? `document.querySelector(${js(within)})` : "document"}; if (!root) return null;
    const l = [...root.querySelectorAll('label')].find((x) => x.innerText.trim().replace(/\\s*\\*$/, '') === ${js(label)});
    const byLabel = l && (l.htmlFor ? document.getElementById(l.htmlFor) : l.querySelector('input,textarea,select'));
    return byLabel || [...root.querySelectorAll('input, textarea, select')].find((i) => i.placeholder === ${js(label)} || i.name === ${js(label)} || i.getAttribute('aria-label') === ${js(label)}) || null; })()`,
  /** The button labelled `label` in the row of table `caption` whose text includes `rowText`. */
  rowButton: (caption, rowText, label) => `(() => {
    const t = [...document.querySelectorAll('table')].find((x) => (x.getAttribute('aria-label') || '') === ${js(caption)});
    const row = t && [...t.querySelectorAll('tbody tr')].find((r) => r.innerText.includes(${js(rowText)}));
    return (row && [...row.querySelectorAll('button, a, [role=button]')].find((e) => [e.getAttribute('aria-label'), e.textContent].some((s) => (s || '').replace(/\\s+/g, ' ').trim() === ${js(label)}))) || null; })()`,
  /** The row of table `caption` whose text includes `rowText`. */
  row: (caption, rowText) => `(() => {
    const t = [...document.querySelectorAll('table')].find((x) => (x.getAttribute('aria-label') || '') === ${js(caption)});
    return (t && [...t.querySelectorAll('tbody tr')].find((r) => r.innerText.includes(${js(rowText)}))) || null; })()`,
  /** An autocomplete option whose text starts with `start`. */
  option: (start) => `[...document.querySelectorAll('[role=option]')].find((o) => o.innerText.startsWith(${js(start)})) || null`,
  /** The smallest visible element whose own text includes `text`. */
  words: (text, { within = null } = {}) => `(() => {
    const root = ${within ? `document.querySelector(${js(within)})` : "document.body"}; if (!root) return null;
    const all = [...root.querySelectorAll('*')].filter((e) => !e.closest('#demo-layer') && e.offsetWidth && e.innerText && e.innerText.includes(${js(text)}));
    return all.find((e) => ![...e.children].some((c) => c.innerText && c.innerText.includes(${js(text)}))) || null; })()`,
};

const wordsIn = (s) => s.split(/\s+/).filter(Boolean).length;
/** How long a caption stays up before the step is acted out: enough to read it at an easy pace. */
const readMs = (text) => Math.min(4200, Math.max(1500, 650 + wordsIn(text) * 260));

const createRecorder = (page, { dir, width, height }) => {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const frames = [];
  let count = 0;
  let cursor = { x: Math.round(width * 0.62), y: Math.round(height * 0.58) };
  let stepNo = 0;

  const layerSet = (expr) => page.evaluate(`(() => { ${OVERLAY}; ${expr}; return true; })()`);

  /** Keeps a screenshot that shows for `ms`. */
  const frame = async (ms) => {
    await page.evaluate(`(() => { ${OVERLAY}; window.__demoPlace(); return true; })()`);
    const r = await page.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true });
    count += 1;
    const file = path.join(dir, `${String(count).padStart(4, "0")}.png`);
    fs.writeFileSync(file, Buffer.from(r.data, "base64"));
    frames.push({ file, ms });
  };
  const hold = (ms) => {
    frames[frames.length - 1].ms += ms;
  };

  /** Keeps frames for about `ms` of real time (panels sliding in, lists loading), each as long as it really took. */
  const live = async (ms = 700) => {
    const end = Date.now() + ms;
    let last = Date.now();
    await frame(60);
    while (Date.now() < end) {
      // eslint-disable-next-line no-await-in-loop
      await frame(60);
      const now = Date.now();
      frames[frames.length - 2].ms = Math.max(40, now - last);
      last = now;
    }
  };

  const placeCursor = (x, y) => layerSet(`const c = document.getElementById('demo-cursor'); c.style.left = '${x - 2}px'; c.style.top = '${y - 2}px'`);

  /** Finds the element, scrolls it into view if needed, and returns where to point at. */
  const locate = async (finder, { label = finder, timeout = 15000, aim = "center" } = {}) => {
    await page.waitFor(`!!(${finder})`, { label, timeout });
    const box = await page.evaluate(`(() => {
      const el = ${finder}; window.__demoEl = el;
      let r = el.getBoundingClientRect();
      if (r.top < 70 || r.bottom > innerHeight - 110) { el.scrollIntoView({ block: 'center', behavior: 'instant' }); r = el.getBoundingClientRect(); }
      return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`);
    const x = aim === "left" ? box.left + Math.min(28, box.width / 2) : box.left + box.width / 2;
    return { ...box, x: Math.round(x), y: Math.round(box.top + box.height / 2) };
  };

  /** Glides the pointer to the element. */
  const moveTo = async (finder, opts = {}) => {
    const to = await locate(finder, opts);
    const dist = Math.hypot(to.x - cursor.x, to.y - cursor.y);
    const steps = Math.max(4, Math.min(12, Math.round(dist / 70)));
    for (let i = 1; i <= steps; i += 1) {
      const t = i / steps;
      const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
      // eslint-disable-next-line no-await-in-loop
      await placeCursor(Math.round(cursor.x + (to.x - cursor.x) * e), Math.round(cursor.y + (to.y - cursor.y) * e));
      // eslint-disable-next-line no-await-in-loop
      await frame(32);
    }
    cursor = { x: to.x, y: to.y };
    hold(180);
    return to;
  };

  const ring = (size) =>
    layerSet(
      size
        ? `const r = document.getElementById('demo-ring'); r.style.display = 'block'; r.style.width = r.style.height = '${size}px'; r.style.left = '${cursor.x - size / 2}px'; r.style.top = '${cursor.y - size / 2}px'`
        : "document.getElementById('demo-ring').style.display = 'none'"
    );

  const mouse = async (type) => page.send("Input.dispatchMouseEvent", { type, x: cursor.x, y: cursor.y, button: "left", clickCount: 1 });

  /** Shows a caption at the bottom (or top) of the screen and waits long enough to read it. */
  const say = async (text, { step = true, at = "bottom", read = null } = {}) => {
    if (step) stepNo += 1;
    await layerSet(`
      const c = document.getElementById('demo-caption'); c.style.display = 'block';
      c.style.top = ${at === "top" ? "'20px'" : "'auto'"}; c.style.bottom = ${at === "top" ? "'auto'" : "'26px'"};
      const s = document.getElementById('demo-step'); s.style.display = ${step ? "'inline-block'" : "'none'"}; s.textContent = ${js(step ? `Step ${stepNo}` : "")};
      document.getElementById('demo-caption-text').textContent = ${js(text)}`);
    await frame(read ?? readMs(text));
  };
  const hideCaption = () => layerSet("document.getElementById('demo-caption').style.display = 'none'");

  /** Clicks the element as a person would: the pointer glides over, the ring shows, then a real mouse click. */
  const click = async (finder, { settle = 700, until = null, label } = {}) => {
    await moveTo(finder, { label });
    await ring(30);
    await frame(70);
    await mouse("mouseMoved");
    await mouse("mousePressed");
    await mouse("mouseReleased");
    await ring(46);
    await frame(90);
    await ring(0);
    if (until) await page.waitFor(until, { label: `after click: ${until}` });
    await live(settle);
  };

  const key = async (keyName, { modifiers = 0, code = keyName, vk = 0 } = {}) => {
    await page.send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: keyName, code, windowsVirtualKeyCode: vk, modifiers });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: keyName, code, windowsVirtualKeyCode: vk, modifiers });
  };

  /** Clicks into a text box and types, a few letters per frame. Date boxes are filled in one go. */
  const type = async (finder, text, { clear = false, per = 2, label } = {}) => {
    await click(finder, { settle: 150, label });
    const kind = await page.evaluate("(window.__demoEl && window.__demoEl.type) || ''");
    if (kind === "date" || kind === "month") {
      await page.evaluate(`(() => { const el = window.__demoEl;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${js(text)});
        el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      await frame(500);
      return;
    }
    if (clear) {
      await key("a", { modifiers: 2, code: "KeyA", vk: 65 });
      await key("Backspace", { code: "Backspace", vk: 8 });
    }
    for (let i = 0; i < text.length; i += per) {
      // eslint-disable-next-line no-await-in-loop
      await page.send("Input.insertText", { text: text.slice(i, i + per) });
      // eslint-disable-next-line no-await-in-loop
      await frame(55);
    }
    hold(350);
  };

  /** Chooses an option of a native drop-down: the pointer clicks it, then the choice shows. */
  const choose = async (finder, optionText, { label } = {}) => {
    await moveTo(finder, { label });
    await ring(30);
    await frame(80);
    await ring(0);
    const ok = await page.evaluate(`(() => { const el = window.__demoEl;
      if (!el || el.tagName !== 'SELECT') return 'not a drop-down';
      const o = [...el.options].find((x) => x.text.trim() === ${js(optionText)} || x.value === ${js(optionText)}) || [...el.options].find((x) => x.text.includes(${js(optionText)}));
      if (!o) return 'no option: ' + [...el.options].map((x) => x.text).join(' | ');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, o.value);
      el.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    if (ok !== true) throw new Error(`choose "${optionText}": ${ok}`);
    await live(350);
    hold(400);
  };

  /** Shows a click without clicking (for a button that would open the computer's file dialog). */
  const pretendClick = async (finder, { label } = {}) => {
    await moveTo(finder, { label });
    await ring(30);
    await frame(80);
    await ring(46);
    await frame(90);
    await ring(0);
  };

  /** Draws an orange box around an element for `ms` (to point out a result). */
  const highlight = async (finder, ms = 1800, { label, pad = 6 } = {}) => {
    const b = await locate(finder, { label });
    await layerSet(`const h = document.getElementById('demo-highlight'); h.style.display = 'block';
      h.style.left = '${b.left - pad}px'; h.style.top = '${b.top - pad}px'; h.style.width = '${b.width + pad * 2}px'; h.style.height = '${b.height + pad * 2}px'`);
    await frame(ms);
    await layerSet("document.getElementById('demo-highlight').style.display = 'none'");
  };

  /** The opening card: what the clip shows. */
  const title = async (kicker, text, sub = "", ms = 2600) => {
    await layerSet(`document.getElementById('demo-title').style.display = 'flex';
      document.getElementById('demo-title-kicker').textContent = ${js(kicker)};
      document.getElementById('demo-title-text').textContent = ${js(text)};
      document.getElementById('demo-title-sub').textContent = ${js(sub)};
      document.getElementById('demo-caption').style.display = 'none'`);
    await frame(ms);
    await layerSet("document.getElementById('demo-title').style.display = 'none'");
  };

  /** The last caption, held so the result can be seen before the clip starts again. */
  const done = async (text, ms = 3200) => {
    await say(text, { step: false, read: ms });
  };

  const wait = (expression, label) => page.waitFor(expression, { label: label || expression });

  return {
    page,
    frames,
    frame,
    hold,
    live,
    say,
    hideCaption,
    click,
    pretendClick,
    type,
    choose,
    moveTo,
    highlight,
    title,
    done,
    wait,
    key,
    sleep,
  };
};

module.exports = { createRecorder, find, readMs };
