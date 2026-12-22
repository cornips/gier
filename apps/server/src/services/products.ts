import { and, asc, desc, eq, gte, isNull, or, sql } from 'drizzle-orm';
import {
  bestPromotion,
  DAY,
  isFakeDiscount,
  lowestSeries,
  payPrice,
  percentChange,
  pointAt,
  productVerdict,
  runChecks,
  unitPrice,
  usablePromotions,
  type Finding,
  type PricePoint,
  type Promotion,
} from '@gier/core';
import {
  adviceEntries,
  aiCalls,
  alerts,
  listings,
  pricePoints,
  products,
  stores,
  watches,
  type Listing,
  type PricePointRow,
  type Product,
  type Store,
  type Watch,
} from '@gier/db';
import { hooksOf, type Ctx } from '../context';
import { freeShipping } from './stores';
import { watchOf } from './users';

export const toPricePoint = (r: PricePointRow): PricePoint => ({
  at: r.observedAt,
  priceCents: r.priceCents,
  shippingCents: r.shippingCents,
  inStock: r.inStock,
  referenceCents: r.referenceCents,
  referenceType: r.referenceType,
  claimedDiscountPct: r.claimedDiscountPct,
  dealLabel: r.dealLabel,
  promotions: r.promotions ?? null,
  manual: r.source === 'manual',
});

export interface ListingSeries {
  product: Product;
  listing: Listing;
  store: Store;
  /** Observations as shown by the shop, without delivery costs a membership takes away. */
  points: PricePoint[];
  /**
   * Pay price per compare unit: multipacks divided, shipping included, and the best multi-buy
   * promotion applied (card-only promotions only when the user has that store's card).
   */
  unitPoints: PricePoint[];
}

export function toUnitPoints(
  product: Product,
  listing: Listing,
  points: PricePoint[],
  hasCard = false,
): PricePoint[] {
  const q = product.fingerprint.quantity;
  const quantity = {
    packCount: listing.packCount,
    amount: q?.amount ?? 1,
    unit: q?.unit ?? ('piece' as const),
  };
  return points.map((p) => {
    const regular = unitPrice(payPrice(p), quantity, product.compareUnit);
    const promo = bestPromotion(p.promotions, regular, hasCard);
    return {
      ...p,
      priceCents: promo?.unitCents ?? regular,
      appliedPromotion: promo?.promotion ?? null,
      shippingCents: 0,
      referenceCents: p.referenceCents
        ? unitPrice(p.referenceCents, quantity, product.compareUnit)
        : p.referenceCents,
    };
  });
}

export const asVerdictSeries = (s: ListingSeries) => ({
  storeName: s.store.name,
  points: s.unitPoints,
  preferencePenaltyPct: s.store.rules?.preferenceThresholdPct,
});

/** Prices one user may see: public ones plus those read with their own store logins (ADR-017). */
export const visiblePoints = (viewer: number | null) =>
  viewer == null
    ? isNull(pricePoints.userId)
    : or(isNull(pricePoints.userId), eq(pricePoints.userId, viewer));

/**
 * Earliest price one person sees of a product; null = the whole history. A plugin can narrow it
 * through the `history.since` filter (docs/plugins.md); without plugins it is always null.
 */
export function historySince(ctx: Ctx, viewer: number | null, productId: number): Date | null {
  if (viewer == null) return null;
  return hooksOf(ctx).applySync('history.since', null, { userId: viewer, productId });
}

/** Price history per active listing, as `viewer` sees it (null = public prices only). */
export function loadSeries(ctx: Ctx, product: Product, viewer: number | null): ListingSeries[] {
  const rows = ctx.db
    .select({ listing: listings, store: stores })
    .from(listings)
    .innerJoin(stores, eq(listings.storeId, stores.id))
    .where(and(eq(listings.productId, product.id), eq(listings.active, true)))
    .all();
  const since = historySince(ctx, viewer, product.id);
  return rows.map(({ listing, store }) => {
    const filter = {
      marketplace: store.category === 'marketplace',
      dismissed: listing.dismissedPromotions,
    };
    const rows = ctx.db
      .select()
      .from(pricePoints)
      .where(
        and(
          eq(pricePoints.listingId, listing.id),
          visiblePoints(viewer),
          since ? gte(pricePoints.observedAt, since) : undefined,
        ),
      )
      .orderBy(asc(pricePoints.observedAt))
      .all();
    // Once someone reads a store with their own login, that is their price there; the public price
    // only fills the history from before.
    const firstOwn = rows.find((r) => r.userId != null)?.observedAt.getTime();
    const points = rows
      .filter(
        (r) => firstOwn === undefined || r.userId != null || r.observedAt.getTime() < firstOwn,
      )
      .map(toPricePoint)
      .map((p) => (freeShipping(store) ? { ...p, shippingCents: 0 } : p))
      // Applied to history too, so a wrong deal also leaves past lows and verdicts.
      .map((p) => ({ ...p, promotions: usablePromotions(p.promotions, filter) }));
    return {
      product,
      listing,
      store,
      points,
      unitPoints: toUnitPoints(product, listing, points, Boolean(store.rules?.loyaltyCard)),
    };
  });
}

