// SpinBot control bot (Cloudflare Worker).
// A Telegram menu for choosing which stores and products SpinBot follows.
// It never visits the stores itself: the checks run on GitHub Actions, which
// read the settings from GET /config. Only the owner's chat can use the menu.

const DEFAULT_CONFIG = {
  paused: false,
  alertNew: true,
  alertRestock: true,
  keywords: [],
  exclude: ["gift card"],
  maxPrice: null,
  stores: [
    { id: "tmr", name: "Third Man Records", url: "https://thirdmanrecords.com", enabled: true, onlyWatched: false },
    { id: "blood", name: "Blood Records", url: "https://blood-records.co.uk", enabled: true, onlyWatched: false },
    { id: "olivia", name: "Olivia Rodrigo Store", url: "https://store.oliviarodrigo.com", enabled: true, onlyWatched: false },
    { id: "alc", name: "ALC Records", url: "https://alcrecords.com", enabled: true, onlyWatched: false },
  ],
  watch: [], // [{ url, title }]
};

// ------------------------------------------------------------------ storage
export async function loadConfig(env) {
  const c = await env.STATE.get("config", "json");
  return c ? { ...structuredClone(DEFAULT_CONFIG), ...c } : structuredClone(DEFAULT_CONFIG);
}
const saveConfig = (env, c) => env.STATE.put("config", JSON.stringify(c));
const getPending = (env, chat) => env.STATE.get(`pending:${chat}`);
const setPending = (env, chat, v) =>
  v ? env.STATE.put(`pending:${chat}`, v, { expirationTtl: 3600 }) : env.STATE.delete(`pending:${chat}`);

// ------------------------------------------------------------------ helpers
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));
const btn = (text, data) => ({ text, callback_data: data });
const kb = (rows) => ({ inline_keyboard: rows });
const onoff = (b) => (b ? "✅" : "⬜");

export function parseUrl(text) {
  const m = String(text).match(/https?:\/\/[^\s]+|(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s]*)?/i);
  if (!m) return null;
  try {
    const u = new URL(m[0].startsWith("http") ? m[0] : "https://" + m[0]);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u;
  } catch { return null; }
}

