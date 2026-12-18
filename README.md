# SpinBot

A polite restock / new-drop **alert** bot for Shopify record stores.
It never adds to cart or buys. It identifies itself honestly, obeys robots.txt,
polls slowly and backs off when a store asks it to.

- `spinbot.py` – the bot (Python 3.11+, no packages). `--once`, `--test-alert`, `--telegram-chat-id`.
- `stores.toml` – stores and filters (keywords, exclude, max price, watch list).
- `.github/workflows/spinbot.yml` – runs a pass every 5 minutes on GitHub Actions; state is kept in the Actions cache.
- `cloudflare/` – a Workers version (paused: Shopify rate-limits Cloudflare's shared IPs).

## Telegram setup
1. In Telegram, talk to @BotFather, `/newbot`, copy the token.
2. Send any message to your new bot.
3. Locally: put the token in `.env` (copy `.env.example`) and run `py spinbot.py --telegram-chat-id`.
4. On GitHub: add repository secrets `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`.
