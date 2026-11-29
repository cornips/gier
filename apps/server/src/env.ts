import { z } from 'zod';
import { APP_VERSION } from './version';

/** The relay behind the shared Telegram bot @gierwatchbot (ADR-016). */
export const DEFAULT_RELAY_URL = 'https://gier-relay.cornips.workers.dev';

const optional = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(8787),
  /** Optional base path when Gier is served below a path, e.g. "/gier". Empty = site root. */
  GIER_BASE_PATH: z.string().default(''),
  /** Public origin used in notification links, e.g. https://gier.example.com */
  GIER_PUBLIC_URL: z.string().default('http://localhost:8787'),
  /** Secret for encrypting stored shop sessions (32+ characters). Generated into the data folder when unset. */
  GIER_SECRET: z.string().min(16).default('development-secret-change-me'),
  DATABASE_FILE: z.string().default('./data/gier.db'),
  /** Language for notifications until the web app reports the user's language (en, nl). */
  GIER_LANGUAGE: z.enum(['en', 'nl']).default('en'),
  /** Directory with the built web app; served under the base path. */
  WEB_DIST: z.string().default('../web/dist'),
  SCHEDULER: z.enum(['on', 'off']).default('on'),
  /** Daily consistent copies of the database in <data folder>/backups; how many days to keep. 0 = off. */
  BACKUP_KEEP_DAYS: z.coerce.number().int().min(0).default(7),

  /**
   * Who is signed in (ADR-017). "none": one user, no accounts; whoever exposes Gier guards it.
   * "cloudflare-access": every API request must carry a valid Cloudflare Access token; each email
   * address gets its own products and notifications. "header": trust GIER_AUTH_HEADER from your own
   * authenticating reverse proxy; only safe when Gier cannot be reached around that proxy.
   */
  GIER_AUTH: z.enum(['none', 'cloudflare-access', 'header']).default('none'),
  /** Cloudflare Access team domain, e.g. yourteam.cloudflareaccess.com. */
  CF_ACCESS_TEAM_DOMAIN: optional,
  /** Application Audience (AUD) tag of the Access application in front of Gier. */
  CF_ACCESS_AUD: optional,
  /** Header with the signed-in email address for GIER_AUTH=header. */
  GIER_AUTH_HEADER: z.string().default('remote-email'),
  /**
   * With accounts, the channels configured in this file (NTFY_URL, HOME_ASSISTANT_WEBHOOK_URL) are
   * one person's: only notifications for this email address go there.
   * Unset = those channels stay quiet. Without accounts they get everything, as before.
   */
  GIER_CHANNELS_OWNER: optional,
  /** Gier reads pages as its user's agent, not as a crawler, so it does not call itself a bot. */
  USER_AGENT: z.string().default(`Gier/${APP_VERSION} (+https://github.com/cornips/gier)`),

  SEARXNG_URL: optional,
  BRAVE_API_KEY: optional,
  /** Hard cap for Brave usage in USD per month; defaults to the free monthly credit. */
  BRAVE_MONTHLY_CAP_USD: z.coerce.number().default(5),
  BRAVE_COST_PER_QUERY_USD: z.coerce.number().default(0.005),

  ANTHROPIC_API_KEY: optional,
  ANTHROPIC_MODEL: z.string().default('claude-haiku-5-5'),
  AI_MONTHLY_CAP_EUR: z.coerce.number().default(2),

  CLOUDFLARE_ACCOUNT_ID: optional,
  CLOUDFLARE_API_TOKEN: optional,

  VAPID_PUBLIC_KEY: optional,
  VAPID_PRIVATE_KEY: optional,
  VAPID_SUBJECT: z.string().default('mailto:gier@example.com'),

  /**
   * Telegram goes through the shared Gier bot and its relay (ADR-016): each user links their own chat
   * in Settings. "off" turns Telegram off. Point it elsewhere only to test a relay of your own.
   */
  GIER_RELAY_URL: z.string().default(DEFAULT_RELAY_URL),
  /** Only for a relay that keeps registration closed. */
  GIER_RELAY_REGISTRATION_TOKEN: optional,
  NTFY_URL: optional,
  NTFY_TOKEN: optional,
  HOME_ASSISTANT_WEBHOOK_URL: optional,

  /**
   * In-app feedback to a Notion database (alpha testing). Token of a Notion connection that may only
   * insert into that database. Both empty = the feedback option is hidden.
   */
  NOTION_TOKEN: optional,
  NOTION_FEEDBACK_DATABASE_ID: optional,
  /** Name of this installation in feedback rows; defaults to the host of GIER_PUBLIC_URL. */
  GIER_INSTANCE_NAME: optional,
  /** Folder with plugins, one subfolder each (docs/plugins.md). Missing folder = no plugins. */
  GIER_PLUGINS_DIR: z.string().default('./plugins'),
  /** Commit the image was built from (set by the Docker build). */
  GIER_COMMIT: optional,
});

export type Env = z.infer<typeof schema>;

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  // Treat empty values (KEY= in .env files, ${KEY:-} in Compose) as not set.
  const cleaned = Object.fromEntries(
    Object.entries(source).filter(([, v]) => v !== undefined && v.trim() !== ''),
  );
  const parsed = schema.safeParse(cleaned);
  if (!parsed.success) {
    throw new Error(
      `Invalid configuration: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  const env = parsed.data;
  if (env.GIER_AUTH === 'cloudflare-access' && (!env.CF_ACCESS_TEAM_DOMAIN || !env.CF_ACCESS_AUD))
    throw new Error(
      'Invalid configuration: GIER_AUTH=cloudflare-access needs CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD',
    );
  if (env.CF_ACCESS_TEAM_DOMAIN)
    env.CF_ACCESS_TEAM_DOMAIN = env.CF_ACCESS_TEAM_DOMAIN.replace(/^https?:\/\//, '').replace(
      /\/+$/,
      '',
    );
  env.GIER_AUTH_HEADER = env.GIER_AUTH_HEADER.toLowerCase();
  env.GIER_RELAY_URL = env.GIER_RELAY_URL.trim().replace(/\/+$/, '');
  env.GIER_CHANNELS_OWNER = env.GIER_CHANNELS_OWNER?.toLowerCase();
  env.GIER_BASE_PATH = '/' + env.GIER_BASE_PATH.replace(/^\/+|\/+$/g, '');
  if (env.GIER_BASE_PATH === '/') env.GIER_BASE_PATH = '';
  return env;
}
