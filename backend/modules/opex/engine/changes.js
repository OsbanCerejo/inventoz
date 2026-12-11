"use strict";
// Creating and changing expenses, in memory. Every change returns a new expense (the input is never modified), and
// `effectOf` compares the occurrences before and after month by month, which is what decides whether a change is a
// normal edit, a late entry or a correction of an ended month (docs/opex/RULES.md, "Protected past").

const D = require("./dates");
const O = require("./occurrences");
const { tally } = require("./metrics");

const fail = (code, message, field) => {
  throw Object.assign(new Error(message), { status: 400, code, field });
};

const VERSION_FIELDS = ["active", "categoryId", "amount", "date", "frequency", "firstDate", "isVariable", "estimateMethod", "allocationMonths", "allocationStartMonth"];
const clone = (e) => JSON.parse(JSON.stringify(e));
const sortVersions = (vs) => vs.sort((a, b) => (a.effectiveFrom < b.effectiveFrom ? -1 : a.effectiveFrom > b.effectiveFrom ? 1 : 0));

const text = (value, { field, max, required = false, label = field }) => {
  const s = value === undefined || value === null ? "" : String(value).trim();
  if (required && !s) fail("required", `${label} is required.`, field);
  if (s.length > max) fail("too_long", `${label} can be at most ${max} characters.`, field);
  return s || null;
};
const date = (value, field, label = field) => {
  if (!D.isDate(value)) fail("bad_date", `${label} must be a date (YYYY-MM-DD).`, field);
  return value;
};
const month = (value, field, label = field) => {
  if (!D.isMonth(value)) fail("bad_month", `${label} must be a month (YYYY-MM).`, field);
  return value;
};
const cents = (value, field, { min = null, allowZero = true, label = field } = {}) => {
  if (!Number.isSafeInteger(value)) fail("bad_amount", `${label} must be an amount.`, field);
  if (!allowZero && value === 0) fail("bad_amount", `${label} can't be zero.`, field);
  if (min !== null && value < min) fail("bad_amount", `${label} can't be below ${(min / 100).toFixed(2)}.`, field);
  return value;
};
/** A category for new use must exist and not be archived; keeping an expense's current (archived) one is fine. */
const category = (id, ctx, current = undefined) => {
  const n = Number(id);
  if (current !== undefined && n === current) return n;
  const c = (ctx.categories || []).find((x) => x.id === n);
  if (!c) fail("bad_category", "Choose a category.", "categoryId");
  if (c.archivedAt) fail("archived_category", `"${c.name}" is archived. Choose another category.`, "categoryId");
  return n;
};
const frequency = (f) => {
  if (!O.FREQUENCIES[f]) fail("bad_frequency", "Choose how often it is paid.", "frequency");
  return f;
};
const estimateMethod = (m) => {
  if (!O.ESTIMATE_METHODS.includes(m)) fail("bad_estimate_method", "Choose how to estimate it.", "estimateMethod");
  return m;
};
const allocationMonths = (n) => {
  if (!Number.isInteger(n) || n < 1 || n > 120) fail("bad_months", "Spread it over 1 to 120 months.", "allocationMonths");
  return n;
};
const recordsStartDate = (ctx) => D.firstDay(ctx.recordsStart);

const labels = (input, { partial = false } = {}) => {
  const out = {};
  if (!partial || input.name !== undefined) out.name = text(input.name, { field: "name", label: "Name", max: 120, required: true });
  if (!partial || input.vendor !== undefined) out.vendor = text(input.vendor, { field: "vendor", label: "Paid to", max: 120 });
  if (!partial || input.notes !== undefined) out.notes = text(input.notes, { field: "notes", label: "Notes", max: 2000 });
  return out;
};

const recurringAmount = (amount, isVariable, field = "amount") =>
  isVariable ? cents(amount, field, { min: 0, label: "Starting estimate" }) : cents(amount, field, { min: 1, label: "Amount" });

