"use strict";

// Which of the nightly summaries (cron/salesSummary.js, Services/TikTokAnalyticsSummary.js) are being worked out right
// now. They read the sales first and write their totals a moment later, so a SKU changed in between would come back in
// the totals under its old name. A SKU change waits for them (modules/skuChange). Nothing else uses this.

const runs = new Map();

/** Remembers a summary until it is done. Returns the same promise, so a caller is not affected. */
const track = (name, promise) => {
  runs.set(name, promise);
  const done = () => {
    if (runs.get(name) === promise) runs.delete(name);
  };
  Promise.resolve(promise).then(done, done);
  return promise;
};

const running = () => [...runs.keys()];

/** Waits until no summary runs, at most `ms`. True when none does. */
const settled = async (ms) => {
  const until = Date.now() + ms;
  while (runs.size) {
    const left = until - Date.now();
    if (left <= 0) return false;
    let timer;
    // eslint-disable-next-line no-await-in-loop
    await Promise.race([
      Promise.allSettled([...runs.values()]),
      new Promise((resolve) => {
        timer = setTimeout(resolve, left);
      }),
    ]);
    clearTimeout(timer);
  }
  return true;
};

module.exports = { track, running, settled };
