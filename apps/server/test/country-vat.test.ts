import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Fingerprint } from '@gier/core';
import { listings, pricePoints, products, stores } from '@gier/db';
import { createApp } from '../src/app';
import { checkListing } from '../src/services/checker';
import { runDiscovery } from '../src/services/discovery';
import { ensureStore, stopSkippedListings } from '../src/services/stores';
import { followAs, makeCtx, me, productPage } from './helpers';

const synology: Fingerprint = {
  title: 'Synology E10G22-T1-Mini 10GbE netwerkmodule',
  brand: 'Synology',
  line: null,
  form: null,
  quantity: { packCount: 1, amount: null, unit: null },
  gtin: null,
  model: 'E10G22-T1-Mini',
  locked: ['brand', 'model'],
  allowMultipack: false,
  compareUnit: 'piece',
  exclude: [],
} as unknown as Fingerprint;

const page = (price: number, extra = '') =>
  productPage({ name: 'Synology E10G22-T1-Mini 10GbE', price, brand: 'Synology', extra });

function setup(web: Record<string, string>, env: Record<string, string> = {}) {
  const ctx = makeCtx(web, {
    searx: Object.keys(web).map((url) => ({ url, title: 'Synology E10G22-T1-Mini' })),
    env,
  });
  const [product] = ctx.db
    .insert(products)
    .values({ name: synology.title, brand: 'Synology', fingerprint: synology })
    .returning()
    .all();
  followAs(ctx, product!.id);
  return { ctx, product: product! };
}

const discover = (ctx: ReturnType<typeof setup>['ctx'], productId: number) =>
  runDiscovery(ctx, 0, {
    productId,
    query: 'synology e10g22-t1-mini',
    fingerprint: synology,
    follow: true,
    useAi: false,
    userId: me(ctx),
  });

describe('country versions of one shop', () => {
  const de = 'https://www.bechtle.com/de-en/shop/synology-10gb-s-single-network-card--4652486--p';
  const nl = 'https://www.bechtle.com/nl-en/shop/synology-10gb-s-single-network-card--4652486--p';

  it('only reads the version for the country Gier shops in', async () => {
    const { ctx, product } = setup({ [de]: page(119), [nl]: page(139) });
    const found = await discover(ctx, product.id);
    expect(found.map((c) => c.url)).toEqual([nl]);
  });

  it('follows the other version when you shop in that country', async () => {
    const { ctx, product } = setup({ [de]: page(119), [nl]: page(139) }, { GIER_COUNTRY: 'de' });
    const found = await discover(ctx, product.id);
    expect(found.map((c) => c.url)).toEqual([de]);
  });

  it('stops following a version for another country that Gier found before', () => {
    const { ctx, product } = setup({});
    const store = ensureStore(ctx, de, 'trusted', 'Bechtle');
    const add = (url: string, followedAutomatically: boolean) =>
      ctx.db
        .insert(listings)
        .values({ productId: product.id, storeId: store.id, url, followedAutomatically })
        .returning()
        .all()[0]!;
    const found = add(de, true);
    const byHand = add(`${de}?mine`, false);
    const home = add(nl, true);
    expect(stopSkippedListings(ctx)).toBe(1);
    const row = (id: number) => ctx.db.select().from(listings).where(eq(listings.id, id)).get()!;
    expect(row(found.id)).toMatchObject({ active: false, lastError: 'other_country' });
    expect(row(byHand.id).active).toBe(true);
    expect(row(home.id).active).toBe(true);
  });

  it('skips URL parts the user sets for a store, and stops following those listings', async () => {
    const a = 'https://shop.example/de/p/synology-e10g22';
    const b = 'https://shop.example/nl/p/synology-e10g22';
    const { ctx, product } = setup({ [a]: page(110), [b]: page(130) });
    const store = ensureStore(ctx, a, 'trusted', 'Shop');
    const listing = ctx.db
      .insert(listings)
      .values({ productId: product.id, storeId: store.id, url: a, followedAutomatically: true })
      .returning()
      .all()[0]!;
    const res = await createApp(ctx).request(`/gier/api/stores/${store.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ skipUrlParts: ['/de/'] }),
    });
    expect(await res.json()).toMatchObject({ ok: true, stopped: 1 });
    expect(ctx.db.select().from(listings).where(eq(listings.id, listing.id)).get()!.active).toBe(
      false,
    );
    const found = await discover(ctx, product.id);
    expect(found.map((c) => c.url)).toEqual([b]);
  });
});

describe('prices without VAT', () => {
  const url = 'https://www.dustin.nl/product/5020000000/synology-e10g22-t1-mini';

  it('adds VAT when the page shows the incl. price beside it, and remembers that for the store', async () => {
    const { ctx, product } = setup({
      [url]: page(117, '<p>€ 117,00 excl. btw</p><p>€ 141,57 incl. btw</p>'),
    });
    const found = await discover(ctx, product.id);
    expect(found[0]).toMatchObject({ priceCents: 14157, followed: true });
    const store = ctx.db.select().from(stores).where(eq(stores.domain, 'dustin.nl')).get()!;
    expect(store.rules).toMatchObject({ pricesExcludeVat: true, vatSource: 'detected' });
    const points = ctx.db.select().from(pricePoints).all();
    expect(points.every((p) => p.priceCents === 14157 && p.vatAdded)).toBe(true);
  });

  it('only flags a store when the page is vague about VAT', async () => {
    const { ctx, product } = setup({ [url]: page(117, '<p>Alle prijzen exclusief btw</p>') });
    const found = await discover(ctx, product.id);
    expect(found[0]?.priceCents).toBe(11700);
    const store = ctx.db.select().from(stores).where(eq(stores.domain, 'dustin.nl')).get()!;
    expect(store.rules).toMatchObject({ vatSuspected: true });
    expect(store.rules?.pricesExcludeVat).toBeUndefined();
  });

  it('converts the stored prices when you switch a store over, and back', async () => {
    const { ctx, product } = setup({ [url]: page(117) });
    const store = ensureStore(ctx, url, 'trusted', 'Dustin');
    const listing = ctx.db
      .insert(listings)
      .values({ productId: product.id, storeId: store.id, url })
      .returning()
      .all()[0]!;
    await checkListing(ctx, listing);
    ctx.db
      .insert(pricePoints)
      .values({
        listingId: listing.id,
        observedAt: new Date(),
        priceCents: 13999,
        source: 'manual',
      })
      .run();
    const app = createApp(ctx);
    const patch = (pricesExcludeVat: boolean) =>
      app.request(`/gier/api/stores/${store.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ pricesExcludeVat }),
      });
    const prices = () =>
      ctx.db
        .select()
        .from(pricePoints)
        .all()
        .map((p) => [p.source, p.priceCents]);

    await patch(true);
    expect(prices()).toEqual([
      ['read', 14157],
      ['manual', 13999],
    ]);
    // Twice in a row changes nothing.
    await patch(true);
    expect(prices()[0]).toEqual(['read', 14157]);
    // New reads get VAT added too.
    await checkListing(ctx, listing);
    expect(ctx.db.select().from(pricePoints).all().at(-1)?.priceCents ?? 0).toBe(14157);

    await patch(false);
    expect(prices()[0]).toEqual(['read', 11700]);
    expect(prices()[1]).toEqual(['manual', 13999]);
    const rules = ctx.db.select().from(stores).where(eq(stores.id, store.id)).get()!.rules;
    expect(rules).toMatchObject({ pricesExcludeVat: false, vatSource: 'user' });
  });
});
