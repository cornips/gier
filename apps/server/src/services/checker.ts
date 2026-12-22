import { and, asc, desc, eq, exists, gte, isNull, lte, or } from 'drizzle-orm';
import {
  DAY,
  domainOf,
  extractOffer,
  nextCheckDelay,
  productVerdict,
  runChecks,
  type ExtractedOffer,
} from '@gier/core';
import {
  listings,
  pricePoints,
  products,
  storeSessions,
  stores,
  watches,
  type Listing,
  type Product,
  type Store,
  type StoreSession,
} from '@gier/db';
import { hooksOf, type Ctx } from '../context';
import { evaluateAlerts } from './alerts';
import { normalizeVat, pageText } from './vat';
import { alignListing } from './variants';
import { cookieHeader, renderHtml, type StoredCookie } from './browser-run';
import { notify, notifyWatchers } from './notify';
import { asVerdictSeries, loadSeries, toPricePoint } from './products';
import { cookiesOf, sessionsAt } from './store-sessions';
import { watcherIds } from './users';
import { translator } from '../i18n';

export interface CheckOutcome {
  listingId: number;
  productId: number;
  status: 'changed' | 'unchanged' | 'failed' | 'skipped';
  priceCents?: number | null;
  error?: string;
}

/** Fetches a page politely; falls back to Browser Run when the plain fetch is blocked or has no price. */
export async function fetchOffer(
  ctx: Ctx,
  url: string,
  store: Store | null,
  opts: { mayRender?: () => boolean; cookies?: StoredCookie[] } = {},
): Promise<{ offer: ExtractedOffer | null; html?: string; error?: string }> {
  const cookies = opts.cookies ?? [];
  const domain = domainOf(url) ?? '';
  const res = await ctx.fetcher.get(url, {
    cookie: cookies.length ? cookieHeader(cookies, domain) : undefined,
  });
  let html = res.ok ? res.html : undefined;
  let offer = html ? extractOffer(html, res.url, store?.selectors ?? undefined) : null;
  if (!offer?.priceCents && (opts.mayRender?.() ?? true)) {
    const rendered = await renderHtml(ctx, url, cookies).catch(() => null);
    if (rendered) {
      html = rendered;
      offer = extractOffer(rendered, url, store?.selectors ?? undefined);
      if (offer.priceCents && store && store.extraction !== 'browser') {
        ctx.db.update(stores).set({ extraction: 'browser' }).where(eq(stores.id, store.id)).run();
      }
    }
  }
  if (!offer?.priceCents)
    return {
      offer,
      html,
      error: res.blocked ? 'blocked' : res.ok ? 'no_price' : `http_${res.status}`,
    };
  // Every price Gier reads is what you pay: with VAT (shops for businesses show it without).
  return { offer: normalizeVat(ctx, offer, store, html ? pageText(html) : ''), html };
}

/** Applies store rules from the registry (ADR-013): seller restrictions. VAT is done in fetchOffer. */
export function applyStoreRules(
  offer: ExtractedOffer,
  store: Store,
): { offer: ExtractedOffer; rejected?: string } {
  const rules = store.rules ?? {};
  if (
    rules.soldByOnly &&
    offer.sellerName &&
    !offer.sellerName.toLowerCase().includes(rules.soldByOnly.toLowerCase())
  ) {
    if (!rules.partnersAsFallback) return { offer, rejected: `seller:${offer.sellerName}` };
  }
  return { offer };
}

const sameObservation = (a: typeof pricePoints.$inferSelect, o: ExtractedOffer) =>
  a.priceCents === o.priceCents &&
  (a.shippingCents ?? null) === (o.shippingCents ?? null) &&
  a.inStock === (o.availability !== 'out_of_stock') &&
  (a.referenceCents ?? null) === (o.referenceCents ?? null) &&
  (a.dealLabel ?? null) === (o.dealLabel ?? null) &&
  (a.claimedDiscountPct ?? null) === (o.claimedDiscountPct ?? null) &&
  JSON.stringify(a.promotions ?? []) === JSON.stringify(o.promotions ?? []);

