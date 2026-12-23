import { Hono, type Context } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { and, desc, eq, gte, isNull, like, lt, sql } from 'drizzle-orm';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import {
  ALWAYS_EXCLUDE,
  defaultExclusions,
  domainOf,
  fingerprintFromTitle,
  membershipOf,
  GLOBAL_CAP_EUR,
  recordExclusion,
  TIER_CAP_EUR,
  AUTO_ADVICE_MAX_EUR,
  parsePromotion,
  type Fingerprint,
} from '@gier/core';
import {
  aiCalls,
  alerts,
  discoveryRuns,
  exclusionRules,
  listings,
  notifications,
  pricePoints,
  products,
  pushSubscriptions,
  searchUsage,
  storeSessions,
  stores,
  users,
  watches,
  type User,
} from '@gier/db';
import { hooksOf, type Ctx } from './context';
import type { LoadedPlugin } from './plugins/loader';
import { generateAdvice } from './services/advice';
import { addListing, fingerprintSchema } from './services/catalogue';
import { AiUnavailable, proposeFingerprint } from './services/ai';
import { proxyImage, referenceImage } from './services/images';
import { createDefaultAlerts } from './services/alerts';
import {
  browserRunAvailable,
  BrowserRunError,
  cancelHandoff,
  completeHandoff,
  getHandoff,
  startLoginHandoff,
  typeIntoHandoff,
} from './services/browser-run';
import { checkListing, fetchOffer, recordObservation } from './services/checker';
import { cookiesOf } from './services/store-sessions';
import { markRunSeen, startDiscovery } from './services/discovery';
import { notify } from './services/notify';
import { RelayError } from '@gier/relay-protocol';
import { relayClient, relaySubject, telegramMode } from './services/relay';
import { APP_VERSION } from './version';
import { historySince, listProducts, productDetail, visiblePoints } from './services/products';
import { webSearch } from './services/search';
import { ensureStore, stopSkippedListings } from './services/stores';
import { setStoreVat } from './services/vat';
import { packCountOf } from './services/variants';
import { forgetSession, sessionOf } from './services/store-sessions';
import { identify, type Identity } from './services/identity';
import { asUser, follow, multiUser, watchOf } from './services/users';
import { existingProducts, followToken, validFollowToken } from './services/suggestions';
import { isLanguage, language, setLanguage, translator } from './i18n';

type AppEnv = { Variables: { user: User } };

/** Token problems a new sign-in fixes; anything else is a configuration problem (no login loop). */
const SIGN_IN_AGAIN = new Set(['no_token', 'no_identity', 'expired', 'not_yet_valid']);

const createProductSchema = z.object({
  name: z.string().min(1),
  query: z.string().default(''),
  category: z.string().nullish(),
  fingerprint: fingerprintSchema,
  aiBudgetTier: z.enum(['none', 'frugal', 'normal', 'generous']).default('frugal'),
  adviceMode: z.enum(['auto', 'on_request', 'off']).default('auto'),
  targetPriceCents: z.number().int().positive().nullish(),
  alerts: z
    .array(
      z.enum([
        'below',
        'any_change',
        'all_time_low',
        'new_store',
        'fake_discount',
        'back_in_stock',
      ]),
    )
    .optional(),
  discover: z.boolean().default(true),
});

const monthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
const idParam = (v: string) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const ACTIVE_EVERY_MS = 3600_000;
const NAV_ICONS = new Set(['puzzle', 'wallet', 'chart', 'shield', 'gift', 'settings']);
/** Built-in screens a plugin screen may take the place of (docs/plugins.md). */
const REPLACEABLE = new Set(['stores', 'costs']);
const SLOTS = new Set(['product.history']);
const ACTION_PLACES = new Set(['app.info']);
const ACTION_ICONS = new Set(['message', 'puzzle', 'gift', 'shield']);

