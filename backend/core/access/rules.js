"use strict";

// Today's checks, written as short rules (checkpoint 2), so the review page can say what each person can do today and
// the test can compare them with the code.
//
//   public            anyone
//   signedIn          any signed-in, active person
//   admin             role "admin"
//   owner             the owner account
//   tick:<key>        today's permission tick (admins pass every tick, as today)
//   pur:<area>/<need>[/<tick>]   a Purchasing area open to this person at that level (switch and audience), and the tick
//   opex:<level>      Operating Expenses level view, edit or owner
//
// "a+b" means both; "a|b" means either. `today` strings use "+" only; `todayInline` uses "|".

const OPEX_RANK = { view: 1, edit: 2, owner: 3 };

/** The `today` string for what the test reads from the code (test/support/legacyRoutes.js). */
const formatToday = (t) => {
  if (!t.signedIn) return "public";
  const parts = [];
  if (t.owner) parts.push("owner");
  if (t.admin) parts.push("admin");
  [...t.ticks].sort().forEach((k) => parts.push(`tick:${k}`));
  for (const p of t.purchasing) parts.push(`pur:${p.area}/${p.need}${p.tick ? `/${p.tick}` : ""}`);
  if (t.opex) parts.push(`opex:${t.opex}`);
  return parts.length ? parts.join("+") : "signedIn";
};

const parseToken = (token) => {
  const t = String(token).trim();
  if (t === "public" || t === "signedIn" || t === "admin" || t === "owner") return { kind: t };
  if (t.startsWith("tick:")) return { kind: "tick", tick: t.slice(5) };
  if (t.startsWith("opex:")) return { kind: "opex", level: t.slice(5) };
  if (t.startsWith("pur:")) {
    const [area, need, tick] = t.slice(4).split("/");
    return { kind: "pur", area, need, tick: tick || null };
  }
  throw new Error(`Unknown access rule "${t}"`);
};

/** [[token, ...alternatives], ...]: every group must pass; within a group, any one. */
const parse = (text) =>
  String(text || "")
    .split("+")
    .filter(Boolean)
    .map((group) => group.split("|").map(parseToken));

/** Every Purchasing area check a rule makes: [{ area, need }]. */
const purchasingChecks = (text) =>
  parse(text)
    .flat()
    .filter((t) => t.kind === "pur")
    .map((t) => ({ area: t.area, need: t.need }));

/**
 * Whether `person` passes `text` today. person = { active, admin, owner, ticks: Set, opexLevel, purchasing: Map
 * "area/need" -> true|false }.
 */
const passes = (text, person) => {
  if (!text) return true;
  const one = (t) => {
    switch (t.kind) {
      case "public":
        return true;
      case "signedIn":
        return !!person.active;
      case "admin":
        return !!person.active && !!person.admin;
      case "owner":
        return !!person.active && !!person.owner;
      case "tick":
        return !!person.active && (!!person.admin || person.ticks.has(t.tick));
      case "opex":
        return !!person.active && (OPEX_RANK[person.opexLevel] || 0) >= (OPEX_RANK[t.level] || 99);
      case "pur":
        return (
          !!person.active &&
          person.purchasing.get(`${t.area}/${t.need}`) === true &&
          (!t.tick || !!person.admin || person.ticks.has(t.tick))
        );
      default:
        return false;
    }
  };
  return parse(text).every((group) => group.some(one));
};

module.exports = { formatToday, parse, passes, purchasingChecks, OPEX_RANK };
