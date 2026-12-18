"use strict";

// The screen map (docs/permissions/SCREENS-AND-PERMISSIONS.md): every screen of the staff app, the guard that puts it
// in someone's menu, and every server route its code can call. Read from the frontend's source with the TypeScript
// compiler (static: no browser), so it covers buttons and dialogs too, not only what a screen loads when it opens.
//
//   node scripts/access/screen-map.js          writes core/access/screenMap.json (commit it with the screens)
//
// The Access review page reads screenMap.json to say which screens each permission is used on and which screens a
// role or person opens. test/security/accessScreens.test.js fails when the file is out of date, when a screen has no
// plain name below, or when a screen calls a route the server has no rule for.

const fs = require("fs");
const path = require("path");

const BACKEND = path.join(__dirname, "..", "..");
const SRC = path.join(BACKEND, "..", "frontend", "inventory-helper", "src");
const OUT = path.join(BACKEND, "core", "access", "screenMap.json");

/** Purchasing tabs that open with another area's setting: Shipping is part of Invoices. */
const PART_OF = { shipping: "invoices" };

/** Plain names for screens, as in the menu. A new screen needs one here. */
const NAMES = {
  "/products": "Products (list)",
  "/addProduct": "Add Product",
  "/products/:id": "A product's page",
  "/editProduct": "Edit Product",
  "/inbound": "Inbound (record a delivery)",
  "/inbound/showAll": "Inbound list",
  "/sales": "Sales Tracker",
  "/orders/showAll": "Marketplace Orders",
  "/orders/packingMode": "Packing (packing mode)",
  "/ebayAPI": "eBay listings",
  "/whatnot": "Whatnot / TikTok shows",
  "/whatnot-fulfillment": "Whatnot Fulfillment",
  "/tiktok-fulfillment": "TikTok Fulfillment",
  "/whatnot-fulfillment-analytics": "Whatnot Fulfillment Analytics",
  "/tiktok-fulfillment-analytics": "TikTok Fulfillment Analytics",
  "/tiktok-sorting-analytics": "TikTok Sorting Analytics",
  "/sorting-analytics": "Sorting Analytics (Whatnot)",
  "/operations-cost": "Operations Cost (old)",
  "/price-list": "Price List",
  "/price-scanner": "Price Scanner",
  "/hba-orders": "HBA Orders",
  "/hba-analytics": "HBA Analytics",
  "/users": "Users",
  "/barcode-scan": "Barcode Scan",
  "/packing-analytics": "Packing Analytics",
  "/inventory-checklist": "Inventory Checklist",
  "/daily-checklist": "Daily Checklist",
  "/label-generator": "Label Generator",
  "/customer-service": "Customer Service",
  "/returns": "Returns",
  "/returns/:id": "A return's page",
  "/invoice-tracker": "Invoice Tracker",
  "/brands": "Brands",
  "/sku-merge": "SKU Merge",
  "/audit-log": "Audit Log",
  "/purchasing/": "Purchasing: Overview",
  "/purchasing/invoices": "Purchasing: Invoices",
  "/purchasing/shipping": "Purchasing: Shipping",
  "/purchasing/receiving": "Purchasing: Receiving",
  "/purchasing/payments": "Purchasing: Payments",
  "/purchasing/vendors": "Purchasing: Vendors",
  "/purchasing/reports": "Purchasing: Reports",
  "/purchasing/settings": "Purchasing: Settings",
  "/purchasing/corrections": "Purchasing: Corrections",
  "/expenses/": "Operating Expenses: Overview",
  "/expenses/list": "Operating Expenses: Expenses",
  "/expenses/budgets": "Operating Expenses: Budgets",
  "/expenses/settings": "Operating Expenses: Settings",
};

/** Screens with no menu entry of their own, opened by a button on another screen: what shows that button. */
const REACHED_BY = {
  "/editProduct": { resource: "products", action: "edit", via: "the Edit button on a product" },
};

