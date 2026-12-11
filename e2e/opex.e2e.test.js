"use strict";

// End-to-end: Operating Expenses (Dec 11, 2026) in a real browser against the real backend (side effects off).
// 18 months of an invented business are entered through the API (weekly hourly wages with amounts filled in, a
// salary and rent that went up, software on the 31st, variable electricity, quarterly insurance, a yearly licence,
// temp staff that ended, a forklift and computers spread over months, one-offs, a credit, an unusual roof repair,
// budgets). Then: who can see the section, the Overview's figures against the server's, quick one-time entry (and a
// double click), filling in waiting amounts, the month list reconciling with the server, a correction of an ended
// month (effect shown, reason kept), duplicate, budgets, a view-only user, and the phone layout. Screenshots go to
// e2e/.build/screenshots/opex-*.png. Every name, user and amount is invented.

const path = require("path");
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { start, login } = require("./support/stack");
const { launch, sleep } = require("./support/browser");
const P = require("./support/purchasing");

const D = require(path.join(__dirname, "..", "backend", "modules", "opex", "engine", "dates.js"));

const OWNER = { name: "E2E Opex Owner", email: "e2e-opex-owner@example.test", password: "e2e-Opex-owner-1" };
const ADMIN = { name: "E2E Opex Admin", email: "e2e-opex-admin@example.test", password: "e2e-Opex-admin-1" };
const VIEWER = { name: "E2E Opex Viewer", email: "e2e-opex-viewer@example.test", password: "e2e-Opex-viewer-1" };

const TODAY = D.todayIn(); // the server's "today" (Eastern time)
const CM = D.monthOf(TODAY);
const RS = D.addMonths(CM, -18);
const js = (s) => JSON.stringify(s);
const money = P.money;
/** Whole dollars, as the big numbers show them. */
const whole = (c) => `${c < 0 ? "−" : ""}$${Math.round(Math.abs(c) / 100).toLocaleString("en-US")}`;
const monthName = (m) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5)) - 1, 15)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

let stack;
let page;
let owner; // API client signed in as the owner
let cats; // category name -> id
let rid = 0;
const requestId = () => `e2eopex${Date.now().toString(36)}${(rid += 1)}`;

const api = {
  get: (p) => owner.app("GET", `/api/opex${p}`),
  post: (p, body) => owner.app("POST", `/api/opex${p}`, { requestId: requestId(), ...body }),
  put: (p, body) => owner.app("PUT", `/api/opex${p}`, { requestId: requestId(), ...body }),
};
const create = async (expense) => (await api.post("/expenses", { expense })).id;
const change = async (id, change, reason) => {
  const d = await api.get(`/expenses/${id}`);
  return api.post(`/expenses/${id}/changes`, { rowVersion: d.expense.rowVersion, change, reason });
};
/** Fills in every waiting (estimated) payment of a variable expense except the last `leave`, with amounts from `amountFor`. */
const fillIn = async (id, amountFor, leave) => {
  const d = await api.get(`/expenses/${id}`);
  const waiting = d.occurrences.filter((o) => o.status === "estimated");
  let rv = d.expense.rowVersion;
  for (const [i, o] of waiting.slice(0, Math.max(0, waiting.length - leave)).entries()) {
    // eslint-disable-next-line no-await-in-loop
    const r = await api.post(`/expenses/${id}/changes`, { rowVersion: rv, change: { type: "entry", scheduledDate: o.scheduledDate, amount: amountFor(i, o) } });
    rv = r.rowVersion;
  }
};
const firstWeekday = (date, weekday) => {
  let d = date;
  while (new Date(`${d}T12:00:00Z`).getUTCDay() !== weekday) d = D.addDays(d, 1);
  return d;
};
const day = (month, n) => `${month}-${String(Math.min(n, D.daysInMonthKey(month))).padStart(2, "0")}`;

