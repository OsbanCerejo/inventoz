"use strict";

// The draft access configuration in the database (checkpoint 2): roles, their permissions, draft roles and exceptions
// per person, the owner's review decisions and two settings. All times are stored as UTC text and read back as ISO
// strings, so the server's time zone setting can't shift them.
//
// Checkpoint 3 adds who is switched over to these rules (accessEnforcement), who may give which roles
// (accessGrantAuthority), retired roles and each person's access version (Users.accessVersion). Until that database
// change is applied (cp3Ready), the checkpoint 2 parts keep working on their own.

const { QueryTypes } = require("sequelize");

const RECHECK_MS = 30 * 1000;
const TABLES = [
  "accesssettings",
  "accessroles",
  "accessrolepermissions",
  "accessuserroles",
  "accessexceptions",
  "accessreviewdecisions",
  "accessshadowevents",
  "accessshadowhealth",
];

/** "2026-12-13 15:04:05.123" (UTC) from a Date, ISO text or ms; null stays null. */
const toDb = (value) => {
  if (value === null || value === undefined || value === "") return null;
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().replace("T", " ").replace("Z", "");
};

/** SQL expression that reads a UTC DATETIME(3) column back as ISO text. */
const iso = (column, as) => `IF(${column} IS NULL, NULL, CONCAT(DATE_FORMAT(${column}, '%Y-%m-%dT%H:%i:%s.'), LPAD(FLOOR(MICROSECOND(${column}) / 1000), 3, '0'), 'Z')) AS ${as || column.split(".").pop()}`;

