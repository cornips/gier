import { and, eq, inArray, sql } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { STANDARD_VAT_RATE, vatEvidence, type ExtractedOffer } from '@gier/core';
import { listings, pricePoints, stores, type Store } from '@gier/db';
import type { Ctx } from '../context';

/** A page's visible text, for evidence about VAT and for matching. */
export const pageText = (html: string) =>
  html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ');

const withVat = (c: number | null | undefined) =>
  c == null ? null : Math.round(c * (1 + STANDARD_VAT_RATE));

/** The offer as you would pay it: VAT added to price, reference price and shipping. */
export function addVatTo(offer: ExtractedOffer): ExtractedOffer {
  return {
    ...offer,
    priceCents: withVat(offer.priceCents),
    referenceCents: withVat(offer.referenceCents),
    shippingCents: withVat(offer.shippingCents),
    vatAdded: true,
  };
}

/**
 * Gier compares what you pay, so every price it reads goes through here before it is used.
 * 1. The store's choice wins: on (registry or user) adds VAT, off leaves the price alone.
 * 2. Without a choice, the page decides. Clear evidence that the price is without VAT (structured data,
 *    or "excl. btw" with the incl. price beside it) adds VAT and switches the store over, history
 *    included, so its prices stay comparable. A vague "excl. btw" only flags the store for a look.
 */
export function normalizeVat(
  ctx: Ctx,
  offer: ExtractedOffer,
  store: Store | null,
  pageText: string,
): ExtractedOffer {
  if (!offer.priceCents) return offer;
  const choice = store?.rules?.pricesExcludeVat;
  if (choice === true) return addVatTo(offer);
  if (choice === false) return offer;
  const evidence = vatEvidence(offer.priceCents, offer.vatIncluded, pageText);
  const result =
    evidence === 'excl'
      ? addVatTo(offer)
      : evidence === 'suspect'
        ? { ...offer, vatSuspected: true }
        : offer;
  if (store) rememberVat(ctx, store, result);
  return result;
}

/**
 * Keeps what a page said about VAT on its store, unless someone already chose: clear evidence
 * switches the store over (history included), a vague mention flags it for a look in Stores.
 */
export function rememberVat(ctx: Ctx, store: Store, offer: ExtractedOffer): void {
  const rules = store.rules ?? {};
  if (rules.pricesExcludeVat !== undefined) return;
  if (offer.vatAdded) setStoreVat(ctx, store, true, 'detected');
  else if (offer.vatSuspected && !rules.vatSuspected)
    ctx.db
      .update(stores)
      .set({ rules: { ...rules, vatSuspected: true } })
      .where(eq(stores.id, store.id))
      .run();
}

/**
 * Sets whether a store's prices are without VAT and converts its stored prices to match, so the
 * history never mixes prices with and without VAT. Prices a user typed in themselves stay as typed.
 */
export function setStoreVat(
  ctx: Ctx,
  store: Store,
  excludesVat: boolean,
  source: 'detected' | 'user',
): void {
  const current = ctx.db.select().from(stores).where(eq(stores.id, store.id)).get() ?? store;
  const rules = { ...(current.rules ?? {}) };
  delete rules.vatSuspected;
  rules.pricesExcludeVat = excludesVat;
  rules.vatSource = source;
  const factor = excludesVat ? 1 + STANDARD_VAT_RATE : 1 / (1 + STANDARD_VAT_RATE);
  const scale = (col: SQLiteColumn) =>
    sql`CASE WHEN ${col} IS NULL THEN NULL ELSE CAST(ROUND(${col} * ${factor}) AS INTEGER) END`;
  const ids = ctx.db
    .select({ id: listings.id })
    .from(listings)
    .where(eq(listings.storeId, store.id))
    .all()
    .map((l) => l.id);
  ctx.db.transaction((tx) => {
    tx.update(stores).set({ rules }).where(eq(stores.id, store.id)).run();
    if (!ids.length) return;
    tx.update(pricePoints)
      .set({
        priceCents: sql`CAST(ROUND(${pricePoints.priceCents} * ${factor}) AS INTEGER)`,
        referenceCents: scale(pricePoints.referenceCents),
        shippingCents: scale(pricePoints.shippingCents),
        vatAdded: excludesVat,
      })
      .where(
        and(
          inArray(pricePoints.listingId, ids),
          eq(pricePoints.source, 'read'),
          eq(pricePoints.vatAdded, !excludesVat),
        ),
      )
      .run();
  });
}