/** The business, entered the way the screens would enter it. */
const seedBusiness = async () => {
  const s = await api.get("/settings");
  cats = Object.fromEntries(s.categories.map((c) => [c.name, c.id]));
  const friday = firstWeekday(D.firstDay(RS), 5);

  const wages = await create({ kind: "recurring", name: "Warehouse hourly wages", vendor: "Payroll", categoryId: cats.Wages, amount: "2800", frequency: "weekly", firstDate: friday, isVariable: true, estimateMethod: "average3" });
  // Hours vary week to week; the last two weeks are still waiting for their amounts.
  await fillIn(wages, (i) => (2600 + ((i * 37) % 5) * 95 + (i % 13 === 0 ? 420 : 0)).toFixed(2), 2);

  const salary = await create({ kind: "recurring", name: "Office manager salary", categoryId: cats.Wages, amount: "3000", frequency: "biweekly", firstDate: D.addDays(friday, 7) });
  await change(salary, { type: "version", effectiveFrom: D.firstDay(D.addMonths(CM, -5)), amount: "3150.00" }, "Raise entered after the fact");

  const rent = await create({ kind: "recurring", name: "Warehouse rent", vendor: "Harbor Properties", categoryId: cats.Rent, amount: "4500", frequency: "monthly", firstDate: D.firstDay(RS) });
  await change(rent, { type: "version", effectiveFrom: D.firstDay(D.addMonths(CM, -5)), amount: "4725.00" }, "New lease entered after the fact");

  let m31 = RS;
  while (D.daysInMonthKey(m31) !== 31) m31 = D.addMonths(m31, 1);
  await create({ kind: "recurring", name: "Inventory software", vendor: "Stockly", categoryId: cats["Subscriptions & software"], amount: "299", frequency: "monthly", firstDate: D.lastDay(m31) });

  const power = await create({ kind: "recurring", name: "Electricity", vendor: "City Power", categoryId: cats.Utilities, amount: "640", frequency: "monthly", firstDate: day(RS, 20), isVariable: true, estimateMethod: "average3" });
  await fillIn(power, (i) => (520 + ((i * 7) % 9) * 31.5 + (i % 12 >= 5 && i % 12 <= 7 ? 260 : 0)).toFixed(2), 1);

  await create({ kind: "recurring", name: "Business insurance", vendor: "Shield Mutual", categoryId: cats.Other, amount: "1350", frequency: "quarterly", firstDate: D.lastDay(D.addMonths(RS, 1)) });
  await create({ kind: "recurring", name: "Accounting licence", vendor: "LedgerSoft", categoryId: cats["Subscriptions & software"], amount: "1200", frequency: "yearly", firstDate: day(D.addMonths(RS, 2), 14) });

  const temp = await create({ kind: "recurring", name: "Temp agency staff", vendor: "QuickStaff", categoryId: cats.Wages, amount: "800", frequency: "weekly", firstDate: firstWeekday(D.firstDay(D.addMonths(CM, -9)), 5) });
  await change(temp, { type: "end", endDate: D.lastDay(D.addMonths(CM, -5)) }, "Agency contract ended");

  await create({ kind: "allocated", name: "Forklift", vendor: "LiftCo", categoryId: cats.Equipment, amount: "12000", date: day(D.addMonths(CM, -9), 10), allocationMonths: 36 });
  await create({ kind: "allocated", name: "Office computers", categoryId: cats.Equipment, amount: "1000", date: day(D.addMonths(CM, -2), 15), allocationMonths: 7 });

  for (let k = -17; k <= -1; k += 1) {
    // eslint-disable-next-line no-await-in-loop
    await create({ kind: "one_time", name: "Snacks and coffee", categoryId: cats["Snacks & supplies"], amount: (60 + ((k * k) % 7) * 11.25).toFixed(2), date: day(D.addMonths(CM, k), 8) });
  }
  await create({ kind: "one_time", name: "Roof repair", vendor: "TopRoof", categoryId: cats["Repairs & maintenance"], amount: "8000", date: day(D.addMonths(CM, -8), 12), excludeFromTypical: true });
  await create({ kind: "one_time", name: "Supplier refund", categoryId: cats.Other, amount: "-180", date: day(D.addMonths(CM, -10), 5) });
  await create({ kind: "one_time", name: "Damaged pallet of stock", categoryId: cats["Damages & losses"], amount: "350", date: day(D.addMonths(CM, -6), 17) });
  await create({ kind: "one_time", name: "Pallet wrap", categoryId: cats["Snacks & supplies"], amount: "245.60", date: day(D.addMonths(CM, -3), 9) });
  await create({ kind: "one_time", name: "Holiday bonus", categoryId: cats.Bonuses, amount: "1500", date: day(D.addMonths(CM, -1), 22) });
  await create({ kind: "one_time", name: "Printer ink", categoryId: cats["Snacks & supplies"], amount: "89.90", date: D.firstDay(CM) });
  await create({ kind: "one_time", name: "Fire extinguisher service", categoryId: cats["Repairs & maintenance"], amount: "220", date: day(D.addMonths(CM, 1), 10) });

  await api.put("/budgets", { categoryId: null, month: D.addMonths(RS, 6), amount: "52000", scope: "onward", reason: "Budget set when the records were entered" });
  await api.put("/budgets", { categoryId: cats.Wages, month: D.addMonths(CM, -3), amount: "15000", scope: "onward", reason: "Wages budget" });
};

