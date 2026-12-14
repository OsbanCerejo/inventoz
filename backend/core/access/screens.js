"use strict";

// Screens and permissions (docs/permissions/SCREENS-AND-PERMISSIONS.md, step 3), for the Access review page:
//   usedOn(key)        the screens a permission is used on: putting the screen in the menu, or a part of it
//   screensFor(access) for a set of permissions (a role, or a person after switching), each screen: in the menu or
//                      not, and the parts of it that stay closed
// Read from screenMap.json, which scripts/access/screen-map.js builds from the frontend's code.
//
// The code is read without running it, so it can't see that a screen hides a panel from someone without the
// permission (the product page hides its delivery history, for example). A closed part is therefore "a part they
// can't use", not "an error they will see". The browser checks in e2e/tests/access-screens.spec.js open the screens
// for real, as each starter role, and fail on any refusal.

const MAP = require("./screenMap.json");
const legacyMap = require("./legacyMap");
const routePolicies = require("./routePolicies");
const catalog = require("./catalog");
const { decideRoute } = require("./engine");

const SCREENS = Object.freeze(MAP.screens);

/** What puts a screen in someone's menu. kind: "permissions" (groups, each any-of, all needed), "admin", "setting", "everyone". */
const menuRule = (guard) => {
  if (guard.requireAdmin) return { kind: "admin", text: "Administrators only (their role on the Users page, not a permission)" };
  if (guard.purchasingArea) return { kind: "setting", text: "Purchasing settings decide who sees this tab" };
  if (guard.opex) return { kind: "setting", text: "the Operating Expenses access list decides who sees it" };
  const groups = [];
  if (guard.resource) groups.push(legacyMap.TICKS[`${guard.resource}.${guard.action}`] || []);
  if (guard.menuItem) groups.push(legacyMap.MENU[guard.menuItem] || []);
  if (!groups.length) return { kind: "everyone", text: "everyone signed in" };
  return { kind: "permissions", via: guard.via || null, groups: groups.map((g) => [...new Set(g)].filter((k) => catalog.has(k))) };
};

const RULES = new Map(SCREENS.map((s) => [s.id, menuRule(s.guard)]));

/** Screens per permission, and whether it puts the screen in the menu or is needed for a part of it. */
const USED_ON = (() => {
  const map = new Map();
  const add = (key, screen, how) => {
    if (!catalog.has(key)) return;
    if (!map.has(key)) map.set(key, new Map());
    const m = map.get(key);
    if (!m.has(screen.id)) m.set(screen.id, { id: screen.id, name: screen.name, menu: false, parts: 0 });
    if (how === "menu") m.get(screen.id).menu = true;
    else m.get(screen.id).parts += 1;
  };
  for (const s of SCREENS) {
    const rule = RULES.get(s.id);
    if (rule.kind === "permissions") rule.groups.flat().forEach((k) => add(k, s, "menu"));
    for (const routeKey of s.routes) {
      const policy = routePolicies.get(routeKey);
      if (!policy || policy.kind !== "permission") continue;
      for (const k of routePolicies.keysOf(policy)) add(k, s, "part");
    }
  }
  return new Map([...map].map(([k, m]) => [k, [...m.values()].sort((a, b) => a.name.localeCompare(b.name))]));
})();

const usedOn = (key) => USED_ON.get(key) || [];

const STATUS_TEXT = Object.freeze({
  opens: "Opens; everything on it works",
  partly: "Opens; some parts closed",
  notInMenu: "Not in their menu",
  admin: "Administrators only",
  noAccess: "Nothing there for them",
});

/**
 * Each screen for a set of permissions. access: { isOwner, allowed: Set }; admin: whether the person is an
 * Administrator (only matters for the admins-only screens).
 */
const screensFor = (access, { admin = false } = {}) => {
  const who = { signedIn: true, isOwner: !!access.isOwner, allowed: access.allowed || new Set() };
  const decide = (routeKey) => decideRoute(routePolicies.get(routeKey), who);
  return SCREENS.map((s) => {
    const rule = RULES.get(s.id);
    const loads = new Set(s.loads);
    const closed = [];
    for (const r of s.routes) {
      const d = decide(r);
      if (!d.allow) closed.push({ route: r, needs: d.missing, onOpen: loads.has(r) });
    }
    let menuMissing = [];
    let inMenu = true;
    if (who.isOwner) inMenu = true;
    else if (rule.kind === "admin") inMenu = admin;
    else if (rule.kind === "permissions") {
      menuMissing = [...new Set(rule.groups.filter((g) => !g.some((k) => who.allowed.has(k))).map((g) => g.join("|")))];
      inMenu = menuMissing.length === 0;
    }
    let status;
    if (rule.kind === "admin" && !inMenu) status = "admin";
    else if (!inMenu) status = "notInMenu";
    else if (rule.kind === "setting" && !who.isOwner) {
      // A section page: the setting may show the tab, but if every list it loads is refused, nothing there is theirs.
      const permissionLoads = s.loads.filter((r) => routePolicies.get(r).kind === "permission");
      const refused = new Set(closed.filter((c) => c.onOpen).map((c) => c.route));
      status = permissionLoads.length && permissionLoads.every((r) => refused.has(r)) ? "noAccess" : closed.length ? "partly" : "opens";
    } else status = closed.length ? "partly" : "opens";
    return {
      id: s.id,
      name: s.name,
      menuRule: rule.kind === "permissions" ? (rule.via ? `opened by ${rule.via}` : null) : rule.text,
      status,
      statusText: STATUS_TEXT[status],
      menuMissing,
      parts: s.routes.length,
      closed: status === "opens" || status === "notInMenu" || status === "admin" || status === "noAccess" ? [] : closed,
    };
  });
};

module.exports = { SCREENS, usedOn, screensFor, menuRule, STATUS_TEXT };