const ownedBy = (userId: number | null) =>
  userId == null ? isNull(pricePoints.userId) : eq(pricePoints.userId, userId);

const lastObservation = (ctx: Ctx, listingId: number, userId: number | null) =>
  ctx.db
    .select()
    .from(pricePoints)
    .where(and(eq(pricePoints.listingId, listingId), ownedBy(userId)))
    .orderBy(desc(pricePoints.observedAt))
    .get();

/**
 * Stores a price point only when something changed, plus one heartbeat per day (ADR-004). A price read
 * with someone's store login is stored as theirs (ADR-017); null = public.
 */
export function recordObservation(
  ctx: Ctx,
  listing: Listing,
  offer: ExtractedOffer,
  userId: number | null = null,
): 'changed' | 'unchanged' {
  const last = lastObservation(ctx, listing.id, userId);
  const now = ctx.now();
  const recorded = (changed: boolean) =>
    void hooksOf(ctx).emit('price.recorded', {
      listingId: listing.id,
      productId: listing.productId,
      userId,
      priceCents: offer.priceCents!,
      changed,
      at: now,
    });
  if (last && sameObservation(last, offer)) {
    if (now.getTime() - last.observedAt.getTime() >= DAY) {
      ctx.db
        .insert(pricePoints)
        .values({ ...rowFrom(listing, offer, now), userId, isHeartbeat: true })
        .run();
      recorded(false);
    }
    return 'unchanged';
  }
  ctx.db
    .insert(pricePoints)
    .values({ ...rowFrom(listing, offer, now), userId })
    .run();
  recorded(true);
  return 'changed';
}

const rowFrom = (listing: Listing, o: ExtractedOffer, at: Date) => ({
  listingId: listing.id,
  observedAt: at,
  priceCents: o.priceCents!,
  shippingCents: o.shippingCents,
  inStock: o.availability !== 'out_of_stock',
  referenceCents: o.referenceCents,
  referenceType: o.referenceType,
  claimedDiscountPct: o.claimedDiscountPct,
  dealLabel: o.dealLabel,
  promotions: o.promotions?.length ? o.promotions : null,
  vatAdded: o.vatAdded ?? false,
});

/** What one user sees of a product, for alerts before and after a check. */
function viewOf(ctx: Ctx, product: Product, listingId: number, userId: number) {
  const now = ctx.now();
  const series = loadSeries(ctx, product, userId);
  const mine = series.find((s) => s.listing.id === listingId);
  return {
    verdict: productVerdict(series.map(asVerdictSeries), now),
    findings: mine
      ? runChecks({
          storeName: mine.store.name,
          points: mine.unitPoints,
          others: series
            .filter((s) => s !== mine)
            .map((s) => ({ storeName: s.store.name, points: s.unitPoints })),
          now,
        })
      : [],
  };
}

/**
 * One read of a listing: the public page, or the page as one user sees it with their store login.
 * Who is affected: everyone who follows the product, or only that user.
 */
interface Pass {
  userId: number | null;
  session: StoreSession | null;
}

type PassResult =
  | {
      kind: 'ok';
      status: 'changed' | 'unchanged';
      priceCents: number | null;
      name: string | null;
      dealLabel: boolean;
    }
  | { kind: 'failed'; error: string }
  | { kind: 'rejected'; error: string };

