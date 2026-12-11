"use strict";
// A realistic small warehouse over 19 months (records start Dec 2025, "today" Jun 15, 2027), used by the engine and the
// server tests. Covers weekly variable wages (with waiting amounts, a skipped holiday week and a moved payday), a
// biweekly salary with three-payday months and a raise, rent with a raise and a second future raise, a subscription on
// the 31st, variable electricity, quarterly insurance from Nov 30, a yearly licence anchored on Feb 29, two spread
// purchases (one starting after its purchase month), one-offs, credits, an exceptional repair left out of the typical
// month, an agency that was ended and restarted, a deleted duplicate, and budget changes.
//
// `raw` keeps the inputs in plain form so tests can check the engine's figures against sums worked out directly.

const D = require("../../../modules/opex/engine/dates");

const RECORDS_START = "2025-12";
const TODAY = "2027-06-15";

const CATEGORIES = [
  { id: 1, name: "Wages" },
  { id: 2, name: "Bonuses" },
  { id: 3, name: "Rent" },
  { id: 4, name: "Utilities" },
  { id: 5, name: "Subscriptions" },
  { id: 6, name: "Snacks & supplies" },
  { id: 7, name: "Equipment" },
  { id: 8, name: "Damages & losses" },
  { id: 9, name: "Insurance" },
].map((c) => ({ ...c, archivedAt: null }));

const fridays = (from, to) => {
  const out = [];
  for (let d = "2025-12-05"; d <= to; d = D.addDays(d, 7)) if (d >= from) out.push(d);
  return out;
};

/** Weekly wages: an amount for every past Friday except the ones left waiting; one skipped, one paid a day early. */
const WAGE_WAITING = ["2026-10-09", "2027-06-04", "2027-06-11"];
const WAGE_SKIPPED = "2026-12-25";
const WAGE_MOVED = { scheduledDate: "2026-07-03", movedToDate: "2026-07-02" };
const wageAmount = (i) => 240000 + ((i * 37) % 11) * 1250;
const wageEntries = () =>
  fridays("2025-12-05", TODAY)
    .map((d, i) => ({ d, i }))
    .filter(({ d }) => !WAGE_WAITING.includes(d))
    .map(({ d, i }) => {
      if (d === WAGE_SKIPPED) return { scheduledDate: d, amount: null, movedToDate: null, skipped: true, note: "Closed for the holiday" };
      return { scheduledDate: d, amount: wageAmount(i), movedToDate: d === WAGE_MOVED.scheduledDate ? WAGE_MOVED.movedToDate : null, skipped: false, note: null };
    });

/** Electricity on the 20th: entered for Dec 2025 to Apr 2027; May 2027 is waiting; Jun 20 is still to come. */
const electricityEntries = () =>
  D.monthRange("2025-12", "2027-04").map((m, i) => ({ scheduledDate: `${m}-20`, amount: 60000 + ((i * 53) % 7) * 4500, movedToDate: null, skipped: false, note: null }));

const ONE_OFFS = [
  // [id, date, name, categoryId, cents, excludeFromTypical]
  [20, "2025-12-08", "Coffee and snacks", 6, 18540, false],
  [21, "2026-01-14", "Packing tape and labels", 6, 42075, false],
  [22, "2026-02-03", "Coffee and snacks", 6, 21010, false],
  [23, "2026-03-22", "Broken shelf replaced", 8, 42000, false],
  [24, "2026-04-02", "Refund: damaged pallet", 8, -18000, false],
  [25, "2026-05-19", "Coffee and snacks", 6, 19999, false],
  [26, "2026-08-12", "Roof repair", 8, 800000, true],
  [27, "2026-09-09", "Packing tape and labels", 6, 38850, false],
  [28, "2026-11-25", "Thanksgiving lunch", 6, 64000, false],
  [29, "2026-12-18", "Holiday bonuses", 2, 250000, false],
  [30, "2027-01-30", "Coffee and snacks", 6, 22500, false],
  [31, "2027-03-03", "Supplier credit", 6, -5000, false],
  [32, "2027-04-28", "Pallet jack repair", 8, 31500, false],
  [33, "2027-06-03", "Coffee and snacks", 6, 20750, false],
  [34, "2027-06-29", "Team lunch (booked)", 6, 30000, false],
  [35, "2027-07-08", "Shelving (ordered)", 7, 95000, false],
];

const version = (id, fields) => ({ id, active: true, categoryId: null, amount: null, date: null, frequency: null, firstDate: null, isVariable: false, estimateMethod: null, allocationMonths: null, allocationStartMonth: null, ...fields });
const stop = (id, effectiveFrom) => ({ id, effectiveFrom, active: false, categoryId: null, amount: null, date: null, frequency: null, firstDate: null, isVariable: false, estimateMethod: null, allocationMonths: null, allocationStartMonth: null });
const expense = (id, kind, name, versions, extra = {}) => ({ id, kind, name, vendor: null, notes: null, excludeFromTypical: false, deletedAt: null, versions, entries: [], ...extra });

