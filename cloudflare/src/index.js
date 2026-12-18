// SpinBot on Cloudflare Workers: polite restock / new-drop alerts for Shopify stores.
// Alerts only. It never adds to cart or buys. Honest User-Agent, obeys robots.txt,
// one store per run, backs off on 429/503. State lives in KV and is written only
// when something changed.
import { SETTINGS, STORES } from "./config.js";

const UA = "SpinBot/0.1 (personal restock alerts; alerts only, no purchasing)";
const PAGE_LIMIT = 250;
const MAX_PAGES = 20;

// ------------------------------------------------------------------ helpers
const baseOf = (u) => new URL(u.includes("://") ? u : "https://" + u).origin;
const handleOf = (u) => (u.includes("/") ? new URL(u).pathname.replace(/\/$/, "").split("/").pop() : u);
const lc = (s) => String(s || "").toLowerCase();

export function matches(text, include, exclude) {
  const t = lc(text);
  if (exclude.some((x) => t.includes(lc(x)))) return false;
  return include.length === 0 || include.some((k) => t.includes(lc(k)));
}

export function priceOk(price, limit) {
  if (limit == null || price == null || price === "") return true;
  const p = parseFloat(price);
  return Number.isNaN(p) ? true : p <= limit;
}

// Minimal robots.txt check for the "*" group (and a SpinBot group if present).
export function robotsAllows(txt, path) {
  const groups = [];
  let cur = null;
  let lastWasAgent = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const i = line.indexOf(":");
    if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    if (k === "user-agent") {
      if (!lastWasAgent) { cur = { agents: [], rules: [] }; groups.push(cur); }
      cur.agents.push(v.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (cur && (k === "allow" || k === "disallow")) cur.rules.push({ allow: k === "allow", path: v });
    }
  }
  const pick = groups.find((g) => g.agents.some((a) => a !== "*" && "spinbot".includes(a)))
    || groups.find((g) => g.agents.includes("*"));
  if (!pick) return true;
  let best = null;
  for (const r of pick.rules) {
    if (!r.path) continue;
    const re = new RegExp("^" + r.path.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$"));
    if (re.test(path) && (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow))) best = r;
  }
  return !best || best.allow;
}

async function get(url) {
  return fetch(url, { headers: { "User-Agent": UA, Accept: "application/json" } });
}

// ------------------------------------------------------------------ core
// Compact snapshot: product id -> [handle, title, vendor+tags text, {variantId: [title, price, available]}]
function compact(p) {
  const vars = {};
  for (const v of p.variants || []) vars[v.id] = [v.title || "", v.price ?? null, v.available ? 1 : 0];
  return [p.handle || "", p.title || "", [p.vendor || "", ...(p.tags || [])].join(" "), vars];
}

export function diff(store, old, snap) {
  const events = [];
  if (!old) return events; // first sight: baseline only
  const base = baseOf(store.url);
  for (const [pid, [handle, title, extra, vars]] of Object.entries(snap)) {
    const url = `${base}/products/${handle}`;
    const text = `${title} ${extra}`;
    const vlist = Object.entries(vars);
    const prev = old[pid];
    if (!prev) {
      const inStock = vlist.filter(([, v]) => v[2]);
      events.push({ kind: "new", store: store.name, title, handle, url, text,
        inStock: inStock.length > 0, price: (inStock[0] || vlist[0] || [, [, null]])[1][1] });
      continue;
    }
    const restocked = vlist.filter(([vid, v]) => v[2] && !(prev[3][vid] && prev[3][vid][2]));
    if (restocked.length) {
      events.push({ kind: "restock", store: store.name, title, handle, url, text, inStock: true,
        price: restocked[0][1][1], variants: restocked.map(([, v]) => v[0]) });
    }
  }
  return events;
}

export function formatAlert(e) {
  const head = e.kind === "new" ? "🆕 New product" : "🔔 Back in stock";
  const lines = [`${head} at ${e.store}`, e.title];
  if (e.price) lines.push(`Price: ${e.price}`);
  if (e.kind === "new" && !e.inStock) lines.push("(listed, not purchasable yet)");
  if (e.variants && !(e.variants.length === 1 && e.variants[0] === "Default Title")) lines.push("Variants: " + e.variants.join(", "));
  lines.push(e.url);
  return lines.join("\n");
}

