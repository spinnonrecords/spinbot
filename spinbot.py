#!/usr/bin/env python3
"""SpinBot: a polite restock / new-drop monitor for Shopify stores.

Alerts only. It never adds to cart or buys. It identifies itself honestly,
obeys robots.txt, polls slowly and backs off when a store asks it to.

Usage:
    python3 spinbot.py              # run forever, checking every few minutes
    python3 spinbot.py --once       # one pass over all stores, then exit
    python3 spinbot.py --config stores.toml --state state.json
    python3 spinbot.py --test-alert       # send a test message to Telegram/email
    python3 spinbot.py --telegram-chat-id # print your chat id after messaging the bot

Secrets (Telegram token, email password) come from environment variables or
from a .env file next to this script. See .env.example.

Python 3.11+ only, no third-party packages.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import random
import smtplib
import ssl
import sys
import time
import tomllib
import urllib.error
import urllib.request
import urllib.parse
import urllib.robotparser
from email.message import EmailMessage
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

log = logging.getLogger("spinbot")

DEFAULT_UA = "SpinBot/0.1 (personal restock alerts; alerts only, no purchasing)"
PAGE_LIMIT = 250          # Shopify max per page
MAX_PAGES = 20            # safety cap: 5000 products per store
MIN_INTERVAL_SEC = 120    # never poll a store more often than this


# ---------------------------------------------------------------- config

@dataclass
class Store:
    name: str
    url: str
    keywords: list[str] = field(default_factory=list)
    exclude: list[str] = field(default_factory=list)
    max_price: float | None = None
    watch: list[str] = field(default_factory=list)   # product handles always alerted
    only_watched: bool = False                        # alert only on watched products

    @property
    def base(self) -> str:
        p = urlsplit(self.url if "://" in self.url else "https://" + self.url)
        return f"{p.scheme}://{p.netloc}"


@dataclass
class Config:
    interval_sec: int
    request_delay_sec: float
    user_agent: str
    keywords: list[str]
    exclude: list[str]
    alert_new_products: bool
    alert_restocks: bool
    max_price: float | None
    stores: list[Store]
    paused: bool = False


def load_config(path: Path) -> Config:
    raw = tomllib.loads(path.read_text(encoding="utf-8"))
    g = raw.get("settings", {})
    stores = []
    for s in raw.get("store", []):
        watch = [urlsplit(u).path.rstrip("/").rsplit("/", 1)[-1] if "/" in u else u
                 for u in s.get("watch", [])]
        stores.append(Store(name=s.get("name") or s["url"], url=s["url"],
                            keywords=s.get("keywords", []), exclude=s.get("exclude", []),
                            max_price=s.get("max_price"), watch=watch))
    if not stores:
        raise SystemExit(f"No [[store]] entries in {path}")
    contact = g.get("contact", "").strip()
    ua = DEFAULT_UA if not contact else DEFAULT_UA[:-1] + f"; contact: {contact})"
    return Config(
        interval_sec=max(MIN_INTERVAL_SEC, int(g.get("interval_minutes", 3) * 60)),
        request_delay_sec=max(2.0, float(g.get("request_delay_seconds", 3))),
        user_agent=ua,
        keywords=g.get("keywords", []),
        exclude=g.get("exclude", []),
        alert_new_products=g.get("alert_new_products", True),
        alert_restocks=g.get("alert_restocks", True),
        max_price=g.get("max_price"),
        stores=stores,
    )


def load_remote_config(url: str, key: str) -> Config:
    """Settings managed from the Telegram menu (SpinBot control Worker)."""
    req = urllib.request.Request(url, headers={"Authorization": f"Bearer {key}",
                                               "User-Agent": DEFAULT_UA})
    with urllib.request.urlopen(req, timeout=20) as r:
        raw = json.loads(r.read())
    watch_by_host: dict[str, list[str]] = {}
    for w in raw.get("watch", []):
        u = urlsplit(w["url"])
        watch_by_host.setdefault(u.netloc, []).append(u.path.rstrip("/").rsplit("/", 1)[-1])
    stores = [Store(name=s.get("name") or s["url"], url=s["url"],
                    watch=watch_by_host.get(urlsplit(s["url"]).netloc, []),
                    only_watched=bool(s.get("onlyWatched")))
              for s in raw.get("stores", []) if s.get("enabled", True)]
    return Config(
        interval_sec=MIN_INTERVAL_SEC * 3 // 2,
        request_delay_sec=3.0,
        user_agent=DEFAULT_UA,
        keywords=raw.get("keywords", []),
        exclude=raw.get("exclude", []),
        alert_new_products=raw.get("alertNew", True),
        alert_restocks=raw.get("alertRestock", True),
        max_price=raw.get("maxPrice"),
        stores=stores,
        paused=bool(raw.get("paused")),
    )


def get_config(path: Path) -> Config:
    url, key = os.environ.get("SPINBOT_CONFIG_URL", ""), os.environ.get("SPINBOT_CONFIG_KEY", "")
    if url and key:
        try:
            return load_remote_config(url, key)
        except Exception as e:
            log.warning("Telegram-menu settings unavailable (%s); using %s", e, path.name)
    return load_config(path)


# ---------------------------------------------------------------- http

class Fetcher:
    """Plain HTTP client: one honest User-Agent, robots.txt, backoff."""

    def __init__(self, user_agent: str, delay: float):
        self.ua = user_agent
        self.delay = delay
        self.robots: dict[str, urllib.robotparser.RobotFileParser] = {}
        self.blocked_until: dict[str, float] = {}
        self.last_request = 0.0

    def _get(self, url: str, timeout: int = 30) -> tuple[int, bytes, dict]:
        wait = self.last_request + self.delay - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        req = urllib.request.Request(url, headers={
            "User-Agent": self.ua, "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status, r.read(), dict(r.headers)
        except urllib.error.HTTPError as e:
            return e.code, b"", dict(e.headers or {})
        finally:
            self.last_request = time.monotonic()

    def allowed(self, base: str, path: str) -> bool:
        rp = self.robots.get(base)
        if rp is None:
            rp = urllib.robotparser.RobotFileParser()
            try:
                status, body, _ = self._get(base + "/robots.txt")
                rp.parse(body.decode("utf-8", "replace").splitlines() if status == 200 else [])
            except Exception as e:  # unreachable robots.txt: be conservative next time
                log.warning("%s: robots.txt unavailable (%s)", base, e)
                return False
            self.robots[base] = rp
        return rp.can_fetch(self.ua, base + path)

    def get_json(self, base: str, path: str):
        now = time.time()
        if self.blocked_until.get(base, 0) > now:
            log.info("%s: backing off for %ds more", base, self.blocked_until[base] - now)
            return None
        status, body, headers = self._get(base + path)
        if status == 200:
            return json.loads(body)
        if status in (429, 503):
            retry = headers.get("Retry-After", "")
            pause = int(retry) if retry.isdigit() else 600
            self.blocked_until[base] = now + pause
            log.warning("%s: HTTP %d, pausing this store for %ds", base, status, pause)
        else:
            log.warning("%s%s: HTTP %d", base, path, status)
        return None


# ---------------------------------------------------------------- monitor

def matches(text: str, include: list[str], exclude: list[str]) -> bool:
    t = text.lower()
    if any(x.lower() in t for x in exclude):
        return False
    return not include or any(k.lower() in t for k in include)


def fetch_products(f: Fetcher, store: Store) -> list[dict] | None:
    if not f.allowed(store.base, "/products.json"):
        log.warning("%s: robots.txt disallows /products.json, skipping", store.name)
        return None
    products: list[dict] = []
    for page in range(1, MAX_PAGES + 1):
        data = f.get_json(store.base, f"/products.json?limit={PAGE_LIMIT}&page={page}")
        if data is None:
            return None if page == 1 else products
        batch = data.get("products", [])
        products.extend(batch)
        if len(batch) < PAGE_LIMIT:
            break
    return products


def snapshot(p: dict) -> dict:
    return {
        "title": p.get("title", ""),
        "handle": p.get("handle", ""),
        "vendor": p.get("vendor", ""),
        "tags": p.get("tags", []),
        "variants": {str(v["id"]): {"title": v.get("title", ""),
                                    "available": bool(v.get("available")),
                                    "price": v.get("price")}
                     for v in p.get("variants", [])},
    }


def diff_store(store: Store, old: dict | None, products: list[dict]) -> tuple[dict, list[dict]]:
    """Compare against the last snapshot; return the new snapshot and events."""
    new = {str(p["id"]): snapshot(p) for p in products}
    events: list[dict] = []
    if old is None:          # first sight of this store: baseline only, no alerts
        return new, events
    for pid, cur in new.items():
        url = f"{store.base}/products/{cur['handle']}"
        prev = old.get(pid)
        in_stock = [v for v in cur["variants"].values() if v["available"]]
        buy = [(vid, v["title"]) for vid, v in cur["variants"].items() if v["available"]]
        if prev is None:
            events.append({"kind": "new", "store": store.name, "title": cur["title"],
                           "handle": cur["handle"],
                           "url": url, "in_stock": bool(in_stock), "buy": buy,
                           "price": (in_stock or list(cur["variants"].values()) or [{}])[0].get("price"),
                           "text": " ".join([cur["title"], cur["vendor"], *cur["tags"]])})
            continue
        restocked_ids = [vid for vid, v in cur["variants"].items()
                         if v["available"] and not prev["variants"].get(vid, {}).get("available", False)]
        restocked = [cur["variants"][vid] for vid in restocked_ids]
        if restocked:
            events.append({"kind": "restock", "store": store.name, "title": cur["title"],
                           "handle": cur["handle"],
                           "url": url, "in_stock": True, "price": restocked[0]["price"],
                           "buy": [(vid, cur["variants"][vid]["title"]) for vid in restocked_ids],
                           "variants": [v["title"] for v in restocked],
                           "text": " ".join([cur["title"], cur["vendor"], *cur["tags"]])})
    return new, events


def format_alert(e: dict) -> str:
    head = {"new": "🆕 New product", "restock": "🔔 Back in stock"}[e["kind"]]
    lines = [f"{head} at {e['store']}", e["title"]]
    if e.get("price"):
        lines.append(f"Price: {e['price']}")
    if e["kind"] == "new" and not e["in_stock"]:
        lines.append("(listed, not purchasable yet)")
    if e.get("variants") and e["variants"] != ["Default Title"]:
        lines.append("Variants: " + ", ".join(e["variants"]))
    lines.append(e["url"])
    return "\n".join(lines)


def buy_buttons(e: dict, base: str) -> list[list[dict]]:
    """One-tap buttons: a Shopify cart link (/cart/VARIANT:1) opens checkout with
    the item already in the cart. The person still completes the purchase."""
    rows = []
    for vid, title in (e.get("buy") or [])[:4]:
        label = "⚡ קנה עכשיו" if title in ("", "Default Title") else f"⚡ קנה: {title}"[:60]
        rows.append([{"text": label, "url": f"{base}/cart/{vid}:1"}])
    rows.append([{"text": "🛒 לדף המוצר", "url": e["url"]}])
    return rows


def load_dotenv(path: Path) -> None:
    """Minimal .env reader: KEY=value lines; real env vars win."""
    if not path.exists():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


class Notifier:
    """Sends each alert to the console, alerts.log, Telegram and email."""

    def __init__(self, logfile: Path):
        self.logfile = logfile
        e = os.environ.get
        self.tg_token = e("TELEGRAM_BOT_TOKEN", "")
        self.tg_api = e("TELEGRAM_API_BASE", "https://api.telegram.org")
        self.tg_chats = [c.strip() for c in e("TELEGRAM_CHAT_ID", "").split(",") if c.strip()]
        self.smtp_host = e("SMTP_HOST", "")
        self.smtp_port = int(e("SMTP_PORT", "465") or 465)
        self.smtp_user = e("SMTP_USER", "")
        self.smtp_pass = e("SMTP_PASSWORD", "")
        self.mail_from = e("EMAIL_FROM", "") or self.smtp_user
        self.mail_to = [a.strip() for a in e("EMAIL_TO", "").split(",") if a.strip()]

    def describe(self) -> str:
        ch = ["log"]
        if self.tg_token and self.tg_chats:
            ch.append(f"telegram ({len(self.tg_chats)} chat)")
        if self.smtp_host and self.mail_to:
            ch.append(f"email ({len(self.mail_to)} address)")
        return ", ".join(ch)

    def send(self, text: str, subject: str = "SpinBot alert",
             buttons: list[list[dict]] | None = None) -> None:
        stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")
        block = f"[{stamp}]\n{text}\n"
        print(block, flush=True)
        with self.logfile.open("a", encoding="utf-8") as fh:
            fh.write(block + "\n")
        if self.tg_token and self.tg_chats:
            for chat in self.tg_chats:
                self._telegram(chat, text, buttons)
        if self.smtp_host and self.mail_to:
            self._email(subject, text)

    def _telegram(self, chat: str, text: str, buttons: list[list[dict]] | None = None) -> None:
        url = f"{self.tg_api}/bot{self.tg_token}/sendMessage"
        fields = {"chat_id": chat, "text": text, "disable_web_page_preview": "false"}
        if buttons:
            fields["reply_markup"] = json.dumps({"inline_keyboard": buttons})
        data = urllib.parse.urlencode(fields).encode()
        for attempt in range(3):
            try:
                with urllib.request.urlopen(url, data=data, timeout=20) as r:
                    if r.status == 200:
                        return
            except urllib.error.HTTPError as e:
                body = e.read().decode("utf-8", "replace")[:200]
                if e.code == 429:
                    time.sleep(5 * (attempt + 1))
                    continue
                log.error("Telegram error %d: %s", e.code, body)
                return
            except Exception as e:
                log.error("Telegram send failed: %s", e)
            time.sleep(2)

    def _email(self, subject: str, text: str) -> None:
        msg = EmailMessage()
        msg["Subject"] = subject
        msg["From"] = self.mail_from
        msg["To"] = ", ".join(self.mail_to)
        msg.set_content(text)
        try:
            ctx = ssl.create_default_context()
            if self.smtp_port == 465:
                with smtplib.SMTP_SSL(self.smtp_host, self.smtp_port, context=ctx, timeout=30) as s:
                    s.login(self.smtp_user, self.smtp_pass)
                    s.send_message(msg)
            else:
                with smtplib.SMTP(self.smtp_host, self.smtp_port, timeout=30) as s:
                    s.starttls(context=ctx)
                    s.login(self.smtp_user, self.smtp_pass)
                    s.send_message(msg)
        except Exception as e:
            log.error("Email send failed: %s", e)


def telegram_chat_ids(token: str) -> int:
    """Print chat ids of people who messaged the bot (helper for setup)."""
    if not token:
        print("Set TELEGRAM_BOT_TOKEN first (in .env).")
        return 1
    with urllib.request.urlopen(f"https://api.telegram.org/bot{token}/getUpdates", timeout=20) as r:
        updates = json.loads(r.read()).get("result", [])
    seen = {}
    for u in updates:
        m = u.get("message") or u.get("channel_post") or {}
        c = m.get("chat", {})
        if c.get("id") is not None:
            seen[c["id"]] = c.get("username") or c.get("title") or c.get("first_name", "")
    if not seen:
        print("No messages yet. Send any message to your bot in Telegram, then run this again.")
        return 1
    for cid, who in seen.items():
        print(f"TELEGRAM_CHAT_ID={cid}    # {who}")
    return 0


def price_ok(price, limit) -> bool:
    if limit is None or price in (None, ""):
        return True
    try:
        return float(price) <= float(limit)
    except ValueError:
        return True


def run_pass(cfg: Config, fetcher: Fetcher, state: dict, notifier: Notifier) -> int:
    sent = 0
    for store in cfg.stores:
        products = fetch_products(fetcher, store)
        if products is None:
            continue
        first = store.base not in state
        state[store.base], events = diff_store(store, state.get(store.base), products)
        if first:
            log.info("%s: baseline saved (%d products); alerts start next pass",
                     store.name, len(products))
            continue
        log.info("%s: %d products checked, %d changes", store.name, len(products), len(events))
        inc = store.keywords or cfg.keywords
        exc = store.exclude + cfg.exclude
        for e in events:
            if e["kind"] == "new" and not cfg.alert_new_products:
                continue
            if e["kind"] == "restock" and not cfg.alert_restocks:
                continue
            watched = e["handle"] in store.watch
            if store.only_watched and not watched:
                continue
            limit = store.max_price if store.max_price is not None else cfg.max_price
            if watched or (matches(e["text"], inc, exc) and price_ok(e.get("price"), limit)):
                if cfg.paused:
                    log.info("paused, not sending: %s", e["title"])
                    continue
                kind = "Back in stock" if e["kind"] == "restock" else "New"
                notifier.send(format_alert(e), subject=f"{kind}: {e['title']} ({e['store']})",
                              buttons=buy_buttons(e, store.base))
                sent += 1
    return sent


def main(argv: list[str] | None = None) -> int:
    here = Path(__file__).resolve().parent
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--config", type=Path, default=here / "stores.toml")
    ap.add_argument("--state", type=Path, default=here / "state.json")
    ap.add_argument("--alerts-log", type=Path, default=here / "alerts.log")
    ap.add_argument("--once", action="store_true", help="one pass, then exit")
    ap.add_argument("--env", type=Path, default=here / ".env")
    ap.add_argument("--test-alert", action="store_true", help="send a test alert and exit")
    ap.add_argument("--telegram-chat-id", action="store_true",
                    help="print the chat id of whoever messaged your bot, then exit")
    ap.add_argument("-v", "--verbose", action="store_true")
    a = ap.parse_args(argv)
    for stream in (sys.stdout, sys.stderr):   # Windows consoles may not handle emoji
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="replace")
    logging.basicConfig(level=logging.DEBUG if a.verbose else logging.INFO,
                        format="%(asctime)s %(levelname)s %(message)s")
    load_dotenv(a.env)
    if a.telegram_chat_id:
        return telegram_chat_ids(os.environ.get("TELEGRAM_BOT_TOKEN", ""))

    cfg = get_config(a.config)
    fetcher = Fetcher(cfg.user_agent, cfg.request_delay_sec)
    notifier = Notifier(a.alerts_log)
    if a.test_alert:
        log.info("Sending test alert via: %s", notifier.describe())
        notifier.send("✅ SpinBot test alert. If you see this, alerts work.", subject="SpinBot test alert")
        return 0
    state = json.loads(a.state.read_text()) if a.state.exists() else {}
    log.info("Watching %d stores every %d min as %r; alerts via %s",
             len(cfg.stores), cfg.interval_sec // 60, cfg.user_agent, notifier.describe())

    while True:
        if os.environ.get("SPINBOT_CONFIG_URL"):
            cfg = get_config(a.config)   # pick up changes made in the Telegram menu
        try:
            run_pass(cfg, fetcher, state, notifier)
        except Exception:
            log.exception("pass failed")
        tmp = a.state.with_suffix(".tmp")
        tmp.write_text(json.dumps(state))
        tmp.replace(a.state)
        if a.once:
            return 0
        # small jitter so passes don't line up exactly on the minute
        time.sleep(cfg.interval_sec + random.uniform(0, 30))


if __name__ == "__main__":
    sys.exit(main())