/**
 * Left out of the map: signing in, the home redirect, the two section frames (their pages are in the map one by one),
 * the Purchasing look-and-feel preview, one's own account page and the pages only the owner can open.
 */
const LEFT_OUT = new Set(["/", "/login", "/login/setup", "/login/verify", "/purchasing/*", "/expenses/*", "/purchasing-ui-kit", "/access-review", "/security-history", "/change-sku", "/account/security"]);

const loadTypescript = () => {
  try {
    return require(path.join(SRC, "..", "node_modules", "typescript"));
  } catch (error) {
    throw new Error("The screen map reads the frontend with its TypeScript compiler: run npm install in frontend/inventory-helper first.");
  }
};

const build = () => {
  const ts = loadTypescript();
  const rp = require("../../core/access/routePolicies");
  const rel = (f) => path.relative(SRC, f).replace(/\\/g, "/");
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(d, e.name);
    if (e.isDirectory()) return e.name === "__tests__" ? [] : walk(p);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\./.test(e.name) && !/\.d\.ts$/.test(e.name) ? [p] : [];
  });
  const FILES = walk(SRC).sort();

  const resolveImport = (from, spec) => {
    if (!spec.startsWith(".")) return null;
    const base = path.resolve(path.dirname(from), spec);
    for (const c of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
    }
    return null;
  };

  // Prefix helpers: file-local `url(...)` builders and named helpers.
  const LOCAL_URL_PREFIX = {
    "opex/api.ts": "/api/opex",
    "services/accessApi.ts": "/api/access",
    "services/securityApi.ts": "/auth/mfa",
  };
  const LOAD_HOOKS = /^(useEffect|useLayoutEffect|useLoad|useQuery|useSWR)$/;

  const UNRESOLVED = [];
  const parsed = new Map();
  for (const f of FILES) {
    const text = fs.readFileSync(f, "utf8");
    parsed.set(f, ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true, f.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
  }

  const info = new Map(); // file -> { imports, consts, calls: [], uses: [] }

  const nameOf = (n) => (n && (ts.isIdentifier(n) || ts.isStringLiteral(n)) ? n.text : null);

  /** Top-level owner name and member (object literal property) for a node. */
  const ownerOf = (node, sf) => {
    let member = null;
    let n = node;
    let top = null;
    while (n && n.parent && n.parent !== sf) {
      if (ts.isPropertyAssignment(n) && ts.isObjectLiteralExpression(n.parent) && !member) {
        // only the property directly in a top-level object literal counts as a member
        let p = n.parent.parent;
        while (p && (ts.isAsExpression(p) || ts.isSatisfiesExpression?.(p) || ts.isParenthesizedExpression(p))) p = p.parent;
        if (p && ts.isVariableDeclaration(p) && p.parent?.parent?.parent === sf) member = nameOf(n.name);
      }
      if ((ts.isMethodDeclaration(n) || ts.isShorthandPropertyAssignment(n)) && !member && ts.isObjectLiteralExpression(n.parent)) member = nameOf(n.name);
      n = n.parent;
    }
    top = n;
    let topName = "(module)";
    if (top) {
      if (ts.isVariableStatement(top)) topName = top.declarationList.declarations.map((d) => nameOf(d.name)).filter(Boolean)[0] || "(var)";
      else if (ts.isFunctionDeclaration(top) || ts.isClassDeclaration(top)) topName = top.name ? top.name.text : "default";
      else if (ts.isExportAssignment(top)) topName = "default";
    }
    return { topName, member };
  };

  /** Names referenced inside load hooks in a file (functions called when the screen opens). */
  const loadNamesOf = (sf) => {
    const names = new Set();
    const visit = (n) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && LOAD_HOOKS.test(n.expression.text) && n.arguments[0]) {
        const scan = (m) => {
          if (ts.isIdentifier(m)) names.add(m.text);
          ts.forEachChild(m, scan);
        };
        scan(n.arguments[0]);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return names;
  };

  /** Whether node runs when the screen opens: inside a load hook, or inside a function a load hook calls. */
  const isLoad = (node, loadNames) => {
    let n = node.parent;
    while (n) {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && LOAD_HOOKS.test(n.expression.text)) return true;
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && loadNames.has(n.name.text)) return true;
      if (ts.isFunctionDeclaration(n) && n.name && loadNames.has(n.name.text)) return true;
      // a JSX event handler is an action
      if (ts.isJsxAttribute(n) && /^on[A-Z]/.test(n.name.getText())) return false;
      n = n.parent;
    }
    return false;
  };

  for (const [f, sf] of parsed) {
    const r = rel(f);
    const imports = new Map(); // local -> { file, name }
    const consts = new Map();
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) && st.importClause) {
        const target = resolveImport(f, st.moduleSpecifier.text);
        const c = st.importClause;
        if (c.name) imports.set(c.name.text, { file: target, name: "default", spec: st.moduleSpecifier.text });
        if (c.namedBindings) {
          if (ts.isNamespaceImport(c.namedBindings)) imports.set(c.namedBindings.name.text, { file: target, name: "*", spec: st.moduleSpecifier.text });
          else for (const el of c.namedBindings.elements) imports.set(el.name.text, { file: target, name: (el.propertyName || el.name).text, spec: st.moduleSpecifier.text });
        }
      }
      if (ts.isVariableStatement(st)) {
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.initializer && (ts.isStringLiteral(d.initializer) || ts.isNoSubstitutionTemplateLiteral(d.initializer))) consts.set(d.name.text, d.initializer.text);
        }
      }
    }
    const httpImport = (local) => {
      const i = imports.get(local);
      return i && i.file && /purchasing[\\/]http\.ts$/.test(i.file) ? i.name : null;
    };
    const localPrefix = LOCAL_URL_PREFIX[r];
    const helpers = new Map();
    for (const st of sf.statements) {
      if (!ts.isVariableStatement(st)) continue;
      for (const d of st.declarationList.declarations) {
        const fn = d.initializer;
        if (!ts.isIdentifier(d.name) || !fn || !ts.isArrowFunction(fn) || fn.parameters.length !== 1) continue;
        const param = fn.parameters[0].name.getText();
        let body = fn.body;
        if (ts.isCallExpression(body) && ts.isIdentifier(body.expression) && body.expression.text === "getApiUrl") body = body.arguments[0];
        if (body && ts.isTemplateExpression(body)) {
          const spans = body.templateSpans;
          const last = spans[spans.length - 1];
          if (ts.isIdentifier(last.expression) && last.expression.text === param && last.literal.text === "") {
            let prefix = body.head.text;
            for (const sp of spans.slice(0, -1)) {
              const x = sp.expression;
              if (ts.isCallExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === "getServerUrl") prefix += "";
              else if (ts.isIdentifier(x) && consts.has(x.text)) prefix += consts.get(x.text);
              else prefix += "{p}";
              prefix += sp.literal.text;
            }
            helpers.set(d.name.text, "/" + prefix.replace(/^\//, ""));
          }
        }
      }
    }

    const evalUrl = (e) => {
      if (!e) return null;
      if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e)) return evalUrl(e.expression);
      if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
      if (ts.isTemplateExpression(e)) {
        let s = e.head.text;
        for (const span of e.templateSpans) {
          const x = span.expression;
          const isQs = ts.isCallExpression(x) && ts.isIdentifier(x.expression) && /^(qs|query|toQuery|buildQuery)$/.test(x.expression.text);
          const inner = ts.isCallExpression(x) && ts.isIdentifier(x.expression) && /^(getServerUrl)$/.test(x.expression.text) ? "" : null;
          const id = ts.isIdentifier(x) ? x.text : null;
          if (isQs) s += "?";
          else if (inner !== null) s += inner;
          else if (id && /^(API_BASE_URL|API_URL|BASE_URL|apiBase)$/.test(id)) s += "";
          else if (id && consts.has(id)) s += consts.get(id);
          else if (ts.isCallExpression(x)) { const v = evalUrl(x); s += v === null ? "{p}" : v; }
          else s += "{p}";
          s += span.literal.text;
        }
        return s;
      }
      if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const a = evalUrl(e.left);
        const b = evalUrl(e.right);
        return `${a ?? "{p}"}${b ?? "{p}"}`;
      }
      if (ts.isIdentifier(e)) {
        if (consts.has(e.text)) return consts.get(e.text);
        if (/^(API_BASE_URL)$/.test(e.text)) return "";
        let p = e.parent;
        while (p) {
          if (ts.isBlock(p) || ts.isSourceFile(p)) {
            for (const st of p.statements) {
              if (!ts.isVariableStatement(st)) continue;
              for (const d of st.declarationList.declarations) {
                if (ts.isIdentifier(d.name) && d.name.text === e.text && d.initializer && d.initializer !== e) {
                  const init = ts.isConditionalExpression(d.initializer) ? d.initializer.whenTrue : d.initializer;
                  return evalUrl(init);
                }
              }
            }
          }
          p = p.parent;
        }
        return null;
      }
      if (ts.isCallExpression(e) && ts.isIdentifier(e.expression)) {
        const fn = e.expression.text;
        if (fn === "getApiUrl") {
          const v = evalUrl(e.arguments[0]);
          return v === null ? null : `/${v.replace(/^\//, "")}`;
        }
        if (fn === "purchasingUrl") {
          const v = evalUrl(e.arguments[0]);
          return v === null ? null : `/api/purchasing${v}`;
        }
        if (helpers.has(fn) && !(fn === "url" && localPrefix)) {
          const v = evalUrl(e.arguments[0]);
          return `${helpers.get(fn)}${v === null ? "{p}" : v}`.replace(/\/\//g, "/");
        }
        if (fn === "url" && localPrefix) {
          const v = evalUrl(e.arguments[0]);
          return v === null ? null : `${localPrefix}${v}`;
        }
        if (fn === "getServerUrl") return "";
        // a small local path builder: const one = (id) => `${V}/${id}`
        for (const st of sf.statements) {
          if (!ts.isVariableStatement(st)) continue;
          for (const d of st.declarationList.declarations) {
            if (ts.isIdentifier(d.name) && d.name.text === fn && d.initializer && ts.isArrowFunction(d.initializer) && !ts.isBlock(d.initializer.body)) {
              const b = d.initializer.body;
              if (ts.isTemplateExpression(b) || ts.isStringLiteral(b) || ts.isNoSubstitutionTemplateLiteral(b)) return evalUrl(b);
            }
          }
        }
      }
      return null;
    };

    const calls = [];
    const loadNames = loadNamesOf(sf);
    const add = (node, method, url) => {
      if (url === null || url === undefined) { UNRESOLVED.push(`${r}:${sf.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.getText().slice(0, 90).replace(/\s+/g, " ")}`); return; }
      // the wrappers themselves (a whole parameter as the path)
      if (/^(\/api\/purchasing|\/api\/opex|\/api\/access|\/auth\/mfa)?\{p\}$/.test(url)) return;
      const { topName, member } = ownerOf(node, sf);
      calls.push({ method, url, file: r, line: sf.getLineAndCharacterOfPosition(node.getStart()).line + 1, owner: topName, member, load: isLoad(node, loadNames) });
    };
    const visit = (n) => {
      if (ts.isCallExpression(n)) {
        const c = n.expression;
        // axios.get(url) / axios.post(url) ...
        if (ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) && c.expression.text === "axios") {
          const m = c.name.text;
          if (/^(get|post|put|patch|delete|head)$/.test(m)) add(n, m.toUpperCase(), evalUrl(n.arguments[0]));
          if (m === "request" && n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0])) {
            const props = Object.fromEntries(n.arguments[0].properties.filter(ts.isPropertyAssignment).map((p) => [nameOf(p.name), p.initializer]));
            const meth = props.method && (ts.isStringLiteral(props.method) ? props.method.text.toUpperCase() : "?");
            add(n, meth || "GET", evalUrl(props.url));
          }
        }
        // axios({ method, url })
        if (ts.isIdentifier(c) && c.text === "axios" && n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0])) {
          const props = Object.fromEntries(n.arguments[0].properties.filter(ts.isPropertyAssignment).map((p) => [nameOf(p.name), p.initializer]));
          const meth = props.method && (ts.isStringLiteral(props.method) ? props.method.text.toUpperCase() : "?");
          add(n, meth || "GET", evalUrl(props.url));
        }
        // Purchasing wrappers: get/post/put/del imported from purchasing/http
        if (ts.isIdentifier(c)) {
          const w = httpImport(c.text);
          if (w && /^(get|post|put|del)$/.test(w)) {
            const v = evalUrl(n.arguments[0]);
            if (v !== null) add(n, w === "del" ? "DELETE" : w.toUpperCase(), `/api/purchasing${v}`);
          }
          // Operating Expenses wrappers in opex/api.ts
          if (r === "opex/api.ts" && c.text === "get") {
            const v = evalUrl(n.arguments[0]);
            if (v !== null) add(n, "GET", `/api/opex${v}`);
          }
          if (r === "opex/api.ts" && c.text === "send" && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) {
            const v = evalUrl(n.arguments[1]);
            if (v !== null) add(n, n.arguments[0].text.toUpperCase(), `/api/opex${v}`);
          }
        }
        // fetch(url, { method })
        if (ts.isIdentifier(c) && c.text === "fetch") {
          let meth = "GET";
          const o = n.arguments[1];
          if (o && ts.isObjectLiteralExpression(o)) {
            const mp = o.properties.find((p) => ts.isPropertyAssignment(p) && nameOf(p.name) === "method");
            if (mp && ts.isStringLiteral(mp.initializer)) meth = mp.initializer.text.toUpperCase();
          }
          add(n, meth, evalUrl(n.arguments[0]));
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);

    // Uses of imported names: X.member(...), X(...), <X/>, or X passed along.
    const uses = [];
    // Top-level functions of this file used by another one in it (a hook calling a loader next to it).
    const topNames = new Set();
    for (const st of sf.statements) {
      if (ts.isFunctionDeclaration(st) && st.name) topNames.add(st.name.text);
      if (ts.isVariableStatement(st)) st.declarationList.declarations.forEach((d) => ts.isIdentifier(d.name) && topNames.add(d.name.text));
    }
    const visitUses = (n) => {
      if (ts.isIdentifier(n) && topNames.has(n.text) && !imports.has(n.text) && ts.isCallExpression(n.parent) && n.parent.expression === n) {
        const { topName } = ownerOf(n, sf);
        if (topName !== n.text) uses.push({ local: n.text, file: f, name: n.text, member: null, jsx: false, owner: topName, load: isLoad(n, loadNames), line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1 });
      }
      if (ts.isIdentifier(n) && imports.has(n.text)) {
        const p = n.parent;
        const isDeclName = (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p));
        if (!isDeclName) {
          let member = null;
          if (ts.isPropertyAccessExpression(p) && p.expression === n) member = p.name.text;
          const imp = imports.get(n.text);
          const jsx = ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p);
          const { topName } = ownerOf(n, sf);
          uses.push({ local: n.text, file: imp.file, name: imp.name, member, jsx, owner: topName, load: jsx ? null : isLoad(n, loadNames), line: sf.getLineAndCharacterOfPosition(n.getStart()).line + 1 });
        }
      }
      ts.forEachChild(n, visitUses);
    };
    visitUses(sf);
    info.set(f, { imports, calls, uses });
  }

  // Propagate calls from definitions to use sites until nothing changes.
  // A call is keyed by its origin (file:line) so it is counted once per owner.
  const callsOf = new Map(); // file -> Map(key -> call with owner)
  for (const [f, i] of info) {
    const m = new Map();
    for (const c of i.calls) m.set(`${c.owner}|${c.member || ""}|${c.file}:${c.line}`, { ...c, via: [] });
    callsOf.set(f, m);
  }
  const SHELL = /^(config\/api\.ts|context\/AuthContext\.tsx|components\/NavBar\.tsx|App\.tsx|main\.tsx|components\/ProtectedRoute\.tsx)$/;
  let changed = true;
  let rounds = 0;
  while (changed && rounds < 20) {
    changed = false;
    rounds += 1;
    for (const [f, i] of info) {
      const mine = callsOf.get(f);
      for (const u of i.uses) {
        if (!u.file || !callsOf.has(u.file) || SHELL.test(rel(u.file))) continue;
        for (const c of callsOf.get(u.file).values()) {
          // which of the target's calls this use reaches
          if (u.name === "*") {
            if (u.member && c.owner !== u.member) continue;
          } else if (u.name === "default") {
            if (c.owner !== "default" && !isDefaultName(u.file, c.owner)) continue;
          } else {
            if (c.owner !== u.name) continue;
            if (u.member && c.member && c.member !== u.member) continue;
          }
          // A component drawn, or a hook called while drawing, runs its own loads when the screen opens.
          const load = u.jsx || /^use[A-Z]/.test(u.local) ? c.load : (u.load && (c.load || true)) || false;
          const key = `${u.owner}||${c.file}:${c.line}|${c.method}|${c.url}`;
          const prev = mine.get(key);
          const nextLoad = !!(prev ? prev.load || load : load);
          if (!prev || prev.load !== nextLoad) {
            mine.set(key, { ...c, owner: u.owner, member: null, load: nextLoad, via: [`${rel(u.file)}${u.member ? `.${u.member}` : u.name !== "default" ? `:${u.name}` : ""}`, ...(c.via || [])].slice(0, 6) });
            changed = true;
          }
        }
      }
    }
  }

  function isDefaultName(file, owner) {
    const sf = parsed.get(file);
    for (const st of sf.statements) {
      if (ts.isExportAssignment(st) && ts.isIdentifier(st.expression) && st.expression.text === owner) return true;
      if ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) && st.name && st.name.text === owner && st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) return true;
    }
    return false;
  }


  const calls = {};
  for (const [f, m] of callsOf) {
    const list = [...m.values()].map((c) => ({ method: c.method, url: c.url, at: `${c.file}:${c.line}`, load: c.load, from: (c.via[0] || "").split(/[.:]/)[0] }));
    if (list.length) calls[rel(f)] = list;
  }

  const read = (f) => ts.createSourceFile(f, fs.readFileSync(path.join(SRC, f), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const importsOf = (sf, from) => {
    const m = new Map();
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !st.importClause) continue;
      const spec = st.moduleSpecifier.text;
      if (!spec.startsWith(".")) continue;
      const base = path.join(path.dirname(from), spec).replace(/\\/g, "/");
      const file = [base, `${base}.tsx`, `${base}.ts`, `${base}/index.tsx`, `${base}/index.ts`].find((c) => fs.existsSync(path.join(SRC, c)) && fs.statSync(path.join(SRC, c)).isFile());
      const c = st.importClause;
      if (c.name) m.set(c.name.text, file);
      if (c.namedBindings && !ts.isNamespaceImport(c.namedBindings)) for (const el of c.namedBindings.elements) m.set(el.name.text, file);
    }
    // const X = lazy(() => import("./x"))
    for (const st of sf.statements) {
      if (!ts.isVariableStatement(st)) continue;
      for (const d of st.declarationList.declarations) {
        const t = d.initializer && d.initializer.getText();
        const mm = t && /lazy\(\(\) => import\("([^"]+)"\)\)/.exec(t);
        if (!mm || !ts.isIdentifier(d.name)) continue;
        const base = path.join(path.dirname(from), mm[1]).replace(/\\/g, "/");
        const file = [`${base}.tsx`, `${base}.ts`].find((c) => fs.existsSync(path.join(SRC, c)));
        if (file) m.set(d.name.text, file);
      }
    }
    return m;
  };
  const jsxName = (n) => (ts.isJsxElement(n) ? n.openingElement.tagName.getText() : ts.isJsxSelfClosingElement(n) ? n.tagName.getText() : null);
  const attrs = (open) => {
    const o = {};
    for (const a of open.attributes.properties) {
      if (!ts.isJsxAttribute(a)) continue;
      const v = a.initializer;
      o[a.name.getText()] = !v ? true : ts.isStringLiteral(v) ? v.text : v.getText();
    }
    return o;
  };

  // 1. App routes
  const screens = [];
  {
    const f = "App.tsx";
    const sf = read(f);
    const imps = importsOf(sf, f);
    const visit = (n) => {
      const name = jsxName(n);
      if (name === "Route") {
        const open = ts.isJsxElement(n) ? n.openingElement : n;
        const a = attrs(open);
        const el = open.attributes.properties.find((p) => ts.isJsxAttribute(p) && p.name.getText() === "element");
        if (el && a.path) {
          let guard = null;
          let comp = null;
          const find = (m) => {
            const nm = jsxName(m);
            if (nm === "ProtectedRoute") guard = attrs(ts.isJsxElement(m) ? m.openingElement : m);
            else if (nm && imps.has(nm) && !comp) comp = nm;
            ts.forEachChild(m, find);
          };
          find(el);
          if (comp) screens.push({ id: a.path, path: a.path, component: comp, file: imps.get(comp), guard: guard || {} });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  // 2. Purchasing areas
  {
    const f = "purchasing/PurchasingSection.tsx";
    const sf = read(f);
    const imps = importsOf(sf, f);
    const visit = (n) => {
      if (ts.isCaseClause(n) && ts.isStringLiteral(n.expression)) {
        let comp = null;
        const find = (m) => {
          const nm = jsxName(m);
          if (nm && imps.has(nm) && !comp) comp = nm;
          ts.forEachChild(m, find);
        };
        n.statements.forEach(find);
        const area = n.expression.text;
        if (comp) screens.push({ id: `/purchasing/${area === "overview" ? "" : area}`, path: `/purchasing/${area === "overview" ? "" : area}`, component: comp, file: imps.get(comp), guard: { purchasingArea: PART_OF[area] || area } });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  // 3. Operating Expenses pages
  {
    const f = "opex/OpexSection.tsx";
    const sf = read(f);
    const imps = importsOf(sf, f);
    const visit = (n) => {
      if (jsxName(n) === "Route") {
        const open = ts.isJsxElement(n) ? n.openingElement : n;
        const a = attrs(open);
        let comp = null;
        const find = (m) => {
          const nm = jsxName(m);
          if (nm && imps.has(nm) && !comp) comp = nm;
          ts.forEachChild(m, find);
        };
        ts.forEachChild(open, find);
        if (comp) screens.push({ id: `/expenses/${a.index ? "" : a.path}`, path: `/expenses/${a.index ? "" : a.path}`, component: comp, file: imps.get(comp), guard: { opex: true } });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // Route rules, parsed for matching.
  const RULES = [...rp.POLICIES.values()].map((p) => {
    const [method, ...rest] = p.key.split(" ");
    const pth = rest.join(" ").replace(/\/+$/, "") || "/";
    return { ...p, method, segs: pth.split("/").filter(Boolean) };
  });
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = (method, url) => {
    let u = url.split("?")[0].replace(/\/+$/, "").replace(/\/\/+/g, "/");
    if (!u.startsWith("/")) u = `/${u}`;
    const segs = u.split("/").filter(Boolean);
    let best = [];
    let bestScore = -1;
    for (const r of RULES) {
      if (r.method !== method && method !== "?") continue;
      if (r.segs.length !== segs.length) continue;
      let score = 0;
      let ok = true;
      for (let i = 0; i < segs.length; i += 1) {
        const a = segs[i];
        const b = r.segs[i];
        if (a === b) score += 3;
        else if (b.startsWith(":")) score += a.includes("{p}") ? 2 : 1;
        else if (a.includes("{p}") && new RegExp(`^${a.split("{p}").map(esc).join(".+")}$`).test(b)) score += 0;
        else { ok = false; break; }
      }
      if (!ok) continue;
      if (score > bestScore) { bestScore = score; best = [r]; } else if (score === bestScore) best.push(r);
    }
    return best;
  };


  // A section frame (Purchasing, Operating Expenses) loads a few things itself for every page in it.
  const FRAMES = { "/purchasing/": "/purchasing/*", "/expenses/": "/expenses/*" };
  const frameCalls = (id) => {
    const frameId = Object.entries(FRAMES).find(([prefix]) => id.startsWith(prefix));
    const frame = frameId && screens.find((x) => x.id === frameId[1]);
    if (!frame) return [];
    const pageFiles = screens.filter((x) => x.id.startsWith(frameId[0])).map((x) => x.file.replace(/\.tsx?$/, ""));
    return (calls[frame.file] || []).filter((c) => !pageFiles.some((p) => c.from.startsWith(p)));
  };
  const screensOut = [];
  const noRule = [];
  for (const s of screens) {
    if (LEFT_OUT.has(s.id)) continue;
    const routes = new Set();
    const loads = new Set();
    for (const c of [...(calls[s.file] || []), ...frameCalls(s.id)]) {
      const rules = match(c.method, c.url);
      if (!rules.length) noRule.push({ screen: s.id, method: c.method, url: c.url, at: c.at });
      rules.forEach((r) => routes.add(r.key));
      // Only reads count as loads: a save or delete waits for a button even when its function is named in an effect.
      if (c.load && c.method === "GET") rules.forEach((r) => loads.add(r.key));
    }
    const g = { ...(s.guard || {}), ...(REACHED_BY[s.id] || {}) };
    const guard = g.purchasingArea ? { purchasingArea: g.purchasingArea } : g.opex ? { opex: true } : {
      ...(g.resource ? { resource: g.resource, action: g.action || "view" } : {}),
      ...(g.menuItem ? { menuItem: g.menuItem } : {}),
      ...(g.requireAdmin ? { requireAdmin: true } : {}),
      ...(g.via ? { via: g.via } : {}),
    };
    screensOut.push({ id: s.id, name: NAMES[s.id] || null, file: s.file, guard, loads: [...loads].sort(), routes: [...routes].sort() });
  }
  screensOut.sort((a, b) => a.id.localeCompare(b.id));
  return { screens: screensOut, noRule, unresolved: UNRESOLVED };
};

const serialize = (map) => `${JSON.stringify({ screens: map.screens, noRule: map.noRule }, null, 1)}\n`;

if (require.main === module) {
  const map = build();
  fs.writeFileSync(OUT, serialize(map));
  console.log(`screens ${map.screens.length}, routes ${map.screens.reduce((n, s) => n + s.routes.length, 0)}, without a rule ${map.noRule.length}, unnamed ${map.screens.filter((s) => !s.name).map((s) => s.id).join(", ") || "none"}`);
}

module.exports = { build, serialize, OUT, NAMES };