export function createApp(ctx: Ctx, plugins: LoadedPlugin[] = []) {
  const base = ctx.env.GIER_BASE_PATH;
  const app = new Hono();
  const api = new Hono<AppEnv>();
  const lastActive = new Map<number, number>();
  const me = (c: Context<AppEnv>) => c.get('user');
  /** The signed-in user's watch on the product in the URL; null = not theirs, answer 404. */
  const watched = (c: Context<AppEnv>) => {
    const id = idParam(c.req.param('id') ?? '');
    return id ? watchOf(ctx, me(c).id, id) : null;
  };
  const notFound = (c: Context) => c.json({ error: 'not_found' }, 404);

  api.onError((err, c) => {
    if (err instanceof z.ZodError)
      return c.json({ error: 'invalid_input', issues: err.issues }, 400);
    console.error(err);
    return c.json({ error: 'internal_error', message: err.message }, 500);
  });

  // Who is asking (ADR-017). Health and the re-login redirect work without it.
  api.use('*', async (c, next) => {
    const path = c.req.path.slice(`${base}/api`.length);
    if (path === '/health' || path === '/login') return next();
    let who: Identity;
    try {
      who = await identify(ctx, c.req.raw.headers);
    } catch (e) {
      console.warn('Identity check failed', e);
      return c.json({ error: 'auth_unavailable' }, 503);
    }
    if (!who.ok) {
      if (SIGN_IN_AGAIN.has(who.reason)) return c.json({ error: 'auth_required' }, 401);
      console.warn(`Rejected a request: ${who.reason}`);
      return c.json({ error: 'access_denied', reason: who.reason }, 403);
    }
    c.set('user', who.user);
    const seen = lastActive.get(who.user.id) ?? 0;
    const now = ctx.now();
    if (now.getTime() - seen >= ACTIVE_EVERY_MS) {
      lastActive.set(who.user.id, now.getTime());
      void hooksOf(ctx).emit('user.active', { userId: who.user.id, at: now });
    }
    await asUser(who.user.id, next);
  });

  /** What plugins add to the web app for this person (docs/plugins.md). */
  api.get('/plugins', (c) => {
    const user = me(c);
    const list = plugins.flatMap((p) => {
      let ui = null;
      try {
        ui = p.ui?.(user) ?? null;
      } catch (e) {
        console.warn(`Plugin ${p.name} failed to describe its screens`, e);
      }
      if (!ui) return [];
      return [
        {
          name: p.name,
          nav: (ui.nav ?? []).map((n) => ({
            path: n.path.replace(/^\/+/, ''),
            label: n.label,
            icon: n.icon && NAV_ICONS.has(n.icon) ? n.icon : 'puzzle',
            ...(n.replaces && REPLACEABLE.has(n.replaces) ? { replaces: n.replaces } : {}),
          })),
          entry: ui.entry && p.publicDir ? `${base}/plugins/${p.name}/${ui.entry}` : null,
          slots: (ui.slots ?? []).filter((s) => SLOTS.has(s)),
          actions: (ui.actions ?? []).flatMap((a) =>
            ACTION_PLACES.has(a.place) &&
            /^[a-z0-9-]{1,40}$/.test(a.id) &&
            a.form.post.startsWith('/')
              ? [
                  {
                    ...a,
                    icon: a.icon && ACTION_ICONS.has(a.icon) ? a.icon : 'puzzle',
                    form: { ...a.form, post: `/plugins/${p.name}${a.form.post}` },
                  },
                ]
              : [],
          ),
          messages: ui.messages ?? {},
        },
      ];
    });
    return c.json(list);
  });
  for (const p of plugins) api.route(`/plugins/${p.name}`, p.routes);

  /** Who is signed in, for Settings. */
  api.get('/me', (c) =>
    c.json({ email: me(c).email, accounts: multiUser(ctx), auth: ctx.env.GIER_AUTH }),
  );

  /**
   * Re-login entry point. The app sends the browser here when its session ended. With a proxy such as
   * Cloudflare Access in front, this top-level navigation goes through its login first; once the
   * request arrives here the user is signed in again and goes back to where they were.
   */
  api.get('/login', (c) => {
    const home = `${base}/`;
    const next = c.req.query('next') ?? home;
    const safe =
      next.startsWith(home) && !next.startsWith('//') && !next.includes('\\') ? next : home;
    c.header('cache-control', 'no-store');
    return c.redirect(safe, 302);
  });

  api.get('/health', (c) =>
    c.json({
      ok: true,
      version: APP_VERSION,
      commit: ctx.env.GIER_COMMIT?.slice(0, 7) ?? null,
      features: {
        searxng: Boolean(ctx.env.SEARXNG_URL),
        brave: Boolean(ctx.env.BRAVE_API_KEY),
        ai: Boolean(ctx.env.ANTHROPIC_API_KEY),
        browserRun: browserRunAvailable(ctx),
        push: Boolean(ctx.env.VAPID_PUBLIC_KEY),
        telegram: telegramMode(ctx) !== 'off',
        ntfy: Boolean(ctx.env.NTFY_URL),
        homeAssistant: Boolean(ctx.env.HOME_ASSISTANT_WEBHOOK_URL),
      },
    }),
  );

  // Products
  api.get('/products', (c) => c.json(listProducts(ctx, me(c).id)));

  api.get('/products/:id', (c) => {
    const id = idParam(c.req.param('id'));
    const detail = id ? productDetail(ctx, id, me(c).id) : null;
    return detail ? c.json(detail) : notFound(c);
  });

  api.post('/products', async (c) => {
    const body = createProductSchema.parse(await c.req.json());
    const [product] = ctx.db
      .insert(products)
      .values({
        name: body.name,
        brand: body.fingerprint.brand ?? null,
        category: body.category ?? null,
        gtin: body.fingerprint.gtin ?? null,
        fingerprint: body.fingerprint as Fingerprint,
        compareUnit: body.fingerprint.compareUnit,
        aiBudgetTier: body.aiBudgetTier,
        adviceMode: body.adviceMode,
      })
      .returning()
      .all();
    const userId = me(c).id;
    follow(ctx, userId, product!.id, { targetPriceCents: body.targetPriceCents ?? null });
    if (body.alerts) {
      const rows = body.alerts.map((kind) => ({
        userId,
        productId: product!.id,
        kind,
        thresholdCents: kind === 'below' ? (body.targetPriceCents ?? null) : null,
      }));
      if (rows.length) ctx.db.insert(alerts).values(rows).run();
    } else {
      createDefaultAlerts(ctx, userId, product!.id, body.targetPriceCents ?? null);
    }
    // Remember exclusions the user confirmed, so the next product in this category starts with them.
    for (const term of body.fingerprint.exclude) {
      const existing = ctx.db
        .select()
        .from(exclusionRules)
        .where(
          and(
            eq(exclusionRules.term, term),
            body.category
              ? eq(exclusionRules.category, body.category)
              : isNull(exclusionRules.category),
          ),
        )
        .get();
      if (!existing)
        ctx.db
          .insert(exclusionRules)
          .values({ term, category: body.category ?? null, count: 1, updatedAt: ctx.now() })
          .run();
    }
    const runId = body.discover
      ? startDiscovery(ctx, {
          productId: product!.id,
          query: body.query || body.name,
          fingerprint: body.fingerprint as Fingerprint,
          follow: true,
          useAi: body.aiBudgetTier !== 'none',
          userId,
        })
      : null;
    return c.json({ product, runId }, 201);
  });

  /**
   * Follow a product someone else already follows (ADR-017): same prices and history, your own target
   * price, alerts and notifications. Only with the token from a suggestion, so nobody can walk
   * through product ids to see what others follow.
   */
  api.post('/products/:id/follow', async (c) => {
    const id = idParam(c.req.param('id'));
    const { token } = z.object({ token: z.string().min(1) }).parse(await c.req.json());
    const userId = me(c).id;
    if (!id || !validFollowToken(ctx, userId, id, token)) return notFound(c);
    const product = ctx.db.select().from(products).where(eq(products.id, id)).get();
    if (!product) return notFound(c);
    const { created } = follow(ctx, userId, id);
    if (created) createDefaultAlerts(ctx, userId, id, null);
    return c.json({ product: { id: product.id, name: product.name } }, created ? 201 : 200);
  });

  api.post('/products/from-url', async (c) => {
    const { url } = z.object({ url: z.string().url() }).parse(await c.req.json());
    const userId = me(c).id;
    // A page Gier already follows: follow that product, with its history (ADR-017).
    const known = ctx.db
      .select({ product: products })
      .from(listings)
      .innerJoin(products, eq(listings.productId, products.id))
      .where(eq(listings.url, url))
      .get();
    if (known) {
      const { created } = follow(ctx, userId, known.product.id);
      if (created) createDefaultAlerts(ctx, userId, known.product.id, null);
      return c.json({ product: known.product }, created ? 201 : 200);
    }
    const store = ensureStore(ctx, url, 'doubt');
    const session = sessionOf(ctx, userId, store.id);
    const { offer, error } = await fetchOffer(ctx, url, store, {
      cookies: cookiesOf(ctx, session),
    });
    if (!offer?.priceCents) return c.json({ error: error ?? 'no_price' }, 422);
    const fp = fingerprintFromTitle(offer.name ?? url, offer.brand, offer.gtin);
    const [product] = ctx.db
      .insert(products)
      .values({
        name: offer.name ?? url,
        brand: offer.brand,
        gtin: offer.gtin,
        imageUrl: offer.image,
        fingerprint: fp,
      })
      .returning()
      .all();
    const [listing] = ctx.db
      .insert(listings)
      .values({
        productId: product!.id,
        storeId: store.id,
        url,
        title: offer.name,
        packCount: packCountOf(offer),
        lastCheckedAt: ctx.now(),
      })
      .returning()
      .all();
    recordObservation(ctx, listing!, offer, session ? userId : null);
    follow(ctx, userId, product!.id);
    createDefaultAlerts(ctx, userId, product!.id, null);
    return c.json({ product }, 201);
  });

  api.patch('/products/:id', async (c) => {
    const watch = watched(c);
    if (!watch) return notFound(c);
    const id = watch.productId;
    const body = z
      .object({
        name: z.string().min(1).optional(),
        notes: z.string().nullish(),
        targetPriceCents: z.number().int().positive().nullish(),
        aiBudgetTier: z.enum(['none', 'frugal', 'normal', 'generous']).optional(),
        adviceMode: z.enum(['auto', 'on_request', 'off']).optional(),
        compareUnit: z.enum(['piece', 'per100']).optional(),
        archived: z.boolean().optional(),
      })
      .parse(await c.req.json());
    // What the product is, is shared; what you want from it is yours (ADR-017).
    const { archived, notes, targetPriceCents, ...shared } = body;
    if (Object.keys(shared).length)
      ctx.db.update(products).set(shared).where(eq(products.id, id)).run();
    ctx.db
      .update(watches)
      .set({
        ...(notes === undefined ? {} : { notes }),
        ...(targetPriceCents === undefined ? {} : { targetPriceCents }),
        ...(archived === undefined ? {} : { archivedAt: archived ? ctx.now() : null }),
      })
      .where(eq(watches.id, watch.id))
      .run();
    return c.json(productDetail(ctx, id, me(c).id));
  });

  api.post('/products/:id/check', async (c) => {
    const id = watched(c)?.productId;
    if (!id) return notFound(c);
    const rows = ctx.db
      .select()
      .from(listings)
      .where(and(eq(listings.productId, id), eq(listings.active, true)))
      .all();
    const outcomes = await Promise.all(rows.map((l) => checkListing(ctx, l)));
    return c.json({ outcomes });
  });

  api.post('/products/:id/advice', async (c) => {
    const id = watched(c)?.productId;
    if (!id) return notFound(c);
    return c.json(await generateAdvice(ctx, id, true, me(c).id));
  });

  api.post('/products/:id/discover', (c) => {
    const id = watched(c)?.productId;
    const product = id ? ctx.db.select().from(products).where(eq(products.id, id)).get() : null;
    if (!product) return notFound(c);
    const runId = startDiscovery(ctx, {
      productId: product.id,
      query: product.name,
      fingerprint: product.fingerprint,
      follow: true,
      useAi: product.aiBudgetTier !== 'none',
      userId: me(c).id,
    });
    return c.json({ runId });
  });

  api.post('/products/:id/listings', async (c) => {
    const id = watched(c)?.productId;
    if (!id) return notFound(c);
    const { url } = z.object({ url: z.string().url() }).parse(await c.req.json());
    return c.json(await addListing(ctx, id, url), 201);
  });

  api.post('/products/:id/exclude', async (c) => {
    const id = watched(c)?.productId;
    const product = id ? ctx.db.select().from(products).where(eq(products.id, id)).get() : null;
    if (!product) return notFound(c);
    const { term } = z.object({ term: z.string().min(2) }).parse(await c.req.json());
    const rules = ctx.db
      .select()
      .from(exclusionRules)
      .all()
      .map((r) => ({ term: r.term, category: r.category, count: r.count }));
    const updated =
      recordExclusion(rules, term, product.category).find(
        (r) => r.category === product.category && r.term === term.toLowerCase().trim(),
      ) ?? null;
    if (updated) {
      ctx.db
        .insert(exclusionRules)
        .values({
          term: updated.term,
          category: updated.category,
          count: updated.count,
          updatedAt: ctx.now(),
        })
        .onConflictDoUpdate({
          target: [exclusionRules.term, exclusionRules.category],
          set: { count: updated.count, updatedAt: ctx.now() },
        })
        .run();
    }
    const fp = {
      ...product.fingerprint,
      exclude: [...new Set([...product.fingerprint.exclude, term.toLowerCase().trim()])],
    };
    ctx.db.update(products).set({ fingerprint: fp }).where(eq(products.id, product.id)).run();
    return c.json({ fingerprint: fp, rule: updated });
  });

  api.get('/products/:id/export.csv', (c) => {
    const id = watched(c)?.productId;
    if (!id) return notFound(c);
    const since = historySince(ctx, me(c).id, id);
    const rows = ctx.db
      .select({
        at: pricePoints.observedAt,
        store: stores.name,
        url: listings.url,
        price: pricePoints.priceCents,
        shipping: pricePoints.shippingCents,
        inStock: pricePoints.inStock,
        reference: pricePoints.referenceCents,
        referenceType: pricePoints.referenceType,
        deal: pricePoints.dealLabel,
      })
      .from(pricePoints)
      .innerJoin(listings, eq(pricePoints.listingId, listings.id))
      .innerJoin(stores, eq(listings.storeId, stores.id))
      .where(
        and(
          eq(listings.productId, id),
          visiblePoints(me(c).id),
          since ? gte(pricePoints.observedAt, since) : undefined,
        ),
      )
      .orderBy(pricePoints.observedAt)
      .all();
    const esc = (v: unknown) => (v == null ? '' : `"${String(v).replace(/"/g, '""')}"`);
    const csv = [
      'observed_at,store,url,price_eur,shipping_eur,in_stock,reference_eur,reference_type,deal_label',
    ]
      .concat(
        rows.map((r) =>
          [
            r.at.toISOString(),
            r.store,
            r.url,
            (r.price / 100).toFixed(2),
            r.shipping == null ? '' : (r.shipping / 100).toFixed(2),
            r.inStock,
            r.reference == null ? '' : (r.reference / 100).toFixed(2),
            r.referenceType,
            r.deal,
          ]
            .map(esc)
            .join(','),
        ),
      )
      .join('\n');
    return c.body(csv, 200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="gier-product-${id}.csv"`,
    });
  });

  api.put('/products/:id/alerts', async (c) => {
    const id = watched(c)?.productId;
    if (!id) return notFound(c);
    const userId = me(c).id;
    const rules = z
      .array(
        z.object({
          kind: z.enum([
            'below',
            'above',
            'any_change',
            'drop_percent',
            'all_time_low',
            'back_in_stock',
            'new_store',
            'fake_discount',
          ]),
          thresholdCents: z.number().int().positive().nullish(),
          percent: z.number().positive().max(100).nullish(),
          active: z.boolean().default(true),
        }),
      )
      .max(20)
      .parse(await c.req.json());
    const mine = and(eq(alerts.productId, id), eq(alerts.userId, userId));
    ctx.db.transaction((tx) => {
      tx.delete(alerts).where(mine).run();
      if (rules.length)
        tx.insert(alerts)
          .values(
            rules.map((r) => ({
              userId,
              productId: id,
              kind: r.kind,
              thresholdCents: r.thresholdCents ?? null,
              percent: r.percent ?? null,
              active: r.active,
            })),
          )
          .run();
    });
    return c.json(ctx.db.select().from(alerts).where(mine).all());
  });

  /**
   * A price (and deal) typed in by the user for a shop that blocks Gier. It is stored like a price
   * Gier read, so it shows in the history and counts in the deal verdict until Gier can read again.
   */
  api.post('/listings/:id/manual-price', async (c) => {
    const id = idParam(c.req.param('id'));
    if (!id) return notFound(c);
    const body = z
      .object({
        priceCents: z.number().int().positive().max(100_000_000),
        promotion: z.string().trim().max(120).nullish(),
        inStock: z.boolean().default(true),
      })
      .parse(await c.req.json());
    const listing = ctx.db.select().from(listings).where(eq(listings.id, id)).get();
    if (!listing || !watchOf(ctx, me(c).id, listing.productId)) return notFound(c);
    const promotion = body.promotion ? parsePromotion(body.promotion) : null;
    if (body.promotion && !promotion) return c.json({ error: 'promotion_not_understood' }, 400);
    ctx.db
      .insert(pricePoints)
      .values({
        listingId: listing.id,
        observedAt: ctx.now(),
        priceCents: body.priceCents,
        inStock: body.inStock,
        promotions: promotion ? [promotion] : null,
        source: 'manual',
      })
      .run();
    return c.json(productDetail(ctx, listing.productId, me(c).id));
  });

  api.patch('/listings/:id', async (c) => {
    const id = idParam(c.req.param('id'));
    if (!id) return c.json({ error: 'not_found' }, 404);
    const promotionKey = z.string().regex(/^[a-z_]+:\d+:\d*:\d*:\d*:(none|card)$/);
    const body = z
      .object({
        active: z.boolean().optional(),
        /** A deal Gier read wrongly for this listing (promotionKey); it is ignored from now on. */
        dismissPromotion: promotionKey.optional(),
        restorePromotion: promotionKey.optional(),
      })
      .parse(await c.req.json());
    const listing = ctx.db.select().from(listings).where(eq(listings.id, id)).get();
    if (!listing || !watchOf(ctx, me(c).id, listing.productId)) return notFound(c);
    // A listing that was off has not been checked since, so its last price can be old or wrong. Read the
    // page first and only then switch it on: an outdated price never shows, and never sets off an alert.
    const checked =
      body.active && !listing.active
        ? await checkListing(ctx, listing).catch(() => ({ status: 'failed' as const }))
        : null;
    const dismissed = new Set(listing.dismissedPromotions ?? []);
    if (body.dismissPromotion) dismissed.add(body.dismissPromotion);
    if (body.restorePromotion) dismissed.delete(body.restorePromotion);
    ctx.db
      .update(listings)
      .set({
        active: body.active ?? listing.active,
        dismissedPromotions: dismissed.size ? [...dismissed] : null,
      })
      .where(eq(listings.id, id))
      .run();
    return c.json({ ok: true, checked: checked?.status ?? null });
  });

  // Search & discovery
  api.get('/search', (c) => {
    const q = (c.req.query('q') ?? '').trim();
    if (q.length < 2) return c.json({ followed: [] });
    // Every word must appear somewhere in the name: "sony xm6" finds "Sony WH-1000XM6".
    const words = q.replace(/[%_]/g, '').split(/\s+/).filter(Boolean).slice(0, 6);
    const followed = ctx.db
      .select({ id: products.id, name: products.name })
      .from(watches)
      .innerJoin(products, eq(watches.productId, products.id))
      .where(
        and(
          eq(watches.userId, me(c).id),
          isNull(watches.archivedAt),
          ...words.map((w) => like(products.name, `%${w}%`)),
        ),
      )
      .limit(8)
      .all();
    return c.json({ followed: followed.map((p) => ({ id: p.id, name: p.name })) });
  });

  /** Products Gier already follows that look like this one (ADR-017): only names, never who. */
  const suggest = (c: Context<AppEnv>, fp: Fingerprint) =>
    existingProducts(ctx, fp, me(c).id).map((p) => ({
      ...p,
      token: followToken(ctx, me(c).id, p.id),
    }));

  api.post('/discovery/fingerprint', async (c) => {
    const { query } = z.object({ query: z.string().min(2) }).parse(await c.req.json());
    const search = await webSearch(ctx, query);
    const learned = defaultExclusions(
      ctx.db
        .select()
        .from(exclusionRules)
        .all()
        .map((r) => ({ term: r.term, category: r.category, count: r.count })),
      null,
    );
    try {
      const proposal = await proposeFingerprint(ctx, query, search.hits);
      const learnedForCategory = defaultExclusions(
        ctx.db
          .select()
          .from(exclusionRules)
          .all()
          .map((r) => ({ term: r.term, category: r.category, count: r.count })),
        proposal.category,
      );
      proposal.fingerprint.exclude = learnedForCategory.map((r) => r.term);
      const reference = await referenceImage(ctx, proposal.name, search.hits).catch(() => null);
      return c.json({
        existing: suggest(c, proposal.fingerprint),
        source: 'ai',
        search: search.provider,
        ...proposal,
        reference,
        learned: learnedForCategory,
        alwaysExcluded: ALWAYS_EXCLUDE,
      });
    } catch (e) {
      if (!(e instanceof AiUnavailable)) console.warn('fingerprint AI failed', e);
      const top = search.hits[0];
      const fp = fingerprintFromTitle(top?.title ?? query);
      fp.exclude = learned.map((r) => r.term);
      const reference = await referenceImage(ctx, fp.title, search.hits).catch(() => null);
      return c.json({
        existing: suggest(c, fp),
        source: 'rules',
        search: search.provider,
        reference,
        name: fp.title,
        category: null,
        variants: [],
        costEur: 0,
        fingerprint: fp,
        learned,
        alwaysExcluded: ALWAYS_EXCLUDE,
        aiUnavailable: e instanceof AiUnavailable ? e.reason : 'error',
      });
    }
  });

  api.post('/discovery', async (c) => {
    const body = z
      .object({
        query: z.string().min(1),
        fingerprint: fingerprintSchema,
        productId: z.number().int().positive().nullish(),
        category: z.string().max(80).nullish(),
      })
      .parse(await c.req.json());
    if (body.productId && !watchOf(ctx, me(c).id, body.productId)) return notFound(c);
    const runId = startDiscovery(ctx, {
      productId: body.productId ?? null,
      query: body.query,
      category: body.category ?? null,
      fingerprint: body.fingerprint as Fingerprint,
      follow: Boolean(body.productId),
      useAi: true,
      userId: me(c).id,
    });
    return c.json({ runId }, 202);
  });

  // Product images from shops, fetched by Gier so the browser never contacts shops directly.
  api.get('/img', async (c) => {
    const u = c.req.query('u');
    return u ? proxyImage(ctx, u) : c.json({ error: 'invalid_input' }, 400);
  });

  api.get('/discovery/:id', (c) => {
    const id = idParam(c.req.param('id'));
    const run = id
      ? ctx.db.select().from(discoveryRuns).where(eq(discoveryRuns.id, id)).get()
      : null;
    // Your own searches only: what someone looks for can give a present away.
    if (!run || run.userId !== me(c).id) return notFound(c);
    markRunSeen(run.id);
    return c.json(run);
  });

  // Stores
  api.get('/stores', (c) => {
    const rows = ctx.db.select().from(stores).orderBy(stores.name).all();
    const counts = ctx.db
      .select({ storeId: listings.storeId, n: sql<number>`count(*)` })
      .from(listings)
      .where(eq(listings.active, true))
      .groupBy(listings.storeId)
      .all();
    const mine = new Set(
      ctx.db
        .select({ storeId: storeSessions.storeId })
        .from(storeSessions)
        .where(eq(storeSessions.userId, me(c).id))
        .all()
        .map((r) => r.storeId),
    );
    return c.json(
      rows.map((s) => ({
        ...s,
        // Shown instead of "loyalty card" for stores with a membership.
        membership: membershipOf(s.domain),
        // Your own login (ADR-017).
        hasSession: mine.has(s.id),
        products: counts.find((x) => x.storeId === s.id)?.n ?? 0,
      })),
    );
  });

  api.post('/stores', async (c) => {
    const body = z
      .object({ name: z.string().min(1), url: z.string().url() })
      .parse(await c.req.json());
    const store = ensureStore(ctx, body.url, 'trusted', body.name);
    ctx.db
      .update(stores)
      .set({ isFixed: true, origin: 'manual', trust: 'trusted' })
      .where(eq(stores.id, store.id))
      .run();
    return c.json(store, 201);
  });

  api.patch('/stores/:id', async (c) => {
    const id = idParam(c.req.param('id'));
    if (!id) return c.json({ error: 'not_found' }, 404);
    const body = z
      .object({
        trust: z.enum(['trusted', 'doubt', 'blocked']).optional(),
        requiresLogin: z.boolean().optional(),
        selectors: z.record(z.string(), z.string()).nullish(),
        domain: z.string().nullish(),
        category: z.string().optional(),
        /** ADR-013: count this store as cheapest only when it beats the others by this %. 0 = no penalty. */
        preferenceThresholdPct: z.number().min(0).max(50).optional(),
        /** ADR-014: page where the login handoff starts; must be on the store's own domain. */
        loginUrl: z.string().url().nullish(),
        /** The user has this store's loyalty card or membership: its deals and free delivery count. */
        loyaltyCard: z.boolean().optional(),
        /** Prices on the site are without VAT: Gier adds it and converts the stored prices. */
        pricesExcludeVat: z.boolean().optional(),
        /** URL parts to skip for this store, e.g. "/de-en/". */
        skipUrlParts: z.array(z.string().trim().min(2).max(60)).max(20).optional(),
      })
      .parse(await c.req.json());
    const {
      preferenceThresholdPct,
      loginUrl,
      loyaltyCard,
      pricesExcludeVat,
      skipUrlParts,
      ...fields
    } = body;
    const store = ctx.db.select().from(stores).where(eq(stores.id, id)).get();
    if (!store) return c.json({ error: 'not_found' }, 404);
    if (loginUrl && domainOf(loginUrl) !== store.domain)
      return c.json({ error: 'login_url_outside_store' }, 400);
    const rules =
      preferenceThresholdPct === undefined && loginUrl === undefined && loyaltyCard === undefined
        ? undefined
        : {
            ...(store.rules ?? {}),
            ...(preferenceThresholdPct === undefined
              ? {}
              : { preferenceThresholdPct: preferenceThresholdPct || undefined }),
            ...(loginUrl === undefined ? {} : { loginUrl: loginUrl ?? undefined }),
            ...(loyaltyCard === undefined ? {} : { loyaltyCard: loyaltyCard || undefined }),
          };
    const parts = skipUrlParts?.filter((p, i, all) => all.indexOf(p) === i);
    const set = { ...(fields as Partial<typeof stores.$inferInsert>), ...(rules ? { rules } : {}) };
    if (Object.keys(set).length) ctx.db.update(stores).set(set).where(eq(stores.id, id)).run();
    if (parts !== undefined) {
      const fresh = ctx.db.select().from(stores).where(eq(stores.id, id)).get()!;
      ctx.db
        .update(stores)
        .set({ rules: { ...(fresh.rules ?? {}), skipUrlParts: parts.length ? parts : undefined } })
        .where(eq(stores.id, id))
        .run();
    }
    // Converts this store's stored prices too, so its history never mixes with and without VAT.
    if (pricesExcludeVat !== undefined) setStoreVat(ctx, store, pricesExcludeVat, 'user');
    const stopped = parts !== undefined ? stopSkippedListings(ctx, id) : 0;
    return c.json({ ok: true, stopped });
  });

  api.post('/stores/:id/login', async (c) => {
    const id = idParam(c.req.param('id'));
    const store = id ? ctx.db.select().from(stores).where(eq(stores.id, id)).get() : null;
    if (!store?.domain) return c.json({ error: 'not_found' }, 404);
    if (!browserRunAvailable(ctx)) return c.json({ error: 'browser_run_not_configured' }, 409);
    const { loginUrl } = z
      .object({ loginUrl: z.string().url().optional() })
      .parse(await c.req.json().catch(() => ({})));
    const target = loginUrl ?? store.rules?.loginUrl ?? `https://www.${store.domain}/`;
    if (domainOf(target) !== store.domain) return c.json({ error: 'login_url_outside_store' }, 400);
    // Remember a login page the user corrected, for the next time.
    if (loginUrl && loginUrl !== store.rules?.loginUrl)
      ctx.db
        .update(stores)
        .set({ rules: { ...(store.rules ?? {}), loginUrl } })
        .where(eq(stores.id, store.id))
        .run();
    try {
      return c.json(await startLoginHandoff(ctx, me(c).id, store.id, target), 202);
    } catch (e) {
      if (!(e instanceof BrowserRunError)) throw e;
      console.warn(`Browser Run: ${e.message}`);
      const status =
        e.code === 'browser_run_failed' ? 502 : e.code === 'browser_run_unauthorized' ? 401 : 429;
      return c.json({ error: e.code }, status);
    }
  });

  /** Log out of a store: forget your own session there. */
  api.delete('/stores/:id/session', (c) => {
    const id = idParam(c.req.param('id'));
    if (!id) return notFound(c);
    forgetSession(ctx, me(c).id, id);
    return c.json({ ok: true });
  });

  api.get('/handoffs/:id', (c) => {
    const h = getHandoff(c.req.param('id'), me(c).id);
    return h ? c.json(h) : c.json({ error: 'not_found' }, 404);
  });

  // Relays typing to the remote browser; phones get no keyboard inside Live View (ADR-014).
  api.post('/handoffs/:id/input', async (c) => {
    const body = z
      .object({
        text: z.string().max(500).optional(),
        key: z.enum(['Enter', 'Tab', 'Backspace']).optional(),
      })
      .parse(await c.req.json());
    const ok = await typeIntoHandoff(c.req.param('id'), me(c).id, body);
    return ok ? c.json({ ok: true }) : c.json({ error: 'not_found' }, 404);
  });

  // The user is logged in in the remote browser: keep the session (ADR-014).
  api.post('/handoffs/:id/done', async (c) => {
    const h = await completeHandoff(c.req.param('id'), me(c).id);
    return h ? c.json(h) : c.json({ error: 'not_found' }, 404);
  });

  api.delete('/handoffs/:id', async (c) =>
    (await cancelHandoff(c.req.param('id'), me(c).id))
      ? c.json({ ok: true })
      : c.json({ error: 'not_found' }, 404),
  );

  // Notifications
  api.get('/notifications', (c) =>
    c.json(
      ctx.db
        .select()
        .from(notifications)
        .where(eq(notifications.userId, me(c).id))
        .orderBy(desc(notifications.createdAt))
        .limit(100)
        .all(),
    ),
  );
  api.post('/notifications/read', async (c) => {
    const { ids } = z
      .object({ ids: z.array(z.number().int()).optional() })
      .parse(await c.req.json().catch(() => ({})));
    const which = ids?.length ? sql`${notifications.id} in ${ids}` : isNull(notifications.readAt);
    ctx.db
      .update(notifications)
      .set({ readAt: ctx.now() })
      .where(and(eq(notifications.userId, me(c).id), which))
      .run();
    return c.json({ ok: true });
  });

  // Push
  api.get('/push/key', (c) => c.json({ publicKey: ctx.env.VAPID_PUBLIC_KEY ?? null }));
  api.post('/push/subscribe', async (c) => {
    const body = z
      .object({
        endpoint: z.string().url(),
        keys: z.object({ p256dh: z.string(), auth: z.string() }),
      })
      .parse(await c.req.json());
    ctx.db
      .insert(pushSubscriptions)
      .values({
        userId: me(c).id,
        endpoint: body.endpoint,
        p256dh: body.keys.p256dh,
        auth: body.keys.auth,
        userAgent: c.req.header('user-agent') ?? null,
      })
      // A device belongs to whoever signed in on it last.
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: { userId: me(c).id, p256dh: body.keys.p256dh, auth: body.keys.auth },
      })
      .run();
    return c.json({ ok: true }, 201);
  });
  // The web app reports the language the user sees, so notifications follow it.
  api.get('/settings/language', (c) => c.json({ language: language(ctx, me(c).id) }));

  /** Weekly digest on or off, per user. */
  api.get('/settings/digest', (c) => c.json({ enabled: me(c).digestEnabled }));
  api.put('/settings/digest', async (c) => {
    const body = z.object({ enabled: z.boolean() }).parse(await c.req.json());
    ctx.db
      .update(users)
      .set({ digestEnabled: body.enabled })
      .where(eq(users.id, me(c).id))
      .run();
    return c.json({ enabled: body.enabled });
  });
  api.put('/settings/language', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { language?: unknown };
    if (!isLanguage(body.language)) return c.json({ error: 'unsupported_language' }, 400);
    setLanguage(ctx, me(c).id, body.language);
    return c.json({ language: body.language });
  });

  api.post('/push/test', async (c) => {
    const { t } = translator(ctx, me(c).id);
    const n = await notify(ctx, me(c).id, {
      kind: 'deal',
      title: t('push.test.title'),
      body: t('push.test.body'),
      urgent: true,
    });
    return c.json(n);
  });

  // Telegram (ADR-016). With the shared bot every signed-in user links their own chat. Without
  // accounts, the email a proxy such as Cloudflare Access may add still tells people apart.
  const telegramUser = (c: Context<AppEnv>) =>
    multiUser(ctx) ? me(c).email : (c.req.header('cf-access-authenticated-user-email') ?? null);
  const relayFailure = (c: Context, e: unknown) => {
    console.warn('Relay request failed', e);
    const status = e instanceof RelayError && e.status === 429 ? 429 : 502;
    return c.json({ error: e instanceof RelayError ? e.code : 'relay_unreachable' }, status);
  };

  api.get('/telegram', async (c) => {
    const mode = telegramMode(ctx);
    const client = relayClient(ctx);
    if (!client) return c.json({ mode, links: [] });
    try {
      const links = await client.links(relaySubject(ctx, telegramUser(c)));
      return c.json({ mode, links: links.map((l) => ({ id: l.id, createdAt: l.created_at })) });
    } catch (e) {
      return relayFailure(c, e);
    }
  });

  api.post('/telegram/link', async (c) => {
    const client = relayClient(ctx);
    if (!client) return c.json({ error: 'relay_not_configured' }, 409);
    try {
      const code = await client.createLinkCode(
        relaySubject(ctx, telegramUser(c)),
        language(ctx, me(c).id),
      );
      c.header('cache-control', 'no-store');
      return c.json({ url: code.url, expiresAt: code.expires_at });
    } catch (e) {
      return relayFailure(c, e);
    }
  });

  api.delete('/telegram/links/:id', async (c) => {
    const client = relayClient(ctx);
    if (!client) return c.json({ error: 'relay_not_configured' }, 409);
    try {
      // Only your own links: check them against your subject first.
      const mine = await client.links(relaySubject(ctx, telegramUser(c)));
      const id = c.req.param('id');
      if (!mine.some((l) => l.id === id)) return c.json({ error: 'not_found' }, 404);
      await client.unlink(id);
      return c.json({ ok: true });
    } catch (e) {
      return relayFailure(c, e);
    }
  });

  // Costs (ADR-009)
  /**
   * AI and search costs for one month (?month=YYYY-MM, default this month), per product with its
   * all-time total, plus the months that have costs so the app can page through them.
   */
  api.get('/costs', (c) => {
    const now = ctx.now();
    const current = monthStart(now);
    const asked = /^\d{4}-\d{2}$/.test(c.req.query('month') ?? '') ? c.req.query('month')! : null;
    const from = asked ? new Date(`${asked}-01T00:00:00Z`) : current;
    const to = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 1));
    const inMonth = and(gte(aiCalls.createdAt, from), lt(aiCalls.createdAt, to));
    const perProduct = ctx.db
      .select({
        productId: aiCalls.productId,
        name: products.name,
        tier: products.aiBudgetTier,
        adviceMode: products.adviceMode,
        calls: sql<number>`count(*)`,
        advice: sql<number>`sum(case when ${aiCalls.purpose} = 'advice' then 1 else 0 end)`,
        inputTokens: sql<number>`sum(${aiCalls.inputTokens})`,
        outputTokens: sql<number>`sum(${aiCalls.outputTokens})`,
        eur: sql<number>`sum(${aiCalls.costEur})`,
      })
      .from(aiCalls)
      .leftJoin(products, eq(aiCalls.productId, products.id))
      .where(inMonth)
      .groupBy(aiCalls.productId)
      .all();
    const allTime = new Map(
      ctx.db
        .select({ productId: aiCalls.productId, eur: sql<number>`sum(${aiCalls.costEur})` })
        .from(aiCalls)
        .groupBy(aiCalls.productId)
        .all()
        .map((r) => [r.productId, r.eur]),
    );
    // The AI budget is shared (ADR-017). Products you do not follow are summed up without names.
    const mine = new Set(
      ctx.db
        .select({ productId: watches.productId })
        .from(watches)
        .where(eq(watches.userId, me(c).id))
        .all()
        .map((r) => r.productId),
    );
    const own = perProduct
      .filter((r) => r.productId != null && mine.has(r.productId))
      .map((r) => ({ ...r, totalEur: allTime.get(r.productId) ?? r.eur }));
    const others = perProduct.filter((r) => !(r.productId != null && mine.has(r.productId)));
    const othersTotal = [...allTime.entries()]
      .filter(([id]) => !(id != null && mine.has(id)))
      .reduce((n, [, eur]) => n + eur, 0);
    const othersRow = others.length
      ? {
          productId: null,
          name: null,
          tier: null,
          adviceMode: null,
          calls: others.reduce((n, r) => n + r.calls, 0),
          advice: others.reduce((n, r) => n + r.advice, 0),
          inputTokens: others.reduce((n, r) => n + r.inputTokens, 0),
          outputTokens: others.reduce((n, r) => n + r.outputTokens, 0),
          eur: others.reduce((n, r) => n + r.eur, 0),
          totalEur: othersTotal,
        }
      : null;
    const aiEur =
      ctx.db
        .select({ t: sql<number>`coalesce(sum(${aiCalls.costEur}), 0)` })
        .from(aiCalls)
        .where(inMonth)
        .get()?.t ?? 0;
    const mineEur =
      ctx.db
        .select({ t: sql<number>`coalesce(sum(${aiCalls.costEur}), 0)` })
        .from(aiCalls)
        .where(and(inMonth, eq(aiCalls.userId, me(c).id)))
        .get()?.t ?? 0;
    const searchesInMonth = and(gte(searchUsage.createdAt, from), lt(searchUsage.createdAt, to));
    const searches = ctx.db
      .select({
        provider: searchUsage.provider,
        n: sql<number>`count(*)`,
        usd: sql<number>`sum(${searchUsage.costUsd})`,
      })
      .from(searchUsage)
      .where(searchesInMonth)
      .groupBy(searchUsage.provider)
      .all();
    const braveUsd = searches.find((s) => s.provider === 'brave')?.usd ?? 0;
    // Months with costs, oldest first, up to this month.
    const firstAt = ctx.db
      .select({ t: sql<number | null>`min(${aiCalls.createdAt})` })
      .from(aiCalls)
      .get()?.t;
    const months: string[] = [];
    const first = firstAt ? monthStart(new Date(firstAt)) : current;
    for (
      let d = first;
      d <= current;
      d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))
    )
      months.push(d.toISOString().slice(0, 7));
    return c.json({
      month: from.toISOString().slice(0, 7),
      current: from.getTime() === current.getTime(),
      months,
      accounts: multiUser(ctx),
      aiEur,
      mineEur,
      /** Only shown when the Brave Search API is set up, or when it cost something that month. */
      brave: Boolean(ctx.env.BRAVE_API_KEY) || braveUsd > 0,
      braveUsd,
      perProduct: (othersRow ? [...own, othersRow] : own).sort((a, b) => b.eur - a.eur),
      searches,
      rules: {
        autoAdviceMaxEur: AUTO_ADVICE_MAX_EUR,
        tierCapsEur: TIER_CAP_EUR,
        globalCapEur: ctx.env.AI_MONTHLY_CAP_EUR ?? GLOBAL_CAP_EUR,
        braveCapUsd: ctx.env.BRAVE_MONTHLY_CAP_USD,
      },
    });
  });

  api.get('/exclusions', (c) =>
    c.json(ctx.db.select().from(exclusionRules).orderBy(desc(exclusionRules.count)).all()),
  );

  app.route(`${base}/api`, api);

  // Files a plugin serves to the web app (its screens), from its public folder.
  for (const p of plugins) {
    if (!p.publicDir) continue;
    const prefix = `${base}/plugins/${p.name}`;
    app.use(
      `${prefix}/*`,
      serveStatic({ root: p.publicDir, rewriteRequestPath: (path) => path.slice(prefix.length) }),
    );
    app.get(`${prefix}/*`, (c) => c.text('Not found', 404));
  }

  // The PWA: static files under the base path, SPA fallback to index.html.
  const dist = resolve(process.cwd(), ctx.env.WEB_DIST);
  {
    // Read per request: tiny file, and a rebuilt web app never serves stale asset hashes.
    // The build uses relative URLs; <base href> anchors them to wherever Gier is served.
    const indexFile = resolve(dist, 'index.html');
    const spa = (c: Context) => {
      if (!existsSync(indexFile)) return c.text('Web app not built: run pnpm build.', 503);
      c.header('cache-control', 'no-cache');
      return c.html(
        readFileSync(indexFile, 'utf8').replace('<head>', `<head>\n    <base href="${base}/" />`),
      );
    };
    app.use(`${base}/*`, async (c, next) => {
      // Hashed assets are immutable; the service worker and index must always revalidate.
      await next();
      if (c.req.path.startsWith(`${base}/assets/`) && c.res.ok)
        c.header('cache-control', 'public, max-age=31536000, immutable');
      if (c.req.path.endsWith('/sw.js')) c.header('cache-control', 'no-cache');
    });
    app.get(`${base}/`, spa);
    app.get(`${base}/index.html`, spa);
    app.use(
      `${base}/*`,
      serveStatic({ root: dist, rewriteRequestPath: (p) => p.slice(base.length) || '/' }),
    );
    // Unknown files and API routes get a 404, not the SPA, so nothing parses HTML by mistake.
    app.get(`${base}/assets/*`, (c) => c.text('Not found', 404));
    app.all(`${base}/api/*`, (c) => c.json({ error: 'not_found' }, 404));
    app.get(`${base}/*`, spa);
    if (base) app.get('/', (c) => c.redirect(`${base}/`));
  }
  return app;
}