async function runPass(
  ctx: Ctx,
  pass: Pass,
  listing: Listing,
  product: Product,
  store: Store,
  audience: number[],
): Promise<PassResult> {
  const { offer, error } = await fetchOffer(ctx, listing.url, store, {
    cookies: cookiesOf(ctx, pass.session),
  });
  if (!offer?.priceCents || error) return { kind: 'failed', error: error ?? 'no_price' };
  const { offer: ruled, rejected } = applyStoreRules(offer, store);
  if (rejected) return { kind: 'rejected', error: rejected };

  // Correct the listing first and only then look at the prices so far: a corrected pack size or a
  // removed misread is not a price change to notify anyone about.
  const wasOutOfStock = lastObservation(ctx, listing.id, pass.userId)?.inStock === false;
  Object.assign(listing, alignListing(ctx, listing, ruled));
  const before = new Map(audience.map((u) => [u, viewOf(ctx, product, listing.id, u)]));

  const status = recordObservation(ctx, listing, ruled, pass.userId);
  if (status === 'changed') {
    for (const [userId, was] of before) {
      const now = viewOf(ctx, product, listing.id, userId);
      await evaluateAlerts(ctx, userId, {
        productId: product.id,
        storeName: store.name,
        previousLowest: was.verdict.currentLowest,
        newLowest: now.verdict.currentLowest,
        allTimeLowBefore: was.verdict.allTimeLow,
        backInStock: wasOutOfStock && ruled.availability !== 'out_of_stock',
        findings: now.findings,
        previousFindings: was.findings,
      });
    }
  }
  return {
    kind: 'ok',
    status,
    priceCents: ruled.priceCents,
    name: ruled.name ?? null,
    dealLabel: Boolean(ruled.dealLabel),
  };
}

/** A user's store login stopped working: after three failed reads, ask them to log in again. */
async function sessionFailed(ctx: Ctx, session: StoreSession, store: Store, productId: number) {
  const failStreak = session.failStreak + 1;
  ctx.db.update(storeSessions).set({ failStreak }).where(eq(storeSessions.id, session.id)).run();
  if (failStreak !== 3) return;
  const { t } = translator(ctx, session.userId);
  await notify(ctx, session.userId, {
    productId,
    kind: 'login',
    title: t('store.relogin.title', { store: store.name }),
    body: t('store.relogin.body'),
    data: { storeId: store.id },
  });
}

/**
 * Checks one listing. Prices are shared, except at stores where someone has their own login: there
 * Gier reads the page once per login, and each read only counts for its user (ADR-017). Stores that
 * need a login are not read without one, unless nobody has logged in yet (then the public page is
 * tried, so the failure asks people to log in).
 */
