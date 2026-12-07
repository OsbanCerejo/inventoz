// Purchasing balance engine used by the finance prototype. Integer cents only.
// Mirrors the design addendum: one write path per command, atomic (works on a copy, so a failed command changes nothing),
// idempotent by requestId, stored counters recomputed from application rows after every command, per-vendor checks.
var FinEngine = (function () {
  "use strict";

  function addDays(iso, n) { var d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
  function days(a, b) { return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 864e5); }
  function clone(x) { return JSON.parse(JSON.stringify(x)); }
  function sum(a, f) { var s = 0; for (var i = 0; i < a.length; i++) s += f ? f(a[i]) : a[i]; return s; }
  function fail(msg) { var e = new Error(msg); e.userError = true; throw e; }
  function money(c) { var neg = c < 0; c = Math.abs(c); var s = (c / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ","); return (neg ? "-$" : "$") + s; }

  var BASIS_LABEL = { invoiceDate: "invoice date", receivedDate: "received date", shipDate: "ship date" };
  function termsLabel(t) {
    if (t.type === "prepaid") return "Prepaid";
    if (t.type === "receipt") return "Due on receipt";
    if (t.type === "net") return "Net " + t.days + " from " + BASIS_LABEL[t.basis];
    if (t.type === "installments") return t.count + " installments, every " + t.interval + " days from " + BASIS_LABEL[t.basis];
    return "Custom";
  }

  function create(today) {
    return { today: today, vendors: {}, vendorOrder: [], invoices: {}, invoiceOrder: [], obls: [], txns: {}, txnOrder: [],
      apps: [], holds: [], events: [], requests: {}, n: { obl: 0, app: 0, hold: 0, evt: 0 } };
  }

  function ev(S, date, kind, text, ref) { S.n.evt++; S.events.push({ id: S.n.evt, date: date, kind: kind, text: text, ref: ref || null }); }

  // ---------- derived values (always computed from rows) ----------
  function activeApps(S, pred) { return S.apps.filter(function (a) { return a.status === "active" && pred(a); }); }
  function oblApplied(S, o) { return sum(activeApps(S, function (a) { return a.oblId === o.id; }), function (a) { return a.amount; }); }
  function oblOpen(S, o) { return o.status === "active" ? o.amount - oblApplied(S, o) : 0; }
  function txnApplied(S, t) { return sum(activeApps(S, function (a) { return a.txnId === t.id; }), function (a) { return a.amount; }); }
  function txnRefunded(S, t) {
    return sum(S.txnOrder.map(function (id) { return S.txns[id]; }).filter(function (r) { return r.type === "refund" && r.status === "posted" && r.refundOf === t.id; }), function (r) { return r.amount; });
  }
  function txnUnapplied(S, t) {
    if (t.status !== "posted" || (t.type !== "payment" && t.type !== "credit_memo")) return 0;
    return t.amount - txnApplied(S, t) - txnRefunded(S, t);
  }
  function invObls(S, invId, all) { return S.obls.filter(function (o) { return o.invoiceId === invId && (all || o.status === "active"); }); }
  function byDue(a, b) { if (a.dueDate === b.dueDate) return a.seq - b.seq; if (!a.dueDate) return 1; if (!b.dueDate) return -1; return a.dueDate < b.dueDate ? -1 : 1; }

  // Holds: a hold on a specific obligation sits on that obligation; an invoice-level hold covers the EARLIEST-due open amount first
  // (it withholds from the next payment). Held amounts are capped at the open amount and never reduce the obligation itself.
  function holdAlloc(S, invId) {
    var obls = invObls(S, invId).sort(byDue), room = {}, held = {}, total = 0;
    obls.forEach(function (o) { room[o.id] = oblOpen(S, o); held[o.id] = 0; });
    var hs = S.holds.filter(function (h) { return h.invoiceId === invId && h.status === "active"; });
    hs.filter(function (h) { return h.oblId; }).forEach(function (h) {
      var want = h.amount == null ? room[h.oblId] || 0 : h.amount, take = Math.min(want, room[h.oblId] || 0);
      room[h.oblId] -= take; held[h.oblId] += take; total += take;
    });
    hs.filter(function (h) { return !h.oblId; }).forEach(function (h) {
      var want = h.amount == null ? Infinity : h.amount;
      obls.forEach(function (o) { var take = Math.min(want, room[o.id]); if (take > 0) { room[o.id] -= take; held[o.id] += take; total += take; want -= take; } });
    });
    return { byObl: held, total: total };
  }

  function bucketOf(today, o) {
    if (!o.dueDate) return "nodate";
    var d = days(today, o.dueDate);
    if (d < 0) return "overdue"; if (d === 0) return "today"; if (d <= 7) return "d7"; if (d <= 30) return "d30"; return "later";
  }
  function agingOf(today, o) {
    if (!o.dueDate) return "nodate";
    var late = days(o.dueDate, today);
    if (late <= 0) return "current"; if (late <= 30) return "a30"; if (late <= 60) return "a60"; if (late <= 90) return "a90"; return "a90p";
  }

  // Every open obligation row with its derived facts. Every money figure on every screen is a sum over these rows.
  // Decision R2-3 (owner, Dec 7 2026): an archived invoice is left out of what is owed (it replaces the prototype's
  // "archiving never removes the balance"). Its own figures stay; restoring it brings it back.
  function openRows(S) {
    var rows = [];
    S.invoiceOrder.forEach(function (invId) {
      if (S.invoices[invId].archived) return;
      var inv = S.invoices[invId], ha = holdAlloc(S, invId);
      invObls(S, invId).forEach(function (o) {
        var open = oblOpen(S, o); if (open <= 0) return;
        rows.push({ obl: o, inv: inv, vendorId: inv.vendorId, open: open, held: ha.byObl[o.id] || 0, eligible: open - (ha.byObl[o.id] || 0),
          bucket: bucketOf(S.today, o), aging: agingOf(S.today, o), daysLate: o.dueDate ? Math.max(0, days(o.dueDate, S.today)) : 0 });
      });
    });
    return rows;
  }

  function invoiceSummary(S, invId) {
    var inv = S.invoices[invId], obls = invObls(S, invId), all = invObls(S, invId, true);
    var apps = S.apps.filter(function (a) { return a.invoiceId === invId && a.status === "active"; });
    var byType = { payment: 0, credit_memo: 0, legacy_settlement: 0 };
    apps.forEach(function (a) { byType[S.txns[a.txnId].type] += a.amount; });
    var obligation = sum(obls, function (o) { return o.amount; }), applied = sum(apps, function (a) { return a.amount; });
    var open = obligation - applied, ha = holdAlloc(S, invId);
    var openObls = obls.filter(function (o) { return oblOpen(S, o) > 0; }).sort(byDue);
    var overdue = sum(openObls.filter(function (o) { return bucketOf(S.today, o) === "overdue"; }), function (o) { return oblOpen(S, o); });
    var status = obligation === 0 ? "No balance" : applied === 0 ? "Unpaid" : open === 0 ? "Paid" : "Partially paid";
    var mix = []; if (byType.payment) mix.push("cash"); if (byType.credit_memo) mix.push("credit"); if (byType.legacy_settlement) mix.push("legacy");
    return { inv: inv, total: inv.total, obligation: obligation, paid: byType.payment, credits: byType.credit_memo, legacy: byType.legacy_settlement,
      applied: applied, open: open, held: ha.total, eligible: open - ha.total, overdue: overdue, status: status, mix: mix,
      next: openObls[0] || null, obls: obls.sort(byDue), allObls: all, holdByObl: ha.byObl,
      progress: obligation ? Math.round(applied / obligation * 1000) / 10 : 100 };
  }

  function vendorSummary(S, vId) {
    var v = S.vendors[vId], rows = openRows(S).filter(function (r) { return r.vendorId === vId; });
    var tx = S.txnOrder.map(function (id) { return S.txns[id]; }).filter(function (t) { return t.vendorId === vId; });
    var out = sum(rows, function (r) { return r.open; });
    var credits = sum(tx.filter(function (t) { return t.type === "credit_memo"; }), function (t) { return txnUnapplied(S, t); });
    var advances = sum(tx.filter(function (t) { return t.type === "payment"; }), function (t) { return txnUnapplied(S, t); });
    var net = out - credits - advances, exposure = v.basis === "gross" ? out : Math.max(0, net);
    var b = { overdue: 0, today: 0, d7: 0, d30: 0, later: 0, nodate: 0 };
    rows.forEach(function (r) { b[r.bucket] += r.open; });
    var dated = rows.filter(function (r) { return r.obl.dueDate; }).sort(function (x, y) { return byDue(x.obl, y.obl); });
    return { v: v, outstanding: out, overdue: b.overdue, buckets: b, held: sum(rows, function (r) { return r.held; }),
      credits: credits, advances: advances, net: net, exposure: exposure, limit: v.limit,
      util: v.limit ? Math.round(exposure / v.limit * 1000) / 10 : null, available: v.limit ? v.limit - exposure : null,
      nextDue: dated.filter(function (r) { return r.bucket !== "overdue"; })[0] || null, oldestOverdue: dated.filter(function (r) { return r.bucket === "overdue"; })[0] || null,
      openInvoices: rows.map(function (r) { return r.inv.id; }).filter(function (x, i, a) { return a.indexOf(x) === i; }).length,
      warn: v.limit ? exposure >= v.limit * (v.warnPct || 80) / 100 : false, over: v.limit ? exposure > v.limit : false };
  }

  function dashboard(S, paidDays) {
    var rows = openRows(S), b = { overdue: 0, today: 0, d7: 0, d30: 0, later: 0, nodate: 0 };
    rows.forEach(function (r) { b[r.bucket] += r.open; });
    var vs = S.vendorOrder.map(function (id) { return vendorSummary(S, id); });
    var since = addDays(S.today, -(paidDays || 30));
    var paid = S.txnOrder.map(function (id) { return S.txns[id]; }).filter(function (t) { return t.type === "payment" && t.status === "posted" && t.date > since && t.date <= S.today; });
    var outstanding = sum(rows, function (r) { return r.open; });
    var overdueHeld = sum(rows.filter(function (r) { return r.bucket === "overdue"; }), function (r) { return r.held; });
    return { rows: rows, buckets: b, outstanding: outstanding, held: sum(rows, function (r) { return r.held; }),
      overdueHeld: overdueHeld, overdueEligible: b.overdue - overdueHeld,
      credits: sum(vs, function (x) { return x.credits; }), advances: sum(vs, function (x) { return x.advances; }),
      net: outstanding - sum(vs, function (x) { return x.credits + x.advances; }), vendors: vs,
      paid: sum(paid, function (t) { return t.amount; }), paidCount: paid.length, paidSince: since,
      next7cum: b.overdue + b.today + b.d7 };
  }

  // Vendor statement: invoices add, money sent and credits subtract, refunds and failed or reversed payments add back.
  // The ending balance must equal net exposure (open invoices minus unapplied credits and advances).
  // R2-3: no archived invoice; a transaction wholly on archived invoices is left out, one partly on them keeps its full
  // amount and the archived part is added back on its own line.
  function statement(S, vId) {
    var lines = [];
    S.invoiceOrder.forEach(function (id) {
      var inv = S.invoices[id]; if (inv.vendorId !== vId || inv.archived) return;
      lines.push({ date: inv.invoiceDate, kind: "Invoice", ref: inv.number, amount: inv.total });
    });
    S.txnOrder.forEach(function (id) {
      var t = S.txns[id]; if (t.vendorId !== vId) return;
      var onArchived = sum(activeApps(S, function (a) { return a.txnId === t.id && S.invoices[a.invoiceId].archived; }), function (a) { return a.amount; });
      if (onArchived > 0 && onArchived === t.amount && t.status === "posted") return;
      if (t.type === "payment") {
        lines.push({ date: t.date, kind: "Payment", ref: t.id, amount: -t.amount });
        if (t.status !== "posted") lines.push({ date: t.statusDate, kind: t.status === "failed" ? "Payment failed" : "Payment reversed", ref: t.id, amount: t.amount });
      } else if (t.type === "credit_memo") {
        lines.push({ date: t.date, kind: "Credit " + (t.category || ""), ref: t.id, amount: -t.amount });
        if (t.status !== "posted") lines.push({ date: t.statusDate, kind: "Credit reversed", ref: t.id, amount: t.amount });
      } else if (t.type === "refund") {
        lines.push({ date: t.date, kind: "Refund received", ref: t.id + " (of " + t.refundOf + ")", amount: t.amount });
        if (t.status !== "posted") lines.push({ date: t.statusDate, kind: "Refund reversed", ref: t.id + " (of " + t.refundOf + ")", amount: -t.amount });
      } else if (t.type === "legacy_settlement") {
        lines.push({ date: t.date, kind: "Legacy settlement", ref: t.id, amount: -t.amount });
        if (t.status !== "posted") lines.push({ date: t.statusDate, kind: "Legacy settlement reversed", ref: t.id, amount: t.amount });
      }
      if (onArchived > 0) lines.push({ date: t.date, kind: "Applied to archived invoices", ref: t.id, amount: onArchived });
    });
    lines.sort(function (a, b) { return a.date < b.date ? -1 : a.date > b.date ? 1 : 0; });
    var bal = 0; lines.forEach(function (l) { bal += l.amount; l.balance = bal; });
    return { lines: lines, ending: bal };
  }

  function aging(S) {
    var rows = openRows(S), keys = ["current", "a30", "a60", "a90", "a90p", "nodate"], out = {}, tot = {};
    keys.forEach(function (k) { tot[k] = 0; });
    S.vendorOrder.forEach(function (vId) { out[vId] = {}; keys.forEach(function (k) { out[vId][k] = 0; }); });
    rows.forEach(function (r) { out[r.vendorId][r.aging] += r.open; tot[r.aging] += r.open; });
    return { keys: keys, byVendor: out, totals: tot, total: sum(rows, function (r) { return r.open; }) };
  }

  // ---------- control checks (what the nightly reconciliation job and the integration tests assert) ----------
  function controls(S) {
    var d = dashboard(S), ag = aging(S), checks = [];
    function chk(name, ok, detail) { checks.push({ name: name, ok: !!ok, detail: detail }); }
    var vOut = sum(d.vendors, function (v) { return v.outstanding; });
    chk("Outstanding by vendor adds up to the dashboard total", vOut === d.outstanding, money(vOut) + " = " + money(d.outstanding));
    var bsum = sum(Object.keys(d.buckets), function (k) { return d.buckets[k]; });
    chk("Due-date buckets do not overlap and add up to the total", bsum === d.outstanding, money(bsum) + " = " + money(d.outstanding));
    chk("Aging report total equals the dashboard total", ag.total === d.outstanding, money(ag.total) + " = " + money(d.outstanding));
    var invTot = sum(S.invoiceOrder.filter(function (id) { return !S.invoices[id].archived; }), function (id) { return invoiceSummary(S, id).open; });
    chk("Invoice list open total equals the dashboard total", invTot === d.outstanding, money(invTot) + " = " + money(d.outstanding));
    var badCounter = [];
    S.txnOrder.forEach(function (id) { var t = S.txns[id]; if (t.appliedAmount !== txnApplied(S, t)) badCounter.push(id); });
    S.obls.forEach(function (o) { if (o.appliedAmount !== oblApplied(S, o)) badCounter.push("obligation " + o.id); });
    chk("Stored applied counters equal the sum of their application rows", !badCounter.length, badCounter.length ? badCounter.join(", ") : S.txnOrder.length + " transactions, " + S.obls.length + " obligation rows");
    var over = [];
    S.txnOrder.forEach(function (id) { var t = S.txns[id]; if (txnApplied(S, t) + txnRefunded(S, t) > t.amount) over.push(id); });
    S.obls.forEach(function (o) { var a = oblApplied(S, o); if (a > o.amount || a < 0) over.push("obligation " + o.id); });
    chk("No payment or credit is used beyond its amount; no obligation is over-settled", !over.length, over.length ? over.join(", ") : "all within limits");
    var cross = S.apps.filter(function (a) { return S.txns[a.txnId].vendorId !== S.invoices[a.invoiceId].vendorId; });
    chk("No application crosses vendors", !cross.length, cross.length + " found");
    var sched = S.invoiceOrder.filter(function (id) { var s = invoiceSummary(S, id); return s.obligation !== s.total; });
    chk("Each invoice's active schedule adds up to its total", !sched.length, sched.length ? sched.join(", ") : S.invoiceOrder.length + " invoices");
    var stm = S.vendorOrder.filter(function (vId) { return statement(S, vId).ending !== vendorSummary(S, vId).net; });
    chk("Each vendor statement ends at net exposure", !stm.length, stm.length ? stm.join(", ") : S.vendorOrder.length + " vendors");
    var revWithActive = S.txnOrder.filter(function (id) { var t = S.txns[id]; return t.status !== "posted" && txnApplied(S, t) > 0; });
    chk("Failed or reversed transactions hold no active applications", !revWithActive.length, revWithActive.join(", ") || "none");
    return checks;
  }

  // ---------- schedule generation ----------
  function basisDate(inv, t) { return inv[t.basis || "invoiceDate"] || null; }
  function genRows(inv, t, total) {
    var base = basisDate(inv, t), wait = !base ? "Waiting for " + BASIS_LABEL[t.basis || "invoiceDate"] : null;
    if (t.type === "installments") {
      var each = Math.floor(total / t.count), rows = [];
      for (var i = 0; i < t.count; i++) rows.push({ kind: "installment", amount: i === t.count - 1 ? total - each * (t.count - 1) : each,
        dueDate: base ? addDays(base, t.interval * (i + 1)) : null, dueNote: wait });
      return rows;
    }
    var due = !base ? null : t.type === "net" ? addDays(base, t.days) : base;
    return [{ kind: "single", amount: total, dueDate: due, dueNote: wait }];
  }
  function addObls(S, inv, rows, version, source) {
    rows.forEach(function (r, i) {
      S.n.obl++;
      S.obls.push({ id: S.n.obl, invoiceId: inv.id, vendorId: inv.vendorId, version: version, seq: i + 1, kind: r.kind, dueDate: r.dueDate,
        dueNote: r.dueNote || null, dueSource: source, amount: r.amount, originalAmount: r.amount, appliedAmount: 0, status: "active" });
    });
  }

  function recompute(S) {
    S.obls.forEach(function (o) { o.appliedAmount = oblApplied(S, o); });
    S.txnOrder.forEach(function (id) { var t = S.txns[id]; t.appliedAmount = txnApplied(S, t); t.refundedAmount = txnRefunded(S, t); });
  }

  // ---------- commands ----------
  function needVendor(S, id) { if (!S.vendors[id]) fail("Unknown vendor " + id); return S.vendors[id]; }
  function needInv(S, id) { if (!S.invoices[id]) fail("Unknown invoice " + id); return S.invoices[id]; }
  function needTxn(S, id) { if (!S.txns[id]) fail("Unknown transaction " + id); return S.txns[id]; }
  function cents(x) { if (typeof x !== "number" || !isFinite(x) || Math.round(x) !== x) fail("Amounts must be whole cents"); return x; }

  // allocations: [{oblId, amount}] or [{invoiceId, amount}] (spread over the invoice's open rows, earliest due first, eligible before held)
  function expandAlloc(S, t, allocs) {
    var out = [];
    (allocs || []).forEach(function (a) {
      cents(a.amount); if (a.amount <= 0) return;
      if (a.oblId) { out.push({ oblId: a.oblId, amount: a.amount }); return; }
      var inv = needInv(S, a.invoiceId), left = a.amount, ha = holdAlloc(S, inv.id), rows = invObls(S, inv.id).sort(byDue);
      [false, true].forEach(function (useHeld) {
        rows.forEach(function (o) {
          if (left <= 0) return;
          var pending = sum(out.filter(function (x) { return x.oblId === o.id; }), function (x) { return x.amount; });
          var room = oblOpen(S, o) - pending - (useHeld ? 0 : (ha.byObl[o.id] || 0));
          var take = Math.min(left, Math.max(0, room)); if (take > 0) { out.push({ oblId: o.id, amount: take }); left -= take; }
        });
      });
      if (left > 0) fail("Invoice " + inv.number + " has only " + money(a.amount - left) + " open; " + money(a.amount) + " was entered");
    });
    return out;
  }
  function applyAllocs(S, t, allocs, date, note) {
    var list = expandAlloc(S, t, allocs), total = sum(list, function (x) { return x.amount; });
    if (!list.length) return 0;
    if (t.status !== "posted") fail(t.id + " is " + t.status + " and can't be applied");
    var avail = t.type === "legacy_settlement" ? t.amount - txnApplied(S, t) : txnUnapplied(S, t);
    if (t.type === "refund") fail("A refund can't be applied to invoices");
    if (total > avail) fail(t.id + " has " + money(avail) + " available; allocations total " + money(total));
    list.forEach(function (x) {
      var o = S.obls.filter(function (r) { return r.id === x.oblId; })[0];
      if (!o || o.status !== "active") fail("That schedule line is no longer active");
      if (o.vendorId !== t.vendorId) fail("Cross-vendor allocation refused: " + t.id + " belongs to another vendor");
      // R2-3: nothing new goes on an archived invoice (an old Invoice Tracker payment brought over at the move still does).
      if (S.invoices[o.invoiceId].archived && t.type !== "legacy_settlement") fail("Invoice " + S.invoices[o.invoiceId].number + " is archived");
      var open = oblOpen(S, o); if (x.amount > open) fail("Allocation of " + money(x.amount) + " exceeds the open " + money(open) + " on " + S.invoices[o.invoiceId].number);
      S.n.app++;
      S.apps.push({ id: S.n.app, txnId: t.id, oblId: o.id, invoiceId: o.invoiceId, vendorId: t.vendorId, amount: x.amount, date: date, status: "active", note: note || null });
    });
    return total;
  }

  var C = {};
  C.addVendor = function (S, v) {
    if (S.vendors[v.id]) fail("Vendor exists");
    S.vendors[v.id] = clone(v); S.vendors[v.id].termsLabel = termsLabel(v.terms); S.vendorOrder.push(v.id);
  };
  C.createInvoice = function (S, x) {
    var v = needVendor(S, x.vendorId); cents(x.total);
    if (S.invoices[x.id]) fail("Invoice exists");
    var dup = S.invoiceOrder.filter(function (id) { var i = S.invoices[id]; return i.vendorId === x.vendorId && i.number.toLowerCase() === x.number.toLowerCase(); });
    if (dup.length) fail("Duplicate: " + v.name + " already has invoice " + x.number);
    var terms = clone(x.terms || v.terms); terms.label = termsLabel(terms);
    var inv = { id: x.id, vendorId: x.vendorId, number: x.number, invoiceDate: x.invoiceDate, receivedDate: x.receivedDate || null, shipDate: x.shipDate || null,
      total: x.total, terms: terms, version: 1, archived: !!x.archived, archivedOn: x.archivedOn || null, ship: x.ship || "received", recv: x.recv || "done",
      verify: x.verify || "verified", lines: x.lines || 0, unverified: !!x.unverified, migrated: !!x.migrated };
    S.invoices[inv.id] = inv; S.invoiceOrder.push(inv.id);
    addObls(S, inv, genRows(inv, terms, inv.total), 1, "terms");
    ev(S, x.invoiceDate, "invoice", "Invoice " + inv.number + " entered, " + money(inv.total) + ", terms " + terms.label, inv.id);
    if (inv.archived) ev(S, inv.archivedOn, "invoice", "Invoice " + inv.number + " archived (left out of what is owed, R2-3)", inv.id);
  };
  C.setDate = function (S, x) {
    var inv = needInv(S, x.invoiceId);
    if (inv[x.field]) fail("That date is already recorded; changing it is a terms change");
    inv[x.field] = x.date;
    if (x.field === "receivedDate") { inv.ship = "received"; inv.recv = "partial"; }
    if (x.field === "shipDate") inv.ship = "shipped";
    if ((inv.terms.basis || "invoiceDate") === x.field) {
      var waiting = invObls(S, inv.id).filter(function (o) { return !o.dueDate; });
      if (waiting.length) {
        if (sum(waiting, function (o) { return oblApplied(S, o); })) fail("Rows already have payments; reschedule instead");
        var amt = sum(waiting, function (o) { return o.amount; });
        waiting.forEach(function (o) { o.status = "superseded"; o.supersededOn = x.date; o.reason = "Due date set from " + BASIS_LABEL[x.field]; });
        inv.version++; addObls(S, inv, genRows(inv, inv.terms, amt), inv.version, "terms");
      }
    }
    ev(S, x.date, "invoice", BASIS_LABEL[x.field].replace(/^./, function (c) { return c.toUpperCase(); }) + " recorded for " + inv.number + "; due date calculated from terms", inv.id);
  };
  C.postTxn = function (S, x) {
    var v = needVendor(S, x.vendorId); cents(x.amount);
    if (x.amount <= 0) fail("Amount must be greater than zero");
    if (S.txns[x.id]) fail("Transaction number already used");
    var t = { id: x.id, vendorId: v.id, type: x.type, status: "posted", date: x.date, amount: x.amount, method: x.method || null, ref: x.ref || null,
      category: x.category || null, links: x.links || [], refundOf: x.refundOf || null, note: x.note || null, appliedAmount: 0, refundedAmount: 0, proof: x.proof || null };
    if (t.type === "refund") {
      var src = needTxn(S, x.refundOf);
      if (src.vendorId !== v.id) fail("Refund must come from the same vendor");
      if (x.amount > txnUnapplied(S, src)) fail("Only " + money(txnUnapplied(S, src)) + " of " + src.id + " is unapplied; unapply first to refund more");
    }
    S.txns[t.id] = t; S.txnOrder.push(t.id);
    var applied = applyAllocs(S, t, x.allocations, x.date);
    var label = { payment: "Payment", credit_memo: "Credit (" + (t.category || "general") + ")", refund: "Refund", legacy_settlement: "Legacy settlement" }[t.type];
    var tail = t.type === "refund" ? " received against " + t.refundOf : applied ? "; applied " + money(applied) + (x.amount - applied > 0 && t.type !== "legacy_settlement" ? ", " + money(x.amount - applied) + " left unapplied" : "") : t.type === "payment" ? "; recorded as an unapplied advance" : "; unapplied";
    ev(S, x.date, t.type, label + " " + t.id + " " + money(t.amount) + (t.method ? " by " + t.method : "") + tail, t.id);
  };
  C.allocate = function (S, x) {
    var t = needTxn(S, x.txnId), amt = applyAllocs(S, t, x.allocations, x.date, x.note);
    if (!amt) fail("Nothing to allocate");
    ev(S, x.date, "allocate", "Applied " + money(amt) + " of " + t.id + " to " + x.allocations.map(function (a) { return a.invoiceId ? S.invoices[a.invoiceId].number : "schedule line"; }).join(", "), t.id);
  };
  C.unapply = function (S, x) {
    var a = S.apps.filter(function (r) { return r.id === x.appId; })[0];
    if (!a || a.status !== "active") fail("That application is not active");
    a.status = "reversed"; a.reversedOn = x.date; a.reason = x.reason;
    ev(S, x.date, "unapply", "Unapplied " + money(a.amount) + " of " + a.txnId + " from " + S.invoices[a.invoiceId].number + " (" + x.reason + ")", a.txnId);
  };
  C.reverseTxn = function (S, x) {
    var t = needTxn(S, x.txnId);
    if (t.status !== "posted") fail(t.id + " is already " + t.status);
    if (!x.reason) fail("A reason is required");
    if (txnRefunded(S, t)) fail(t.id + " has refunds recorded; reverse those first");
    if (x.kind === "failed" && t.type !== "payment") fail("Only payments can fail");
    S.apps.forEach(function (a) { if (a.txnId === t.id && a.status === "active") { a.status = "reversed"; a.reversedOn = x.date; a.reason = x.reason; } });
    t.status = x.kind === "failed" ? "failed" : "reversed"; t.statusDate = x.date; t.statusReason = x.reason;
    ev(S, x.date, "reverse", (t.status === "failed" ? "Payment " + t.id + " failed: " : t.id + " reversed: ") + x.reason + "; balances restored", t.id);
  };
  C.placeHold = function (S, x) {
    var inv = needInv(S, x.invoiceId);
    if (x.amount != null) { cents(x.amount); if (x.amount <= 0) fail("Hold amount must be greater than zero"); }
    if (x.oblId) { var o = invObls(S, inv.id).filter(function (r) { return r.id === x.oblId; })[0]; if (!o) fail("Pick an active schedule line"); }
    if (invoiceSummary(S, inv.id).open <= 0) fail("Nothing is open on " + inv.number);
    S.n.hold++;
    S.holds.push({ id: S.n.hold, invoiceId: inv.id, oblId: x.oblId || null, amount: x.amount == null ? null : x.amount, reason: x.reason, note: x.note || "", placedOn: x.date, status: "active" });
    ev(S, x.date, "hold", "Hold H-" + S.n.hold + " placed on " + inv.number + (x.oblId ? " (one installment)" : "") + ": " + (x.amount == null ? "full open amount" : money(x.amount)) + ", " + x.reason, inv.id);
  };
  C.releaseHold = function (S, x) {
    var h = S.holds.filter(function (r) { return r.id === x.holdId; })[0];
    if (!h || h.status !== "active") fail("Hold not active");
    h.status = "released"; h.releasedOn = x.date; h.releaseReason = x.reason;
    ev(S, x.date, "hold", "Hold H-" + h.id + " on " + S.invoices[h.invoiceId].number + " released: " + x.reason, h.invoiceId);
  };
  // Paid portions never move. Partly paid rows are split (their amount becomes what was paid); unpaid rows are superseded;
  // new rows carry exactly the open remainder. Applications are never re-pointed.
  C.reschedule = function (S, x) {
    var inv = needInv(S, x.invoiceId), rows = invObls(S, inv.id).filter(function (o) { return oblOpen(S, o) > 0; });
    var remainder = sum(rows, function (o) { return oblOpen(S, o); }), newSum = sum(x.rows, function (r) { return cents(r.amount); });
    if (newSum !== remainder) fail("New schedule totals " + money(newSum) + " but " + money(remainder) + " is open");
    if (S.holds.some(function (h) { return h.status === "active" && h.oblId && rows.some(function (o) { return o.id === h.oblId; }); })) fail("Release or move installment-level holds first");
    rows.forEach(function (o) {
      var paid = oblApplied(S, o);
      if (paid > 0) { o.amount = paid; o.splitOn = x.date; o.reason = "Split: unpaid " + money(o.originalAmount - paid) + " moved to version " + (inv.version + 1); }
      else { o.status = "superseded"; o.supersededOn = x.date; o.reason = x.reason; }
    });
    inv.version++;
    addObls(S, inv, x.rows.map(function (r) { return { kind: "installment", amount: r.amount, dueDate: r.dueDate }; }), inv.version, "agreement");
    ev(S, x.date, "schedule", "Schedule for " + inv.number + " changed to version " + inv.version + " (" + x.reason + "); paid portions untouched", inv.id);
  };

  // Run one command atomically and idempotently. Returns { state, replayed } or throws (state unchanged).
  function run(S, name, args) {
    if (args && args.requestId && S.requests[args.requestId]) return { state: S, replayed: true };
    var T = clone(S);
    C[name](T, args || {});
    recompute(T);
    if (args && args.requestId) T.requests[args.requestId] = name;
    return { state: T, replayed: false };
  }

  return { create: create, run: run, money: money, days: days, addDays: addDays, termsLabel: termsLabel,
    openRows: openRows, invoiceSummary: invoiceSummary, vendorSummary: vendorSummary, dashboard: dashboard, statement: statement,
    aging: aging, controls: controls, txnApplied: txnApplied, txnRefunded: txnRefunded, txnUnapplied: txnUnapplied,
    oblOpen: oblOpen, oblApplied: oblApplied, holdAlloc: holdAlloc, bucketOf: bucketOf };
})();
if (typeof module !== "undefined") module.exports = FinEngine;