const signInAs = async (who) => {
  await page.goto(`${stack.appUrl}/login`);
  await page.evaluate("localStorage.clear()");
  await login(page, stack.appUrl, who);
  await page.waitFor("!!document.querySelector('nav ul.navbar-nav > li')", { label: "the menu" });
};
const menuBar = () => page.evaluate("[...document.querySelectorAll('nav ul.navbar-nav > li')].map((li) => li.querySelector('a, button').innerText.trim())");
const testId = (id) => `document.querySelector('[data-testid=${js(id)}]')`;
const clickTestId = async (id) => {
  await page.waitFor(`!!${testId(id)}`, { label: id });
  await page.evaluate(`${testId(id)}.click()`);
};
/** Opens the MUI select with this label and picks the option with exactly this text. */
const muiSelect = async (label, option) => {
  const ok = await page.evaluate(`(() => {
    const l = [...document.querySelectorAll('label')].find((x) => x.innerText.trim() === ${js(label)});
    const fc = l && l.closest('.MuiFormControl-root');
    const box = fc && fc.querySelector('[role=combobox], [aria-haspopup=listbox]');
    if (!box) return false;
    box.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    return true; })()`);
  if (!ok) throw new Error(`no select ${label}`);
  const opt = `[...document.querySelectorAll('[role=option]')].find((o) => o.innerText.trim() === ${js(option)})`;
  await page.waitFor(`!!${opt}`, { label: `option ${option}` });
  await page.evaluate(`${opt}.click()`);
  await page.waitFor(`!document.querySelector('[role=listbox]')`, { label: "the list closes" });
};
const dialogOpen = (title) => page.waitFor(`[...document.querySelectorAll('[role=dialog] h2')].some((h) => h.innerText.includes(${js(title)}))`, { label: `dialog ${title}` });
const noDialog = () => page.waitFor("!document.querySelector('[role=dialog]')", { label: "dialogs closed" });
const occurrencesOf = async (month) => api.get(`/occurrences?from=${D.firstDay(month)}&to=${D.lastDay(month)}`);

