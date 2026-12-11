import { serve } from '@hono/node-server';
import { and, eq, exists, isNull, lte, or } from 'drizzle-orm';
import type { Server as HttpServer } from 'node:http';
import { dirname, join } from 'node:path';
import { openDb, products, watches } from '@gier/db';
import { createApp } from './app';
import type { Ctx } from './context';
import { loadEnv } from './env';
import { Fetcher } from './lib/fetcher';
import { ensureLocalSecrets } from './lib/secrets';
import { generateAdvice } from './services/advice';
import { runDueChecks } from './services/checker';
import { sendDigestIfDue } from './services/digest';
import { discoveryDue, failInterruptedRuns, startDiscovery } from './services/discovery';
import { snapshotIfDue } from './services/backup';
import { seedStores, stopSkippedListings } from './services/stores';
import { exitOnSignals, waitUntil } from './lib/shutdown';
import { Hooks } from './plugins/hooks';
import { loadPlugins } from './plugins/loader';

const env = loadEnv();
const secrets = ensureLocalSecrets(env);
if (secrets.created) console.log(`Generated secrets in ${secrets.file}`);
const { db, sqlite } = openDb(env.DATABASE_FILE);
const ctx: Ctx = {
  env,
  db,
  fetcher: new Fetcher({ userAgent: env.USER_AGENT }),
  http: fetch,
  now: () => new Date(),
  hooks: new Hooks(),
};
// Plugins first: they may listen to what happens during start-up (docs/plugins.md).
const plugins = await loadPlugins(ctx);

const added = seedStores(ctx);
if (added) console.log(`Seeded ${added} fixed stores`);
// Shop versions for another country, or URL parts the user skips: stop following those.
const skipped = stopSkippedListings(ctx);
if (skipped)
  console.log(`Stopped following ${skipped} listing(s) for another country or a skipped URL`);
// A restart ends every discovery that was still running.
failInterruptedRuns(ctx);

// ADR-017: who is signed in.
console.log(
  env.GIER_AUTH === 'none'
    ? 'Accounts: off (one user)'
    : `Accounts: on (${env.GIER_AUTH === 'cloudflare-access' ? 'Cloudflare Access' : `header ${env.GIER_AUTH_HEADER}`})`,
);

const app = createApp(ctx, plugins);
const base = env.GIER_BASE_PATH;
const server = serve(
  {
    // Works behind proxies that keep the base path and ones that strip it: requests without the
    // prefix get it added.
    fetch: (req) => {
      const url = new URL(req.url);
      if (base && url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
        url.pathname = `${base}${url.pathname}`;
        return app.fetch(new Request(url, req));
      }
      return app.fetch(req);
    },
    port: env.PORT,
  },
  (info) => {
    console.log(`Gier listening on http://localhost:${info.port}${env.GIER_BASE_PATH}/`);
  },
);

const timers: ReturnType<typeof setTimeout>[] = [];
let isIdle = () => true;
if (env.SCHEDULER === 'on') {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      if (env.DATABASE_FILE !== ':memory:') {
        const copy = await snapshotIfDue(
          sqlite,
          join(dirname(env.DATABASE_FILE), 'backups'),
          new Date(),
          env.BACKUP_KEEP_DAYS,
        ).catch((e: unknown) => console.warn('Database backup failed', e));
        if (copy) console.log(`Database copied to ${copy}`);
      }
      const outcomes = await runDueChecks(ctx);
      if (outcomes.length)
        console.log(
          `Checked ${outcomes.length} listings, ${outcomes.filter((o) => o.status === 'changed').length} changed`,
        );

      // Advice after changes (automatic mode only; generateAdvice enforces mode and budget).
      const changedProducts = new Set(
        outcomes.filter((o) => o.status === 'changed').map((o) => o.productId),
      );
      for (const pid of changedProducts)
        await generateAdvice(ctx, pid, false).catch((e) => console.warn('advice failed', e));

      // Weekly re-discovery (F10).
      const weekAgo = new Date(Date.now() - 7 * 24 * 3600_000);
      const stale = db
        .select()
        .from(products)
        .where(
          and(
            exists(
              db
                .select({ id: watches.id })
                .from(watches)
                .where(and(eq(watches.productId, products.id), isNull(watches.archivedAt))),
            ),
            or(isNull(products.lastDiscoveryAt), lte(products.lastDiscoveryAt, weekAgo)),
          ),
        )
        .all()
        .filter((p) => discoveryDue(ctx, p.id))
        .slice(0, 2);
      for (const p of stale) {
        startDiscovery(ctx, {
          productId: p.id,
          query: p.name,
          fingerprint: p.fingerprint,
          follow: true,
          useAi: p.aiBudgetTier !== 'none',
          userId: null,
        });
      }

      // Weekly digest (F17), Sunday 10:00 Europe/Amsterdam.
      const digests = await sendDigestIfDue(ctx);
      if (digests) console.log(`Weekly digest sent to ${digests} user(s)`);
    } catch (e) {
      console.error('Scheduler tick failed', e);
    } finally {
      busy = false;
    }
  };
  timers.push(
    setInterval(() => void tick(), 60_000),
    setTimeout(() => void tick(), 5_000),
  );
  isIdle = () => !busy;
}

// Stop within Docker's default 10 s grace period: no new ticks, let a running tick finish (a restart
// picks up whatever it did not get to), stop accepting requests, then close the database.
exitOnSignals(async () => {
  for (const t of timers) clearTimeout(t);
  const idle = await waitUntil(isIdle, 5_000);
  if (!idle) console.warn('A scheduler run was still busy; it continues after the restart');
  const http = server as HttpServer; // serve() without createServer options gives a node:http server
  await new Promise<void>((resolve) => {
    http.close(() => resolve());
    http.closeIdleConnections();
    setTimeout(() => {
      http.closeAllConnections();
      resolve();
    }, 1_500).unref();
  });
  if (idle) sqlite.close();
});