export function productFromUrl(u) {
  const m = u.pathname.match(/\/products\/([^/?#]+)/);
  return m ? { url: `${u.origin}/products/${m[1]}`, handle: decodeURIComponent(m[1]) } : null;
}

const niceName = (host) => host.replace(/^www\./, "");
const newId = (cfg) => {
  let id;
  do { id = Math.random().toString(36).slice(2, 7); } while (cfg.stores.some((s) => s.id === id));
  return id;
};

export function addStore(cfg, origin, extra = {}) {
  const existing = cfg.stores.find((s) => new URL(s.url).host === new URL(origin).host);
  if (existing) return { store: existing, added: false };
  const store = { id: newId(cfg), name: niceName(new URL(origin).host), url: origin, enabled: true, onlyWatched: false, ...extra };
  cfg.stores.push(store);
  return { store, added: true };
}

// ------------------------------------------------------------------ views
function mainView(cfg) {
  const on = cfg.stores.filter((s) => s.enabled).length;
  const text = [
    "🎛 <b>SpinBot – תפריט ראשי</b>",
    "",
    `התראות: ${cfg.paused ? "⏸ מושהות" : "▶️ פעילות"}`,
    `חנויות במעקב: ${on} מתוך ${cfg.stores.length}`,
    `מוצרים במעקב אישי: ${cfg.watch.length}`,
    "",
    "💡 אפשר גם פשוט לשלוח לי קישור לחנות או למוצר.",
  ].join("\n");
  return { text, markup: kb([
    [btn("🏪 חנויות", "st"), btn("👁 מוצרים במעקב", "w")],
    [btn("🔎 מילות מפתח", "kw"), btn("🚫 מילים לסינון", "ex")],
    [btn("💰 מחיר מקסימלי", "pr"), btn("🔔 סוגי התראות", "al")],
    [btn(cfg.paused ? "▶️ הפעל התראות" : "⏸ השהה התראות", "p")],
  ]) };
}

function storesView(cfg) {
  const lines = ["🏪 <b>חנויות</b>", "", "לחץ על חנות כדי לשנות אותה."];
  const rows = cfg.stores.map((s) => [btn(`${s.enabled ? "🟢" : "⚪️"} ${s.name}${s.onlyWatched ? " 👁" : ""}`, `s:${s.id}`)]);
  if (!cfg.stores.length) lines.push("", "אין חנויות עדיין.");
  lines.push("", "🟢 פעילה  ⚪️ כבויה  👁 רק מוצרים במעקב");
  rows.push([btn("➕ הוסף חנות", "sa")], [btn("⬅️ חזרה", "m")]);
  return { text: lines.join("\n"), markup: kb(rows) };
}

function storeView(cfg, id) {
  const s = cfg.stores.find((x) => x.id === id);
  if (!s) return storesView(cfg);
  const watched = cfg.watch.filter((w) => new URL(w.url).host === new URL(s.url).host).length;
  const text = [
    `🏪 <b>${esc(s.name)}</b>`,
    esc(s.url),
    "",
    `מצב: ${s.enabled ? "🟢 פעילה" : "⚪️ כבויה"}`,
    `מה לעקוב: ${s.onlyWatched ? "👁 רק המוצרים שבחרתי" : "📦 כל המוצרים (לפי הסינון)"}`,
    `מוצרים במעקב אישי מהחנות: ${watched}`,
  ].join("\n");
  return { text, markup: kb([
    [btn(s.enabled ? "⚪️ כבה חנות" : "🟢 הפעל חנות", `se:${id}`)],
    [btn(s.onlyWatched ? "📦 עקוב אחרי כל המוצרים" : "👁 רק מוצרים שבחרתי", `sw:${id}`)],
    [btn("🗑 הסר חנות", `sd:${id}`)],
    [btn("⬅️ לרשימת החנויות", "st")],
  ]) };
}

function listView(title, hint, items, prefix, addData) {
  const lines = [title, "", hint];
  if (!items.length) lines.push("", "(הרשימה ריקה)");
  const rows = items.map((k, i) => [btn(`❌ ${k}`, `${prefix}:${i}`)]);
  rows.push([btn("➕ הוסף", addData)], [btn("⬅️ חזרה", "m")]);
  return { text: lines.join("\n"), markup: kb(rows) };
}
const keywordsView = (cfg) => listView("🔎 <b>מילות מפתח</b>",
  "תקבל התראה רק על מוצרים שאחת המילים מופיעה בשם, באמן או בתגיות. רשימה ריקה = הכול.\nלחיצה על מילה מוחקת אותה.",
  cfg.keywords, "kwd", "kwa");
const excludeView = (cfg) => listView("🚫 <b>מילים לסינון</b>",
  "מוצרים עם המילים האלה לא ישלחו התראה.\nלחיצה על מילה מוחקת אותה.",
  cfg.exclude, "exd", "exa");

function watchView(cfg) {
  const lines = ["👁 <b>מוצרים במעקב אישי</b>", "",
    "על מוצרים אלה תמיד תקבל התראה כשהם חוזרים למלאי, בלי קשר לסינון.", "לחיצה על מוצר מסירה אותו."];
  if (!cfg.watch.length) lines.push("", "(אין מוצרים במעקב)");
  const rows = cfg.watch.map((w, i) => [btn(`❌ ${w.title}`.slice(0, 60), `wd:${i}`)]);
  rows.push([btn("➕ הוסף מוצר", "wa")], [btn("⬅️ חזרה", "m")]);
  return { text: lines.join("\n"), markup: kb(rows) };
}

function priceView(cfg) {
  return { text: `💰 <b>מחיר מקסימלי</b>\n\nכרגע: ${cfg.maxPrice == null ? "ללא הגבלה" : cfg.maxPrice}\nמוצרים יקרים מזה לא ישלחו התראה (במטבע של כל חנות).`,
    markup: kb([[btn("✏️ קבע מחיר", "prs"), btn("♾ ללא הגבלה", "prx")], [btn("⬅️ חזרה", "m")]]) };
}

function alertsView(cfg) {
  return { text: "🔔 <b>סוגי התראות</b>\n\nבחר על מה לקבל התראה:",
    markup: kb([
      [btn(`${onoff(cfg.alertNew)} מוצר חדש בחנות`, "an")],
      [btn(`${onoff(cfg.alertRestock)} מוצר שחזר למלאי`, "ar")],
      [btn("⬅️ חזרה", "m")],
    ]) };
}

const PROMPTS = {
  sa: "🏪 שלח לי קישור לחנות (למשל https://thirdmanrecords.com).",
  wa: "👁 שלח לי קישור למוצר (קישור שיש בו /products/).",
  kwa: "🔎 שלח מילת מפתח (או כמה, מופרדות בפסיק).",
  exa: "🚫 שלח מילה לסינון (או כמה, מופרדות בפסיק).",
  prs: "💰 שלח מספר, למשל 60.",
};
const cancelKb = kb([[btn("✖️ ביטול", "x")]]);

// ------------------------------------------------------------------ actions
// Returns the view to show after a button press.
export async function handleCallback(env, chat, data, cfg) {
  const [cmd, arg] = data.split(":");
  const store = arg && cfg.stores.find((s) => s.id === arg);
  let save = true;
  let view;
  switch (cmd) {
    case "m": save = false; view = mainView(cfg); break;
    case "st": save = false; view = storesView(cfg); break;
    case "s": save = false; view = storeView(cfg, arg); break;
    case "se": if (store) store.enabled = !store.enabled; view = storeView(cfg, arg); break;
    case "sw": if (store) store.onlyWatched = !store.onlyWatched; view = storeView(cfg, arg); break;
    case "sd": save = false; view = store ? { text: `🗑 להסיר את <b>${esc(store.name)}</b>?`, markup: kb([[btn("כן, הסר", `sdy:${arg}`), btn("ביטול", `s:${arg}`)]]) } : storesView(cfg); break;
    case "sdy": cfg.stores = cfg.stores.filter((s) => s.id !== arg); view = storesView(cfg); break;
    case "kw": save = false; view = keywordsView(cfg); break;
    case "kwd": cfg.keywords.splice(+arg, 1); view = keywordsView(cfg); break;
    case "ex": save = false; view = excludeView(cfg); break;
    case "exd": cfg.exclude.splice(+arg, 1); view = excludeView(cfg); break;
    case "w": save = false; view = watchView(cfg); break;
    case "wd": cfg.watch.splice(+arg, 1); view = watchView(cfg); break;
    case "pr": save = false; view = priceView(cfg); break;
    case "prx": cfg.maxPrice = null; view = priceView(cfg); break;
    case "al": save = false; view = alertsView(cfg); break;
    case "an": cfg.alertNew = !cfg.alertNew; view = alertsView(cfg); break;
    case "ar": cfg.alertRestock = !cfg.alertRestock; view = alertsView(cfg); break;
    case "p": cfg.paused = !cfg.paused; view = mainView(cfg); break;
    case "x": save = false; await setPending(env, chat, null); view = mainView(cfg); break;
    case "sa": case "wa": case "kwa": case "exa": case "prs":
      save = false; await setPending(env, chat, cmd);
      view = { text: PROMPTS[cmd], markup: cancelKb }; break;
    default: save = false; view = mainView(cfg);
  }
  if (save) await saveConfig(env, cfg);
  return view;
}

// Returns [replyText, viewAfter] for a text message.
export async function handleText(env, chat, text, cfg) {
  const t = text.trim();
  if (/^\/(start|menu|help)\b/i.test(t)) { await setPending(env, chat, null); return [null, mainView(cfg)]; }
  const pending = await getPending(env, chat);
  const u = parseUrl(t);

  const addProduct = (p) => {
    if (cfg.watch.some((w) => w.url === p.url)) return "👁 המוצר הזה כבר במעקב.";
    cfg.watch.push({ url: p.url, title: p.handle.replace(/-/g, " ").slice(0, 50) });
    const { store, added } = addStore(cfg, new URL(p.url).origin, { onlyWatched: true });
    return `✅ נוסף למעקב: ${esc(p.handle)}` + (added ? `\nהחנות ${esc(store.name)} נוספה במצב "רק מוצרים שבחרתי".` : "");
  };

  let reply;
  if (pending === "kwa" || pending === "exa") {
    const words = t.split(",").map((w) => w.trim()).filter(Boolean);
    const list = pending === "kwa" ? cfg.keywords : cfg.exclude;
    for (const w of words) if (!list.some((x) => x.toLowerCase() === w.toLowerCase())) list.push(w);
    reply = `✅ נוסף: ${esc(words.join(", "))}`;
    await setPending(env, chat, null); await saveConfig(env, cfg);
    return [reply, pending === "kwa" ? keywordsView(cfg) : excludeView(cfg)];
  }
  if (pending === "prs") {
    const n = parseFloat(t.replace(/[^\d.]/g, ""));
    if (!Number.isFinite(n) || n <= 0) return ["❗ לא הבנתי את המספר. נסה שוב, למשל 60.", { text: PROMPTS.prs, markup: cancelKb }];
    cfg.maxPrice = n; await setPending(env, chat, null); await saveConfig(env, cfg);
    return [`✅ מחיר מקסימלי: ${n}`, priceView(cfg)];
  }
  if (pending === "wa") {
    const p = u && productFromUrl(u);
    if (!p) return ["❗ זה לא נראה כמו קישור למוצר (צריך להיות בו /products/).", { text: PROMPTS.wa, markup: cancelKb }];
    reply = addProduct(p); await setPending(env, chat, null); await saveConfig(env, cfg);
    return [reply, watchView(cfg)];
  }
  if (pending === "sa" || (u && !pending)) {
    if (!u) return ["❗ זה לא נראה כמו קישור. נסה שוב.", { text: PROMPTS.sa, markup: cancelKb }];
    const p = productFromUrl(u);
    if (p && pending !== "sa") {
      reply = addProduct(p); await saveConfig(env, cfg);
      return [reply, watchView(cfg)];
    }
    const { store, added } = addStore(cfg, u.origin);
    await setPending(env, chat, null); await saveConfig(env, cfg);
    reply = added
      ? `✅ החנות ${esc(store.name)} נוספה.\nשים לב: זה עובד רק בחנויות Shopify. אם החנות לא נתמכת, תופיע שגיאה בבדיקות.`
      : `ℹ️ החנות ${esc(store.name)} כבר ברשימה.`;
    return [reply, storeView(cfg, store.id)];
  }
  return [null, mainView(cfg)];
}

// ------------------------------------------------------------------ telegram
async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (!r.ok) console.log(`${method} ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r;
}
const show = (env, chat, view, messageId) => messageId
  ? tg(env, "editMessageText", { chat_id: chat, message_id: messageId, text: view.text, parse_mode: "HTML", reply_markup: view.markup, disable_web_page_preview: true })
  : tg(env, "sendMessage", { chat_id: chat, text: view.text, parse_mode: "HTML", reply_markup: view.markup, disable_web_page_preview: true });

function allowed(env, chat) {
  return String(env.TELEGRAM_CHAT_ID || "").split(",").map((s) => s.trim()).includes(String(chat));
}

async function onUpdate(env, upd) {
  if (upd.callback_query) {
    const q = upd.callback_query;
    const chat = q.message?.chat?.id;
    await tg(env, "answerCallbackQuery", { callback_query_id: q.id });
    if (!allowed(env, chat)) return;
    const cfg = await loadConfig(env);
    const view = await handleCallback(env, chat, q.data || "m", cfg);
    await show(env, chat, view, q.message.message_id);
    return;
  }
  const msg = upd.message;
  if (!msg?.text || !allowed(env, msg.chat.id)) return;
  const cfg = await loadConfig(env);
  const [reply, view] = await handleText(env, msg.chat.id, msg.text, cfg);
  if (reply) await tg(env, "sendMessage", { chat_id: msg.chat.id, text: reply, parse_mode: "HTML", disable_web_page_preview: true });
  await show(env, msg.chat.id, view);
}

// ------------------------------------------------------------------ worker
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === "/telegram" && request.method === "POST") {
      if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return new Response("no", { status: 403 });
      const upd = await request.json();
      ctx.waitUntil(onUpdate(env, upd).catch((e) => console.log("update failed", e)));
      return new Response("ok");
    }
    if (url.pathname === "/config") {
      if (!env.CONFIG_KEY || request.headers.get("Authorization") !== `Bearer ${env.CONFIG_KEY}`) return new Response("no", { status: 403 });
      return Response.json(await loadConfig(env));
    }
    return new Response("SpinBot control bot. Alerts only.\n");
  },
};
