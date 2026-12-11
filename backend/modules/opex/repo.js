"use strict";
// Reading and writing the opex tables. Rows become the plain objects the engine works with (dates as "YYYY-MM-DD",
// money as integer cents) and back. Dates are always read through DATE_FORMAT, so the connection time zone can't
// shift them.

const { QueryTypes } = require("sequelize");
const { toCents, toDecimal } = require("./engine/money");
const { httpError } = require("./shared");

const q = async (sequelize, sql, replacements, transaction) => {
  const [rows] = await sequelize.query(sql, { replacements, transaction });
  return rows;
};
const bool = (v) => v === 1 || v === true || v === "1";
const cents = (v) => (v === null || v === undefined ? null : toCents(v));
const dec = (v) => (v === null || v === undefined ? null : toDecimal(v));

const VERSION_COLUMNS = `id, expenseId, DATE_FORMAT(effectiveFrom, '%Y-%m-%d') AS effectiveFrom, active, categoryId, amount,
  DATE_FORMAT(date, '%Y-%m-%d') AS date, frequency, DATE_FORMAT(firstDate, '%Y-%m-%d') AS firstDate, isVariable, estimateMethod,
  allocationMonths, allocationStartMonth`;
const ENTRY_COLUMNS = `expenseId, DATE_FORMAT(scheduledDate, '%Y-%m-%d') AS scheduledDate, amount, DATE_FORMAT(movedToDate, '%Y-%m-%d') AS movedToDate,
  skipped, note, updatedBy, DATE_FORMAT(updatedAt, '%Y-%m-%d %H:%i:%s') AS updatedAt`;
const EXPENSE_COLUMNS = `id, kind, name, vendor, notes, excludeFromTypical, DATE_FORMAT(deletedAt, '%Y-%m-%d %H:%i:%s') AS deletedAt, deletedBy, deleteReason,
  rowVersion, createdBy, DATE_FORMAT(createdAt, '%Y-%m-%d %H:%i:%s') AS createdAt, updatedBy, DATE_FORMAT(updatedAt, '%Y-%m-%d %H:%i:%s') AS updatedAt`;

const toVersion = (r) => ({
  id: Number(r.id),
  effectiveFrom: r.effectiveFrom,
  active: bool(r.active),
  categoryId: r.categoryId === null ? null : Number(r.categoryId),
  amount: cents(r.amount),
  date: r.date || null,
  frequency: r.frequency || null,
  firstDate: r.firstDate || null,
  isVariable: bool(r.isVariable),
  estimateMethod: r.estimateMethod || null,
  allocationMonths: r.allocationMonths === null ? null : Number(r.allocationMonths),
  allocationStartMonth: r.allocationStartMonth || null,
});
const toEntry = (r) => ({
  scheduledDate: r.scheduledDate,
  amount: cents(r.amount),
  movedToDate: r.movedToDate || null,
  skipped: bool(r.skipped),
  note: r.note || null,
  updatedBy: r.updatedBy === null ? null : Number(r.updatedBy),
  updatedAt: r.updatedAt,
});
const toExpense = (r) => ({
  id: Number(r.id),
  kind: r.kind,
  name: r.name,
  vendor: r.vendor || null,
  notes: r.notes || null,
  excludeFromTypical: bool(r.excludeFromTypical),
  deletedAt: r.deletedAt || null,
  deletedBy: r.deletedBy === null ? null : Number(r.deletedBy),
  deleteReason: r.deleteReason || null,
  rowVersion: Number(r.rowVersion),
  createdBy: Number(r.createdBy),
  createdAt: r.createdAt,
  updatedBy: r.updatedBy === null ? null : Number(r.updatedBy),
  updatedAt: r.updatedAt || null,
  versions: [],
  entries: [],
});

/** Every expense (deleted ones included) with its versions and entries. */
const loadExpenses = async (sequelize, { transaction, ids } = {}) => {
  const where = ids ? "WHERE id IN (:ids)" : "";
  const whereE = ids ? "WHERE expenseId IN (:ids)" : "";
  if (ids && !ids.length) return [];
  const [rows, versions, entries] = await Promise.all([
    q(sequelize, `SELECT ${EXPENSE_COLUMNS} FROM opexExpenses ${where} ORDER BY id`, { ids }, transaction),
    q(sequelize, `SELECT ${VERSION_COLUMNS} FROM opexExpenseVersions ${whereE} ORDER BY expenseId, effectiveFrom`, { ids }, transaction),
    q(sequelize, `SELECT ${ENTRY_COLUMNS} FROM opexOccurrenceEntries ${whereE} ORDER BY expenseId, scheduledDate`, { ids }, transaction),
  ]);
  const byId = new Map(rows.map((r) => [Number(r.id), toExpense(r)]));
  versions.forEach((v) => byId.get(Number(v.expenseId))?.versions.push(toVersion(v)));
  entries.forEach((e) => byId.get(Number(e.expenseId))?.entries.push(toEntry(e)));
  return [...byId.values()];
};

