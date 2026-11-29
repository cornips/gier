import type { Db } from '@gier/db';
import type { Env } from './env';
import type { Fetcher } from './lib/fetcher';
import { NO_HOOKS, type Hooks } from './plugins/hooks';

/** Everything a service needs, passed explicitly so tests can swap parts out. */
export interface Ctx {
  env: Env;
  db: Db;
  fetcher: Fetcher;
  /** fetch used for third-party APIs (search, AI, push); replaceable in tests. */
  http: typeof fetch;
  now: () => Date;
  /** Extension points for plugins (docs/plugins.md); unset = none. */
  hooks?: Hooks;
}

export const hooksOf = (ctx: Ctx): Hooks => ctx.hooks ?? NO_HOOKS;