/** A new expense from the Add form (amounts already in cents). */
const createExpense = (input, ctx) => {
  const kind = input.kind;
  if (!O.KINDS.includes(kind)) fail("bad_kind", "Choose one-time, repeating or spread.", "kind");
  const base = { id: null, kind, ...labels(input), excludeFromTypical: kind === "one_time" && !!input.excludeFromTypical, deletedAt: null, entries: [] };
  const categoryId = category(input.categoryId, ctx);
  if (kind === "one_time") {
    const d = date(input.date, "date", "Date");
    if (d < recordsStartDate(ctx)) fail("before_records_start", `That's before your records start (${ctx.recordsStart}). Change the records start in Settings first.`, "date");
    const amount = cents(input.amount, "amount", { allowZero: false, label: "Amount" });
    return { ...base, versions: [{ id: null, effectiveFrom: d, active: true, categoryId, amount, date: d }] };
  }
  if (kind === "recurring") {
    const f = frequency(input.frequency);
    const firstDate = date(input.firstDate, "firstDate", "Payment date");
    const startDate = input.startDate ? date(input.startDate, "startDate", "Counting from") : firstDate;
    const isVariable = !!input.isVariable;
    const v = {
      id: null,
      effectiveFrom: startDate,
      active: true,
      categoryId,
      amount: recurringAmount(input.amount, isVariable),
      frequency: f,
      firstDate,
      isVariable,
      estimateMethod: isVariable ? estimateMethod(input.estimateMethod || "average3") : null,
    };
    const versions = [v];
    if (input.endDate) {
      const end = date(input.endDate, "endDate", "End date");
      if (end < startDate) fail("end_before_start", "The end date is before it starts.", "endDate");
      versions.push({ id: null, effectiveFrom: D.addDays(end, 1), active: false });
    }
    return { ...base, versions };
  }
  const d = date(input.date, "date", "Purchase date");
  const startMonth = input.allocationStartMonth ? month(input.allocationStartMonth, "allocationStartMonth", "First month") : D.monthOf(d);
  if (startMonth < D.monthOf(d)) fail("start_before_purchase", "The spread can't start before the month of purchase.", "allocationStartMonth");
  return {
    ...base,
    versions: [
      {
        id: null,
        effectiveFrom: d,
        active: true,
        categoryId,
        amount: cents(input.amount, "amount", { min: 1, label: "Total" }),
        date: d,
        allocationMonths: allocationMonths(input.allocationMonths),
        allocationStartMonth: startMonth,
      },
    ],
  };
};

/** Fields of a recurring version a change may set, validated against the version they replace. */
const recurringFields = (change, base, ctx) => {
  const out = {};
  if (change.categoryId !== undefined) out.categoryId = category(change.categoryId, ctx, base.categoryId);
  if (change.isVariable !== undefined) out.isVariable = !!change.isVariable;
  if (change.frequency !== undefined) out.frequency = frequency(change.frequency);
  if (change.firstDate !== undefined) out.firstDate = date(change.firstDate, "firstDate", "Payment date");
  if (change.estimateMethod !== undefined) out.estimateMethod = estimateMethod(change.estimateMethod);
  const isVariable = out.isVariable ?? base.isVariable;
  if (change.amount !== undefined) out.amount = recurringAmount(change.amount, isVariable);
  if (isVariable && !(out.estimateMethod ?? base.estimateMethod)) out.estimateMethod = "average3";
  return out;
};

/**
 * Later versions follow a change where they had the same value as the version it replaced (they copied it), and keep
 * their own value where they had planned a different one. Stops at the next stop version (a restart is a fresh start).
 */
const propagate = (versions, fromIndex, before, after) => {
  const changed = VERSION_FIELDS.filter((f) => f !== "active" && before[f] !== after[f]);
  for (let i = fromIndex + 1; i < versions.length; i += 1) {
    const v = versions[i];
    if (!v.active) break;
    for (const f of changed) if (v[f] === before[f]) v[f] = after[f];
  }
};

