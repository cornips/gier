import { and, eq } from 'drizzle-orm';
import { domainOf, FIXED_STORES, isOtherCountry, matchesSkipPart, membershipOf } from '@gier/core';
import { listings, stores, type Store } from '@gier/db';
import type { Ctx } from '../context';

/**
 * Seeds the known stores (ADR-013). Idempotent: existing rows keep the user's changes.
 */
export function seedStores(ctx: Ctx): number {
  let added = 0;
  for (const s of FIXED_STORES) {
    const existing = s.domain
      ? ctx.db.select().from(stores).where(eq(stores.domain, s.domain)).get()
      : ctx.db.select().from(stores).where(eq(stores.name, s.name)).get();
    if (existing) {
      // Technical settings from the registry (login page, store search) follow new versions of Gier;
      // the user's own choices (trust, preference, card) are never touched.
      const patch: Record<string, unknown> = {};
      if (s.rules?.loginUrl && !existing.rules?.loginUrl) patch.loginUrl = s.rules.loginUrl;
      if (
        s.rules?.search &&
        JSON.stringify(s.rules.search) !== JSON.stringify(existing.rules?.search)
      )
        patch.search = s.rules.search;
      if (Object.keys(patch).length)
        ctx.db
          .update(stores)
          .set({ rules: { ...(existing.rules ?? {}), ...patch } })
          .where(eq(stores.id, existing.id))
          .run();
      continue;
    }
    ctx.db
      .insert(stores)
      .values({
        name: s.name,
        domain: s.domain,
        category: s.category,
        isFixed: true,
        trust: 'trusted',
        origin: 'fixed',
        rules: s.rules ?? null,
        requiresLogin: Boolean(s.rules?.requiresLogin),
        needsResearch: s.domain === null || Boolean(s.verify),
      })
      .run();
    added += 1;
  }
  return added;
}

export function storeForUrl(ctx: Ctx, url: string): Store | null {
  const domain = domainOf(url);
  if (!domain) return null;
  return ctx.db.select().from(stores).where(eq(stores.domain, domain)).get() ?? null;
}

/** Finds or creates a learned store for a URL found during discovery. */
export function ensureStore(
  ctx: Ctx,
  url: string,
  trust: Store['trust'] = 'doubt',
  name?: string,
): Store {
  const existing = storeForUrl(ctx, url);
  if (existing) return existing;
  const domain = domainOf(url)!;
  const [row] = ctx.db
    .insert(stores)
    .values({ name: name ?? prettyName(domain), domain, trust, origin: 'learned', isFixed: false })
    .returning()
    .all();
  return row!;
}

export const prettyName = (domain: string) => {
  const base = domain.split('.')[0] ?? domain;
  return base.charAt(0).toUpperCase() + base.slice(1);
};

/**
 * Why Gier skips a shop URL, or null: the shop's version for another country than GIER_COUNTRY
 * (different prices, often no delivery here), or a URL part the user told Gier to skip for this store.
 */
export function skipReason(
  ctx: Ctx,
  url: string,
  store: Pick<Store, 'rules'> | null,
): 'other_country' | 'skipped_url' | null {
  if (isOtherCountry(url, ctx.env.GIER_COUNTRY)) return 'other_country';
  if (matchesSkipPart(url, store?.rules?.skipUrlParts)) return 'skipped_url';
  return null;
}

/**
 * Stops following listings Gier found itself that it should skip (see skipReason), for one store or
 * all. Listings the user added by hand stay: that was their choice. Returns how many stopped.
 */
export function stopSkippedListings(ctx: Ctx, storeId?: number): number {
  const rows = ctx.db
    .select({ listing: listings, store: stores })
    .from(listings)
    .innerJoin(stores, eq(stores.id, listings.storeId))
    .where(
      and(
        eq(listings.active, true),
        eq(listings.followedAutomatically, true),
        storeId ? eq(listings.storeId, storeId) : undefined,
      ),
    )
    .all();
  let stopped = 0;
  for (const { listing, store } of rows) {
    const reason = skipReason(ctx, listing.url, store);
    if (!reason) continue;
    ctx.db
      .update(listings)
      .set({ active: false, lastError: reason })
      .where(eq(listings.id, listing.id))
      .run();
    stopped += 1;
  }
  return stopped;
}

/** Whether delivery from this store is free for the user because of their membership (bol Select). */
export const freeShipping = (store: Pick<Store, 'domain' | 'rules'> | null): boolean =>
  Boolean(store?.rules?.loyaltyCard && membershipOf(store.domain)?.freeShipping);