before(async () => {
  stack = await start({
    seed: async (db) => {
      const o = await P.createUser(db, { name: OWNER.name, email: OWNER.email, password: OWNER.password }); // not an admin
      await P.createUser(db, { name: ADMIN.name, email: ADMIN.email, password: ADMIN.password, role: "admin" });
      const v = await P.createUser(db, { name: VIEWER.name, email: VIEWER.email, password: VIEWER.password });
      // What the owner initialization SQL does in production, plus a view-only person.
      await db.sequelize.query("INSERT INTO opexAccess (userId, level, grantedBy) VALUES (?, 'owner', NULL), (?, 'view', ?)", { replacements: [o.id, v.id, o.id] });
      await db.sequelize.query("INSERT INTO opexSettings (id, recordsStartMonth) VALUES (1, ?)", { replacements: [RS] });
    },
  });
  owner = await P.apiClient(stack.apiUrl, OWNER);
  await seedBusiness();
  page = await launch({ width: 1366, height: 900 });
});

after(async () => {
  if (page) await page.close();
  if (stack) await stack.stop();
});

test("only people the owner has added see the section: an Inventoz admin without access gets no menu link and a no-access page", async () => {
  await signInAs(ADMIN);
  assert.equal((await menuBar()).includes("Expenses"), false);
  await page.goto(`${stack.appUrl}/expenses`);
  await page.waitForText("You don't have access to this section");
  const r = await (await P.apiClient(stack.apiUrl, ADMIN)).call("GET", "/api/opex/overview");
  assert.equal(r.status, 403);
});

test("the owner's Overview shows the server's figures: typical month, this month so far vs projected, next month's forecast", async () => {
  await signInAs(OWNER);
  assert.ok((await menuBar()).includes("Expenses"), "the menu has the Expenses link");
  await page.clickText("Expenses", { exact: true });
  await page.waitFor("location.pathname === '/expenses'", { label: "the section" });
  await page.waitFor(`!!${testId("opex-typical")}`, { label: "Typical month" });
  const o = await api.get("/overview");
  const text = await page.text();
  assert.ok(text.includes(whole(o.typical.total)), "typical month total shown (whole dollars)");
  assert.ok(text.includes(money(o.typical.perDay)), "typical per day shown");
  assert.ok(o.typical.oneOffs.available && o.typical.oneOffs.months === 12, "12 complete months in the one-off average");
  assert.ok(text.includes(`Average of 12 months`), "the months used are named");
  assert.ok(text.includes("$8,000.00 unusual left out"), "the roof repair is left out of the typical month");
  // This month: so far and projected per day are separate figures.
  assert.ok(text.includes("Per day so far") && text.includes(money(o.view.daily.soFar)));
  assert.ok(text.includes("Projected per day, whole month") && text.includes(money(o.view.daily.projected)));
  assert.ok(text.includes(money(o.view.expected)), "expected month-end");
  // Next month: commitments, then the usual one-time spending (less what's already entered), then the total.
  const n = o.nextMonth;
  assert.equal(n.lines.oneTime.amount, 22000, "the fire extinguisher service is already entered for next month");
  assert.equal(n.usualOneOffs.amount, Math.max(0, n.usualOneOffs.share - 22000), "not counted twice");
  assert.equal(n.expected, n.scheduled + n.usualOneOffs.amount);
  const next = await page.evaluate(`${testId("opex-next-month")}.innerText`);
  for (const label of ["Fixed repeating", "Variable repeating", "Spread purchases", "Scheduled and estimated", "Usual one-time spending", "Expected total"]) assert.ok(next.includes(label), label);
  assert.ok(next.includes(money(n.scheduled)) && next.includes(money(n.expected)));
  assert.ok((await page.text()).includes("amounts to fill in"), "needs attention lists the waiting amounts");
  await P.shot(page, "opex-overview-desktop");
  // Lower on the page: the month-by-month chart, then categories and comparisons.
  await page.evaluate(`${testId("opex-chart")}.scrollIntoView({ block: "start" })`);
  await sleep(300);
  await P.shot(page, "opex-overview-chart-desktop");
  await page.evaluate(`${testId("opex-categories")}.scrollIntoView({ block: "start" })`);
  await sleep(300);
  await P.shot(page, "opex-overview-lower-desktop");
  await page.evaluate("window.scrollTo(0, 0)");
  assert.deepEqual(page.errors, [], "no errors in the page");
});

