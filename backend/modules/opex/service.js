"use strict";
// Operating Expenses: what the pages read and every change, on top of the engine. Each change runs in one transaction
// with its request id, checks the row version, works out its effect on every month, refuses to change an ended month
// without a reason (409 correction_needed, with the before/after totals), and writes one history row.

const { QueryTypes } = require("sequelize");
const D = require("./engine/dates");
const O = require("./engine/occurrences");
const X = require("./engine/metrics");
const C = require("./engine/changes");
const B = require("./engine/budgets");
const { toCents } = require("./engine/money");
const repo = require("./repo");
const { httpError, runCommand, recordHistory, sha256, today: todayNow } = require("./shared");

const REASON_MAX = 500;
const cleanReason = (reason) => {
  const r = typeof reason === "string" ? reason.trim() : "";
  if (r.length > REASON_MAX) throw httpError(400, `A reason can be at most ${REASON_MAX} characters.`, "too_long");
  return r || null;
};
const amountIn = (value, label = "Amount") => {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  try {
    return toCents(value, label);
  } catch (error) {
    throw httpError(400, `${label}: ${error.message}`, "bad_amount", { field: "amount" });
  }
};
const intIn = (value) => (value === undefined || value === null || value === "" ? value : Number(value));

/** The Add form's values with amounts turned into cents (the API takes amounts as decimal text, "1234.56"). */
const normalizeInput = (input = {}) => ({
  ...input,
  amount: amountIn(input.amount),
  categoryId: intIn(input.categoryId),
  allocationMonths: intIn(input.allocationMonths),
});
const normalizeChange = (change = {}) => {
  const out = { ...change };
  if ("amount" in change) out.amount = amountIn(change.amount);
  if ("categoryId" in change) out.categoryId = intIn(change.categoryId);
  if ("allocationMonths" in change) out.allocationMonths = intIn(change.allocationMonths);
  if ("versionId" in change) out.versionId = intIn(change.versionId);
  return out;
};

/** A compact record of what changed, for history: labels, versions (when they changed) and the entries that changed. */
const historyDiff = (before, after) => {
  const pick = (e) => (e ? { name: e.name, vendor: e.vendor, notes: e.notes, excludeFromTypical: e.excludeFromTypical, deleted: !!e.deletedAt } : null);
  const out = { before: { ...pick(before) }, after: { ...pick(after) } };
  const vb = before ? JSON.stringify(before.versions) : null;
  const va = after ? JSON.stringify(after.versions) : null;
  if (vb !== va) {
    out.before.versions = before ? before.versions : null;
    out.after.versions = after ? after.versions : null;
  }
  const strip = (e) => e && { amount: e.amount, movedToDate: e.movedToDate, skipped: e.skipped, note: e.note };
  const eb = new Map(((before && before.entries) || []).map((e) => [e.scheduledDate, e]));
  const ea = new Map(((after && after.entries) || []).map((e) => [e.scheduledDate, e]));
  const changed = [...new Set([...eb.keys(), ...ea.keys()])].filter((d) => JSON.stringify(strip(eb.get(d))) !== JSON.stringify(strip(ea.get(d)))).sort();
  if (changed.length) {
    out.before.entries = changed.map((d) => ({ scheduledDate: d, ...(strip(eb.get(d)) || {}) }));
    out.after.entries = changed.map((d) => ({ scheduledDate: d, ...(strip(ea.get(d)) || {}) }));
  }
  return out;
};

const ACTIONS = {
  labels: "edit_details",
  one_time: "edit_one_time",
  version: "change_from_date",
  rewrite: "correct_version",
  remove_version: "remove_planned_change",
  end: "end",
  restart: "restart",
  respread: "respread",
  respread_all: "correct_spread",
  entry: "payment",
  delete: "delete",
  restore: "restore",
};

