import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Fingerprint } from '@gier/core';
import { alerts, listings, notifications, pricePoints, products, stores } from '@gier/db';
import { createApp } from '../src/app';
import { createDefaultAlerts } from '../src/services/alerts';
import { checkListing } from '../src/services/checker';
import { queriesFor, runDiscovery } from '../src/services/discovery';
import { productDetail } from '../src/services/products';
import { followAs, makeCtx, me, productPage } from './helpers';

/** The product and the bol pages of a real search that went wrong (22 December 2026). */
const dove: Fingerprint = {
  title: 'Dove Men+Care Extra Fresh Antitranspirant Deodorant Spray',
  brand: 'Dove',
  line: 'Men+Care',
  form: null,
  quantity: { packCount: 1, amount: 150, unit: 'ml' },
  gtin: null,
  model: null,
  locked: ['brand', 'line', 'quantity'],
  allowMultipack: true,
  compareUnit: 'piece',
  exclude: [],
};

interface V {
  id: string;
  slug: string;
  name: string;
  price: number;
  gtin: string;
}
const urlOf = (v: V) => `https://www.bol.com/nl/nl/p/${v.slug}/${v.id}/`;
const bolPage = (groupName: string, all: V[], own: V) =>
  `<html><head><script type="application/ld+json">${JSON.stringify({
    '@type': 'ProductGroup',
    name: groupName,
    offers: {
      '@type': 'AggregateOffer',
      priceCurrency: 'EUR',
      lowPrice: Math.min(...all.map((v) => v.price)).toFixed(2),
    },
    hasVariant: all.map((v) => ({
      '@type': 'Product',
      '@id': `https://www.bol.com/#${v.id}`,
      productID: v.id,
      name: v.name,
      url: urlOf(v),
      gtin13: v.gtin,
      brand: { '@type': 'Brand', name: 'Dove Men+Care' },
      offers: {
        '@type': 'Offer',
        price: v.price.toFixed(2),
        priceCurrency: 'EUR',
        availability: 'InStock',
        seller: { '@type': 'Organization', name: 'bol' },
      },
    })),
  })}</script></head><body><h1>${own.name}</h1></body></html>`;

const CLEAN: V[] = [
  { id: '9300000137710696', slug: 'dove-men-care-clean-comfort-spray-6-x-150-ml', name: 'Dove Men+Care - Spray - Clean Comfort - 6 x 150 ml', price: 16.39, gtin: '8720181284465' },
  { id: '9300000228439434', slug: 'dove-men-care-clean-comfort-150ml-12-stuks', name: 'Dove Men+Care Clean Comfort 150ML - 12 Stuks', price: 48.95, gtin: '8721154663584' },
  { id: '9300000450701953', slug: 'dove-men-care-clean-comfort-spray-2-x-150-ml', name: 'Dove Men+Care Clean Comfort Spray - 2 x 150 ml', price: 13.99, gtin: '8721556005654' },
]; // prettier-ignore
const FRESH: V[] = [
  { id: '9300000137710699', slug: 'dove-men-care-extra-fresh-spray-6-x-150-ml', name: 'Dove Men+Care - Anti-Transpirant Deodorant Spray - Extra Fresh - 6 x 150 ml', price: 18.86, gtin: '8720181284687' },
  { id: '9300000165144706', slug: 'dove-men-care-deodorant-spray-extra-fresh-150ml', name: 'Dove Men+Care - Deodorant - Spray - Extra Fresh - 150ml', price: 8.79, gtin: '8720181284397' },
  { id: '9300000173764858', slug: 'dove-men-care-deodorant-spray-extra-fresh-150ml-x-6', name: 'Dove Men+Care - Deodorant - Spray - Extra Fresh - 150ml x 6', price: 23, gtin: '8720181340659' },
]; // prettier-ignore
const [SIX, SINGLE] = FRESH as [V, V, V];
const TWELVE = CLEAN[1]!;
const FRESH_GROUP = SINGLE.name;
const PLEIN = 'https://www.plein.nl/dove-deodorant-spray-men-care-extra-fresh-150-ml';

const web = () => ({
  ...Object.fromEntries(
    CLEAN.map((v) => [urlOf(v), bolPage('Dove Men+Care Clean Comfort', CLEAN, v)]),
  ),
  ...Object.fromEntries(FRESH.map((v) => [urlOf(v), bolPage(FRESH_GROUP, FRESH, v)])),
  [PLEIN]: productPage({
    name: 'Dove Deodorant Men+ Care Extra Fresh 150 ml',
    price: 5.49,
    brand: 'Dove',
    gtin: SINGLE.gtin,
  }),
});

type Ctx = ReturnType<typeof makeCtx>;
function add(ctx: Ctx, fingerprint: Fingerprint) {
  const product = ctx.db
    .insert(products)
    .values({ name: fingerprint.title, brand: 'Dove', category: 'personal care', fingerprint })
    .returning()
    .get();
  followAs(ctx, product.id);
  return product;
}
const discover = (ctx: Ctx, productId: number, fingerprint: Fingerprint, useAi = false) =>
  runDiscovery(ctx, 0, {
    productId,
    query: 'Dove men+care extra fresh',
    fingerprint,
    follow: true,
    useAi,
    userId: me(ctx),
  });
const bolOf = (ctx: Ctx, productId: number) =>
  productDetail(ctx, productId, me(ctx))!.listings.filter((l) => l.storeName === 'bol');

const withVariety: Fingerprint = {
  ...dove,
  variety: 'Extra Fresh',
  locked: [...dove.locked, 'variety'],
};

describe('searching for one variety of a line', () => {
  it('keeps the variety in the search, also for products from before it was kept apart', () => {
    expect(queriesFor(withVariety, 'x')[0]).toBe('Dove Men+Care Extra Fresh 150 ml');
    expect(queriesFor(dove, 'Dove men+care extra fresh')[0]).toBe(
      'Dove Men+Care Extra Fresh 150 ml',
    );
    expect(queriesFor({ ...dove, variety: null }, 'Dove men+care')[0]).toBe('Dove Men+Care 150 ml');
  });

  it('finds the best pack on bol when the search only finds the single item', async () => {
    const ctx = makeCtx(web(), {
      searx: [urlOf(TWELVE), urlOf(SINGLE), PLEIN].map((url) => ({ url, title: 'Dove' })),
    });
    const product = add(ctx, withVariety);
    const found = await discover(ctx, product.id, withVariety);

    // The other scent is not followed, whatever it costs.
    expect(found.find((c) => c.url === urlOf(TWELVE))).toMatchObject({
      match: 'doubt',
      priceCents: 4895,
      unitPriceCents: 408,
      followed: false,
    });
    expect(bolOf(ctx, product.id)).toMatchObject([
      { url: urlOf(SIX), priceCents: 1886, packCount: 6, unitPriceCents: 314 },
    ]);
    // The EAN of the single item is learned, not that of a multipack.
    const stored = ctx.db.select().from(products).where(eq(products.id, product.id)).get()!;
    expect(stored.gtin).toBe(SINGLE.gtin);
  });

  it('asks the AI once for the variety of an existing product', async () => {
    const ctx = makeCtx(web(), {
      searx: [{ url: urlOf(TWELVE), title: 'Dove' }],
      env: { ANTHROPIC_API_KEY: 'test' },
    });
    const systems: string[] = [];
    const http = ctx.http;
    ctx.http = (async (input: string, init?: RequestInit) => {
      if (!String(input).startsWith('https://api.anthropic.com')) return http(input, init);
      const { system } = JSON.parse(String(init!.body)) as { system: string };
      systems.push(system);
      const reply = system.includes('exactly which product a user follows')
        ? { variety: 'Extra Fresh' }
        : { verdicts: [{ i: 0, same: false, reason: 'other scent' }] };
      return Response.json({
        content: [{ type: 'text', text: JSON.stringify(reply) }],
        usage: { input_tokens: 10, output_tokens: 10 },
      });
    }) as typeof fetch;
    const product = add(ctx, dove);
    const found = await discover(ctx, product.id, dove, true);
    expect(found.every((c) => !c.followed)).toBe(true);
    const stored = ctx.db.select().from(products).where(eq(products.id, product.id)).get()!;
    expect(stored.fingerprint).toMatchObject({ variety: 'Extra Fresh' });
    expect(stored.fingerprint.locked).toContain('variety');

    const before = systems.filter((s) => s.includes('a user follows')).length;
    await discover(ctx, product.id, stored.fingerprint, true);
    expect(systems.filter((s) => s.includes('a user follows'))).toHaveLength(before);
  });
});

describe('a listing whose page has several versions', () => {
  it('reads the right price and pack size for a page added by hand', async () => {
    const ctx = makeCtx(web());
    const product = add(ctx, dove);
    const res = await createApp(ctx).request(`/gier/api/products/${product.id}/listings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: urlOf(SIX) }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ listing: { packCount: 6 } });
    expect(bolOf(ctx, product.id)).toMatchObject([
      { priceCents: 1886, packCount: 6, unitPriceCents: 314 },
    ]);
  });

  it('reads the page before a listing that was off counts again', async () => {
    const ctx = makeCtx(web());
    const product = add(ctx, dove);
    const store = ctx.db.select().from(stores).where(eq(stores.domain, 'bol.com')).get()!;
    // Switched off with the wrong price of the old version: a 2-pack's 13.99 for 12 items.
    const listing = ctx.db
      .insert(listings)
      .values({
        productId: product.id,
        storeId: store.id,
        url: urlOf(TWELVE),
        title: 'Dove Men+Care Clean Comfort',
        packCount: 12,
        active: false,
        // Not due yet, so the regular checks would leave it alone for hours.
        nextCheckAt: new Date(Date.now() + 9e6),
      })
      .returning()
      .get();
    ctx.db
      .insert(pricePoints)
      .values({ listingId: listing.id, observedAt: new Date(Date.now() - 1e8), priceCents: 1399 })
      .run();
    createDefaultAlerts(ctx, me(ctx), product.id, 500);
    const app = createApp(ctx);
    const switchTo = async (active: boolean) =>
      (
        await app.request(`/gier/api/listings/${listing.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ active }),
        })
      ).json();

    expect(await switchTo(true)).toEqual({ ok: true, checked: 'changed' });
    expect(bolOf(ctx, product.id)).toMatchObject([
      { priceCents: 4895, packCount: 12, unitPriceCents: 408 },
    ]);
    expect(productDetail(ctx, product.id, me(ctx))!.verdict.allTimeLow).toBe(408);
    expect(ctx.db.select().from(notifications).all()).toHaveLength(0);

    // Switching off, or on when it already is, reads nothing.
    expect(await switchTo(true)).toEqual({ ok: true, checked: null });
    expect(await switchTo(false)).toEqual({ ok: true, checked: null });
  });

  it('switches on, and says so, when the page cannot be read', async () => {
    const ctx = makeCtx({});
    const product = add(ctx, dove);
    const store = ctx.db.select().from(stores).where(eq(stores.domain, 'bol.com')).get()!;
    const listing = ctx.db
      .insert(listings)
      .values({ productId: product.id, storeId: store.id, url: urlOf(TWELVE), active: false })
      .returning()
      .get();
    const res = await createApp(ctx).request(`/gier/api/listings/${listing.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ active: true }),
    });
    expect(await res.json()).toEqual({ ok: true, checked: 'failed' });
    expect(bolOf(ctx, product.id)).toHaveLength(1);
  });

  /** A listing as the old version left it: the group's name, one item, the cheapest version's price. */
  function misread(ctx: Ctx, title: string) {
    const product = add(ctx, dove);
    const store = ctx.db.select().from(stores).where(eq(stores.domain, 'bol.com')).get()!;
    const listing = ctx.db
      .insert(listings)
      .values({ productId: product.id, storeId: store.id, url: urlOf(SIX), title })
      .returning()
      .get();
    ctx.db
      .insert(pricePoints)
      .values([
        { listingId: listing.id, observedAt: new Date(Date.now() - 2e8), priceCents: 879 },
        {
          listingId: listing.id,
          observedAt: new Date(Date.now() - 1e8),
          priceCents: 1999,
          source: 'manual',
        },
      ]) // prettier-ignore
      .run();
    return { product, listing };
  }
  const prices = (ctx: Ctx) =>
    ctx.db
      .select()
      .from(pricePoints)
      .all()
      .map((p) => p.priceCents);

  it('removes prices read for another version, once', async () => {
    const ctx = makeCtx(web());
    const { product, listing } = misread(ctx, FRESH_GROUP);
    await checkListing(ctx, listing);
    expect(prices(ctx)).toEqual([1999, 1886]);
    expect(productDetail(ctx, product.id, me(ctx))!.verdict.allTimeLow).toBe(314);
    const row = () => ctx.db.select().from(listings).where(eq(listings.id, listing.id)).get()!;
    expect(row()).toMatchObject({ title: SIX.name, packCount: 6 });

    await checkListing(ctx, row());
    expect(prices(ctx)).toEqual([1999, 1886]);
  });

  it('does not report the correction as a price drop', async () => {
    const ctx = makeCtx(web());
    const { product, listing } = misread(ctx, FRESH_GROUP);
    ctx.db.delete(pricePoints).where(eq(pricePoints.source, 'manual')).run();
    createDefaultAlerts(ctx, me(ctx), product.id, 500);
    ctx.db
      .insert(alerts)
      .values({ userId: me(ctx), productId: product.id, kind: 'any_change' })
      .run();
    await checkListing(ctx, listing);
    expect(prices(ctx)).toEqual([1886]);
    const sent = ctx.db.select().from(notifications).all();
    // Not "all-time low" or "from 8.79 to …": only that the real price is below the target.
    expect(sent.map((n) => `${n.title} ${n.body}`).join(' ')).not.toMatch(
      /8[.,]79|1[.,]47|all-time/i,
    );
    expect(sent.some((n) => /3[.,]14/.test(n.body))).toBe(true);
  });

  it('leaves the history of a listing that was read right alone', async () => {
    const ctx = makeCtx(web());
    const { listing } = misread(ctx, SIX.name);
    await checkListing(ctx, listing);
    expect(prices(ctx)).toEqual([879, 1999, 1886]);
    expect(ctx.db.select().from(notifications).all()).toHaveLength(0);
  });
});