export async function checkListing(ctx: Ctx, listing: Listing): Promise<CheckOutcome> {
  const store = ctx.db.select().from(stores).where(eq(stores.id, listing.storeId)).get()!;
  const product = ctx.db.select().from(products).where(eq(products.id, listing.productId)).get()!;
  const watchers = watcherIds(ctx, product.id);
  const sessions = sessionsAt(ctx, store.id, watchers);
  const withoutLogin = watchers.filter((u) => !sessions.some((s) => s.userId === u));
  const passes: Pass[] = sessions.map((session) => ({ userId: session.userId, session }));
  // The public page, for whoever has no login here (or when nobody logged in at all).
  if (!sessions.length || (!store.requiresLogin && withoutLogin.length))
    passes.push({ userId: null, session: null });

  const now = ctx.now();
  const recentChanges = ctx.db
    .select({ id: pricePoints.id })
    .from(pricePoints)
    .where(
      and(
        eq(pricePoints.listingId, listing.id),
        eq(pricePoints.isHeartbeat, false),
        gte(pricePoints.observedAt, new Date(now.getTime() - 30 * DAY)),
      ),
    )
    .all().length;

  const results: { pass: Pass; result: PassResult }[] = [];
  for (const pass of passes) {
    const audience = pass.userId == null ? withoutLogin : [pass.userId];
    const result = await runPass(ctx, pass, listing, product, store, audience);
    results.push({ pass, result });
    if (pass.session && result.kind === 'failed')
      await sessionFailed(ctx, pass.session, store, product.id);
    else if (pass.session && pass.session.failStreak)
      ctx.db
        .update(storeSessions)
        .set({ failStreak: 0 })
        .where(eq(storeSessions.id, pass.session.id))
        .run();
  }

  const ok = results.flatMap((r) =>
    r.result.kind === 'ok' ? [{ ...r.result, pass: r.pass }] : [],
  );
  const outcome = { listingId: listing.id, productId: listing.productId };

  if (!ok.length) {
    const rejected = results.find((r) => r.result.kind === 'rejected')?.result;
    if (rejected && rejected.kind === 'rejected') {
      ctx.db
        .update(listings)
        .set({
          lastCheckedAt: now,
          lastError: rejected.error,
          nextCheckAt: new Date(now.getTime() + DAY),
        })
        .where(eq(listings.id, listing.id))
        .run();
      return { ...outcome, status: 'skipped', error: rejected.error };
    }
    const failed = results[results.length - 1]!.result;
    const error = failed.kind === 'failed' ? failed.error : 'no_price';
    const failStreak = listing.failStreak + 1;
    ctx.db
      .update(listings)
      .set({
        lastCheckedAt: now,
        failStreak,
        lastError: error,
        nextCheckAt: new Date(
          now.getTime() + nextCheckDelay({ now, hasDealLabel: false, recentChanges, failStreak }),
        ),
      })
      .where(eq(listings.id, listing.id))
      .run();
    ctx.db
      .update(stores)
      .set({ failCount: store.failCount + 1 })
      .where(eq(stores.id, store.id))
      .run();
    // Logins report their own trouble (sessionFailed); this is about the public page.
    if (failStreak === 3 && passes.some((p) => p.session === null)) {
      await notifyWatchers(ctx, product.id, ({ t }) => ({
        kind: store.requiresLogin ? 'login' : 'warning',
        title: store.requiresLogin
          ? t('store.relogin.title', { store: store.name })
          : t('store.attention.title', { store: store.name }),
        body: store.requiresLogin
          ? t('store.relogin.body')
          : t('store.attention.body', { product: product.name, error }),
        data: { storeId: store.id },
      }));
    }
    return { ...outcome, status: 'failed', error };
  }

  const best = ok.find((r) => r.pass.userId == null) ?? ok[0]!;
  ctx.db
    .update(listings)
    .set({
      lastCheckedAt: now,
      failStreak: 0,
      lastError: null,
      title: listing.title ?? best.name,
      nextCheckAt: new Date(
        now.getTime() +
          nextCheckDelay({
            now,
            hasDealLabel: ok.some((r) => r.dealLabel),
            recentChanges,
            failStreak: 0,
          }),
      ),
    })
    .where(eq(listings.id, listing.id))
    .run();
  ctx.db
    .update(stores)
    .set({ lastSuccessAt: now, failCount: 0 })
    .where(eq(stores.id, store.id))
    .run();
  return {
    ...outcome,
    status: ok.some((r) => r.status === 'changed') ? 'changed' : 'unchanged',
    priceCents: best.priceCents,
  };
}

/** Runs all listings that are due. Domains are serialised by the fetcher, so this stays polite. */
export async function runDueChecks(ctx: Ctx, limit = 25): Promise<CheckOutcome[]> {
  const now = ctx.now();
  const due = ctx.db
    .select({ listing: listings })
    .from(listings)
    .innerJoin(products, eq(listings.productId, products.id))
    .where(
      and(
        eq(listings.active, true),
        // Only products someone still follows (ADR-017).
        exists(
          ctx.db
            .select({ id: watches.id })
            .from(watches)
            .where(and(eq(watches.productId, products.id), isNull(watches.archivedAt))),
        ),
        or(isNull(listings.nextCheckAt), lte(listings.nextCheckAt, now)),
      ),
    )
    .orderBy(asc(listings.nextCheckAt))
    .limit(limit)
    .all()
    .map((r) => r.listing);
  return Promise.all(
    due.map((l) =>
      checkListing(ctx, l).catch((e: unknown) => ({
        listingId: l.id,
        productId: l.productId,
        status: 'failed' as const,
        error: String(e),
      })),
    ),
  );
}

export { toPricePoint };