test("quick one-time entry: name, amount, category; Save and add another; a double click saves once", async () => {
  const before = await api.get("/overview");
  await clickTestId("opex-add");
  await dialogOpen("Add expense");
  await page.fill("What was it for?", "Team lunch");
  await page.fill("Amount", "86.40");
  await muiSelect("Category", "Snacks & supplies");
  await P.shot(page, "opex-add-desktop");
  await clickTestId("opex-save-another");
  await page.waitForText("1 saved");
  // The category and date stay for the next one.
  await page.fill("What was it for?", "Paper towels");
  await page.fill("Amount", "23.15");
  await page.evaluate(`(() => { const b = ${testId("opex-save")}; b.click(); b.click(); })()`);
  await noDialog();
  await sleep(500);
  const list = await api.get("/expenses?kind=one_time&q=Paper%20towels");
  assert.equal(list.items.length, 1, "one expense from a double click");
  const lunch = (await api.get("/expenses?kind=one_time&q=Team%20lunch")).items;
  assert.deepEqual(lunch.map((e) => [e.amount, e.date, e.categoryId]), [[8640, TODAY, cats["Snacks & supplies"]]]);
  assert.equal(list.items[0].categoryId, cats["Snacks & supplies"]);
  const after = await api.get("/overview");
  assert.equal(after.view.recorded - before.view.recorded, 8640 + 2315, "this month went up by exactly the two amounts");
  await page.waitForText(whole(after.view.toDate));
});

test("waiting amounts are typed straight into the list; Enter saves and the row leaves", async () => {
  const waiting = await api.get(`/occurrences?status=estimated&to=${TODAY}`);
  assert.equal(waiting.items.length, 3, "two weeks of wages and one electricity bill");
  await page.goto(`${stack.appUrl}/expenses/list?view=waiting`);
  await page.waitFor(`document.querySelectorAll('[data-testid=opex-waiting-row]').length === 3`, { label: "3 waiting rows" });
  await P.shot(page, "opex-waiting-desktop");
  // The earlier of the two waiting wage weeks, typed with a comma, saved with Enter.
  const first = waiting.items.find((o) => o.name === "Warehouse hourly wages");
  const label = `Amount paid for ${first.name} on ${first.date}`;
  await page.evaluate(`document.querySelector('input[aria-label=${js(label)}]').focus()`);
  await page.fill(label, "2,710.25");
  await page.pressEnter();
  await page.waitFor(`document.querySelectorAll('[data-testid=opex-waiting-row]').length === 2`, { label: "2 waiting rows" });
  const d = await api.get(`/expenses/${first.expenseId}`);
  const o = d.occurrences.find((x) => x.scheduledDate === first.scheduledDate);
  assert.deepEqual([o.status, o.amount, o.entered], ["recorded", 271025, true]);
  // The electricity bill through its Save button.
  const second = (await api.get(`/occurrences?status=estimated&to=${TODAY}`)).items.find((o) => o.name === "Electricity");
  await page.fill(`Amount paid for ${second.name} on ${second.date}`, "655.10");
  await page.evaluate("document.querySelector('[data-testid=opex-waiting-save]:not([disabled])').click()");
  await page.waitFor(`document.querySelectorAll('[data-testid=opex-waiting-row]').length === 1`, { label: "1 waiting row" });
});

