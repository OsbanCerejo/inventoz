const { Op } = require("sequelize");
const { Permission, UserPermission } = require("../models");
const legacyMap = require("../core/access/legacyMap");
const { rollbackIfOpen } = require("../core/db/transactions");

const CACHE_TTL_MS = Number(process.env.PERMISSION_CACHE_TTL_MS || 60000);
const cache = new Map();

const cacheKey = (userId, role) => `${userId}:${role}`;

const getCached = (key) => {
  const row = cache.get(key);
  if (!row) return null;
  if (Date.now() > row.expiresAt) {
    cache.delete(key);
    return null;
  }
  return row.value;
};

const setCached = (key, value) => {
  cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
};

const buildPermissionShape = (permissions) => {
  const resources = {};
  const menu = [];
  permissions.forEach((perm) => {
    if (perm.scopeType === "resource_action" && perm.resource && perm.action) {
      if (!resources[perm.resource]) resources[perm.resource] = [];
      if (!resources[perm.resource].includes(perm.action)) {
        resources[perm.resource].push(perm.action);
      }
    }
    if (perm.scopeType === "menu" && perm.menuKey) {
      if (!menu.includes(perm.menuKey)) menu.push(perm.menuKey);
    }
  });
  return { resources, menu };
};

class PermissionService {
  static clearUserCache(userId) {
    const prefix = `${userId}:`;
    Array.from(cache.keys()).forEach((key) => {
      if (key.startsWith(prefix)) cache.delete(key);
    });
  }

  static async getCatalog() {
    return Permission.findAll({
      order: [
        ["scopeType", "ASC"],
        ["resource", "ASC"],
        ["action", "ASC"],
        ["menuKey", "ASC"],
      ],
    });
  }

  /**
   * A person switched over to the new rules (checkpoint 3): today's ticks and menu items as the new access gives them
   * (core/access/legacyMap.js), for today's screens and the checks inside actions. The login check put the access on
   * the person (user.accessEnforced). Not cached: it changes with the person's access version.
   */
  static async resolveFromNewAccess(user) {
    const enforced = user.accessEnforced;
    const catalog = await this.getCatalog();
    const keys = new Set(catalog.map((p) => p.key));
    // Ticks the screens ask about that have no row today (eBay is admins-only today) are answered as well.
    Object.keys(legacyMap.TICKS).forEach((k) => keys.add(k));
    const held = [...keys].filter((k) => legacyMap.holds(enforced, k));
    const resources = {};
    const menu = [];
    for (const k of held) {
      if (k.startsWith("menu.")) {
        menu.push(k.slice(5));
        continue;
      }
      const dot = k.indexOf(".");
      const resource = k.slice(0, dot);
      const action = k.slice(dot + 1);
      if (!resources[resource]) resources[resource] = [];
      resources[resource].push(action);
    }
    return { role: user.role, permissions: resources, menu, allowedKeys: new Set(held), newRules: true };
  }

  static async resolveForUser(user) {
    if (user && user.accessEnforced) return this.resolveFromNewAccess(user);
    const key = cacheKey(user.id, user.role);
    const cached = getCached(key);
    if (cached) return cached;

    const allPermissions = await this.getCatalog();

    if (user.role === "admin") {
      const shaped = buildPermissionShape(allPermissions);
      const result = {
        role: user.role,
        permissions: shaped.resources,
        menu: shaped.menu,
        allowedKeys: new Set(allPermissions.map((p) => p.key)),
      };
      setCached(key, result);
      return result;
    }

    const userPermissions = await UserPermission.findAll({
      where: { userId: user.id, allowed: true },
      include: [
        {
          model: Permission,
          as: "permission",
          required: true,
        },
      ],
    });

    const allowedPermissions = userPermissions
      .map((row) => row.permission)
      .filter(Boolean);
    const shaped = buildPermissionShape(allowedPermissions);
    const result = {
      role: user.role,
      permissions: shaped.resources,
      menu: shaped.menu,
      allowedKeys: new Set(allowedPermissions.map((p) => p.key)),
    };
    setCached(key, result);
    return result;
  }

  static async hasResourceAction(user, resource, action) {
    if (user && user.accessEnforced) return legacyMap.holds(user.accessEnforced, `${resource}.${action}`);
    if (user.role === "admin") return true;
    const resolved = await this.resolveForUser(user);
    return resolved.allowedKeys.has(`${resource}.${action}`);
  }

  static async hasMenuAccess(user, menuItem) {
    if (user && user.accessEnforced) return legacyMap.holds(user.accessEnforced, `menu.${menuItem}`);
    if (user.role === "admin") return true;
    const resolved = await this.resolveForUser(user);
    return resolved.allowedKeys.has(`menu.${menuItem}`);
  }

  static async getUserPermissionMatrix(userId) {
    const [catalog, userRows] = await Promise.all([
      this.getCatalog(),
      UserPermission.findAll({
        where: { userId },
        attributes: ["permissionId", "allowed"],
      }),
    ]);
    const userMap = new Map(userRows.map((row) => [row.permissionId, !!row.allowed]));
    return catalog.map((perm) => ({
      id: perm.id,
      key: perm.key,
      scopeType: perm.scopeType,
      resource: perm.resource,
      action: perm.action,
      menuKey: perm.menuKey,
      label: perm.label,
      allowed: userMap.get(perm.id) || false,
    }));
  }

  static async saveUserPermissionMatrix(userId, items = []) {
    const now = new Date();

    // Delete all existing rows for this user — we'll re-insert only the allowed ones.
    // Storing allowed=false rows is wasteful; a missing row is treated as false by resolveForUser.
    // One transaction, so two saves at the same moment can't interleave and nobody is ever left half-saved.
    const toInsert = items
      .filter((item) => {
        const id = Number(item.permissionId);
        return Number.isInteger(id) && id > 0 && !!item.allowed;
      })
      .filter((item, index, all) => all.findIndex((other) => Number(other.permissionId) === Number(item.permissionId)) === index)
      .map((item) => ({
        userId,
        permissionId: Number(item.permissionId),
        allowed: true,
        createdAt: now,
        updatedAt: now,
      }));

    const transaction = await UserPermission.sequelize.transaction();
    try {
      await UserPermission.destroy({ where: { userId }, transaction });
      if (toInsert.length > 0) {
        await UserPermission.bulkCreate(toInsert, { transaction });
      }
      await transaction.commit();
    } catch (error) {
      await rollbackIfOpen(transaction);
      throw error;
    } finally {
      this.clearUserCache(userId);
    }
  }
}

module.exports = PermissionService;