/** One expense, its row locked for the rest of the transaction (concurrent changes wait, then see the new version). */
const lockExpense = async (sequelize, transaction, id) => {
  const [row] = await q(sequelize, "SELECT id FROM opexExpenses WHERE id = :id FOR UPDATE", { id }, transaction);
  if (!row) throw httpError(404, "That expense doesn't exist.", "not_found");
  const [expense] = await loadExpenses(sequelize, { transaction, ids: [Number(id)] });
  return expense;
};

const insertVersion = (sequelize, transaction, expenseId, v) =>
  sequelize.query(
    `INSERT INTO opexExpenseVersions (id, expenseId, effectiveFrom, active, categoryId, amount, date, frequency, firstDate, isVariable, estimateMethod, allocationMonths, allocationStartMonth)
     VALUES (:id, :expenseId, :effectiveFrom, :active, :categoryId, :amount, :date, :frequency, :firstDate, :isVariable, :estimateMethod, :allocationMonths, :allocationStartMonth)`,
    {
      replacements: {
        id: v.id || null,
        expenseId,
        effectiveFrom: v.effectiveFrom,
        active: v.active ? 1 : 0,
        categoryId: v.active ? v.categoryId ?? null : null,
        amount: v.active ? dec(v.amount ?? null) : null,
        date: v.date || null,
        frequency: v.active ? v.frequency || null : null,
        firstDate: v.active ? v.firstDate || null : null,
        isVariable: v.active && v.isVariable ? 1 : 0,
        estimateMethod: v.active ? v.estimateMethod || null : null,
        allocationMonths: v.allocationMonths ?? null,
        allocationStartMonth: v.allocationStartMonth || null,
      },
      transaction,
    }
  );

const insertExpense = async (sequelize, transaction, e, userId) => {
  const [id] = await sequelize.query(
    `INSERT INTO opexExpenses (kind, name, vendor, notes, excludeFromTypical, createdBy, updatedBy, updatedAt)
     VALUES (:kind, :name, :vendor, :notes, :excl, :userId, :userId, CURRENT_TIMESTAMP(3))`,
    { replacements: { kind: e.kind, name: e.name, vendor: e.vendor || null, notes: e.notes || null, excl: e.excludeFromTypical ? 1 : 0, userId }, transaction, type: QueryTypes.INSERT }
  );
  for (const v of e.versions) {
    // eslint-disable-next-line no-await-in-loop
    await insertVersion(sequelize, transaction, id, { ...v, id: null });
  }
  return Number(id);
};

const sameEntry = (a, b) => a.amount === b.amount && (a.movedToDate || null) === (b.movedToDate || null) && !!a.skipped === !!b.skipped && (a.note || null) === (b.note || null);

/**
 * Writes the changed expense. The row version must still be the one the change was made on (409 stale otherwise);
 * it goes up by one. Versions are rewritten as a set (ids kept); entries are written where they changed.
 */