test("the month list's total and every row reconcile with the server's occurrences, this month and an ended month", async () => {
  for (const month of [CM, D.addMonths(CM, -3)]) {
    // eslint-disable-next-line no-await-in-loop
    await page.goto(`${stack.appUrl}/expenses/list?month=${month}`);
    // eslint-disable-next-line no-await-in-loop
    const occ = await occurrencesOf(month);
    // eslint-disable-next-line no-await-in-loop
    await page.waitFor(`(${testId("opex-list-total")} || {}).innerText === ${js(money(occ.total))}`, { label: `${month} total ${money(occ.total)}` });
    // eslint-disable-next-line no-await-in-loop
    const rows = await page.evaluate("document.querySelectorAll('[data-testid=opex-occurrence]').length");
    assert.equal(rows, occ.items.length, `${month}: one row per payment`);
    // The overview of that month says the same.
    // eslint-disable-next-line no-await-in-loop
    const ov = await api.get(`/overview?month=${month}`);
    assert.equal(ov.view.scheduled, occ.total, `${month}: overview total = sum of its payments`);
    // By category, the sums add up to the month.
    assert.equal(ov.view.categories.reduce((s, c) => s + c.scheduled, 0), occ.total);
  }
  await P.shot(page, "opex-month-list-desktop");
});

test("correcting an ended month shows the effect, needs a reason, and is kept in the history", async () => {
  await page.goto(`${stack.appUrl}/expenses/list?view=all`);
  await page.waitForText("Pallet wrap");
  await page.evaluate("[...document.querySelectorAll('[data-testid=opex-expense-row]')].find((r) => r.innerText.includes('Pallet wrap')).click()");
  await page.waitFor(`!!${testId("opex-edit-one-time")}`, { label: "the drawer" });
  await P.shot(page, "opex-drawer-desktop");
  await clickTestId("opex-edit-one-time");
  await dialogOpen("Correct past");
  await page.fill("Amount", "265.60");
  await clickTestId("opex-change-save");
  await page.waitForText("This changes months that have already ended");
  const m = D.addMonths(CM, -3);
  const dialog = await page.evaluate("[...document.querySelectorAll('[role=dialog]')].pop().innerText");
  assert.ok(dialog.includes(monthName(m)), `the month is named: ${dialog}`);
  assert.ok(dialog.includes("+$20.00"), "the change is shown");
  await P.shot(page, "opex-correction-desktop");
  await page.fill("Reason for the correction", "Receipt showed 265.60, typed wrong");
  await page.clickText("Save correction", { exact: true });
  await page.waitForText("Corrected.");
  const h = await api.get("/history?kind=correction");
  const c = h.items.find((x) => x.expenseName === "Pallet wrap");
  assert.ok(c, "a correction in the history");
  assert.equal(c.reason, "Receipt showed 265.60, typed wrong");
  assert.deepEqual(c.affectedMonths, [m]);
  assert.deepEqual(c.effect.map((e) => [e.month, e.after - e.before]), [[m, 2000]]);
  await noDialog().catch(() => undefined);
});

test("duplicate fills the Add form from an expense without copying its payments or history", async () => {
  const beforeCount = (await api.get("/expenses")).items.length;
  await page.goto(`${stack.appUrl}/expenses/list?view=all`);
  await page.waitForText("Warehouse rent");
  await page.evaluate("[...document.querySelectorAll('[data-testid=opex-expense-row]')].find((r) => r.innerText.includes('Warehouse rent')).click()");
  await clickTestId("opex-duplicate");
  await dialogOpen("Duplicate expense");
  const values = await page.evaluate("[...document.querySelectorAll('[role=dialog] input')].map((i) => i.value)");
  assert.ok(values.includes("Warehouse rent") && values.includes("4725.00"), `form filled: ${values.join(" | ")}`);
  await page.clickText("Cancel", { exact: true });
  await noDialog();
  assert.equal((await api.get("/expenses")).items.length, beforeCount, "nothing created until saved");
});

