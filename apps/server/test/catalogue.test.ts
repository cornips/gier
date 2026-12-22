import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { fingerprintFromTitle } from '@gier/core';
import { aiCalls, alerts, listings, products, stores, users, watches } from '@gier/db';
import {
  mergeProducts,
  removeProduct,
  setListingActive,
  updateIdentity,
} from '../src/services/catalogue';
import { publicDetail } from '../src/services/products';
import { queriesFor } from '../src/services/discovery';
import { makeCtx } from './helpers';

function setup() {
  const ctx = makeCtx({});
  const product = (name: string) =>
    ctx.db
      .insert(products)
      .values({ name, fingerprint: fingerprintFromTitle(name) })
      .returning()
      .get();
  const user = (email: string) =>
    ctx.db.insert(users).values({ email, subject: email }).returning().get();
  const [store] = ctx.db
    .insert(stores)
    .values({ domain: 'shop.test', name: 'Shop', trust: 'trusted' })
    .returning()
    .all();
  const listing = (productId: number, url: string) =>
    ctx.db.insert(listings).values({ productId, storeId: store!.id, url }).returning().get();
  return { ctx, product, user, listing };
}

describe('catalogue', () => {
  it('searches for the name when brand and form alone lose what a product is', () => {
    const generic = { ...fingerprintFromTitle('Vogelpindakaas'), form: 'paste' };
    expect(queriesFor(generic, 'Vogelpindakaas')[0]).toBe('Vogelpindakaas');
    const noLine = {
      ...fingerprintFromTitle('Lancôme dagcrème'),
      brand: 'Lancôme',
      line: null,
      form: 'crème',
    };
    expect(queriesFor(noLine, 'Lancôme dagcrème')[0]).toBe('Lancôme dagcrème');
  });

  it('corrects what a product is', () => {
    const { ctx, product } = setup();
    const p = product('Dove bodylotion');
    const updated = updateIdentity(ctx, p.id, {
      name: 'Dove Body Love Intense Care bodylotion 400 ml',
      category: 'personal care',
      fingerprint: {
        brand: 'Dove',
        line: 'Body Love Intense Care',
        quantity: { packCount: 1, amount: 400, unit: 'ml' },
        locked: ['brand', 'line', 'quantity'],
      },
    })!;
    expect(updated).toMatchObject({
      name: 'Dove Body Love Intense Care bodylotion 400 ml',
      brand: 'Dove',
    });
    expect(updated.fingerprint).toMatchObject({
      title: 'Dove Body Love Intense Care bodylotion 400 ml',
      line: 'Body Love Intense Care',
      quantity: { amount: 400, unit: 'ml' },
    });
    expect(updateIdentity(ctx, 999, { name: 'x' })).toBeNull();
  });

  it('folds a duplicate into another product', () => {
    const { ctx, product, user, listing } = setup();
    const [a, b] = [
      product('Syoss Max Hold Haarspray'),
      product('Syoss Max Hold Haarspray 300 ml'),
    ];
    const [both, onlyDup] = [user('both@test'), user('dup@test')];
    ctx.db
      .insert(watches)
      .values([
        { userId: both.id, productId: a.id },
        { userId: both.id, productId: b.id, archivedAt: new Date() },
        { userId: onlyDup.id, productId: a.id },
      ])
      .run();
    ctx.db.insert(alerts).values({ userId: onlyDup.id, productId: a.id, kind: 'any_change' }).run();
    listing(a.id, 'https://shop.test/syoss');
    listing(a.id, 'https://shop.test/same');
    listing(b.id, 'https://shop.test/same');
    ctx.db
      .insert(aiCalls)
      .values({
        productId: a.id,
        purpose: 'advice',
        model: 'm',
        inputTokens: 1,
        outputTokens: 1,
        costUsd: 0.01,
        costEur: 0.01,
      })
      .run();

    expect(mergeProducts(ctx, a.id, b.id)).toBe(true);
    expect(ctx.db.select().from(products).where(eq(products.id, a.id)).get()).toBeUndefined();
    const ws = ctx.db.select().from(watches).where(eq(watches.productId, b.id)).all();
    expect(ws.map((w) => [w.userId, w.archivedAt])).toEqual([
      [both.id, null], // active again: it was active on the duplicate
      [onlyDup.id, null],
    ]);
    expect(ctx.db.select().from(alerts).get()!.productId).toBe(b.id);
    expect(
      ctx.db
        .select({ url: listings.url })
        .from(listings)
        .where(eq(listings.productId, b.id))
        .all()
        .map((l) => l.url)
        .sort(),
    ).toEqual(['https://shop.test/same', 'https://shop.test/syoss']);
    expect(ctx.db.select().from(aiCalls).get()!.productId).toBe(b.id);
    expect(mergeProducts(ctx, b.id, b.id)).toBe(false);
  });

  it('removes only what nobody follows', () => {
    const { ctx, product, user } = setup();
    const [kept, orphan] = [product('Mentos'), product('Mentos gum')];
    ctx.db
      .insert(watches)
      .values({ userId: user('a@test').id, productId: kept.id, archivedAt: new Date() })
      .run();
    expect(removeProduct(ctx, kept.id)).toBe(false);
    expect(removeProduct(ctx, orphan.id)).toBe(true);
  });

  it('shows a switched-off store page and switches it back on', () => {
    const { ctx, product, listing } = setup();
    const p = product('Syoss Max Hold Haarspray 300 ml');
    const l = listing(p.id, 'https://shop.test/syoss');
    expect(setListingActive(ctx, l.id, false)).toBe(true);
    const off = publicDetail(ctx, p.id) as { listings: unknown[]; inactiveListings: unknown[] };
    expect(off.listings).toEqual([]);
    expect(off.inactiveListings).toEqual([
      { id: l.id, url: 'https://shop.test/syoss', title: null, storeName: 'Shop', lastError: null },
    ]);
    expect(setListingActive(ctx, l.id, true)).toBe(true);
    const on = publicDetail(ctx, p.id) as {
      listings: { id: number }[];
      inactiveListings: unknown[];
    };
    expect(on.listings.map((x) => x.id)).toEqual([l.id]);
    expect(on.inactiveListings).toEqual([]);
    expect(setListingActive(ctx, 999, true)).toBe(false);
  });
});