const saveExpense = async (sequelize, transaction, before, after, userId, { deleteReason } = {}) => {
  const deleting = !before.deletedAt && after.deletedAt;
  const restoring = before.deletedAt && !after.deletedAt;
  const [, affected] = await sequelize.query(
    `UPDATE opexExpenses SET name = :name, vendor = :vendor, notes = :notes, excludeFromTypical = :excl,
       deletedAt = ${deleting ? "CURRENT_TIMESTAMP(3)" : restoring ? "NULL" : "deletedAt"},
       deletedBy = ${deleting ? ":userId" : restoring ? "NULL" : "deletedBy"},
       deleteReason = ${deleting ? ":deleteReason" : restoring ? "NULL" : "deleteReason"},
       rowVersion = rowVersion + 1, updatedBy = :userId, updatedAt = CURRENT_TIMESTAMP(3)
     WHERE id = :id AND rowVersion = :rowVersion`,
    {
      replacements: { id: before.id, rowVersion: before.rowVersion, name: after.name, vendor: after.vendor || null, notes: after.notes || null, excl: after.excludeFromTypical ? 1 : 0, userId, deleteReason: deleteReason || null },
      transaction,
      type: QueryTypes.UPDATE,
    }
  );
  if (affected !== 1) throw httpError(409, "Someone else changed this expense. Reload it and try again.", "stale");

  const versionsChanged = JSON.stringify(before.versions) !== JSON.stringify(after.versions);
  if (versionsChanged) {
    await sequelize.query("DELETE FROM opexExpenseVersions WHERE expenseId = :id", { replacements: { id: before.id }, transaction });
    for (const v of after.versions) {
      // eslint-disable-next-line no-await-in-loop
      await insertVersion(sequelize, transaction, before.id, v);
    }
  }
  const oldEntries = new Map(before.entries.map((e) => [e.scheduledDate, e]));
  const newEntries = new Map((after.entries || []).map((e) => [e.scheduledDate, e]));
  for (const [d] of oldEntries) {
    if (!newEntries.has(d)) {
      // eslint-disable-next-line no-await-in-loop
      await sequelize.query("DELETE FROM opexOccurrenceEntries WHERE expenseId = :id AND scheduledDate = :d", { replacements: { id: before.id, d }, transaction });
    }
  }
  for (const [d, e] of newEntries) {
    const old = oldEntries.get(d);
    if (old && sameEntry(old, e)) continue;
    // eslint-disable-next-line no-await-in-loop
    await sequelize.query(
      `INSERT INTO opexOccurrenceEntries (expenseId, scheduledDate, amount, movedToDate, skipped, note, updatedBy, updatedAt)
       VALUES (:id, :d, :amount, :moved, :skipped, :note, :userId, CURRENT_TIMESTAMP(3))
       ON DUPLICATE KEY UPDATE amount = VALUES(amount), movedToDate = VALUES(movedToDate), skipped = VALUES(skipped), note = VALUES(note),
         updatedBy = VALUES(updatedBy), updatedAt = VALUES(updatedAt)`,
      { replacements: { id: before.id, d, amount: dec(e.amount), moved: e.movedToDate || null, skipped: e.skipped ? 1 : 0, note: e.note || null, userId }, transaction }
    );
  }
  return before.rowVersion + 1;
};

const loadCategories = async (sequelize, transaction) =>
  (await q(sequelize, "SELECT id, name, sortOrder, DATE_FORMAT(archivedAt, '%Y-%m-%d %H:%i:%s') AS archivedAt, rowVersion FROM opexCategories ORDER BY sortOrder, name", {}, transaction)).map((r) => ({
    id: Number(r.id),
    name: r.name,
    sortOrder: Number(r.sortOrder),
    archivedAt: r.archivedAt || null,
    rowVersion: Number(r.rowVersion),
  }));

const loadBudgets = async (sequelize, transaction) =>
  (await q(sequelize, "SELECT id, categoryId, fromMonth, thisMonthOnly, amount FROM opexBudgets ORDER BY categoryKey, fromMonth, thisMonthOnly", {}, transaction)).map((r) => ({
    id: Number(r.id),
    categoryId: r.categoryId === null ? null : Number(r.categoryId),
    fromMonth: r.fromMonth,
    thisMonthOnly: bool(r.thisMonthOnly),
    amount: cents(r.amount),
  }));

/** Replaces the budget rows of one category (null = overall) with `rows`. */
const saveBudgets = async (sequelize, transaction, categoryId, rows, userId) => {
  await sequelize.query(`DELETE FROM opexBudgets WHERE categoryKey = :key`, { replacements: { key: categoryId === null ? 0 : categoryId }, transaction });
  for (const r of rows) {
    // eslint-disable-next-line no-await-in-loop
    await sequelize.query("INSERT INTO opexBudgets (categoryId, fromMonth, thisMonthOnly, amount, updatedBy) VALUES (:categoryId, :fromMonth, :only, :amount, :userId)", {
      replacements: { categoryId, fromMonth: r.fromMonth, only: r.thisMonthOnly ? 1 : 0, amount: dec(r.amount), userId },
      transaction,
    });
  }
};

/** The settings row; created on first use with the current month as the records start (D-10: records start at go-live). */
const loadSettings = async (sequelize, currentMonth, transaction) => {
  await sequelize.query("INSERT IGNORE INTO opexSettings (id, recordsStartMonth) VALUES (1, :m)", { replacements: { m: currentMonth }, transaction });
  const [r] = await q(sequelize, "SELECT recordsStartMonth, alertsJson, rowVersion FROM opexSettings WHERE id = 1", {}, transaction);
  const alerts = typeof r.alertsJson === "string" ? JSON.parse(r.alertsJson) : r.alertsJson;
  return { recordsStart: r.recordsStartMonth, alerts: alerts || null, rowVersion: Number(r.rowVersion) };
};

module.exports = { q, loadExpenses, lockExpense, insertExpense, saveExpense, loadCategories, loadBudgets, saveBudgets, loadSettings, bool };
