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

| In the app            | What it does                                                                                | Variables                                                         |
| --------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| Web Push              | Notifications in the browser or installed app. Gier creates the keys itself on first start. | optional `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` |
| Telegram (shared bot) | Every user links their own chat in Settings.                                                | `GIER_RELAY_URL`, `GIER_RELAY_REGISTRATION_TOKEN`                 |
| Telegram (own bot)    | One bot and chat for the whole installation.                                                | `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`                          |
| ntfy                  | Self-hosted push service or an ntfy.sh topic.                                               | `NTFY_URL`, `NTFY_TOKEN`                                          |
| Home Assistant        | Webhook for your own automations.                                                           | `HOME_ASSISTANT_WEBHOOK_URL`                                      |

With accounts (`GIER_AUTH`), ntfy, Home Assistant and the own Telegram bot belong to one person:
`GIER_CHANNELS_OWNER`. The weekly digest can be turned off by each user in Settings.

## Other

| Feature                                                            | Variables                                                                 |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| Accounts behind Cloudflare Access or your own proxy (ADR-017)      | `GIER_AUTH`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `GIER_AUTH_HEADER` |
| "Send feedback" to a Notion database                               | `NOTION_TOKEN`, `NOTION_FEEDBACK_DATABASE_ID`, `GIER_INSTANCE_NAME`       |
| Daily database copy for your backups                               | `BACKUP_KEEP_DAYS`                                                        |
| Address used in notification links, and a base path behind a proxy | `GIER_PUBLIC_URL`, `GIER_BASE_PATH`                                       |
| Plugins ([plugins.md](plugins.md))                                 | `GIER_PLUGINS_DIR`                                                        |
