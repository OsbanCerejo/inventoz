"use strict";

// Turns a clip's frames (PNG screenshots, each with how long it shows) into one looping animated WebP picture,
// using only the Chrome already installed: Chrome compares each frame with the one before, encodes just the part
// that changed, and this file packs those parts into the WebP container (RIFF: VP8X, ANIM, then one ANMF per frame).
// A frame identical to the one before only makes the previous frame last longer.

const fs = require("fs");
const http = require("http");
const path = require("path");
const { launch } = require("../support/browser");

const ENCODER = `(() => {
  const cur = document.createElement('canvas');
  const crop = document.createElement('canvas');
  let prev = null;
  const load = (src) => new Promise((resolve, reject) => { const i = new Image(); i.onload = () => resolve(i); i.onerror = reject; i.src = src; });
  const toBase64 = (blob) => new Promise((resolve) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1]); r.readAsDataURL(blob); });
  window.__encode = async (name, quality) => {
    const img = await load('/' + name);
    const w = img.naturalWidth, h = img.naturalHeight;
    if (cur.width !== w || cur.height !== h) { cur.width = w; cur.height = h; prev = null; }
    const ctx = cur.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0);
    const now = new Uint32Array(ctx.getImageData(0, 0, w, h).data.buffer);
    let x0 = 0, y0 = 0, x1 = w - 1, y1 = h - 1;
    if (prev) {
      x0 = w; y0 = h; x1 = -1; y1 = -1;
      for (let y = 0; y < h; y += 1) {
        const row = y * w;
        for (let x = 0; x < w; x += 1) {
          if (now[row + x] !== prev[row + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; y1 = y; }
        }
      }
    }
    prev = now;
    if (x1 < 0) return null;
    x0 -= x0 % 2; y0 -= y0 % 2;
    const cw = x1 - x0 + 1, ch = y1 - y0 + 1;
    crop.width = cw; crop.height = ch;
    crop.getContext('2d').drawImage(cur, x0, y0, cw, ch, 0, 0, cw, ch);
    const blob = await new Promise((resolve) => crop.toBlob(resolve, 'image/webp', quality));
    return { x: x0, y: y0, w: cw, h: ch, width: w, height: h, data: await toBase64(blob) };
  };
  return true; })()`;

const chunk = (fourcc, data) => {
  const pad = data.length % 2;
  const out = Buffer.alloc(8 + data.length + pad);
  out.write(fourcc, 0, "ascii");
  out.writeUInt32LE(data.length, 4);
  data.copy(out, 8);
  return out;
};

/** The chunks of a single-image WebP file, after its RIFF header. */
const chunksOf = (buf) => {
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WEBP") throw new Error("not a WebP file");
  const out = [];
  let off = 12;
  while (off + 8 <= buf.length) {
    const fourcc = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    out.push({ fourcc, data: buf.subarray(off + 8, off + 8 + size) });
    off += 8 + size + (size % 2);
  }
  return out;
};

const u24 = (b, off, v) => b.writeUIntLE(v, off, 3);

/** Packs encoded parts [{ x, y, w, h, ms, webp }] into one animated WebP that loops forever. */
const mux = (parts, width, height) => {
  let alpha = false;
  const anmf = parts.map((p) => {
    const image = chunksOf(p.webp).filter((c) => ["ALPH", "VP8 ", "VP8L"].includes(c.fourcc));
    if (image.some((c) => c.fourcc === "ALPH")) alpha = true;
    const vp8l = image.find((c) => c.fourcc === "VP8L");
    if (vp8l && (vp8l.data.readUInt32LE(1) >>> 28) & 1) alpha = true;
    const head = Buffer.alloc(16);
    u24(head, 0, p.x / 2);
    u24(head, 3, p.y / 2);
    u24(head, 6, p.w - 1);
    u24(head, 9, p.h - 1);
    u24(head, 12, Math.max(20, Math.min(0xffffff, Math.round(p.ms))));
    head[15] = 0b10; // do not blend (each part replaces what is under it), do not dispose
    return chunk("ANMF", Buffer.concat([head, ...image.map((c) => chunk(c.fourcc, c.data))]));
  });
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x02 | (alpha ? 0x10 : 0);
  u24(vp8x, 4, width - 1);
  u24(vp8x, 7, height - 1);
  const anim = Buffer.alloc(6);
  anim.writeUInt32LE(0xffffffff, 0); // background: white
  anim.writeUInt16LE(0, 4); // loop forever
  const body = Buffer.concat([Buffer.from("WEBP", "ascii"), chunk("VP8X", vp8x), chunk("ANIM", anim), ...anmf]);
  const head = Buffer.alloc(8);
  head.write("RIFF", 0, "ascii");
  head.writeUInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
};

/** Encodes `frames` ([{ file, ms }], all in one folder) to the animated WebP `out`. Returns { bytes, frames, ms }. */
const encodeWebp = async (frames, out, { quality = 1 } = {}) => {
  const dir = path.dirname(frames[0].file);
  const server = http.createServer((req, res) => {
    const name = path.basename(decodeURIComponent(req.url.split("?")[0]));
    const file = path.join(dir, name);
    if (!name || !fs.existsSync(file)) {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>encoder</title>");
      return;
    }
    res.writeHead(200, { "content-type": "image/png" });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const page = await launch({ width: 320, height: 240 });
  try {
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(ENCODER);
    const parts = [];
    let width = 0;
    let height = 0;
    for (const f of frames) {
      // eslint-disable-next-line no-await-in-loop
      const r = await page.evaluate(`window.__encode(${JSON.stringify(path.basename(f.file))}, ${quality})`);
      if (!r) {
        if (parts.length) parts[parts.length - 1].ms += f.ms;
        continue;
      }
      width = r.width;
      height = r.height;
      parts.push({ x: r.x, y: r.y, w: r.w, h: r.h, ms: f.ms, webp: Buffer.from(r.data, "base64") });
    }
    const bytes = mux(parts, width, height);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, bytes);
    const kinds = [...new Set(parts.map((p) => chunksOf(p.webp).map((c) => c.fourcc).join("+")))];
    return { bytes: bytes.length, frames: parts.length, ms: parts.reduce((s, p) => s + p.ms, 0), width, height, kinds };
  } finally {
    await page.close();
    server.close();
  }
};

module.exports = { encodeWebp, mux, chunksOf };