function sparkline(series: PricePoint[], from: Date, to: Date, samples = 16): number[] {
  if (!series.length) return [];
  const out: number[] = [];
  const span = Math.max(DAY, to.getTime() - from.getTime());
  for (let i = 0; i < samples; i += 1) {
    const p = pointAt(series, new Date(from.getTime() + (span * i) / (samples - 1)));
    if (p) out.push(p.priceCents);
  }
  return out;
}

export interface ListingView {
  id: number;
  url: string;
  title: string | null;
  storeId: number;
  storeName: string;
  storeTrust: Store['trust'];
  packCount: number;
  followedAutomatically: boolean;
  priceCents: number | null;
  unitPriceCents: number | null;
  shippingCents: number | null;
  inStock: boolean | null;
  referenceCents: number | null;
  referenceType: string | null;
  claimedDiscountPct: number | null;
  dealLabel: string | null;
  /** Promotion behind unitPriceCents, and a card-only one the user could use with the store's card. */
  promotion: Promotion | null;
  cardPromotion: { promotion: Promotion; unitCents: number } | null;
  /** Price per item without promotion. */
  regularUnitCents: number | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  /** The current price was typed in by a user, not read by Gier. */
  manualPrice: boolean;
  findings: Finding[];
}

const productOf = (s: ListingSeries) => s.product;
const regularUnit = (s: ListingSeries, p: PricePoint | null | undefined) =>
  p
    ? (toUnitPoints(productOf(s), s.listing, [{ ...p, promotions: null }])[0]?.priceCents ?? null)
    : null;

/** A card-only promotion that would beat the current price if the user had the store's card. */
function cardOnly(s: ListingSeries, p: PricePoint | null | undefined) {
  if (!p?.promotions?.some((x) => x.requires === 'card') || s.store.rules?.loyaltyCard) return null;
  const withCard = toUnitPoints(productOf(s), s.listing, [p], true)[0];
  const now = pointAt(s.unitPoints, p.at);
  if (!withCard?.appliedPromotion || withCard.appliedPromotion.requires !== 'card') return null;
  if (now && withCard.priceCents >= now.priceCents) return null;
  return { promotion: withCard.appliedPromotion, unitCents: withCard.priceCents };
}

export function listingViews(series: ListingSeries[], now: Date): ListingView[] {
  return series
    .map((s) => {
      const current = pointAt(s.points, now);
      const unit = pointAt(s.unitPoints, now);
      const findings = runChecks({
        storeName: s.store.name,
        points: s.unitPoints,
        others: series
          .filter((o) => o !== s)
          .map((o) => ({ storeName: o.store.name, points: o.unitPoints })),
        now,
      });
      return {
        id: s.listing.id,
        url: s.listing.url,
        title: s.listing.title,
        storeId: s.store.id,
        storeName: s.store.name,
        storeTrust: s.store.trust,
        packCount: s.listing.packCount,
        followedAutomatically: s.listing.followedAutomatically,
        priceCents: current?.priceCents ?? null,
        unitPriceCents: unit?.priceCents ?? null,
        shippingCents: current?.shippingCents ?? null,
        inStock: current?.inStock ?? null,
        referenceCents: current?.referenceCents ?? null,
        referenceType: current?.referenceType ?? null,
        claimedDiscountPct: current?.claimedDiscountPct ?? null,
        dealLabel: current?.dealLabel ?? null,
        promotion: unit?.appliedPromotion ?? null,
        cardPromotion: cardOnly(s, current),
        regularUnitCents: regularUnit(s, current),
        lastCheckedAt: s.listing.lastCheckedAt?.toISOString() ?? null,
        lastError: s.listing.lastError,
        manualPrice: Boolean(current?.manual),
        findings,
      };
    })
    .sort((a, b) => (a.unitPriceCents ?? Infinity) - (b.unitPriceCents ?? Infinity));
}

export function aiCostForProduct(ctx: Ctx, productId: number) {
  return (
    ctx.db
      .select({
        calls: sql<number>`count(*)`,
        eur: sql<number>`coalesce(sum(${aiCalls.costEur}), 0)`,
        inputTokens: sql<number>`coalesce(sum(${aiCalls.inputTokens}), 0)`,
        outputTokens: sql<number>`coalesce(sum(${aiCalls.outputTokens}), 0)`,
      })
      .from(aiCalls)
      .where(eq(aiCalls.productId, productId))
      .get() ?? { calls: 0, eur: 0, inputTokens: 0, outputTokens: 0 }
  );
}

