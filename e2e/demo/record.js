"use strict";

// Records the staff guide's demo clips: `node e2e/demo/record.js [clip ...]` from the repository root, with
// TEST_DATABASE_URL set as for the browser tests (a local *_test database; anything else is refused). It starts the
// real app on that database with invented demo data, plays each clip in headless Chrome and writes one animated
// WebP per clip to DEMO_OUT (default e2e/.build/demo). With no names it records every clip.

const fs = require("fs");
const path = require("path");
const { start, login } = require("../support/stack");
const { launch, sleep } = require("../support/browser");
const { createRecorder } = require("./recorder");
const { encodeWebp } = require("./encode");
const seed = require("./seed");
const { CLIPS } = require("./clips");

const OUT = process.env.DEMO_OUT || path.join(__dirname, "..", ".build", "demo");
const WIDTH = Number(process.env.DEMO_WIDTH || 1280);
const HEIGHT = Number(process.env.DEMO_HEIGHT || 800);
// WebP quality: 0.9 keeps text sharp at about half the size of lossless (1).
const QUALITY = Number(process.env.DEMO_QUALITY || 0.9);

const main = async () => {
  const wanted = process.argv.slice(2);
  const names = wanted.length ? wanted : Object.keys(CLIPS);
  const unknown = names.filter((n) => !CLIPS[n]);
  if (unknown.length) throw new Error(`No clip named ${unknown.join(", ")}. Clips: ${Object.keys(CLIPS).join(", ")}`);
  fs.mkdirSync(OUT, { recursive: true });

  const stack = await start({ seed: seed.seedDatabase });
  const failed = [];
  let page;
  try {
    const { admin, ids } = await seed.seedThroughApi(stack);
    page = await launch({ width: WIDTH, height: HEIGHT });
    await login(page, stack.appUrl, seed.ADMIN);
    const go = async (p, text) => {
      await page.goto(`${stack.appUrl}${p}`);
      if (text) await page.waitForText(text, { timeout: 20000 });
      await sleep(500);
    };
    for (const name of names) {
      const r = createRecorder(page, { dir: path.join(OUT, "frames", name), width: WIDTH, height: HEIGHT });
      const started = Date.now();
      try {
        // eslint-disable-next-line no-await-in-loop
        await CLIPS[name].run(r, { go, admin, ids, page, appUrl: stack.appUrl, addDays: seed.addDays });
      } catch (e) {
        // eslint-disable-next-line no-await-in-loop
        await page.screenshot(path.join(OUT, `${name}-FAILED.png`));
        failed.push(`${name}: ${e.message}`);
        console.log(`${name}: FAILED (${e.message}), screenshot ${name}-FAILED.png`);
        // eslint-disable-next-line no-continue
        continue;
      }
      fs.writeFileSync(path.join(OUT, "frames", name, "frames.json"), JSON.stringify(r.frames.map((f) => ({ file: path.basename(f.file), ms: f.ms }))));
      // eslint-disable-next-line no-await-in-loop
      const info = await encodeWebp(r.frames, path.join(OUT, `${name}.webp`), { quality: QUALITY });
      console.log(
        `${name}: ${(info.ms / 1000).toFixed(1)} s, ${info.frames} frames, ${(info.bytes / 1024).toFixed(0)} KB, ${info.width}x${info.height}, ${info.kinds.join(" / ")} (recorded in ${((Date.now() - started) / 1000).toFixed(0)} s)`
      );
    }
    if (page.errors.length) console.log(`Page errors seen:\n${page.errors.join("\n")}`);
    if (failed.length) throw new Error(`${failed.length} clip(s) failed:\n${failed.join("\n")}`);
  } finally {
    if (page) await page.close();
    await stack.stop();
  }
};

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
