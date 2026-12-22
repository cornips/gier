import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { Fingerprint } from '@gier/core';
import { aiCalls, alerts, listings, products, watches } from '@gier/db';
import type { Ctx } from '../context';
import { checkListing } from './checker';
import { startDiscovery } from './discovery';
import { ensureStore } from './stores';

/**
 * Keeping the shared catalogue right (ADR-017): a product's identity, its stores and duplicates.
 * Used by the app's own routes and offered to plugins (docs/plugins.md, `gier.products`).
 */

export const fingerprintSchema = z.object({
  title: z.string().min(1),
  brand: z.string().nullish(),
  line: z.string().nullish(),
  form: z.string().nullish(),
  variety: z.string().nullish(),
  quantity: z
    .object({
      packCount: z.number().int().min(1),
      amount: z.number().positive(),
      unit: z.enum(['ml', 'g', 'piece']),
    })
    .nullish(),
  gtin: z.string().nullish(),
  model: z.string().nullish(),
  locked: z.array(z.enum(['brand', 'line', 'form', 'variety', 'quantity', 'model'])).default([]),
  allowMultipack: z.boolean().default(true),
  compareUnit: z.enum(['piece', 'per100']).default('piece'),
  exclude: z.array(z.string()).default([]),
});

export const identitySchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  category: z.string().trim().max(80).nullish(),
  fingerprint: fingerprintSchema.partial().optional(),
});
export type IdentityPatch = z.input<typeof identitySchema>;

/** Changes what a product is: name, category and the fingerprint discovery and matching use. */
export function updateIdentity(ctx: Ctx, productId: number, patch: IdentityPatch) {
  const product = ctx.db.select().from(products).where(eq(products.id, productId)).get();
  if (!product) return null;
  const p = identitySchema.parse(patch);
  const name = p.name ?? product.name;
  const fingerprint = fingerprintSchema.parse({
    ...product.fingerprint,
    ...p.fingerprint,
    title: name,
  }) as Fingerprint;
  ctx.db
    .update(products)
    .set({
      name,
      ...(p.category === undefined ? {} : { category: p.category || null }),
      brand: fingerprint.brand ?? null,
      gtin: fingerprint.gtin ?? null,
      compareUnit: fingerprint.compareUnit,
      fingerprint,
    })
    .where(eq(products.id, productId))
    .run();
  return ctx.db.select().from(products).where(eq(products.id, productId)).get()!;
}

/** Adds a store page to a product by hand and reads its price once. */
export async function addListing(ctx: Ctx, productId: number, url: string) {
  const store = ensureStore(ctx, url, 'doubt');
  const [listing] = ctx.db
    .insert(listings)
    .values({ productId, storeId: store.id, url })
    .onConflictDoUpdate({ target: [listings.productId, listings.url], set: { active: true } })
    .returning()
    .all();
  const outcome = await checkListing(ctx, listing!);
  return { listing: listing!, outcome };
}

/** Switches a store page on or off for everyone who follows the product. False: no such page. */
export function setListingActive(ctx: Ctx, listingId: number, active: boolean) {
  return (
    ctx.db.update(listings).set({ active }).where(eq(listings.id, listingId)).run().changes > 0
  );
}

/**
 * Searches stores for a product again, as Gier's own run (no one is charged or notified), optionally
 * with another search text. Trusted matches are followed.
 */
export function rediscover(ctx: Ctx, productId: number, query?: string) {
  const product = ctx.db.select().from(products).where(eq(products.id, productId)).get();
  if (!product) return null;
  return startDiscovery(ctx, {
    productId,
    query: query?.trim() || product.name,
    fingerprint: product.fingerprint,
    category: product.category,
    follow: true,
    useAi: product.aiBudgetTier !== 'none',
    userId: null,
  });
}

/**
 * Folds a duplicate into another product. Followers move along (someone who follows both keeps one,
 * active if either was), so do their alerts, store pages the other one lacks with their price
 * history, and the AI costs. The duplicate is then removed.
 */
export function mergeProducts(ctx: Ctx, fromId: number, intoId: number) {
  if (fromId === intoId) return false;
  const [from, into] = [fromId, intoId].map((id) =>
    ctx.db.select().from(products).where(eq(products.id, id)).get(),
  );
  if (!from || !into) return false;
  ctx.db.transaction((tx) => {
    const target = new Map(
      tx
        .select()
        .from(watches)
        .where(eq(watches.productId, intoId))
        .all()
        .map((w) => [w.userId, w]),
    );
    for (const w of tx.select().from(watches).where(eq(watches.productId, fromId)).all()) {
      const kept = target.get(w.userId);
      if (!kept) {
        tx.update(watches).set({ productId: intoId }).where(eq(watches.id, w.id)).run();
        continue;
      }
      if (kept.archivedAt && !w.archivedAt)
        tx.update(watches).set({ archivedAt: null }).where(eq(watches.id, kept.id)).run();
      tx.delete(watches).where(eq(watches.id, w.id)).run();
    }
    const alerted = new Set(
      tx
        .select({ userId: alerts.userId })
        .from(alerts)
        .where(eq(alerts.productId, intoId))
        .all()
        .map((a) => a.userId),
    );
    for (const a of tx.select().from(alerts).where(eq(alerts.productId, fromId)).all())
      if (!alerted.has(a.userId))
        tx.update(alerts).set({ productId: intoId }).where(eq(alerts.id, a.id)).run();
    const urls = new Set(
      tx
        .select({ url: listings.url })
        .from(listings)
        .where(eq(listings.productId, intoId))
        .all()
        .map((l) => l.url),
    );
    const moving = tx
      .select()
      .from(listings)
      .where(eq(listings.productId, fromId))
      .all()
      .filter((l) => !urls.has(l.url))
      .map((l) => l.id);
    if (moving.length)
      tx.update(listings).set({ productId: intoId }).where(inArray(listings.id, moving)).run();
    tx.update(aiCalls).set({ productId: intoId }).where(eq(aiCalls.productId, fromId)).run();
    tx.delete(products).where(eq(products.id, fromId)).run();
  });
  return true;
}

/** Removes a product nobody follows (also not in an archive). */
export function removeProduct(ctx: Ctx, productId: number) {
  const followed = ctx.db
    .select({ id: watches.id })
    .from(watches)
    .where(and(eq(watches.productId, productId)))
    .get();
  if (followed) return false;
  return ctx.db.delete(products).where(eq(products.id, productId)).run().changes > 0;
}