const createOpexService = ({ sequelize }) => {
  const context = async (transaction) => {
    const today = todayNow();
    const currentMonth = D.monthOf(today);
    const [settings, categories] = await Promise.all([repo.loadSettings(sequelize, currentMonth, transaction), repo.loadCategories(sequelize, transaction)]);
    return { today, currentMonth, settings, categories, recordsStart: settings.recordsStart };
  };
  const engineCtx = (ctx) => ({ today: ctx.today, recordsStart: ctx.recordsStart, categories: ctx.categories });

  const bookFor = (expenses, ctx, horizonMonth) => X.buildBook({ expenses, recordsStart: ctx.recordsStart, today: ctx.today, horizonMonth });

  // ---------------------------------------------------------------- reads

  const describe = (e, book, ctx) => {
    const t = ctx.today;
    const per = book.per.get(e.id);
    const occ = per ? per.occurrences : [];
    const base = {
      id: e.id,
      kind: e.kind,
      name: e.name,
      vendor: e.vendor,
      notes: e.notes,
      excludeFromTypical: e.excludeFromTypical,
      rowVersion: e.rowVersion,
      deletedAt: e.deletedAt,
      deleteReason: e.deleteReason,
      createdAt: e.createdAt,
      updatedAt: e.updatedAt,
      waiting: occ.filter((o) => o.status === "estimated").length,
    };
    const next = occ.find((o) => o.status === "upcoming");
    const last = [...occ].reverse().find((o) => o.status !== "upcoming" && o.status !== "skipped");
    if (e.kind === "one_time") {
      const v = e.versions[0];
      return { ...base, state: e.deletedAt ? "deleted" : v.date > t ? "upcoming" : "recorded", categoryId: v.categoryId, amount: v.amount, date: v.date };
    }
    if (e.kind === "allocated") {
      const s = O.allocationSummary(e, t);
      const v = O.versionAt(e, t) || e.versions[0];
      return { ...base, state: e.deletedAt ? "deleted" : s.finished ? "finished" : s.monthsDone ? "running" : "not_started", categoryId: v.categoryId, amount: s.total, monthly: s.monthly, date: e.versions[0].date, allocation: s, nextDate: next ? next.date : null };
    }
    const now = O.versionAt(e, t);
    const lastActive = [...e.versions].reverse().find((v) => v.active);
    const current = now && now.active ? now : e.versions.find((v) => v.effectiveFrom > t && v.active) || lastActive;
    let state = "running";
    if (e.deletedAt) state = "deleted";
    else if (!now) state = "not_started";
    else if (!now.active) state = e.versions.some((v) => v.effectiveFrom > t && v.active) ? "paused" : "ended";
    const estimate = current.isVariable ? O.estimateAt(current, per ? per.known : [], D.addDays(t, 1)) : null;
    const perPayment = estimate ? estimate.amount : current.amount;
    return {
      ...base,
      state,
      categoryId: current.categoryId,
      amount: perPayment,
      startingAmount: current.amount,
      isVariable: !!current.isVariable,
      estimateMethod: current.estimateMethod,
      estimate: estimate && { method: estimate.method, basis: estimate.basis },
      frequency: current.frequency,
      firstDate: current.firstDate,
      monthly: X.monthlyEquivalent(perPayment, current.frequency),
      startDate: e.versions[0].effectiveFrom,
      endsOn: state === "running" ? O.nextEnd(e, t) : null,
      endedOn: state === "ended" || state === "paused" ? O.endedOn(e, t) : null,
      plannedChanges: e.versions.filter((v) => v.effectiveFrom > t).length,
      nextDate: next ? next.date : null,
      lastDate: last ? last.date : null,
    };
  };

  const occurrenceOut = (o, expense) => ({
    expenseId: o.expenseId,
    name: o.name,
    vendor: expense.vendor,
    kind: o.kind,
    scheduledDate: o.scheduledDate,
    date: o.date,
    month: o.month,
    categoryId: o.categoryId,
    amount: o.amount,
    status: o.status,
    estimated: o.estimated,
    estimate: o.estimate,
    entered: o.entered,
    isVariable: o.isVariable,
    moved: o.moved,
    note: o.note,
    frequency: o.frequency || null,
    part: o.part || null,
    excludeFromTypical: !!o.excludeFromTypical,
    rowVersion: expense.rowVersion,
  });

  const loadAll = async (ctx, horizonMonth, transaction) => {
    const expenses = await repo.loadExpenses(sequelize, { transaction });
    return { expenses, book: bookFor(expenses, ctx, horizonMonth) };
  };

  const historyRows = async ({ where = "", replacements = {}, limit = 50 }) => {
    const rows = await repo.q(
      sequelize,
      `SELECT h.id, DATE_FORMAT(h.occurredAt, '%Y-%m-%d %H:%i:%s') AS occurredAt, h.userId, COALESCE(u.name, u.username) AS userName, h.action, h.entityType, h.entityId,
         h.changeKind, h.reason, h.affectedMonths, DATE_FORMAT(h.earliestAffectedDate, '%Y-%m-%d') AS earliestAffectedDate, h.effectJson, h.beforeJson, h.afterJson,
         e.name AS expenseName
       FROM opexHistory h LEFT JOIN Users u ON u.id = h.userId
       LEFT JOIN opexExpenses e ON h.entityType = 'expense' AND e.id = h.entityId
       ${where} ORDER BY h.id DESC LIMIT ${Math.max(1, Math.min(200, Number(limit) || 50))}`,
      replacements
    );
    const json = (v) => (typeof v === "string" ? JSON.parse(v) : v);
    return rows.map((r) => ({
      id: Number(r.id),
      occurredAt: r.occurredAt,
      userId: Number(r.userId),
      userName: r.userName,
      action: r.action,
      entityType: r.entityType,
      entityId: r.entityId === null ? null : Number(r.entityId),
      expenseName: r.expenseName || null,
      changeKind: r.changeKind,
      reason: r.reason,
      affectedMonths: json(r.affectedMonths) || [],
      earliestAffectedDate: r.earliestAffectedDate,
      effect: json(r.effectJson),
      before: json(r.beforeJson),
      after: json(r.afterJson),
    }));
  };

  const dismissedFor = async (userId) => {
    const rows = await repo.q(sequelize, "SELECT alertKey, fingerprint FROM opexAlertDismissals WHERE userId = :userId", { userId });
    return new Map(rows.map((r) => [r.alertKey, r.fingerprint]));
  };

  const overview = async ({ month, userId }) => {
    const ctx = await context();
    const m = month || ctx.currentMonth;
    if (!D.isMonth(m)) throw httpError(400, "Choose a month (YYYY-MM).", "bad_month");
    if (m < ctx.recordsStart) throw httpError(400, `Records start in ${ctx.recordsStart}.`, "before_records_start");
    const horizon = [D.addMonths(m, 1), D.addMonths(ctx.currentMonth, 13)].sort().pop();
    const { expenses, book } = await loadAll(ctx, horizon);
    const budgets = await repo.loadBudgets(sequelize);
    const byId = new Map(expenses.map((e) => [e.id, e]));
    const asOf = X.asOfFor(m, ctx.today);
    const oneOffsNow = X.oneOffAverage(book, ctx.today);
    const oneOffsAsOf = X.oneOffAverage(book, asOf);
    const view = X.monthView(book, m, X.phaseOf(m, ctx.today) === "past" ? oneOffsAsOf : oneOffsNow);
    const currentView = m === ctx.currentMonth ? view : X.monthView(book, ctx.currentMonth, oneOffsNow);
    const prev = D.addMonths(m, -1);
    const next = D.addMonths(m, 1);
    const catName = new Map(ctx.categories.map((c) => [c.id, c.name]));
    const dismissed = await dismissedFor(userId);
    const allAlerts = X.alerts(book, { settings: ctx.settings.alerts, view: currentView, budgets, categories: ctx.categories, categoryName: (id) => catName.get(id) })
      .filter((a) => dismissed.get(a.key) !== sha256(a.fingerprint))
      .map((a) => ({ ...a, fingerprint: sha256(a.fingerprint) }));
    const marks = await repo.q(
      sequelize,
      "SELECT changeKind, COUNT(*) AS n FROM opexHistory WHERE changeKind <> 'normal' AND JSON_CONTAINS(affectedMonths, JSON_QUOTE(:m)) GROUP BY changeKind",
      { m }
    );
    const mark = Object.fromEntries(marks.map((r) => [r.changeKind, Number(r.n)]));
    return {
      today: ctx.today,
      currentMonth: ctx.currentMonth,
      recordsStart: ctx.recordsStart,
      month: m,
      categories: ctx.categories,
      typical: X.typicalMonth(book, asOf),
      view,
      corrections: mark.correction || 0,
      lateEntries: mark.late_entry || 0,
      lastMonth: prev >= ctx.recordsStart ? X.monthView(book, prev, X.oneOffAverage(book, X.asOfFor(prev, ctx.today))) : null,
      nextMonth: X.monthView(book, next, oneOffsNow),
      budget: X.budgetView(view, budgets, ctx.categories),
      alerts: allAlerts,
      chart: X.chart(book),
      typicalNow: m === ctx.currentMonth ? null : X.typicalMonth(book, ctx.today).total,
      comingUp: X.comingUp(book, 30).map((o) => occurrenceOut(o, byId.get(o.expenseId))),
      next12: X.next12Months(book),
    };
  };

  const compare = async ({ from, to, month }) => {
    const ctx = await context();
    const t = to || D.addMonths(ctx.currentMonth, -1);
    const f = from || D.addMonths(t, -11);
    if (!D.isMonth(f) || !D.isMonth(t) || f > t) throw httpError(400, "Choose a range of months.", "bad_range");
    if (D.monthsBetween(f, t) > 59) throw httpError(400, "Choose at most 60 months.", "bad_range");
    const horizon = [t, month || ctx.currentMonth, D.addMonths(ctx.currentMonth, 12)].sort().pop();
    const { book } = await loadAll(ctx, horizon);
    return { ...X.compare(book, { from: f, to: t, month: month || ctx.currentMonth }), next12: X.next12Months(book), recordsStart: ctx.recordsStart, today: ctx.today };
  };

  const occurrences = async ({ from, to, status, categoryId, expenseId, kind, q }) => {
    const ctx = await context();
    const start = from || D.firstDay(ctx.recordsStart);
    const end = to || D.lastDay(ctx.currentMonth);
    if (!D.isDate(start) || !D.isDate(end) || start > end) throw httpError(400, "Choose a range of dates.", "bad_range");
    const { expenses, book } = await loadAll(ctx, [D.monthOf(end), ctx.currentMonth].sort().pop());
    const byId = new Map(expenses.map((e) => [e.id, e]));
    const statuses = status ? String(status).split(",") : null;
    const needle = q ? String(q).trim().toLowerCase() : "";
    const items = book.occurrences
      .filter((o) => o.date >= start && o.date <= end)
      .filter((o) => !statuses || statuses.includes(o.status))
      .filter((o) => !categoryId || o.categoryId === Number(categoryId))
      .filter((o) => !expenseId || o.expenseId === Number(expenseId))
      .filter((o) => !kind || X.natureOf(o) === kind || o.kind === kind)
      .filter((o) => !needle || o.name.toLowerCase().includes(needle) || String(byId.get(o.expenseId).vendor || "").toLowerCase().includes(needle))
      .map((o) => occurrenceOut(o, byId.get(o.expenseId)));
    const counted = items.filter((o) => o.status !== "skipped");
    return { from: start, to: end, today: ctx.today, items, total: counted.reduce((s, o) => s + o.amount, 0), count: counted.length };
  };

  const listExpenses = async ({ q, categoryId, kind, state }) => {
    const ctx = await context();
    const { expenses, book } = await loadAll(ctx, D.addMonths(ctx.currentMonth, 13));
    const needle = q ? String(q).trim().toLowerCase() : "";
    const items = expenses
      .map((e) => describe(e, book, ctx))
      .filter((e) => (state === "deleted" ? e.state === "deleted" : state ? e.state === state : e.state !== "deleted"))
      .filter((e) => !kind || e.kind === kind)
      .filter((e) => !categoryId || e.categoryId === Number(categoryId))
      .filter((e) => !needle || e.name.toLowerCase().includes(needle) || String(e.vendor || "").toLowerCase().includes(needle) || String(e.notes || "").toLowerCase().includes(needle));
    return { today: ctx.today, items };
  };

  const expenseDetail = async (id) => {
    const ctx = await context();
    const [expense] = await repo.loadExpenses(sequelize, { ids: [Number(id)] });
    if (!expense) throw httpError(404, "That expense doesn't exist.", "not_found");
    const book = bookFor([expense], ctx, D.addMonths(ctx.currentMonth, 12));
    const history = await historyRows({ where: "WHERE h.entityType = 'expense' AND h.entityId = :id", replacements: { id: expense.id }, limit: 100 });
    return {
      today: ctx.today,
      recordsStart: ctx.recordsStart,
      expense: { ...expense, entries: expense.entries },
      summary: describe(expense, book, ctx),
      occurrences: (book.per.get(expense.id)?.occurrences || []).map((o) => occurrenceOut(o, expense)),
      allocation: expense.kind === "allocated" ? O.allocationSummary(expense, ctx.today) : null,
      template: C.templateOf(expense, ctx.today),
      history,
    };
  };

  const suggestions = async ({ q }) => {
    const needle = String(q || "").trim();
    if (needle.length < 1) return { items: [] };
    const rows = await repo.q(
      sequelize,
      `SELECT e.name, e.kind, e.vendor, v.categoryId, v.amount, v.frequency, v.isVariable, MAX(e.id) AS lastId
       FROM opexExpenses e JOIN opexExpenseVersions v ON v.expenseId = e.id AND v.active = 1
       WHERE e.deletedAt IS NULL AND e.name LIKE :like
       GROUP BY e.name, e.kind, e.vendor, v.categoryId, v.amount, v.frequency, v.isVariable
       ORDER BY lastId DESC LIMIT 40`,
      { like: `%${needle.replace(/[%_\\]/g, (c) => `\\${c}`)}%` }
    );
    const seen = new Set();
    const items = [];
    for (const r of rows) {
      const key = `${r.name.toLowerCase()}|${r.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ name: r.name, kind: r.kind, vendor: r.vendor, categoryId: Number(r.categoryId), amount: toCents(r.amount), frequency: r.frequency, isVariable: repo.bool(r.isVariable) });
      if (items.length >= 8) break;
    }
    return { items };
  };

  const budgets = async ({ from, to }) => {
    const ctx = await context();
    const f = from || ctx.recordsStart;
    const t = to || D.addMonths(ctx.currentMonth, 2);
    if (!D.isMonth(f) || !D.isMonth(t) || f > t || D.monthsBetween(f, t) > 35) throw httpError(400, "Choose up to 36 months.", "bad_range");
    const rows = await repo.loadBudgets(sequelize);
    const { book } = await loadAll(ctx, [t, ctx.currentMonth].sort().pop());
    const months = D.monthRange(f < ctx.recordsStart ? ctx.recordsStart : f, t);
    const grid = months.map((m) => {
      const view = X.monthView(book, m, X.oneOffAverage(book, X.asOfFor(m, ctx.today)));
      const bv = X.budgetView(view, rows, ctx.categories);
      const source = (categoryId) => {
        const r = X.budgetFor(rows, categoryId, m).row;
        return r ? (r.thisMonthOnly ? "month" : r.fromMonth === m ? "set" : "carried") : null;
      };
      return {
        month: m,
        phase: X.phaseOf(m, ctx.today),
        overall: { ...bv.overall, source: source(null) },
        categories: bv.categories.map((c) => ({ ...c, source: source(c.categoryId) })),
      };
    });
    return { today: ctx.today, recordsStart: ctx.recordsStart, categories: ctx.categories, months: grid, rows };
  };

  const settings = async (access) => {
    const ctx = await context();
    return { recordsStart: ctx.recordsStart, alerts: X.alertSettings(ctx.settings.alerts), rowVersion: ctx.settings.rowVersion, categories: ctx.categories, level: access.level, today: ctx.today };
  };

  const history = async ({ expenseId, kind, limit }) => {
    const where = [];
    const replacements = {};
    if (expenseId) {
      where.push("h.entityType = 'expense' AND h.entityId = :expenseId");
      replacements.expenseId = Number(expenseId);
    }
    if (kind) {
      where.push("h.changeKind = :kind");
      replacements.kind = String(kind);
    }
    return { items: await historyRows({ where: where.length ? `WHERE ${where.join(" AND ")}` : "", replacements, limit }) };
  };

  const accessList = async () => {
    const rows = await repo.q(
      sequelize,
      `SELECT a.userId, a.level, DATE_FORMAT(a.grantedAt, '%Y-%m-%d %H:%i:%s') AS grantedAt, u.name, u.username, u.isActive
       FROM opexAccess a JOIN Users u ON u.id = a.userId ORDER BY FIELD(a.level, 'owner', 'edit', 'view'), u.name`
    );
    const candidates = await repo.q(sequelize, "SELECT u.id, u.name, u.username FROM Users u LEFT JOIN opexAccess a ON a.userId = u.id WHERE a.userId IS NULL AND u.isActive = 1 ORDER BY u.name");
    return {
      items: rows.map((r) => ({ userId: Number(r.userId), level: r.level, grantedAt: r.grantedAt, name: r.name, username: r.username, isActive: repo.bool(r.isActive) })),
      candidates: candidates.map((r) => ({ userId: Number(r.id), name: r.name, username: r.username })),
    };
  };

  // ---------------------------------------------------------------- changes

  const needReason = (effect, reason) => {
    if (!reason) {
      throw httpError(409, "This changes months that have ended. Check the effect and give a reason to correct them.", "correction_needed", { effect });
    }
  };

  const createExpense = async ({ requestId, input, userId }) => {
    const normalized = normalizeInput(input);
    return runCommand(sequelize, { requestId, command: "create_expense", payload: input, userId }, async (t) => {
      const ctx = await context(t);
      const created = C.createExpense(normalized, engineCtx(ctx));
      const effect = C.effectOf(null, created, ctx);
      const changeKind = C.kindOf(effect, { lateEntryAllowed: true });
      const id = await repo.insertExpense(sequelize, t, created, userId);
      const [saved] = await repo.loadExpenses(sequelize, { transaction: t, ids: [id] });
      await recordHistory(sequelize, t, {
        userId,
        action: "create",
        entityType: "expense",
        entityId: id,
        changeKind,
        affectedMonths: effect.months.map((m) => m.month),
        earliestAffectedDate: effect.earliestAffectedDate,
        effect: effect.months,
        after: historyDiff(null, saved).after,
        requestId,
      });
      return { id, rowVersion: saved.rowVersion, changeKind, effect: effect.months };
    });
  };

  /** What a change would do, without saving it (the correction dialog shows this before asking for a reason). */
  const previewChange = async ({ expenseId, change }) => {
    const ctx = await context();
    const [before] = await repo.loadExpenses(sequelize, { ids: [Number(expenseId)] });
    if (!before) throw httpError(404, "That expense doesn't exist.", "not_found");
    const c = normalizeChange(change);
    const after = C.applyChange(before, c, engineCtx(ctx));
    const effect = C.effectOf(before, after, ctx);
    const changeKind = C.kindOf(effect, { lateEntryAllowed: C.isFill(before, c) });
    return { changeKind, effect: effect.months, earliestAffectedDate: effect.earliestAffectedDate, needsReason: changeKind === "correction" || c.type === "delete" || c.type === "restore" };
  };

  const applyToExpense = async (t, ctx, { expenseId, rowVersion, change, reason, userId, requestId, action }) => {
    const before = await repo.lockExpense(sequelize, t, expenseId);
    if (rowVersion !== undefined && rowVersion !== null && Number(rowVersion) !== before.rowVersion) {
      throw httpError(409, "Someone else changed this expense. Reload it and try again.", "stale", { rowVersion: before.rowVersion });
    }
    const after = C.applyChange(before, change, engineCtx(ctx));
    const effect = C.effectOf(before, after, ctx);
    const changeKind = C.kindOf(effect, { lateEntryAllowed: C.isFill(before, change) });
    if (change.type === "delete" || change.type === "restore") {
      if (!reason) throw httpError(400, "Give a reason.", "reason_required", { effect: effect.months });
    } else if (changeKind === "correction") needReason(effect, reason);
    const newRowVersion = await repo.saveExpense(sequelize, t, before, after, userId, { deleteReason: change.type === "delete" ? reason : null });
    const diff = historyDiff(before, after);
    await recordHistory(sequelize, t, {
      userId,
      action: action || ACTIONS[change.type] || change.type,
      entityType: "expense",
      entityId: before.id,
      changeKind,
      reason,
      affectedMonths: effect.months.map((m) => m.month),
      earliestAffectedDate: effect.earliestAffectedDate,
      effect: effect.months,
      before: diff.before,
      after: diff.after,
      requestId,
    });
    return { id: before.id, rowVersion: newRowVersion, changeKind, effect: effect.months };
  };

  const changeExpense = async ({ requestId, expenseId, rowVersion, change, reason, userId }) => {
    const c = normalizeChange(change);
    const r = cleanReason(reason);
    return runCommand(sequelize, { requestId, command: "change_expense", payload: { expenseId, rowVersion, change, reason: r }, userId }, async (t) => {
      const ctx = await context(t);
      return applyToExpense(t, ctx, { expenseId: Number(expenseId), rowVersion, change: c, reason: r, userId, requestId });
    });
  };

  const createCategory = async ({ requestId, name, userId }) =>
    runCommand(sequelize, { requestId, command: "create_category", payload: { name }, userId }, async (t) => {
      const n = String(name || "").trim();
      if (!n || n.length > 80) throw httpError(400, "A category needs a name (up to 80 characters).", "bad_name");
      const [[dup]] = await sequelize.query("SELECT id FROM opexCategories WHERE name = :n", { replacements: { n }, transaction: t });
      if (dup) throw httpError(409, "There is already a category with that name.", "duplicate_name");
      const [[max]] = await sequelize.query("SELECT COALESCE(MAX(sortOrder), 0) AS m FROM opexCategories", { transaction: t });
      const [id] = await sequelize.query("INSERT INTO opexCategories (name, sortOrder, createdBy) VALUES (:n, :o, :userId)", { replacements: { n, o: Number(max.m) + 10, userId }, transaction: t, type: QueryTypes.INSERT });
      await recordHistory(sequelize, t, { userId, action: "create_category", entityType: "category", entityId: id, after: { name: n }, requestId });
      return { id: Number(id) };
    });

  const updateCategory = async ({ requestId, id, rowVersion, name, archived, sortOrder, userId }) =>
    runCommand(sequelize, { requestId, command: "update_category", payload: { id, rowVersion, name, archived, sortOrder }, userId }, async (t) => {
      const [[row]] = await sequelize.query("SELECT id, name, sortOrder, archivedAt, rowVersion FROM opexCategories WHERE id = :id FOR UPDATE", { replacements: { id }, transaction: t });
      if (!row) throw httpError(404, "That category doesn't exist.", "not_found");
      if (Number(rowVersion) !== Number(row.rowVersion)) throw httpError(409, "Someone else changed this category. Reload and try again.", "stale");
      const next = { name: row.name, sortOrder: Number(row.sortOrder), archived: !!row.archivedAt };
      if (name !== undefined) {
        const n = String(name || "").trim();
        if (!n || n.length > 80) throw httpError(400, "A category needs a name (up to 80 characters).", "bad_name");
        const [[dup]] = await sequelize.query("SELECT id FROM opexCategories WHERE name = :n AND id <> :id", { replacements: { n, id }, transaction: t });
        if (dup) throw httpError(409, "There is already a category with that name.", "duplicate_name");
        next.name = n;
      }
      if (sortOrder !== undefined) next.sortOrder = Number(sortOrder) || 0;
      if (archived !== undefined) next.archived = !!archived;
      await sequelize.query(
        `UPDATE opexCategories SET name = :name, sortOrder = :sortOrder, archivedAt = ${next.archived ? "COALESCE(archivedAt, CURRENT_TIMESTAMP(3))" : "NULL"}, rowVersion = rowVersion + 1 WHERE id = :id`,
        { replacements: { id, name: next.name, sortOrder: next.sortOrder }, transaction: t }
      );
      await recordHistory(sequelize, t, { userId, action: "update_category", entityType: "category", entityId: Number(id), before: { name: row.name, sortOrder: Number(row.sortOrder), archived: !!row.archivedAt }, after: next, requestId });
      return { id: Number(id) };
    });

  /** Moves every expense still running in one category to another, from the 1st of this month (a normal edit). */
  const moveCategoryExpenses = async ({ requestId, fromCategoryId, toCategoryId, userId }) =>
    runCommand(sequelize, { requestId, command: "move_category", payload: { fromCategoryId, toCategoryId }, userId }, async (t) => {
      const ctx = await context(t);
      const from = Number(fromCategoryId);
      const to = Number(toCategoryId);
      if (from === to) throw httpError(400, "Choose a different category.", "same_category");
      const target = ctx.categories.find((c) => c.id === to);
      if (!target || target.archivedAt) throw httpError(400, "Choose a category that isn't archived.", "bad_category");
      const monthStart = D.firstDay(ctx.currentMonth);
      const expenses = (await repo.loadExpenses(sequelize, { transaction: t })).filter((e) => !e.deletedAt && e.kind !== "one_time");
      const moved = [];
      for (const e of expenses) {
        let change = null;
        if (e.kind === "recurring") {
          const at = D.maxDate(monthStart, e.versions[0].effectiveFrom);
          const v = O.versionAt(e, at);
          const later = e.versions.some((x) => x.effectiveFrom > at && x.active && x.categoryId === from);
          if (v && v.active && v.categoryId === from) change = { type: "version", effectiveFrom: at, categoryId: to };
          else if (later) {
            const first = e.versions.find((x) => x.effectiveFrom > at && x.active && x.categoryId === from);
            change = { type: "version", effectiveFrom: first.effectiveFrom, categoryId: to };
          }
        } else {
          const parts = O.allocationParts(e).filter((p) => p.month >= ctx.currentMonth);
          if (parts.length && parts[0].v.categoryId === from) {
            change = ctx.currentMonth > e.versions[0].allocationStartMonth ? { type: "respread", fromMonth: ctx.currentMonth, categoryId: to } : { type: "respread_all", categoryId: to };
          }
        }
        if (!change) continue;
        // eslint-disable-next-line no-await-in-loop
        const r = await applyToExpense(t, ctx, { expenseId: e.id, change, reason: null, userId, requestId, action: "move_category" });
        moved.push({ id: e.id, name: e.name, changeKind: r.changeKind });
      }
      return { moved };
    });

  const setBudget = async ({ requestId, categoryId, month, amount, scope, reason, userId }) => {
    const cents = amountIn(amount, "Budget");
    const r = cleanReason(reason);
    const catId = categoryId === null || categoryId === undefined || categoryId === "" ? null : Number(categoryId);
    return runCommand(sequelize, { requestId, command: "set_budget", payload: { categoryId: catId, month, amount, scope, reason: r }, userId }, async (t) => {
      const ctx = await context(t);
      await sequelize.query("SELECT id FROM opexSettings WHERE id = 1 FOR UPDATE", { transaction: t }); // one budget change at a time
      const rows = await repo.loadBudgets(sequelize, t);
      const next = B.setBudget(rows, { categoryId: catId, month, amount: scope === "inherit" ? null : cents ?? null, scope }, engineCtx(ctx));
      const effect = B.budgetEffect(rows, next, catId, ctx, D.addMonths([month, ctx.currentMonth].sort().pop(), 24));
      if (effect.endedMonths.length) needReason({ months: effect.months, endedMonths: effect.endedMonths }, r);
      const mine = next.filter((x) => (x.categoryId ?? null) === catId);
      await repo.saveBudgets(sequelize, t, catId, mine, userId);
      await recordHistory(sequelize, t, {
        userId,
        action: "set_budget",
        entityType: "budget",
        entityId: catId,
        changeKind: effect.endedMonths.length ? "correction" : "normal",
        reason: r,
        affectedMonths: effect.months.map((m) => m.month),
        effect: effect.months,
        before: rows.filter((x) => (x.categoryId ?? null) === catId),
        after: mine,
        requestId,
      });
      return { categoryId: catId, months: effect.months };
    });
  };

  const validateAlerts = (alerts) => {
    if (!alerts || typeof alerts !== "object") throw httpError(400, "Alert settings are missing.", "bad_alerts");
    const out = {};
    const limits = { percent: [1, 500], days: [1, 90] };
    for (const [key, defaults] of Object.entries(X.DEFAULT_ALERTS)) {
      const given = alerts[key] || {};
      const item = { on: given.on === undefined ? defaults.on : !!given.on };
      for (const field of ["percent", "days"]) {
        if (defaults[field] === undefined) continue;
        const n = given[field] === undefined ? defaults[field] : Number(given[field]);
        if (!Number.isInteger(n) || n < limits[field][0] || n > limits[field][1]) throw httpError(400, `${key}: ${field} must be a whole number from ${limits[field][0]} to ${limits[field][1]}.`, "bad_alerts");
        item[field] = n;
      }
      out[key] = item;
    }
    return out;
  };

  const lockSettings = async (t, rowVersion) => {
    const [[row]] = await sequelize.query("SELECT recordsStartMonth, alertsJson, rowVersion FROM opexSettings WHERE id = 1 FOR UPDATE", { transaction: t });
    if (Number(rowVersion) !== Number(row.rowVersion)) throw httpError(409, "Someone else changed the settings. Reload and try again.", "stale");
    return row;
  };

  const setAlerts = async ({ requestId, alerts, rowVersion, userId }) => {
    const valid = validateAlerts(alerts);
    return runCommand(sequelize, { requestId, command: "set_alerts", payload: { alerts, rowVersion }, userId }, async (t) => {
      await context(t);
      const row = await lockSettings(t, rowVersion);
      await sequelize.query("UPDATE opexSettings SET alertsJson = :a, rowVersion = rowVersion + 1, updatedBy = :userId, updatedAt = CURRENT_TIMESTAMP(3) WHERE id = 1", { replacements: { a: JSON.stringify(valid), userId }, transaction: t });
      await recordHistory(sequelize, t, { userId, action: "set_alerts", entityType: "settings", before: typeof row.alertsJson === "string" ? JSON.parse(row.alertsJson) : row.alertsJson, after: valid, requestId });
      return { alerts: valid };
    });
  };

  const setRecordsStart = async ({ requestId, month, reason, rowVersion, userId }) => {
    const r = cleanReason(reason);
    return runCommand(sequelize, { requestId, command: "set_records_start", payload: { month, reason: r, rowVersion }, userId }, async (t) => {
      const ctx = await context(t);
      if (!D.isMonth(month)) throw httpError(400, "Choose a month.", "bad_month");
      if (month > ctx.currentMonth) throw httpError(400, "Records can't start after this month.", "bad_month");
      if (!r) throw httpError(400, "Give a reason.", "reason_required");
      const row = await lockSettings(t, rowVersion);
      if (row.recordsStartMonth === month) throw httpError(400, "That is already the records start.", "nothing_changed");
      const [[early]] = await sequelize.query(
        `SELECT COUNT(*) AS n FROM opexExpenses e JOIN opexExpenseVersions v ON v.expenseId = e.id
         WHERE e.deletedAt IS NULL AND e.kind = 'one_time' AND v.date < :start`,
        { replacements: { start: D.firstDay(month) }, transaction: t }
      );
      const [[budgetRows]] = await sequelize.query("SELECT COUNT(*) AS n FROM opexBudgets WHERE fromMonth < :m AND thisMonthOnly = 1", { replacements: { m: month }, transaction: t });
      await sequelize.query("UPDATE opexSettings SET recordsStartMonth = :m, rowVersion = rowVersion + 1, updatedBy = :userId, updatedAt = CURRENT_TIMESTAMP(3) WHERE id = 1", { replacements: { m: month, userId }, transaction: t });
      const lo = [month, row.recordsStartMonth].sort()[0];
      const hi = [month, row.recordsStartMonth].sort()[1];
      const affected = D.monthRange(lo, D.addMonths(hi, -1));
      await recordHistory(sequelize, t, {
        userId,
        action: "set_records_start",
        entityType: "settings",
        changeKind: "correction",
        reason: r,
        affectedMonths: affected,
        before: { recordsStart: row.recordsStartMonth },
        after: { recordsStart: month, hiddenOneTimeExpenses: Number(early.n), hiddenMonthBudgets: Number(budgetRows.n) },
        requestId,
      });
      return { recordsStart: month, hiddenOneTimeExpenses: Number(early.n) };
    });
  };

  const grantAccess = async ({ requestId, targetUserId, level, userId }) =>
    runCommand(sequelize, { requestId, command: "grant_access", payload: { targetUserId, level }, userId }, async (t) => {
      if (!["edit", "view"].includes(level)) throw httpError(400, "Choose view or edit.", "bad_level");
      const target = Number(targetUserId);
      if (target === Number(userId)) throw httpError(400, "The owner's own access can't be changed here.", "owner_protected");
      const [[user]] = await sequelize.query("SELECT id, isActive FROM Users WHERE id = :id", { replacements: { id: target }, transaction: t });
      if (!user || !repo.bool(user.isActive)) throw httpError(400, "Choose an active user.", "bad_user");
      const [[cur]] = await sequelize.query("SELECT level FROM opexAccess WHERE userId = :id FOR UPDATE", { replacements: { id: target }, transaction: t });
      if (cur && cur.level === "owner") throw httpError(400, "The owner's access can't be changed here.", "owner_protected");
      await sequelize.query(
        "INSERT INTO opexAccess (userId, level, grantedBy) VALUES (:id, :level, :by) ON DUPLICATE KEY UPDATE level = VALUES(level), grantedBy = VALUES(grantedBy), grantedAt = CURRENT_TIMESTAMP(3)",
        { replacements: { id: target, level, by: userId }, transaction: t }
      );
      await recordHistory(sequelize, t, { userId, action: "grant_access", entityType: "access", entityId: target, before: cur ? { level: cur.level } : null, after: { level }, requestId });
      return { userId: target, level };
    });

  const revokeAccess = async ({ requestId, targetUserId, userId }) =>
    runCommand(sequelize, { requestId, command: "revoke_access", payload: { targetUserId }, userId }, async (t) => {
      const target = Number(targetUserId);
      const [[cur]] = await sequelize.query("SELECT level FROM opexAccess WHERE userId = :id FOR UPDATE", { replacements: { id: target }, transaction: t });
      if (!cur) throw httpError(404, "That user has no access.", "not_found");
      if (cur.level === "owner") throw httpError(400, "The owner's access can't be removed here.", "owner_protected");
      await sequelize.query("DELETE FROM opexAccess WHERE userId = :id", { replacements: { id: target }, transaction: t });
      await recordHistory(sequelize, t, { userId, action: "revoke_access", entityType: "access", entityId: target, before: { level: cur.level }, after: null, requestId });
      return { userId: target };
    });

  const dismissAlert = async ({ key, fingerprint, userId }) => {
    if (!key || String(key).length > 120 || !/^[a-f0-9]{64}$/.test(String(fingerprint || ""))) throw httpError(400, "Unknown alert.", "bad_alert");
    await sequelize.query(
      "INSERT INTO opexAlertDismissals (userId, alertKey, fingerprint) VALUES (:userId, :key, :fp) ON DUPLICATE KEY UPDATE fingerprint = VALUES(fingerprint), dismissedAt = CURRENT_TIMESTAMP(3)",
      { replacements: { userId, key: String(key), fp: String(fingerprint) } }
    );
    return { ok: true };
  };

  return {
    context,
    overview,
    compare,
    occurrences,
    listExpenses,
    expenseDetail,
    suggestions,
    budgets,
    settings,
    history,
    accessList,
    createExpense,
    previewChange,
    changeExpense,
    createCategory,
    updateCategory,
    moveCategoryExpenses,
    setBudget,
    setAlerts,
    setRecordsStart,
    grantAccess,
    revokeAccess,
    dismissAlert,
  };
};

module.exports = { createOpexService, historyDiff };