const done = (next) => {
  sortVersions(next.versions);
  for (let i = 1; i < next.versions.length; i += 1) {
    if (next.versions[i].effectiveFrom === next.versions[i - 1].effectiveFrom) fail("duplicate_version", "Two changes can't start on the same date.", "effectiveFrom");
  }
  if (!next.versions.length || !next.versions[0].active) fail("bad_versions", "The expense must start with a running version.");
  return next;
};

/** Entries holding an amount or a moved date whose scheduled date is no longer on the schedule would be lost. */
const orphanedEntries = (expense) =>
  expense.kind !== "recurring" ? [] : (expense.entries || []).filter((e) => (e.amount !== null && e.amount !== undefined) || e.movedToDate).filter((e) => !O.isScheduled(expense, e.scheduledDate));

const guardOrphans = (next) => {
  const lost = orphanedEntries(next);
  if (lost.length) {
    const dates = lost.map((e) => e.scheduledDate);
    throw Object.assign(new Error(`This would lose what was entered for ${dates.join(", ")}. Clear those first, or end this expense and add a new one.`), {
      status: 400,
      code: "entries_would_be_lost",
      details: { dates },
    });
  }
  return next;
};

const need = (cond, code, message, field) => {
  if (!cond) fail(code, message, field);
};

/** Applies one change to an expense. Returns the changed copy; throws a 400 error the screen can show. */
const applyChange = (expense, change, ctx) => {
  const next = clone(expense);
  const vs = next.versions;
  const kind = next.kind;
  const type = change && change.type;
  if (next.deletedAt && type !== "restore") fail("deleted", "This expense is deleted. Restore it first.");

  switch (type) {
    case "labels": {
      Object.assign(next, labels(change, { partial: true }));
      if (change.excludeFromTypical !== undefined) {
        need(kind === "one_time", "bad_change", "Only one-time expenses can be left out of the typical month.");
        next.excludeFromTypical = !!change.excludeFromTypical;
      }
      return next;
    }

    case "one_time": {
      need(kind === "one_time", "bad_change", "That change is for one-time expenses.");
      const v = vs[0];
      if (change.date !== undefined) {
        v.date = date(change.date, "date", "Date");
        need(v.date >= recordsStartDate(ctx), "before_records_start", `That's before your records start (${ctx.recordsStart}).`, "date");
        v.effectiveFrom = v.date;
      }
      if (change.amount !== undefined) v.amount = cents(change.amount, "amount", { allowZero: false, label: "Amount" });
      if (change.categoryId !== undefined) v.categoryId = category(change.categoryId, ctx, expense.versions[0].categoryId);
      return done(next);
    }

    case "version": {
      // "From this date on": a new version; the rhythm restarts only if the frequency or payment date changes.
      need(kind === "recurring", "bad_change", "That change is for repeating expenses.");
      const from = date(change.effectiveFrom, "effectiveFrom", "From");
      need(from >= vs[0].effectiveFrom, "before_start", "That's before this expense starts. Use Correct past to change its start.", "effectiveFrom");
      const base = O.versionAt(next, from);
      need(base && base.active, "not_running", "It isn't running on that date. Restart it instead.", "effectiveFrom");
      const fields = recurringFields(change, base, ctx);
      if (fields.frequency !== undefined && fields.frequency !== base.frequency && fields.firstDate === undefined) fields.firstDate = from;
      const after = { ...base, ...fields };
      need(VERSION_FIELDS.some((f) => after[f] !== base[f]), "nothing_changed", "Nothing was changed.");
      const before = { ...base };
      let index;
      if (base.effectiveFrom === from) {
        Object.assign(base, fields);
        index = vs.indexOf(base);
      } else {
        vs.push({ ...after, id: null, effectiveFrom: from });
        sortVersions(vs);
        index = vs.findIndex((v) => v.effectiveFrom === from);
      }
      propagate(vs, index, before, vs[index]);
      return guardOrphans(done(next));
    }

    case "rewrite": {
      // Correct past: change a version as if it had always been so (later versions that copied it follow).
      need(kind === "recurring", "bad_change", "That change is for repeating expenses.");
      const index = vs.findIndex((v) => v.id === change.versionId);
      need(index >= 0 && vs[index].active, "bad_version", "That version doesn't exist.");
      const v = vs[index];
      const before = { ...v };
      Object.assign(v, recurringFields(change, v, ctx));
      if (change.effectiveFrom !== undefined) {
        v.effectiveFrom = date(change.effectiveFrom, "effectiveFrom", index === 0 ? "Start date" : "From");
        need(!vs[index - 1] || v.effectiveFrom > vs[index - 1].effectiveFrom, "bad_order", "That's on or before the change before it.", "effectiveFrom");
        need(!vs[index + 1] || v.effectiveFrom < vs[index + 1].effectiveFrom, "bad_order", "That's on or after the change after it.", "effectiveFrom");
      }
      need(VERSION_FIELDS.concat("effectiveFrom").some((f) => v[f] !== before[f]), "nothing_changed", "Nothing was changed.");
      propagate(vs, index, before, v);
      return guardOrphans(done(next));
    }

    case "remove_version": {
      need(kind !== "one_time", "bad_change", "One-time expenses have no planned changes.");
      const index = vs.findIndex((v) => v.id === change.versionId);
      need(index > 0, "bad_version", "That change can't be removed.");
      vs.splice(index, 1);
      return guardOrphans(done(next));
    }

    case "end": {
      // The expense runs up to and including endDate; null removes the end. Planned changes after it are dropped.
      need(kind === "recurring", "bad_change", "Only repeating expenses can be ended.");
      if (vs.length > 1 && !vs[vs.length - 1].active) vs.pop();
      if (change.endDate === null) return guardOrphans(done(next));
      const end = date(change.endDate, "endDate", "End date");
      need(end >= vs[0].effectiveFrom, "end_before_start", "That's before it starts.", "endDate");
      next.versions = vs.filter((v) => v.effectiveFrom <= end);
      need(next.versions[next.versions.length - 1].active, "not_running", "It isn't running on that date.", "endDate");
      next.versions.push({ id: null, effectiveFrom: D.addDays(end, 1), active: false });
      return guardOrphans(done(next));
    }

    case "restart": {
      need(kind === "recurring", "bad_change", "Only repeating expenses can be restarted.");
      const from = date(change.fromDate, "fromDate", "Restart date");
      const at = O.versionAt(next, from);
      need(at && !at.active, "already_running", "It is already running on that date.", "fromDate");
      const lastActive = [...vs].reverse().find((v) => v.active && v.effectiveFrom < from);
      const fields = recurringFields(change, lastActive, ctx);
      vs.push({ ...lastActive, ...fields, id: null, effectiveFrom: from, active: true, firstDate: fields.firstDate || from });
      return guardOrphans(done(next));
    }

    case "respread": {
      // From a later month on, what is left of the total is spread over the months left. Earlier parts never change.
      need(kind === "allocated", "bad_change", "That change is for spread purchases.");
      const fromMonth = month(change.fromMonth, "fromMonth", "From");
      const startMonth = vs[0].allocationStartMonth;
      need(fromMonth > startMonth, "use_correction", "To change it from its first month, use Correct past.", "fromMonth");
      const from = D.firstDay(fromMonth);
      const base = O.versionAt(next, from);
      const before = { ...base };
      const fields = {};
      if (change.amount !== undefined) fields.amount = cents(change.amount, "amount", { min: 1, label: "Total" });
      if (change.allocationMonths !== undefined) fields.allocationMonths = allocationMonths(change.allocationMonths);
      if (change.categoryId !== undefined) fields.categoryId = category(change.categoryId, ctx, base.categoryId);
      const after = { ...base, ...fields };
      need(VERSION_FIELDS.some((f) => after[f] !== base[f]), "nothing_changed", "Nothing was changed.");
      need(D.addMonths(startMonth, after.allocationMonths - 1) >= fromMonth, "too_short", `It has already been spread up to ${D.addMonths(fromMonth, -1)}. Choose more months.`, "allocationMonths");
      const spreadBefore = O.allocationParts({ ...next, versions: vs.filter((v) => v.effectiveFrom < from) })
        .filter((p) => p.month < fromMonth)
        .reduce((s, p) => s + p.amount, 0);
      need(after.amount >= spreadBefore, "below_spread", `${(spreadBefore / 100).toFixed(2)} has already been spread. The total can't be less.`, "amount");
      let index;
      if (base.effectiveFrom === from) {
        Object.assign(base, fields);
        index = vs.indexOf(base);
      } else {
        vs.push({ ...after, id: null, effectiveFrom: from });
        sortVersions(vs);
        index = vs.findIndex((v) => v.effectiveFrom === from);
      }
      propagate(vs, index, before, vs[index]);
      return done(next);
    }

    case "respread_all": {
      // Correct past for a spread purchase: one version, re-spread from the start.
      need(kind === "allocated", "bad_change", "That change is for spread purchases.");
      const first = { ...vs[0] };
      if (change.date !== undefined) first.date = date(change.date, "date", "Purchase date");
      if (change.amount !== undefined) first.amount = cents(change.amount, "amount", { min: 1, label: "Total" });
      if (change.allocationMonths !== undefined) first.allocationMonths = allocationMonths(change.allocationMonths);
      if (change.categoryId !== undefined) first.categoryId = category(change.categoryId, ctx, vs[0].categoryId);
      if (change.allocationStartMonth !== undefined) first.allocationStartMonth = month(change.allocationStartMonth, "allocationStartMonth", "First month");
      else if (change.date !== undefined && D.monthOf(first.date) > first.allocationStartMonth) first.allocationStartMonth = D.monthOf(first.date);
      need(first.allocationStartMonth >= D.monthOf(first.date), "start_before_purchase", "The spread can't start before the month of purchase.", "allocationStartMonth");
      first.effectiveFrom = first.date;
      next.versions = [first];
      return done(next);
    }

    case "entry": {
      // One payment of a repeating expense: the amount paid (or a changed amount), a different date, a skip, a note.
      need(kind === "recurring", "bad_change", "Only repeating expenses have payments to fill in.");
      const sd = date(change.scheduledDate, "scheduledDate", "Payment");
      need(O.isScheduled(next, sd), "not_scheduled", "There is no payment scheduled on that date.", "scheduledDate");
      next.entries = next.entries || [];
      const i = next.entries.findIndex((e) => e.scheduledDate === sd);
      const cur = i >= 0 ? next.entries[i] : { scheduledDate: sd, amount: null, movedToDate: null, skipped: false, note: null };
      const e = { ...cur };
      if (change.amount !== undefined) e.amount = change.amount === null ? null : cents(change.amount, "amount", { min: 0, label: "Amount" });
      if (change.movedToDate !== undefined) {
        e.movedToDate = change.movedToDate === null || change.movedToDate === sd ? null : date(change.movedToDate, "movedToDate", "New date");
        need(!e.movedToDate || e.movedToDate >= recordsStartDate(ctx), "before_records_start", `That's before your records start (${ctx.recordsStart}).`, "movedToDate");
      }
      if (change.skipped !== undefined) e.skipped = !!change.skipped;
      if (change.note !== undefined) e.note = text(change.note, { field: "note", label: "Note", max: 500 });
      const empty = e.amount === null && !e.movedToDate && !e.skipped && !e.note;
      if (i >= 0) {
        if (empty) next.entries.splice(i, 1);
        else next.entries[i] = e;
      } else if (!empty) next.entries.push(e);
      next.entries.sort((a, b) => (a.scheduledDate < b.scheduledDate ? -1 : 1));
      return next;
    }

    case "delete":
      next.deletedAt = "pending";
      return next;

    case "restore":
      need(!!expense.deletedAt, "not_deleted", "This expense isn't deleted.");
      next.deletedAt = null;
      return next;

    default:
      return fail("bad_change", "Unknown change.");
  }
};

