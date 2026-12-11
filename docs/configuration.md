# Configuration

Everything in Gier is optional except the basics. Fill in only what you use in `.env` (see
[`.env.example`](../.env.example) for every variable). Settings → Sources and Settings →
Notifications in the app show which of these are set up on your installation.

## Sources

| In the app             | What it does                                                                                                       | Variables                                                                        |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------- |
| SearXNG                | Self-hosted web search, free. The main source for finding shops.                                                   | `SEARXNG_URL` (Docker Compose sets it)                                           |
| Brave Search API       | Fallback search, paid per query, never above the monthly cap.                                                      | `BRAVE_API_KEY`, `BRAVE_MONTHLY_CAP_USD`                                         |
| AI                     | Recognises products, settles doubtful matches and writes buying advice. Paid per use, never above the monthly cap. | `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL`, `AI_MONTHLY_CAP_EUR`                     |
| Cloudflare Browser Run | Reads shops that need JavaScript and handles logging in to shops.                                                  | `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN` (permission _Browser Run: Edit_) |

## Notifications

| In the app     | What it does                                                                                | Variables                                                         |
| -------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Web Push       | Notifications in the browser or installed app. Gier creates the keys itself on first start. | optional `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` |
| Telegram       | The shared bot @gierwatchbot; every user links their own chat in Settings. On by default.   | `GIER_RELAY_URL=off` turns it off                                 |
| ntfy           | Self-hosted push service or an ntfy.sh topic.                                               | `NTFY_URL`, `NTFY_TOKEN`                                          |
| Home Assistant | Webhook for your own automations.                                                           | `HOME_ASSISTANT_WEBHOOK_URL`                                      |

With accounts (`GIER_AUTH`), ntfy and Home Assistant belong to one person:
`GIER_CHANNELS_OWNER`. The weekly digest can be turned off by each user in Settings.

## Other

| Feature                                                                                                                                                                | Variables                                                                 |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Accounts behind Cloudflare Access or your own proxy (ADR-017)                                                                                                          | `GIER_AUTH`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `GIER_AUTH_HEADER` |
| Daily database copy for your backups                                                                                                                                   | `BACKUP_KEEP_DAYS`                                                        |
| Address used in notification links, and a base path behind a proxy                                                                                                     | `GIER_PUBLIC_URL`, `GIER_BASE_PATH`                                       |
| Plugins ([plugins.md](plugins.md))                                                                                                                                     | `GIER_PLUGINS_DIR`                                                        |
| The country you shop in (default NL). Shops with a version per country under one domain, such as `/de-en/` and `/nl-en/`, are only followed in this country's version. | `GIER_COUNTRY`                                                            |
