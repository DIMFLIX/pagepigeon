# 🕊️ PagePigeon

**From Telegram straight to your Kindle or PocketBook.**

[Русский](README.ru.md)

PagePigeon is a self-hosted Telegram bot. Search for a book by title or author, or paste a public HTTPS article URL. Pick a registered e-reader and the bot emails it the file. No webhooks, inbound ports, or AI API key are required.

- Searches Flibusta via OPDS and RoyalLib via its web search. Get the original file in Telegram or send it to an e-reader.
- Turns Habr articles (including `/p/…` links) and other public web pages into EPUB using a static HTML reader. It does not run page JavaScript or bypass logins or paywalls.
- Sends EPUB or PDF to Kindle, and EPUB, FB2, or PDF to PocketBook. An isolated Calibre worker converts supported DRM-free formats to EPUB when needed.
- Keeps a separate e-reader list for each allowlisted user. The bot UI is currently in Russian.

## Quick start

You need **Linux x86‑64**, Docker with Compose v2, a bot token from [@BotFather](https://t.me/BotFather), the numeric Telegram ID of each allowed user, and a Gmail account with two-step verification and an [app password](https://myaccount.google.com/apppasswords).

Clone the repository and run the interactive setup:

```sh
git clone https://github.com/DIMFLIX/pagepigeon.git
cd pagepigeon
./setup.sh
docker compose config --quiet
docker compose up -d --build
docker compose ps
```

The setup script writes `.env` and private files under `secrets/`. Do not rerun it during an upgrade: it overwrites these files. The containers run as UID `1000`; that UID needs read access to `secrets/` and write access to `data/`, `logs/`, and `runtime/conversion/`.

1. For **Kindle**, find your `…@kindle.com` address in [Send to Kindle](https://www.amazon.com/sendtokindle/email) and add the bot's sender to Amazon's **Approved Personal Document E-mail List**. For **PocketBook**, enable **Send-to-PocketBook**, find your `…@pbsync.com` address, and allow the sender.
2. In a private chat with the bot, use `/settings` → **Добавить читалку** (Add e-reader).
3. Send an article link and choose a reader, or search for a book and select **На читалку** (Send to e-reader) on its card.

For scans or books with tables, columns, or code, choose **PDF как есть** (Original PDF). PDF-to-EPUB is best effort and uses the text layer; there is no OCR. Layout may change.

## Configuration

See [`.env.example`](.env.example) for settings. Daily quotas are off by default (`0`); short-term rate and file-size limits still apply. Docker Compose publishes neither service. The Calibre worker has no network access or bot credentials. Usage logging with raw search queries is disabled by default.

### Optional AI query parsing

Default search is deterministic and does not contact an AI provider. If enabled, the provider receives search text to extract title and author information; the bot still looks up, ranks, downloads, and converts books itself. Example with [OpenRouter](https://openrouter.ai/):

```dotenv
SEARCH_MODE=llm
LLM_BASE=https://openrouter.ai/api/v1
LLM_MODEL=openai/gpt-4o-mini
```

Put the API key in `secrets/llm_api_key` (mode `0600`), edit `.env`, and run `docker compose up -d --force-recreate book-delivery-bot`. Unavailable AI parsing falls back to deterministic search.

## Troubleshooting and updates

```sh
docker compose ps
docker compose logs --tail=100 book-delivery-bot book-converter
```

If the bot does not reply, check `ALLOWED_IDS` and make sure only one instance polls Telegram with that token. If an email was accepted but the book does not appear, check the approved sender, look for rejection notices, and sync the reader. The bot cannot confirm delivery to the physical device.

Before updating the source and running `docker compose up -d --build`, back up `data/book-search-bot.db` with SQLite's online backup API or stop the bot before copying the database. Keep `.env` and `secrets/` backed up privately.

## Development and license

With Node.js 24: `npm ci`, `npm test`, `npm run build`. Tests do not send real email.

[MIT](LICENSE), based on [`vonavikon/flibusta-telegram-bot`](https://github.com/vonavikon/flibusta-telegram-bot). Calibre is a separate [GPL‑3.0](https://github.com/kovidgoyal/calibre/blob/master/LICENSE) component. Only download and share material you have the right to use.