test("budgets: set the overall budget from this month on", async () => {
  await page.goto(`${stack.appUrl}/expenses/budgets`);
  await page.waitFor(`!!${testId("opex-budget-overall")}`, { label: "overall budget" });
  await page.evaluate(`[...${testId("opex-budget-overall")}.querySelectorAll('button')].find((b) => /Change|Set budget/.test(b.innerText)).click()`);
  await dialogOpen("Overall budget");
  await page.fill("Budget a month", "60000");
  await clickTestId("opex-budget-save");
  await noDialog();
  const b = await api.get(`/budgets?from=${CM}&to=${D.addMonths(CM, 2)}`);
  assert.deepEqual(b.months.map((x) => [x.month, x.overall.budget, x.overall.source]), [
    [CM, 6000000, "set"],
    [D.addMonths(CM, 1), 6000000, "carried"],
    [D.addMonths(CM, 2), 6000000, "carried"],
  ]);
  assert.equal(b.months[0].overall.projected, (await api.get("/overview")).view.expected, "the overall budget projects the expected month-end");
  await P.shot(page, "opex-budgets-desktop");
});

test("a view-only person sees the figures but can't add or change anything, and doesn't see who has access", async () => {
  await signInAs(VIEWER);
  assert.ok((await menuBar()).includes("Expenses"));
  await page.goto(`${stack.appUrl}/expenses`);
  await page.waitFor(`!!${testId("opex-typical")}`, { label: "Typical month" });
  assert.equal(await page.evaluate(`!!${testId("opex-add")}`), false, "no Add expense");
  await page.goto(`${stack.appUrl}/expenses/settings`);
  await page.waitForText("Change history");
  assert.equal(await page.evaluate(`!!${testId("opex-access")}`), false, "no access list");
  const viewer = await P.apiClient(stack.apiUrl, VIEWER);
  const r = await viewer.call("POST", "/api/opex/expenses", { requestId: requestId(), expense: { kind: "one_time", name: "x", categoryId: cats.Other, amount: "1", date: TODAY } });
  assert.equal(r.status, 403);
});

test("phone size: no sideways scrolling on any page, and adding works from the round + button", async () => {
  await signInAs(OWNER);
  await page.resize(390, 844);
  try {
    for (const [p, name, ready] of [
      ["/expenses", "opex-overview-mobile", "opex-typical"],
      ["/expenses/list", "opex-month-list-mobile", "opex-list-total"],
      ["/expenses/list?view=waiting", "opex-waiting-mobile", "opex-waiting"],
      ["/expenses/budgets", "opex-budgets-mobile", "opex-budget-overall"],
      ["/expenses/settings", "opex-settings-mobile", "opex-history"],
    ]) {
      // eslint-disable-next-line no-await-in-loop
      await page.goto(`${stack.appUrl}${p}`);
      // eslint-disable-next-line no-await-in-loop
      await page.waitFor(`!!${testId(ready)}`, { label: ready });
      // eslint-disable-next-line no-await-in-loop
      await sleep(300);
      // eslint-disable-next-line no-await-in-loop
      const wide = await page.horizontalOverflow();
      // eslint-disable-next-line no-await-in-loop
      const culprits = wide ? await page.evaluate("[...document.querySelectorAll('body *')].filter((e) => e.getBoundingClientRect().right > document.documentElement.clientWidth + 0.5).slice(-6).map((e) => e.tagName + '.' + String(e.className).slice(0, 60) + ' ' + Math.round(e.getBoundingClientRect().right))") : [];
      assert.equal(wide, 0, `${p}: no sideways scroll (${culprits.join(" | ")})`);
      // eslint-disable-next-line no-await-in-loop
      await P.shot(page, name);
    }
    await page.goto(`${stack.appUrl}/expenses`);
    await clickTestId("opex-add");
    await dialogOpen("Add expense");
    await page.fill("What was it for?", "Ice melt");
    await page.fill("Amount", "42");
    await muiSelect("Category", "Repairs & maintenance");
    await P.shot(page, "opex-add-mobile");
    await clickTestId("opex-save");
    await noDialog();
    assert.equal((await api.get("/expenses?q=Ice%20melt")).items.length, 1);
  } finally {
    await page.resize(1366, 900);
  }
  assert.deepEqual(page.errors, [], "no errors in the page");
});