const build = () => {
  const expenses = [
    expense(1, "recurring", "Warehouse wages", [version(101, { effectiveFrom: "2025-12-01", categoryId: 1, amount: 240000, frequency: "weekly", firstDate: "2025-12-05", isVariable: true, estimateMethod: "average3" })], { entries: wageEntries() }),
    expense(2, "recurring", "Manager salary", [
      version(201, { effectiveFrom: "2025-12-01", categoryId: 1, amount: 300000, frequency: "biweekly", firstDate: "2026-01-02" }),
      version(202, { effectiveFrom: "2026-07-01", categoryId: 1, amount: 315000, frequency: "biweekly", firstDate: "2026-01-02" }),
    ]),
    expense(3, "recurring", "Warehouse rent", [
      version(301, { effectiveFrom: "2025-12-01", categoryId: 3, amount: 450000, frequency: "monthly", firstDate: "2025-12-01" }),
      version(302, { effectiveFrom: "2027-01-01", categoryId: 3, amount: 472500, frequency: "monthly", firstDate: "2025-12-01" }),
      version(303, { effectiveFrom: "2028-01-01", categoryId: 3, amount: 495000, frequency: "monthly", firstDate: "2025-12-01" }),
    ]),
    expense(4, "recurring", "Store software", [version(401, { effectiveFrom: "2025-12-31", categoryId: 5, amount: 29900, frequency: "monthly", firstDate: "2025-12-31" })]),
    expense(5, "recurring", "Electricity", [version(501, { effectiveFrom: "2025-12-01", categoryId: 4, amount: 65000, frequency: "monthly", firstDate: "2025-12-20", isVariable: true, estimateMethod: "average3" })], { entries: electricityEntries() }),
    expense(6, "recurring", "Business insurance", [version(601, { effectiveFrom: "2025-11-30", categoryId: 9, amount: 135000, frequency: "quarterly", firstDate: "2025-11-30" })]),
    expense(7, "recurring", "Accounting licence", [version(701, { effectiveFrom: "2024-02-29", categoryId: 5, amount: 120000, frequency: "yearly", firstDate: "2024-02-29" })]),
    expense(8, "allocated", "Forklift", [version(801, { effectiveFrom: "2026-03-10", categoryId: 7, amount: 1200000, date: "2026-03-10", allocationMonths: 36, allocationStartMonth: "2026-03" })]),
    expense(9, "allocated", "Office computers", [version(901, { effectiveFrom: "2026-09-15", categoryId: 7, amount: 100000, date: "2026-09-15", allocationMonths: 7, allocationStartMonth: "2026-10" })]),
    expense(10, "recurring", "Temp staffing agency", [
      version(1001, { effectiveFrom: "2026-05-01", categoryId: 1, amount: 80000, frequency: "weekly", firstDate: "2026-05-01" }),
      stop(1002, "2026-09-01"),
      version(1003, { effectiveFrom: "2026-11-06", categoryId: 1, amount: 85000, frequency: "weekly", firstDate: "2026-11-06" }),
      stop(1004, "2027-02-01"),
    ]),
    expense(11, "one_time", "Duplicate entry", [version(1101, { effectiveFrom: "2026-06-01", categoryId: 6, amount: 99900, date: "2026-06-01" })], { deletedAt: "2026-06-02 10:00:00" }),
    ...ONE_OFFS.map(([id, d, name, categoryId, amount, excl]) =>
      expense(id, "one_time", name, [version(id * 100 + 1, { effectiveFrom: d, categoryId, amount, date: d })], { excludeFromTypical: excl })
    ),
  ];
  const budgets = [
    { id: 1, categoryId: null, fromMonth: "2025-12", thisMonthOnly: false, amount: 3000000 },
    { id: 2, categoryId: 1, fromMonth: "2025-12", thisMonthOnly: false, amount: 1800000 },
    { id: 3, categoryId: 1, fromMonth: "2027-01", thisMonthOnly: false, amount: 1900000 },
    { id: 4, categoryId: 4, fromMonth: "2025-12", thisMonthOnly: false, amount: 80000 },
    { id: 5, categoryId: 4, fromMonth: "2027-01", thisMonthOnly: true, amount: 95000 },
  ];
  return { recordsStart: RECORDS_START, today: TODAY, categories: CATEGORIES.map((c) => ({ ...c })), expenses, budgets };
};

module.exports = { build, RECORDS_START, TODAY, CATEGORIES, ONE_OFFS, WAGE_WAITING, WAGE_SKIPPED, WAGE_MOVED, wageAmount, fridays, electricityEntries };
