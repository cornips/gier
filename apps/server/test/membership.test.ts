import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { fingerprintFromTitle } from '@gier/core';
import { listings, pricePoints, products, stores } from '@gier/db';
import { createApp } from '../src/app';
import { runDiscovery } from '../src/services/discovery';
import { productDetail } from '../src/services/products';
import { followAs, makeCtx, me } from './helpers';

const URL_BOL = 'https://www.bol.com/nl/nl/p/dove-extra-fresh-6-x-150-ml/9300000137710699/';
const NAME = 'Dove Men+Care Extra Fresh - 6 x 150 ml';
/** Sold by bol, below the free delivery limit. */
const page = `<script type="application/ld+json">${JSON.stringify({
  '@type': 'Product',
  name: NAME,
  brand: 'Dove',
  offers: {
    '@type': 'Offer',
    price: '18.86',
    priceCurrency: 'EUR',
    availability: 'InStock',
    seller: { '@type': 'Organization', name: 'bol' },
    shippingDetails: { shippingRate: { value: 2.99, currency: 'EUR' } },
  },
})}</script>`;

function setup() {
  const ctx = makeCtx({ [URL_BOL]: page }, { searx: [{ url: URL_BOL, title: NAME }] });
  const fingerprint = fingerprintFromTitle('Dove Men+Care Extra Fresh 150 ml', 'Dove');
  const product = ctx.db
    .insert(products)
    .values({ name: fingerprint.title, brand: 'Dove', fingerprint })
    .returning()
    .get();
  followAs(ctx, product.id);
  const app = createApp(ctx);
  const bol = ctx.db.select().from(stores).where(eq(stores.domain, 'bol.com')).get()!;
  const select = (loyaltyCard: boolean) =>
    app.request(`/gier/api/stores/${bol.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ loyaltyCard }),
    });
  return { ctx, app, bol, product, fingerprint, select };
}

describe('bol Select', () => {
  it('is offered at bol, and not at stores without a membership', async () => {
    const { app } = setup();
    const rows = (await (await app.request('/gier/api/stores')).json()) as {
      domain: string;
      membership: unknown;
    }[];
    expect(rows.filter((r) => r.membership)).toMatchObject([
      { domain: 'bol.com', membership: { name: 'bol Select', freeShipping: true } },
    ]);
  });

  it('leaves out delivery costs, in the history too, and brings them back without it', async () => {
    const { ctx, bol, product, select } = setup();
    const listing = ctx.db
      .insert(listings)
      .values({ productId: product.id, storeId: bol.id, url: URL_BOL, packCount: 6 })
      .returning()
      .get();
    ctx.db
      .insert(pricePoints)
      .values([
        {
          listingId: listing.id,
          observedAt: new Date(Date.now() - 3e8),
          priceCents: 1639,
          shippingCents: 299,
        },
        {
          listingId: listing.id,
          observedAt: new Date(Date.now() - 1e8),
          priceCents: 1886,
          shippingCents: 299,
        },
      ]) // prettier-ignore
      .run();
    const view = () => {
      const d = productDetail(ctx, product.id, me(ctx))!;
      const { unitPriceCents, shippingCents } = d.listings[0]!;
      return { unitPriceCents, shippingCents, low: d.verdict.allTimeLow };
    };
    expect(view()).toEqual({ unitPriceCents: 364, shippingCents: 299, low: 323 });
    await select(true);
    expect(view()).toEqual({ unitPriceCents: 314, shippingCents: 0, low: 273 });
    await select(false);
    expect(view()).toEqual({ unitPriceCents: 364, shippingCents: 299, low: 323 });
  });

  it('counts while searching for stores', async () => {
    const { ctx, product, fingerprint, select } = setup();
    const search = async () =>
      (
        await runDiscovery(ctx, 0, {
          productId: null,
          query: product.name,
          fingerprint,
          follow: false,
          useAi: false,
          userId: me(ctx),
        })
      )[0];
    expect(await search()).toMatchObject({ unitPriceCents: 364, shippingCents: 299 });
    await select(true);
    expect(await search()).toMatchObject({ unitPriceCents: 314, shippingCents: 0 });
  });
});