const createAccessStore = ({ sequelize } = {}) => {
  const db = () => sequelize || require("../../models").sequelize;
  const q = async (sql, replacements = {}, transaction = null) => {
    const [rows] = await db().query(sql, { replacements, transaction });
    return rows;
  };
  const insert = async (sql, replacements, transaction) => {
    const [id] = await db().query(sql, { replacements, transaction, type: QueryTypes.INSERT });
    return Number(id);
  };

  let ready = false;
  let checkedAt = 0;
  /** True once the checkpoint 2 tables exist. Never throws. */
  const tablesReady = async () => {
    if (ready) return true;
    if (Date.now() - checkedAt < RECHECK_MS) return false;
    checkedAt = Date.now();
    try {
      const rows = await q(
        `SELECT LOWER(TABLE_NAME) AS name FROM information_schema.TABLES
          WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) IN (:tables)`,
        { tables: TABLES }
      );
      ready = rows.length === TABLES.length;
    } catch (error) {
      ready = false;
    }
    return ready;
  };
  let cp3 = false;
  let cp3CheckedAt = 0;
  /** True once checkpoint 3's database change is applied. Never throws. */
  const cp3Ready = async () => {
    if (cp3) return true;
    if (cp3CheckedAt !== 0 && Date.now() - cp3CheckedAt < RECHECK_MS) return false;
    cp3CheckedAt = Date.now();
    try {
      const [tables, columns] = await Promise.all([
        q(
          `SELECT LOWER(TABLE_NAME) AS name FROM information_schema.TABLES
            WHERE TABLE_SCHEMA = DATABASE() AND LOWER(TABLE_NAME) IN ('accessenforcement', 'accessgrantauthority', 'accessenforcementhealth')`
        ),
        q(
          `SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND ((LOWER(TABLE_NAME) = 'users' AND COLUMN_NAME = 'accessVersion')
               OR (LOWER(TABLE_NAME) = 'accessroles' AND COLUMN_NAME = 'retiredAt'))`
        ),
      ]);
      cp3 = tables.length === 3 && columns.length === 2;
    } catch (error) {
      cp3 = false;
    }
    return cp3;
  };
  const resetReady = () => {
    ready = false;
    checkedAt = 0;
    cp3 = false;
    cp3CheckedAt = 0;
  };

  // Settings
  const settings = async (transaction = null) => {
    const rows = await q("SELECT name, value FROM accessSettings", {}, transaction);
    const out = {};
    for (const r of rows) out[r.name] = r.value;
    const enforceMode = ["some", "all"].includes(out.enforceMode) ? out.enforceMode : "off";
    return { shadowMode: out.shadowMode === "on" ? "on" : "off", configVersion: Number(out.configVersion) || 0, enforceMode };
  };
  const setSetting = async (name, value, userId, transaction) => {
    await q(
      `INSERT INTO accessSettings (name, value, updatedBy, updatedAt) VALUES (:name, :value, :userId, :now)
       ON DUPLICATE KEY UPDATE value = VALUES(value), updatedBy = VALUES(updatedBy), updatedAt = VALUES(updatedAt)`,
      { name, value: String(value), userId: userId ?? null, now: toDb(new Date()) },
      transaction
    );
  };
  /** Adds 1 to the draft configuration counter, inside the change's transaction. Returns the new number. */
  const bumpConfigVersion = async (userId, transaction) => {
    await q(
      "UPDATE accessSettings SET value = CAST(value AS UNSIGNED) + 1, updatedBy = :userId, updatedAt = :now WHERE name = 'configVersion'",
      { userId: userId ?? null, now: toDb(new Date()) },
      transaction
    );
    const [row] = await q("SELECT value FROM accessSettings WHERE name = 'configVersion'", {}, transaction);
    return Number(row && row.value) || 0;
  };

  // Roles
  const listRoles = async (transaction = null) => {
    const retired = (await cp3Ready()) ? `, ${iso("retiredAt")}, retiredBy` : "";
    const roles = await q(
      `SELECT id, name, description, isSystem, assignable, version, createdBy, ${iso("createdAt")}, updatedBy, ${iso("updatedAt")}${retired}
         FROM accessRoles ORDER BY isSystem DESC, name`,
      {},
      transaction
    );
    const perms = await q("SELECT roleId, permissionKey, addedBy FROM accessRolePermissions ORDER BY permissionKey", {}, transaction);
    const byRole = new Map();
    for (const p of perms) {
      if (!byRole.has(Number(p.roleId))) byRole.set(Number(p.roleId), []);
      byRole.get(Number(p.roleId)).push({ key: p.permissionKey, addedBy: p.addedBy === null ? null : Number(p.addedBy) });
    }
    return roles.map((r) => ({
      id: Number(r.id),
      name: r.name,
      description: r.description,
      isSystem: Number(r.isSystem) === 1,
      assignable: Number(r.assignable) === 1,
      version: Number(r.version),
      createdBy: r.createdBy === null ? null : Number(r.createdBy),
      createdAt: r.createdAt,
      updatedBy: r.updatedBy === null ? null : Number(r.updatedBy),
      updatedAt: r.updatedAt,
      retiredAt: r.retiredAt || null,
      retiredBy: r.retiredBy === null || r.retiredBy === undefined ? null : Number(r.retiredBy),
      permissions: byRole.get(Number(r.id)) || [],
    }));
  };
  const lockRole = async (id, transaction) => {
    const retired = (await cp3Ready()) ? ", retiredAt" : "";
    const [row] = await q(`SELECT id, name, isSystem, assignable, version${retired} FROM accessRoles WHERE id = :id FOR UPDATE`, { id }, transaction);
    return row
      ? {
          id: Number(row.id),
          name: row.name,
          isSystem: Number(row.isSystem) === 1,
          assignable: Number(row.assignable) === 1,
          version: Number(row.version),
          retired: !!row.retiredAt,
        }
      : null;
  };
  const createRole = async ({ name, description, permissions }, userId, transaction) => {
    const now = toDb(new Date());
    const id = await insert(
      `INSERT INTO accessRoles (name, description, isSystem, assignable, version, createdBy, createdAt, updatedBy, updatedAt)
       VALUES (:name, :description, 0, 1, 1, :userId, :now, :userId, :now)`,
      { name, description: description || null, userId, now },
      transaction
    );
    for (const key of permissions) {
      // eslint-disable-next-line no-await-in-loop
      await q("INSERT INTO accessRolePermissions (roleId, permissionKey, addedBy, addedAt) VALUES (:id, :key, :userId, :now)", { id, key, userId, now }, transaction);
    }
    return id;
  };
  /** Adds and removes permissions, renames; version + 1. */
  const updateRole = async (id, { name, description, add = [], remove = [] }, userId, transaction) => {
    const now = toDb(new Date());
    for (const key of add) {
      // eslint-disable-next-line no-await-in-loop
      await q(
        "INSERT IGNORE INTO accessRolePermissions (roleId, permissionKey, addedBy, addedAt) VALUES (:id, :key, :userId, :now)",
        { id, key, userId, now },
        transaction
      );
    }
    if (remove.length) await q("DELETE FROM accessRolePermissions WHERE roleId = :id AND permissionKey IN (:remove)", { id, remove }, transaction);
    await q(
      `UPDATE accessRoles SET version = version + 1, updatedBy = :userId, updatedAt = :now
         ${name !== undefined ? ", name = :name" : ""}${description !== undefined ? ", description = :description" : ""}
       WHERE id = :id`,
      { id, userId, now, name: name === undefined ? null : name, description: description === undefined ? null : description || null },
      transaction
    );
  };

  // Draft roles per person
  const assignmentColumns = `a.id, a.userId, a.roleId, a.roleVersion, a.reason, ${iso("a.startsAt", "startsAt")}, ${iso("a.expiresAt", "expiresAt")},
    a.assignedBy, ${iso("a.assignedAt", "assignedAt")}, ${iso("a.removedAt", "removedAt")}, a.removedBy, a.removeReason, r.name AS roleName, r.version AS currentRoleVersion`;
  const shapeAssignment = (r) => ({
    id: Number(r.id),
    userId: Number(r.userId),
    roleId: Number(r.roleId),
    roleName: r.roleName,
    roleVersion: Number(r.roleVersion),
    currentRoleVersion: Number(r.currentRoleVersion),
    reason: r.reason,
    startsAt: r.startsAt,
    expiresAt: r.expiresAt,
    assignedBy: r.assignedBy === null ? null : Number(r.assignedBy),
    assignedAt: r.assignedAt,
    removedAt: r.removedAt,
    removedBy: r.removedBy === null ? null : Number(r.removedBy),
    removeReason: r.removeReason,
  });
  const assignmentsFor = async (userIds, transaction = null) => {
    if (!userIds.length) return [];
    const rows = await q(
      `SELECT ${assignmentColumns} FROM accessUserRoles a JOIN accessRoles r ON r.id = a.roleId WHERE a.userId IN (:userIds) ORDER BY a.id`,
      { userIds },
      transaction
    );
    return rows.map(shapeAssignment);
  };
  const addAssignment = async ({ userId, roleId, roleVersion, reason, startsAt, expiresAt }, actorId, transaction) =>
    insert(
      `INSERT INTO accessUserRoles (userId, roleId, roleVersion, reason, startsAt, expiresAt, assignedBy, assignedAt)
       VALUES (:userId, :roleId, :roleVersion, :reason, :startsAt, :expiresAt, :actorId, :now)`,
      { userId, roleId, roleVersion, reason, startsAt: toDb(startsAt), expiresAt: toDb(expiresAt), actorId, now: toDb(new Date()) },
      transaction
    );
  const lockAssignment = async (id, transaction) => {
    const [row] = await q(`SELECT ${assignmentColumns} FROM accessUserRoles a JOIN accessRoles r ON r.id = a.roleId WHERE a.id = :id FOR UPDATE`, { id }, transaction);
    return row ? shapeAssignment(row) : null;
  };
  const removeAssignment = async (id, reason, actorId, transaction) => {
    await q(
      "UPDATE accessUserRoles SET removedAt = :now, removedBy = :actorId, removeReason = :reason WHERE id = :id AND removedAt IS NULL",
      { id, reason, actorId, now: toDb(new Date()) },
      transaction
    );
  };

  // Draft exceptions per person
  const exceptionColumns = `id, userId, permissionKey, effect, reason, carriedOver, ${iso("startsAt")}, ${iso("expiresAt")}, createdBy, ${iso("createdAt")},
    ${iso("revokedAt")}, revokedBy, revokeReason`;
  const shapeException = (r) => ({
    id: Number(r.id),
    userId: Number(r.userId),
    key: r.permissionKey,
    effect: r.effect,
    reason: r.reason,
    carriedOver: Number(r.carriedOver) === 1,
    startsAt: r.startsAt,
    expiresAt: r.expiresAt,
    createdBy: r.createdBy === null ? null : Number(r.createdBy),
    createdAt: r.createdAt,
    revokedAt: r.revokedAt,
    revokedBy: r.revokedBy === null ? null : Number(r.revokedBy),
    revokeReason: r.revokeReason,
  });
  const exceptionsFor = async (userIds, transaction = null) => {
    if (!userIds.length) return [];
    const rows = await q(`SELECT ${exceptionColumns} FROM accessExceptions WHERE userId IN (:userIds) ORDER BY id`, { userIds }, transaction);
    return rows.map(shapeException);
  };
  const addException = async ({ userId, key, effect, reason, carriedOver, startsAt, expiresAt }, actorId, transaction) =>
    insert(
      `INSERT INTO accessExceptions (userId, permissionKey, effect, reason, carriedOver, startsAt, expiresAt, createdBy, createdAt)
       VALUES (:userId, :key, :effect, :reason, :carriedOver, :startsAt, :expiresAt, :actorId, :now)`,
      { userId, key, effect, reason, carriedOver: carriedOver ? 1 : 0, startsAt: toDb(startsAt), expiresAt: toDb(expiresAt), actorId, now: toDb(new Date()) },
      transaction
    );
  const lockException = async (id, transaction) => {
    const [row] = await q(`SELECT ${exceptionColumns} FROM accessExceptions WHERE id = :id FOR UPDATE`, { id }, transaction);
    return row ? shapeException(row) : null;
  };
  const revokeException = async (id, reason, actorId, transaction) => {
    await q(
      "UPDATE accessExceptions SET revokedAt = :now, revokedBy = :actorId, revokeReason = :reason WHERE id = :id AND revokedAt IS NULL",
      { id, reason, actorId, now: toDb(new Date()) },
      transaction
    );
  };

  // Review decisions (only ever added to)
  const decisionsFor = async (userIds, transaction = null) => {
    if (!userIds.length) return [];
    const rows = await q(
      `SELECT id, userId, permissionKey, kind, decision, reason, basis, catalogVersion, policyVersion, configVersion, decidedBy, ${iso("decidedAt")}
         FROM accessReviewDecisions WHERE userId IN (:userIds) ORDER BY id`,
      { userIds },
      transaction
    );
    return rows.map((r) => ({
      id: Number(r.id),
      userId: Number(r.userId),
      key: r.permissionKey,
      kind: r.kind,
      decision: r.decision,
      reason: r.reason,
      basis: r.basis,
      catalogVersion: r.catalogVersion,
      policyVersion: r.policyVersion,
      configVersion: Number(r.configVersion),
      decidedBy: r.decidedBy === null ? null : Number(r.decidedBy),
      decidedAt: r.decidedAt,
    }));
  };
  const addDecision = async (row, transaction) =>
    insert(
      `INSERT INTO accessReviewDecisions (userId, permissionKey, kind, decision, reason, basis, catalogVersion, policyVersion, configVersion, decidedBy, decidedAt)
       VALUES (:userId, :key, :kind, :decision, :reason, :basis, :catalogVersion, :policyVersion, :configVersion, :decidedBy, :now)`,
      { ...row, now: toDb(new Date()) },
      transaction
    );

  /** Draft configuration per person for the engine: Map userId -> { roles, exceptions }. */
  const configsFor = async (userIds, transaction = null) => {
    const [roles, assignments, exceptions] = await Promise.all([listRoles(transaction), assignmentsFor(userIds, transaction), exceptionsFor(userIds, transaction)]);
    const roleById = new Map(roles.map((r) => [r.id, r]));
    const out = new Map(userIds.map((id) => [Number(id), { roles: [], exceptions: [], assignments: [], allExceptions: [] }]));
    for (const a of assignments) {
      const entry = out.get(a.userId);
      if (!entry) continue;
      entry.assignments.push(a);
      if (a.removedAt) continue;
      const role = roleById.get(a.roleId);
      entry.roles.push({
        assignmentId: a.id,
        roleId: a.roleId,
        name: a.roleName,
        permissions: role ? role.permissions : [],
        startsAt: a.startsAt,
        expiresAt: a.expiresAt,
        removedAt: a.removedAt,
        assignedBy: a.assignedBy,
      });
    }
    for (const e of exceptions) {
      const entry = out.get(e.userId);
      if (!entry) continue;
      entry.allExceptions.push(e);
      if (!e.revokedAt) entry.exceptions.push(e);
    }
    return { roles, byUser: out };
  };

  // Checkpoint 3 ---------------------------------------------------------------------------------------------------

  /** Raises the access version of these people (in the change's transaction), so every process reloads their access. */
  const bumpAccessVersions = async (userIds, transaction) => {
    const ids = [...new Set((userIds || []).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (!ids.length || !(await cp3Ready())) return;
    await q("UPDATE Users SET accessVersion = accessVersion + 1 WHERE id IN (:ids)", { ids }, transaction);
  };
  /** People holding a role now or later (not taken back). */
  const roleHolders = async (roleId, transaction = null) =>
    (await q("SELECT DISTINCT userId FROM accessUserRoles WHERE roleId = :roleId AND removedAt IS NULL", { roleId }, transaction)).map((r) => Number(r.userId));

  // Who is switched over (open rows)
  const switchedRows = async (transaction = null) => {
    if (!(await cp3Ready())) return [];
    const rows = await q(
      `SELECT e.id, e.userId, e.reason, e.startedBy, ${iso("e.startedAt", "startedAt")}, u.name, u.username
         FROM accessEnforcement e JOIN Users u ON u.id = e.userId WHERE e.openSlot = 1 ORDER BY e.startedAt`,
      {},
      transaction
    );
    return rows.map((r) => ({
      id: Number(r.id),
      userId: Number(r.userId),
      name: r.name,
      username: r.username,
      reason: r.reason,
      startedBy: r.startedBy === null ? null : Number(r.startedBy),
      startedAt: r.startedAt,
    }));
  };
  const lockSwitch = async (userId, transaction) => {
    const [row] = await q("SELECT id FROM accessEnforcement WHERE userId = :userId AND openSlot = 1 FOR UPDATE", { userId }, transaction);
    return row ? Number(row.id) : null;
  };
  const startSwitch = async (userId, reason, actorId, transaction) =>
    insert(
      `INSERT INTO accessEnforcement (userId, openSlot, reason, startedBy, startedAt) VALUES (:userId, 1, :reason, :actorId, :now)`,
      { userId, reason, actorId, now: toDb(new Date()) },
      transaction
    );
  const endSwitch = async (userId, reason, actorId, transaction) => {
    await q(
      `UPDATE accessEnforcement SET openSlot = NULL, endedAt = :now, endedBy = :actorId, endReason = :reason
        WHERE userId = :userId AND openSlot = 1`,
      { userId, reason, actorId, now: toDb(new Date()) },
      transaction
    );
  };
  /** Ends every open row; returns whose. */
  const endAllSwitches = async (reason, actorId, transaction) => {
    const ids = (await q("SELECT userId FROM accessEnforcement WHERE openSlot = 1 FOR UPDATE", {}, transaction)).map((r) => Number(r.userId));
    if (ids.length) {
      await q(
        "UPDATE accessEnforcement SET openSlot = NULL, endedAt = :now, endedBy = :actorId, endReason = :reason WHERE openSlot = 1",
        { reason, actorId, now: toDb(new Date()) },
        transaction
      );
    }
    return ids;
  };
  /** Each person's switch rows, newest first (for their page). */
  const switchHistoryFor = async (userId) => {
    if (!(await cp3Ready())) return [];
    const rows = await q(
      `SELECT id, reason, startedBy, ${iso("startedAt")}, endedBy, ${iso("endedAt")}, endReason FROM accessEnforcement WHERE userId = :userId ORDER BY id DESC LIMIT 50`,
      { userId }
    );
    return rows.map((r) => ({
      id: Number(r.id),
      reason: r.reason,
      startedBy: r.startedBy === null ? null : Number(r.startedBy),
      startedAt: r.startedAt,
      endedBy: r.endedBy === null ? null : Number(r.endedBy),
      endedAt: r.endedAt,
      endReason: r.endReason,
    }));
  };

  // Grant authority: which roles a person other than the owner may give
  const grantsFor = async (userIds, transaction = null) => {
    if (!userIds.length || !(await cp3Ready())) return [];
    const rows = await q(
      `SELECT g.id, g.userId, g.roleId, r.name AS roleName, g.reason, g.grantedBy, ${iso("g.grantedAt", "grantedAt")}
         FROM accessGrantAuthority g JOIN accessRoles r ON r.id = g.roleId
        WHERE g.userId IN (:userIds) AND g.openSlot = 1 ORDER BY r.name`,
      { userIds },
      transaction
    );
    return rows.map((r) => ({
      id: Number(r.id),
      userId: Number(r.userId),
      roleId: Number(r.roleId),
      roleName: r.roleName,
      reason: r.reason,
      grantedBy: r.grantedBy === null ? null : Number(r.grantedBy),
      grantedAt: r.grantedAt,
    }));
  };
  const addGrant = async ({ userId, roleId, reason }, actorId, transaction) =>
    insert(
      `INSERT INTO accessGrantAuthority (userId, roleId, openSlot, reason, grantedBy, grantedAt) VALUES (:userId, :roleId, 1, :reason, :actorId, :now)`,
      { userId, roleId, reason, actorId, now: toDb(new Date()) },
      transaction
    );
  const lockGrant = async (id, transaction) => {
    const [row] = await q("SELECT id, userId, roleId, openSlot FROM accessGrantAuthority WHERE id = :id FOR UPDATE", { id }, transaction);
    return row ? { id: Number(row.id), userId: Number(row.userId), roleId: Number(row.roleId), open: row.openSlot !== null } : null;
  };
  const revokeGrant = async (id, reason, actorId, transaction) => {
    await q(
      "UPDATE accessGrantAuthority SET openSlot = NULL, revokedAt = :now, revokedBy = :actorId, revokeReason = :reason WHERE id = :id AND openSlot = 1",
      { id, reason, actorId, now: toDb(new Date()) },
      transaction
    );
  };
  /** Ends every grant authority that names this role (when a role starts giving admin or owner-controlled permissions). */
  const revokeGrantsForRole = async (roleId, reason, actorId, transaction) => {
    if (!(await cp3Ready())) return [];
    const ids = (await q("SELECT userId FROM accessGrantAuthority WHERE roleId = :roleId AND openSlot = 1 FOR UPDATE", { roleId }, transaction)).map((r) => Number(r.userId));
    if (ids.length) {
      await q(
        "UPDATE accessGrantAuthority SET openSlot = NULL, revokedAt = :now, revokedBy = :actorId, revokeReason = :reason WHERE roleId = :roleId AND openSlot = 1",
        { roleId, reason, actorId, now: toDb(new Date()) },
        transaction
      );
    }
    return ids;
  };

  // Retired roles
  const setRetired = async (id, retired, actorId, transaction) => {
    await q(
      `UPDATE accessRoles SET retiredAt = ${retired ? ":now" : "NULL"}, retiredBy = ${retired ? ":actorId" : "NULL"}, updatedBy = :actorId, updatedAt = :now WHERE id = :id`,
      { id, actorId, now: toDb(new Date()) },
      transaction
    );
  };

  /** Today's ticks (allowed) per person, for the containment rule. */
  const ticksFor = async (userIds, transaction = null) => {
    if (!userIds.length) return new Map();
    const rows = await q(
      `SELECT up.userId, p.\`key\` AS k FROM UserPermissions up JOIN Permissions p ON p.id = up.permissionId
        WHERE up.userId IN (:userIds) AND up.allowed = 1`,
      { userIds },
      transaction
    );
    const out = new Map(userIds.map((id) => [Number(id), []]));
    for (const r of rows) out.get(Number(r.userId)).push(r.k);
    return out;
  };

  /** Security history rows with filters, newest first. before: a seq to page back from. */
  const securityHistory = async ({ userId = null, event = null, from = null, to = null, before = null, limit = 100 } = {}) => {
    const where = [];
    const replacements = {};
    if (userId) {
      where.push("(actorUserId = :userId OR (targetType = 'user' AND targetId = :userIdText))");
      replacements.userId = Number(userId);
      replacements.userIdText = String(Number(userId));
    }
    if (event) {
      where.push("event LIKE :event");
      replacements.event = `${String(event).replace(/[%_]/g, "")}%`;
    }
    if (from) {
      where.push("at >= :from");
      replacements.from = toDb(from);
    }
    if (to) {
      where.push("at < :to");
      replacements.to = toDb(to);
    }
    if (before) {
      where.push("seq < :before");
      replacements.before = Number(before);
    }
    const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const rows = await q(
      `SELECT seq, ${iso("at")}, actorUserId, event, targetType, targetId, details, reason, ip
         FROM securityAudit ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY seq DESC LIMIT ${n}`,
      replacements
    );
    return rows.map((r) => ({
      seq: Number(r.seq),
      at: r.at,
      actorUserId: r.actorUserId === null ? null : Number(r.actorUserId),
      event: r.event,
      targetType: r.targetType,
      targetId: r.targetId,
      details: r.details ? JSON.parse(r.details) : null,
      reason: r.reason,
      ip: r.ip,
    }));
  };
  /** History rows about one role (newest first). */
  const roleHistory = async (roleId) => {
    const rows = await q(
      `SELECT seq, ${iso("at")}, actorUserId, event, details, reason FROM securityAudit
        WHERE targetType = 'role' AND targetId = :id ORDER BY seq DESC LIMIT 200`,
      { id: String(roleId) }
    );
    return rows.map((r) => ({ seq: Number(r.seq), at: r.at, actorUserId: r.actorUserId === null ? null : Number(r.actorUserId), event: r.event, details: r.details ? JSON.parse(r.details) : null, reason: r.reason }));
  };

  /** Recent access-review history rows about one person, from the security history (newest first). */
  const historyFor = async (userId, { limit = 100 } = {}) => {
    try {
      const rows = await q(
        `SELECT seq, ${iso("at")}, actorUserId, event, details, reason
           FROM securityAudit
          WHERE targetType = 'user' AND targetId = :id AND event LIKE 'access.%'
          ORDER BY seq DESC LIMIT ${Math.min(Math.max(Number(limit) || 100, 1), 500)}`,
        { id: String(userId) }
      );
      return rows.map((r) => ({
        seq: Number(r.seq),
        at: r.at,
        actorUserId: r.actorUserId === null ? null : Number(r.actorUserId),
        event: r.event,
        details: r.details ? JSON.parse(r.details) : null,
        reason: r.reason,
      }));
    } catch (error) {
      return [];
    }
  };

  return {
    tablesReady,
    resetReady,
    settings,
    setSetting,
    bumpConfigVersion,
    listRoles,
    lockRole,
    createRole,
    updateRole,
    assignmentsFor,
    addAssignment,
    lockAssignment,
    removeAssignment,
    exceptionsFor,
    addException,
    lockException,
    revokeException,
    decisionsFor,
    addDecision,
    configsFor,
    historyFor,
    cp3Ready,
    bumpAccessVersions,
    roleHolders,
    switchedRows,
    lockSwitch,
    startSwitch,
    endSwitch,
    endAllSwitches,
    switchHistoryFor,
    grantsFor,
    addGrant,
    lockGrant,
    revokeGrant,
    revokeGrantsForRole,
    setRetired,
    ticksFor,
    securityHistory,
    roleHistory,
    query: q,
  };
};

let shared = null;
const accessStore = () => {
  if (!shared) shared = createAccessStore();
  return shared;
};

module.exports = { createAccessStore, accessStore, toDb, iso };