export function selectAlerts(store, events) {
  const inc = store.keywords || SETTINGS.keywords;
  const exc = [...(store.exclude || []), ...SETTINGS.exclude];
  const limit = store.maxPrice ?? SETTINGS.maxPrice;
  const watch = (store.watch || []).map(handleOf);
  return events.filter((e) => {
    if (e.kind === "new" && !SETTINGS.alertNewProducts) return false;
    if (e.kind === "restock" && !SETTINGS.alertRestocks) return false;
    return watch.includes(e.handle) || (matches(e.text, inc, exc) && priceOk(e.price, limit));
  });
}

async function telegram(env, text) {
  const chats = String(env.TELEGRAM_CHAT_ID || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!env.TELEGRAM_BOT_TOKEN || !chats.length) { console.log("ALERT (no telegram configured):\n" + text); return; }
  const api = env.TELEGRAM_API_BASE || "https://api.telegram.org";
  for (const chat_id of chats) {
    const r = await fetch(`${api}/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id, text }),
    });
    if (!r.ok) console.log(`Telegram error ${r.status}: ${(await r.text()).slice(0, 200)}`);
  }
}

export async function checkStore(env, store) {
  const base = baseOf(store.url);
  const key = `store:${base}`;
  const meta = (await env.STATE.get(`meta:${base}`, "json")) || {};
  const now = Date.now();
  if (meta.blockedUntil && meta.blockedUntil > now) return { store: store.name, skipped: "backoff" };

  // robots.txt, re-read at most once a day
  if (!meta.robotsAt || now - meta.robotsAt > 86400e3) {
    const r = await get(base + "/robots.txt");
    meta.robotsOk = r.ok ? robotsAllows(await r.text(), "/products.json") : true;
    meta.robotsAt = now;
    await env.STATE.put(`meta:${base}`, JSON.stringify(meta));
  }
  if (!meta.robotsOk) return { store: store.name, skipped: "robots.txt disallows" };

  const snap = {};
  let count = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await get(`${base}/products.json?limit=${PAGE_LIMIT}&page=${page}`);
    if (r.status === 429 || r.status === 503) {
      const ra = parseInt(r.headers.get("Retry-After") || "", 10);
      meta.blockedUntil = now + (Number.isFinite(ra) ? ra : 600) * 1000;
      await env.STATE.put(`meta:${base}`, JSON.stringify(meta));
      return { store: store.name, skipped: `HTTP ${r.status}, backing off` };
    }
    if (!r.ok) return { store: store.name, skipped: `HTTP ${r.status}` };
    const { products = [] } = await r.json();
    for (const p of products) snap[p.id] = compact(p);
    count += products.length;
    if (products.length < PAGE_LIMIT) break;
  }

  const oldRaw = await env.STATE.get(key);
  const old = oldRaw ? JSON.parse(oldRaw) : null;
  const events = diff(store, old, snap);
  const alerts = selectAlerts(store, events);
  for (const e of alerts) await telegram(env, formatAlert(e));
  // Write only if availability or product set changed (KV free tier: 1000 writes/day)
  const newRaw = JSON.stringify(snap);
  if (newRaw !== oldRaw) await env.STATE.put(key, newRaw);
  return { store: store.name, products: count, changes: events.length, alerts: alerts.length, baseline: !old };
}

export async function runScheduled(env, when = Date.now()) {
  const n = Math.max(1, SETTINGS.storesPerRun || 1);
  // Rotate by the clock, not a stored cursor, to save KV writes.
  const cursor = (Math.floor(when / 60000) * n) % STORES.length;
  const results = [];
  for (let i = 0; i < Math.min(n, STORES.length); i++) {
    const store = STORES[(cursor + i) % STORES.length];
    try { results.push(await checkStore(env, store)); }
    catch (err) { results.push({ store: store.name, error: String(err) }); }
  }
  console.log(JSON.stringify(results));
  return results;
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduled(env, event.scheduledTime));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    // Test alert, protected by a secret you choose: /test?key=<TEST_KEY>
    if (url.pathname === "/test" && env.TEST_KEY && url.searchParams.get("key") === env.TEST_KEY) {
      await telegram(env, "✅ SpinBot (Cloudflare) test alert. If you see this, alerts work.");
      return new Response("sent\n");
    }
    return new Response("SpinBot is running. Alerts only.\n");
  },
};