/** True when a change only fills in the amount of a variable payment that had none (completing the record). */
const isFill = (expense, change) => {
  if (!change || change.type !== "entry" || expense.kind !== "recurring") return false;
  const keys = Object.keys(change).filter((k) => !["type", "scheduledDate", "note"].includes(k));
  if (keys.length !== 1 || keys[0] !== "amount" || change.amount === null) return false;
  const v = O.versionAt(expense, change.scheduledDate);
  const cur = (expense.entries || []).find((e) => e.scheduledDate === change.scheduledDate);
  return !!v && !!v.isVariable && (!cur || cur.amount === null || cur.amount === undefined);
};

const signature = (o) => `${o.scheduledDate}|${o.date}|${o.categoryId}|${o.amount}|${o.status}`;

/**
 * What a change does, month by month: every month whose occurrences differ (date, category, amount or status), with
 * its total before and after, flagged when the month has ended. `before`/`after` may be null (created / deleted).
 */
const effectOf = (before, after, ctx) => {
  const currentMonth = D.monthOf(ctx.today);
  const opts = { until: D.lastDay(D.addMonths(currentMonth, 24)), today: ctx.today, recordsStart: ctx.recordsStart };
  const occ = (e) => (e ? O.occurrencesOf(e, opts).occurrences : []);
  const bo = occ(before);
  const ao = occ(after);
  const group = (list) => {
    const m = new Map();
    for (const o of list) {
      if (!m.has(o.month)) m.set(o.month, []);
      m.get(o.month).push(o);
    }
    return m;
  };
  const bm = group(bo);
  const am = group(ao);
  const months = [...new Set([...bm.keys(), ...am.keys()])].sort();
  const changed = [];
  let earliest = null;
  for (const m of months) {
    const b = bm.get(m) || [];
    const a = am.get(m) || [];
    const bs = b.map(signature).sort();
    const as = a.map(signature).sort();
    if (bs.join("\n") === as.join("\n")) continue;
    const count = new Map();
    bs.forEach((s) => count.set(s, (count.get(s) || 0) + 1));
    as.forEach((s) => count.set(s, (count.get(s) || 0) - 1));
    for (const [s, n] of count) if (n !== 0) {
      const d = s.split("|")[1];
      if (!earliest || d < earliest) earliest = d;
    }
    changed.push({ month: m, ended: m < currentMonth, before: tally(b).scheduled, after: tally(a).scheduled });
  }
  return { months: changed, endedMonths: changed.filter((c) => c.ended).map((c) => c.month), earliestAffectedDate: earliest };
};

