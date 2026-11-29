# gier-relay

One shared Telegram bot for every Gier installation ([ADR-016](../../docs/adr/0016-shared-telegram-bot-relay.md)).
A Cloudflare Worker with D1 keeps the bot token; installations register with an Ed25519 key and sign
every request. Users link their own chat from Gier (Settings → Telegram), which opens the bot with a
one-time `/start` code. Gier never sees a chat id, and the relay never sees an email address.

Notifications go through a send queue: one Durable Object (`Outbox`, SQLite storage) per bot that
paces messages to Telegram's limits — at most 25 per second in total and one per second per chat —
pauses after a 429 and retries temporary failures. See `src/outbox-core.ts`.

The bot also takes feedback from linked users (`/feedback`) and writes it to the same Notion database
as the in-app feedback.

You only need this if you want to run a relay yourself. To use an existing relay, set
`GIER_RELAY_URL` and `GIER_RELAY_REGISTRATION_TOKEN` in Gier.

## API

| Method | Path                           | Purpose                                   |
| ------ | ------------------------------ | ----------------------------------------- |
| POST   | `/telegram/webhook`            | Telegram updates (secret header required) |
| POST   | `/v1/installations`            | Register (needs the registration token)   |
| PATCH  | `/v1/installations/self`       | Change the public address                 |
| POST   | `/v1/installations/rotate-key` | Replace the key (signed with the old one) |
| DELETE | `/v1/installations/self`       | Remove the installation and all its links |
| POST   | `/v1/link-codes`               | One-time link for a user (subject)        |
| GET    | `/v1/links?subject=`           | Links of the installation or of one user  |
| DELETE | `/v1/links/{id}`               | Unlink                                    |
| POST   | `/v1/notifications`            | Queue for all links, or for one subject   |
| GET    | `/healthz`                     | Health check                              |

All `/v1` requests except registration carry `gier-installation`, `gier-timestamp`, `gier-nonce` and
`gier-signature` headers; see `packages/relay-protocol`.

## Run your own

You need a Cloudflare account (the free Workers plan is enough) and a bot from @BotFather. Use a
separate test bot for development: a bot has only one webhook.

```sh
cd apps/relay
cp wrangler.example.toml wrangler.toml        # git-ignored; set BOT_USERNAME
pnpm wrangler d1 create gier-relay            # put the database_id in wrangler.toml
pnpm migrate                                  # apply migrations/ to the remote database

# Secrets (wrangler asks for the value, so it stays out of your shell history)
pnpm wrangler secret put TELEGRAM_BOT_TOKEN
pnpm wrangler secret put TELEGRAM_WEBHOOK_SECRET   # e.g. openssl rand -hex 32
pnpm wrangler secret put DATA_KEY                  # openssl rand -base64 32 | tr '+/' '-_' | tr -d '='
pnpm wrangler secret put REGISTRATION_TOKEN        # openssl rand -hex 24; hand it to installations you allow
pnpm wrangler secret put NOTION_TOKEN              # optional, for /feedback

pnpm run deploy                               # `pnpm deploy` is a pnpm command; use `run`
# Point the bot at the relay; read -s keeps the secrets out of your shell history (zsh syntax)
read -s "TELEGRAM_BOT_TOKEN?Bot token: " && export TELEGRAM_BOT_TOKEN && echo
read -s "TELEGRAM_WEBHOOK_SECRET?Webhook secret: " && export TELEGRAM_WEBHOOK_SECRET && echo
RELAY_URL=https://gier-relay.<you>.workers.dev node scripts/setup-bot.mjs
```

Keep `DATA_KEY` safe: without it the stored chat ids cannot be read, and every user has to link again.
Without `REGISTRATION_TOKEN` registration is closed.

## Deploy from GitHub Actions

`.github/workflows/relay.yml` deploys the relay on every push to `main` that touches `apps/relay/` or
`packages/relay-protocol/` (or by hand: Actions → Relay → Run workflow). Other changes never trigger a
deploy. The job typechecks and tests, writes `wrangler.toml` from `wrangler.example.toml`, applies D1
migrations and deploys. Worker secrets stay in Cloudflare; a deploy does not touch them.

Set these under Settings → Secrets and variables → Actions. Without `RELAY_D1_DATABASE_ID` the job is
skipped, so forks are not affected.

| Kind     | Name                                | Value                                                                   |
| -------- | ----------------------------------- | ----------------------------------------------------------------------- |
| Secret   | `CLOUDFLARE_API_TOKEN`              | API token from the "Edit Cloudflare Workers" template plus **D1: Edit** |
| Variable | `CLOUDFLARE_ACCOUNT_ID`             | Your Cloudflare account id                                              |
| Variable | `RELAY_D1_DATABASE_ID`              | `database_id` of the `gier-relay` database                              |
| Variable | `RELAY_BOT_USERNAME`                | The bot's username, without `@`                                         |
| Variable | `RELAY_NOTION_FEEDBACK_DATABASE_ID` | Optional: Notion database for `/feedback`                               |

Other `[vars]` (such as `DAILY_NOTIFICATION_LIMIT`) come from `wrangler.example.toml` as committed.

## Operating

There are no admin commands in the bot. Use D1 directly, for example:

```sh
pnpm wrangler d1 execute gier-relay --remote --command "SELECT id, base_url, status FROM installations"
pnpm wrangler d1 execute gier-relay --remote --command "UPDATE installations SET status = 'blocked' WHERE id = 'inst_…'"
```
