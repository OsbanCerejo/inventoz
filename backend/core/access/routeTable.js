"use strict";

// The server's routes, read from the running Express app (checkpoint 2).
//
// listRoutes(app) walks every mounted router, including routers mounted inside routers and routes added in loops, and
// returns one entry per method and path, in the order Express tries them. findRoute(app, method, path) answers which
// of those routes a request goes to, the same way Express does, without changing anything Express keeps on its layers.
// Both are read-only: nothing here changes how a request is handled.

/** The literal mount path of a router layer, from the pattern Express compiled ("/api/purchasing", "/x/:id"). */
const prefixOf = (layer) => {
  const re = layer.regexp;
  if (!re || re.fast_slash) return "";
  let src = re.source.replace(/^\^/, "").replace(/\\\/\?\(\?=\\\/\|\$\)$/, "");
  let i = 0;
  src = src.replace(/\(\?:\(\[\^\\\/\]\+\?\)\)/g, () => `:${(layer.keys && layer.keys[i++] && layer.keys[i - 1].name) || "param"}`);
  return src.replace(/\\\//g, "/").replace(/\\(.)/g, "$1");
};

const isRouter = (layer) => layer && layer.handle && Array.isArray(layer.handle.stack) && !layer.route;

const methodsOf = (route) => {
  const methods = Object.keys(route.methods || {}).filter((m) => route.methods[m]);
  return methods.map((m) => (m === "_all" ? "ALL" : m.toUpperCase()));
};

/** Stack of the app's main router, for Express 4 (app._router) and a bare router. */
const stackOf = (appOrRouter) => {
  if (!appOrRouter) return [];
  if (appOrRouter._router && Array.isArray(appOrRouter._router.stack)) return appOrRouter._router.stack;
  if (Array.isArray(appOrRouter.stack)) return appOrRouter.stack;
  return [];
};

/**
 * Every route: { key: "GET /products/list", method, path, route, chain } where chain is the list of middleware
 * functions that run before the route's own handlers (router-level `use` functions on the way in), and handlers are
 * the route's own functions. Order = the order Express tries them.
 */
const listRoutes = (appOrRouter) => {
  const out = [];
  const walk = (stack, prefix, chain) => {
    let inherited = chain.slice();
    for (const layer of stack) {
      if (layer.route) {
        const path = prefix + String(layer.route.path);
        const handlers = layer.route.stack.map((l) => l.handle);
        for (const method of methodsOf(layer.route)) {
          out.push({ key: `${method} ${path}`, method, path, route: layer.route, chain: inherited.slice(), handlers });
        }
      } else if (isRouter(layer)) {
        walk(layer.handle.stack, prefix + prefixOf(layer), inherited);
      } else if (layer.handle && (!layer.regexp || layer.regexp.fast_slash)) {
        // A router-wide function (router.use(fn)): runs before every route registered after it in this router.
        inherited = inherited.concat([layer.handle]);
      }
    }
  };
  walk(stackOf(appOrRouter), "", []);
  return out;
};

const prefixMatch = (layer, path) => {
  const re = layer.regexp;
  if (!re || re.fast_slash) return "";
  if (re.fast_star) return path;
  const m = re.exec(path);
  return m ? m[0] : null;
};

const routeMatches = (layer, path) => {
  const re = layer.regexp;
  if (!re) return false;
  if (re.fast_slash || re.fast_star) return true;
  return re.test(path);
};

const handlesMethod = (route, method) => {
  if (typeof route._handles_method === "function") return route._handles_method(method);
  const m = String(method).toLowerCase();
  return !!(route.methods && (route.methods._all || route.methods[m] || (m === "head" && route.methods.get)));
};

/**
 * The route a request goes to, or null (static files, unknown addresses). Mirrors Express 4: the first route in
 * stack order whose path matches and that handles the method. Never changes layer state.
 */
const findRoute = (appOrRouter, method, url) => {
  const path = String(url || "/").split("?")[0] || "/";
  const find = (stack, p) => {
    for (const layer of stack) {
      if (layer.route) {
        if (routeMatches(layer, p) && handlesMethod(layer.route, method)) return layer.route;
      } else if (isRouter(layer)) {
        const prefix = prefixMatch(layer, p);
        if (prefix === null) continue;
        let rest = p.slice(prefix.length);
        if (rest[0] !== "/") rest = `/${rest}`;
        const found = find(layer.handle.stack, rest);
        if (found) return found;
      }
    }
    return null;
  };
  return find(stackOf(appOrRouter), path);
};

/** A concrete address that reaches a route path: "/x/:id" -> "/x/1", "*" -> "x". */
const sampleUrl = (path) =>
  String(path)
    .replace(/:(\w+)(\([^)]*\))?\??/g, "1")
    .replace(/\*/g, "x");

/**
 * The app's routes indexed for lookups: byRoute maps a Route object and method to its key. Built once per app and
 * rebuilt when the number of layers changes (a route added after start).
 */
const createRouteIndex = (app) => {
  let built = null;
  const layerCount = () => {
    let n = 0;
    const count = (stack) => {
      for (const layer of stack) {
        n += 1;
        if (isRouter(layer)) count(layer.handle.stack);
      }
    };
    count(stackOf(app));
    return n;
  };
  const build = () => {
    const routes = listRoutes(app);
    const byRoute = new Map();
    for (const r of routes) {
      if (!byRoute.has(r.route)) byRoute.set(r.route, new Map());
      if (!byRoute.get(r.route).has(r.method)) byRoute.get(r.route).set(r.method, r.key);
    }
    built = { routes, byRoute, layers: layerCount() };
    return built;
  };
  const current = () => {
    if (!built || built.layers !== layerCount()) return build();
    return built;
  };
  /** The route key a request goes to, or null. HEAD uses the GET route, as Express does. */
  const keyFor = (method, url) => {
    const index = current();
    const route = findRoute(app, method, url);
    if (!route) return null;
    const byMethod = index.byRoute.get(route);
    if (!byMethod) return null;
    const m = String(method).toUpperCase();
    return byMethod.get(m) || (m === "HEAD" ? byMethod.get("GET") : null) || byMethod.get("ALL") || null;
  };
  return { keyFor, routes: () => current().routes };
};

module.exports = { listRoutes, findRoute, createRouteIndex, prefixOf, sampleUrl };
