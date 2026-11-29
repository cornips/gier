import { describe, expect, it } from 'vitest';
import { fingerprintFromTitle } from '@gier/core';
import { aiCalls, listings, products, stores } from '@gier/db';
import { createApp } from '../src/app';
import { defaultUser, follow } from '../src/services/users';
import { makeCtx } from './helpers';

const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

function setup(now = new Date('2026-11-29T12:00:00Z')) {
  const ctx = makeCtx({}, { now: () => now });
  const [product] = ctx.db
    .insert(products)
    .values({ name: 'Syoss Max Hold', fingerprint: fingerprintFromTitle('Syoss Max Hold 300 ml') })
    .returning()
    .all();
  follow(ctx, defaultUser(ctx).id, product!.id);
  const store = ctx.db
    .select()
    .from(stores)
    .all()
    .find((s) => s.domain === 'kruidvat.nl')!;
  const [listing] = ctx.db
    .insert(listings)
    .values({
      productId: product!.id,
      storeId: store.id,
      url: 'https://www.kruidvat.nl/p/1',
      lastError: 'blocked',
    })
    .returning()
    .all();
  return { ctx, app: createApp(ctx), product: product!, listing: listing! };
}

describe('manual price for a shop that blocks Gier', () => {
  it('counts as a price with its deal, marked as entered by the user', async () => {
    const { app, listing } = setup();
    const res = await app.request(
      `/gier/api/listings/${listing.id}/manual-price`,
      json({ priceCents: 799, promotion: 'Got2b en Syoss 1+1 gratis', inStock: true }),
    );
    expect(res.status).toBe(200);
    const detail = (await res.json()) as {
      lowestCents: number;
      listings: { id: number; priceCents: number; unitPriceCents: number; manualPrice: boolean }[];
    };
    const l = detail.listings.find((x) => x.id === listing.id)!;
    expect(l).toMatchObject({ priceCents: 799, unitPriceCents: 400, manualPrice: true });
  });

  it('refuses a deal it cannot read', async () => {
    const { app, listing } = setup();
    const res = await app.request(
      `/gier/api/listings/${listing.id}/manual-price`,
      json({ priceCents: 799, promotion: 'superkoopje' }),
    );
    expect(res.status).toBe(400);
  });
});

describe('costs per month', () => {
  it('shows one month at a time with all-time totals and the months to page through', async () => {
    const { ctx, app, product } = setup();
    const call = (at: string, eur: number) => ({
      productId: product.id,
      userId: defaultUser(ctx).id,
      purpose: 'advice' as const,
      model: 'm',
      inputTokens: 100,
      outputTokens: 50,
      costUsd: eur * 1.08,
      costEur: eur,
      createdAt: new Date(at),
    });
    ctx.db
      .insert(aiCalls)
      .values([call('2026-10-10T10:00:00Z', 0.02), call('2026-11-05T10:00:00Z', 0.01)])
      .run();
    const now = (await (await app.request('/gier/api/costs')).json()) as {
      month: string;
      months: string[];
      current: boolean;
      brave: boolean;
      perProduct: { eur: number; totalEur: number }[];
    };
    expect(now).toMatchObject({
      month: '2026-11',
      current: true,
      months: ['2026-10', '2026-11'],
      brave: false,
    });
    expect(now.perProduct[0]).toMatchObject({ eur: 0.01, totalEur: 0.03 });
    const oct = (await (await app.request('/gier/api/costs?month=2026-10')).json()) as typeof now;
    expect(oct).toMatchObject({ month: '2026-10', current: false });
    expect(oct.perProduct[0]!.eur).toBeCloseTo(0.02);
  });
});