/** The kind of change: normal (no ended month changes), late entry (recording what happened), or correction. */
const kindOf = (effect, { lateEntryAllowed }) => (!effect.endedMonths.length ? "normal" : lateEntryAllowed ? "late_entry" : "correction");

/** The Add form filled in from an expense, for Duplicate: its definition only (no payments, entries or history). */
const templateOf = (expense, today) => {
  const v = O.versionAt(expense, today);
  const current = v && v.active ? v : [...expense.versions].reverse().find((x) => x.active) || expense.versions[0];
  const t = { kind: expense.kind, name: expense.name, vendor: expense.vendor || null, notes: expense.notes || null, categoryId: current.categoryId, amount: current.amount };
  if (expense.kind === "one_time") return { ...t, date: today, excludeFromTypical: !!expense.excludeFromTypical };
  if (expense.kind === "recurring") return { ...t, frequency: current.frequency, isVariable: !!current.isVariable, estimateMethod: current.estimateMethod || null, firstDate: today, startDate: null, endDate: null };
  return { ...t, amount: expense.versions[expense.versions.length - 1].amount, date: today, allocationMonths: current.allocationMonths, allocationStartMonth: null };
};

module.exports = { createExpense, applyChange, isFill, effectOf, kindOf, templateOf, orphanedEntries, VERSION_FIELDS };