export function productSummary(ctx: Ctx, product: Product, viewer: number | null) {
  const now = ctx.now();
  const series = loadSeries(ctx, product, viewer);
  const verdict = productVerdict(series.map(asVerdictSeries), now);
  const first = Math.min(
    now.getTime(),
    ...series.flatMap((s) => s.points.map((p) => p.at.getTime())),
  );
  const lowest = lowestSeries(series.map(asVerdictSeries), new Date(first), now);
  const start = lowest[0]?.priceCents ?? null;
  const views = listingViews(series, now);
  const activeAlerts =
    viewer == null
      ? []
      : ctx.db
          .select()
          .from(alerts)
          .where(
            and(
              eq(alerts.productId, product.id),
              eq(alerts.userId, viewer),
              eq(alerts.active, true),
            ),
          )
          .all();
  return {
    id: product.id,
    name: product.name,
    brand: product.brand,
    category: product.category,
    imageUrl: product.imageUrl,
    compareUnit: product.compareUnit,
    storesCount: series.length,
    lowestCents: verdict.currentLowest,
    lowestStore: verdict.currentStore,
    startCents: start,
    deltaPct: start && verdict.currentLowest ? percentChange(start, verdict.currentLowest) : null,
    label: verdict.label,
    labelProvisional: verdict.provisional,
    allTimeLow: verdict.allTimeLow,
    fakeDiscounts: views.filter((v) => isFakeDiscount(v.findings)).length,
    sparkline: sparkline(lowest, new Date(first), now),
    alerts: activeAlerts.map((a) => ({ kind: a.kind, thresholdCents: a.thresholdCents })),
    trackedSince: new Date(first).toISOString(),
    lastCheckedAt:
      series
        .map((s) => s.listing.lastCheckedAt?.getTime() ?? 0)
        .reduce((a, b) => Math.max(a, b), 0) || null,
  };
}

/** The products a user follows and has not archived, newest first. */
export function listProducts(ctx: Ctx, userId: number) {
  return ctx.db
    .select({ product: products })
    .from(watches)
    .innerJoin(products, eq(watches.productId, products.id))
    .where(and(eq(watches.userId, userId), isNull(watches.archivedAt)))
    .orderBy(desc(watches.createdAt))
    .all()
    .map((r) => productSummary(ctx, r.product, userId));
}

/** A product as a user who follows it sees it; null when they do not follow it. */
export function productDetail(ctx: Ctx, productId: number, userId: number) {
  const watch = watchOf(ctx, userId, productId);
  return watch ? buildDetail(ctx, productId, userId, watch) : null;
}

/**
 * A product with public prices only and nobody's personal settings. For shared work such as buy advice,
 * which every follower sees.
 */
export function publicDetail(ctx: Ctx, productId: number) {
  return buildDetail(ctx, productId, null, null);
}

function buildDetail(ctx: Ctx, productId: number, viewer: number | null, watch: Watch | null) {
  const product = ctx.db.select().from(products).where(eq(products.id, productId)).get();
  if (!product) return null;
  const now = ctx.now();
  const series = loadSeries(ctx, product, viewer);
  const summary = productSummary(ctx, product, viewer);
  const first = Math.min(
    now.getTime(),
    ...series.flatMap((s) => s.points.map((p) => p.at.getTime())),
  );
  const lowest = lowestSeries(series.map(asVerdictSeries), new Date(first), now);
  const verdict = productVerdict(series.map(asVerdictSeries), now);
  const changes = series
    .flatMap((s) =>
      s.points.slice(1).map((p, i) => ({
        at: p.at.toISOString(),
        storeName: s.store.name,
        fromCents: payPrice(s.points[i]!),
        toCents: payPrice(p),
      })),
    )
    .filter((c) => c.fromCents !== c.toCents)
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 20);
  const advice = ctx.db
    .select()
    .from(adviceEntries)
    .where(eq(adviceEntries.productId, productId))
    .orderBy(desc(adviceEntries.createdAt))
    .get();
  return {
    ...summary,
    fingerprint: product.fingerprint,
    gtin: product.gtin,
    notes: watch?.notes ?? null,
    targetPriceCents: watch?.targetPriceCents ?? null,
    archived: Boolean(watch?.archivedAt),
    aiBudgetTier: product.aiBudgetTier,
    adviceMode: product.adviceMode,
    verdict,
    lowestSeries: lowest.map((p) => ({ at: p.at.toISOString(), cents: p.priceCents })),
    storeSeries: series.map((s) => ({
      storeName: s.store.name,
      points: s.unitPoints.map((p) => ({ at: p.at.toISOString(), cents: p.priceCents })),
    })),
    listings: listingViews(series, now),
    /** Store pages that are switched off: no checks, no prices, not in the chart. */
    inactiveListings: ctx.db
      .select({
        id: listings.id,
        url: listings.url,
        title: listings.title,
        storeName: stores.name,
        lastError: listings.lastError,
      })
      .from(listings)
      .innerJoin(stores, eq(listings.storeId, stores.id))
      .where(and(eq(listings.productId, productId), eq(listings.active, false)))
      .orderBy(asc(stores.name))
      .all(),
    changes,
    alertRules:
      viewer == null
        ? []
        : ctx.db
            .select()
            .from(alerts)
            .where(and(eq(alerts.productId, productId), eq(alerts.userId, viewer)))
            .all(),
    advice: advice ? { text: advice.text, createdAt: advice.createdAt.toISOString() } : null,
    aiCost: aiCostForProduct(ctx, productId),
  };
}

export type ProductSummary = ReturnType<typeof productSummary>;
export type ProductDetail = NonNullable<ReturnType<typeof buildDetail>>;
