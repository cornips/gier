# Changelog

## 0.1.0 — unreleased

- Switching a store page back on reads its price first, instead of showing the price from before it was off.
- Stores: "I have bol Select" at bol. Prices from bol then count without delivery costs, in the history too.
- Pages with several versions of a product (bol's pack sizes): Gier takes the price of the version the page is
  about instead of the cheapest one, and removes the wrong prices it stored before.
- Searches keep the scent, flavour or colour of a product ("Extra Fresh"), and other varieties of the same line are
  no longer followed as if they were the same.
- When a shop has the same product in a pack that is cheaper per item, Gier finds and follows that one.
- A page added by hand gets its pack size, so the price per item is right.
- A store page that is switched off stays visible on the product ("1 store is off") and can be switched
  on again. Plugins get `gier.products.setListingActive`.
- Discovery searches for a product's name when it has no product line, instead of brand and form alone
  ("Vogelpindakaas" no longer becomes a search for "paste").
- Plugins can correct the shared catalogue: change what a product is, add a store page, search again,
  fold duplicates together and remove products nobody follows (docs/plugins.md).
- The menu is the same on every screen size: a menu button with Products, Stores, Costs and Settings.
- Plugins can take the place of the Stores or Costs screen, show a product read-only in the app's own
  product view, and read Gier's API from their screens (docs/plugins.md).
- Plugins can add actions: a button at the bottom of the menu and of Settings that opens a small form, rendered by
  the app (docs/plugins.md). The built-in "Send feedback" to Notion for the alpha test is gone, with `NOTION_TOKEN`,
  `NOTION_FEEDBACK_DATABASE_ID` and `GIER_INSTANCE_NAME`.
- Telegram only through the shared bot @gierwatchbot, on by default and without a registration token
  (`GIER_RELAY_URL=off` turns it off). The option for an own bot (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`) is gone.
- Plugins (`GIER_PLUGINS_DIR`, docs/plugins.md): extra code that hooks into events (new users, stored prices,
  finished AI calls) and filters (whether an AI call may run, how much price history someone sees), adds API routes
  and its own screens to the menu, and pieces to fixed places (slots) such as below a product's price history. Without
  plugins nothing changes.
- The shared Telegram relay (ADR-016) is operated as a separate service; this repository keeps the open
  protocol and the client (`packages/relay-protocol`).
- Relay: notifications go through a send queue that keeps the bot within Telegram's rate limits
  (25 per second overall, one per second per chat), pauses after a 429 and retries temporary failures.
- Monorepo with web (PWA), server (Hono + scheduler), core and db packages.
- JSON-LD/microdata extraction with reference prices, claimed discounts and deal labels.
- Product fingerprints, unit pricing, matching, exclusion learning and trust scoring.
- Eight fake-discount checks and deal labels from own price history.
- Discovery via SearXNG with Brave fallback and budget guard.
- Optional Claude Haiku integration with per-product cost logging and budget rules.
- Web Push, Telegram, ntfy and Home Assistant notifications with quiet hours and a weekly digest.
- PWA: overview with filters, product detail (dialog and full page) with price charts, three-step wizard, store
  registry with login handoff and editable store preferences, notifications inbox, costs and settings.
- English UI with a Dutch translation; follows the browser language, switchable in Settings; notifications follow it.
- One build serves Gier at the site root or below any path (`GIER_BASE_PATH`).
- Docker image on GHCR, `compose.yaml` with SearXNG; secrets generated on first start; GitHub Actions CI.
- Demo data script for trying Gier without real shops.
- Shared Telegram bot through gier-relay (ADR-016): a Cloudflare Worker that keeps the bot token, signed
  requests from installations, linking per user with a one-time `/start` code, and `/feedback` for alpha testers.
- Accounts behind an identity-aware proxy (ADR-017): `GIER_AUTH=cloudflare-access` verifies the Access token on every
  request and gives each person their own products, target prices, alerts, notifications, push devices, Telegram
  chats and store logins. Prices and history are shared; adding a product someone already follows offers to follow
  it.
- Daily consistent database copies in `<data>/backups` (`BACKUP_KEEP_DAYS`, default 7), safe for file backups.
- Clean shutdown on SIGTERM/SIGINT: the scheduler finishes its run, open requests end and the database is closed
  within Docker's grace period, so `docker stop` and image updates no longer end in a forced kill.
