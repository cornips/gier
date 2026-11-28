import { createHmac, timingSafeEqual } from 'node:crypto';
import { and, eq, exists, isNull } from 'drizzle-orm';
import { matchCandidate, type Fingerprint } from '@gier/core';
import { products, watches } from '@gier/db';
import type { Ctx } from '../context';

export interface ExistingProduct {
  id: number;
  name: string;
  imageUrl: string | null;
  /** You follow it already (perhaps archived). */
  following: boolean;
}

/**
 * Products that someone follows and that match what you are adding (ADR-017), so you can share their
 * prices and history instead of starting over. Only shown while adding: there is no list of what
 * others follow, and nothing says who follows it.
 */
export function existingProducts(ctx: Ctx, fp: Fingerprint, userId: number): ExistingProduct[] {
  const followedBySomeone = exists(
    ctx.db
      .select({ id: watches.id })
      .from(watches)
      .where(and(eq(watches.productId, products.id), isNull(watches.archivedAt))),
  );
  const mine = new Set(
    ctx.db
      .select({ productId: watches.productId })
      .from(watches)
      .where(eq(watches.userId, userId))
      .all()
      .map((r) => r.productId),
  );
  return ctx.db
    .select()
    .from(products)
    .where(followedBySomeone)
    .all()
    .map((p) => ({
      p,
      m: matchCandidate(fp, {
        title: p.fingerprint.title || p.name,
        brand: p.brand,
        gtin: p.gtin ?? p.fingerprint.gtin ?? null,
      }),
    }))
    .filter(({ m }) => m.verdict === 'match')
    .sort((a, b) => b.m.score - a.m.score)
    .slice(0, 3)
    .map(({ p }) => ({ id: p.id, name: p.name, imageUrl: p.imageUrl, following: mine.has(p.id) }));
}

/** Lets one user follow one suggested product; product ids alone are not enough. */
export function followToken(ctx: Ctx, userId: number, productId: number): string {
  return createHmac('sha256', ctx.env.GIER_SECRET)
    .update(`follow:${userId}:${productId}`)
    .digest('base64url')
    .slice(0, 22);
}

export function validFollowToken(ctx: Ctx, userId: number, productId: number, token: string) {
  const want = Buffer.from(followToken(ctx, userId, productId));
  const got = Buffer.from(token);
  return want.length === got.length && timingSafeEqual(want, got);
}
