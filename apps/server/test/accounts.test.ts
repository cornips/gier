import { afterEach, describe, expect, it } from 'vitest';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { fingerprintFromTitle } from '@gier/core';
import {
  alerts,
  listings,
  notifications,
  pricePoints,
  products,
  pushSubscriptions,
  storeSessions,
  stores,
  users,
  watches,
} from '@gier/db';
import { createApp } from '../src/app';
import { encrypt } from '../src/lib/crypto';
import { checkListing } from '../src/services/checker';
import { forgetAccessKeys } from '../src/services/identity';
import { notify } from '../src/services/notify';
import { applyOwnersFile } from '../src/services/owners';
import { productDetail } from '../src/services/products';
import { saveSession } from '../src/services/store-sessions';
import { defaultUser, ensureUser, follow } from '../src/services/users';
import { makeCtx, productPage } from './helpers';

const TEAM = 'gier-test.cloudflareaccess.com';
const AUD = 'aud-tag-of-the-gier-app';

/** A stand-in for Cloudflare Access: signs tokens and serves its public keys. */
function fakeAccess() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const token = (
    claims: Record<string, unknown>,
    o: { key?: KeyObject; kid?: string } = {},
  ): string => {
    const enc = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const head = enc({ alg: 'RS256', kid: o.kid ?? 'k1', typ: 'JWT' });
    const body = enc({
      iss: `https://${TEAM}`,
      aud: [AUD],
      iat: now,
      nbf: now,
      exp: now + 3600,
      ...claims,
    });
    const sig = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), o.key ?? privateKey);
    return `${head}.${body}.${sig.toString('base64url')}`;
  };
  return { jwk, token, otherKey: other };
}

function setup(env: Record<string, string> = {}, web = {}) {
  const access = fakeAccess();
  const ctx = makeCtx(web, {
    env: {
      GIER_AUTH: 'cloudflare-access',
      CF_ACCESS_TEAM_DOMAIN: TEAM,
      CF_ACCESS_AUD: AUD,
      ...env,
    },
  });
  const http = ctx.http;
  ctx.http = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `https://${TEAM}/cdn-cgi/access/certs`)
      return Response.json({ keys: [access.jwk] });
    return http(input, init);
  }) as typeof fetch;
  const app = createApp(ctx);
  const as = (email: string) => ({
    'cf-access-jwt-assertion': access.token({ email }),
    'content-type': 'application/json',
  });
  const call = (email: string, path: string, init: RequestInit = {}) =>
    app.request(`/gier/api${path}`, { ...init, headers: { ...as(email), ...init.headers } });
  return { ctx, app, access, as, call };
}

const sony = fingerprintFromTitle('Sony WH-1000XM6 koptelefoon', 'Sony');
const newProduct = (name = 'Sony WH-1000XM6 koptelefoon') =>
  JSON.stringify({
    name,
    fingerprint: { ...sony, title: name },
    discover: false,
    targetPriceCents: 29900,
  });

afterEach(() => forgetAccessKeys());

describe('signing in with Cloudflare Access (ADR-017)', () => {
  it('accepts a valid Access token and creates the user on first use', async () => {
    const { ctx, call } = setup();
    const res = await call('Ann@Example.com', '/me');
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ email: 'ann@example.com', accounts: true });
    expect(
      ctx.db
        .select()
        .from(users)
        .all()
        .map((u) => u.subject),
    ).toContain('ann@example.com');
  });

  it('does not trust the plain email header', async () => {
    const { app } = setup();
    const res = await app.request('/gier/api/products', {
      headers: { 'cf-access-authenticated-user-email': 'ann@example.com' },
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: 'auth_required' });
  });

  it('rejects forged, foreign, expired and service tokens', async () => {
    const { app, access } = setup();
    const get = (token: string) =>
      app.request('/gier/api/products', { headers: { 'cf-access-jwt-assertion': token } });
    const forged = access.token({ email: 'ann@example.com' }, { key: access.otherKey });
    expect((await get(forged)).status).toBe(403);
    expect((await get(access.token({ email: 'a@x.nl', aud: ['another-app'] }))).status).toBe(403);
    expect((await get(access.token({ email: 'a@x.nl', iss: 'https://evil.example' }))).status).toBe(
      403,
    );
    const expired = await get(
      access.token({ email: 'a@x.nl', exp: Math.floor(Date.now() / 1000) - 600 }),
    );
    // An expired session just means: sign in again.
    expect(expired.status).toBe(401);
    expect((await get(access.token({ common_name: 'service-token' }))).status).toBe(403);
    expect((await get('not.a.token')).status).toBe(403);
  });

  it('reads the token from the CF_Authorization cookie too, and keeps health open', async () => {
    const { app, access } = setup();
    const res = await app.request('/gier/api/me', {
      headers: { cookie: `other=1; CF_Authorization=${access.token({ email: 'a@x.nl' })}` },
    });
    expect(res.status).toBe(200);
    expect((await app.request('/gier/api/health')).status).toBe(200);
  });

  it('needs the team domain and audience', () => {
    expect(() => makeCtx({}, { env: { GIER_AUTH: 'cloudflare-access' } })).toThrow(/CF_ACCESS/);
  });
});

describe('own products, shared prices', () => {
  it('shows people only what they follow', async () => {
    const { call } = setup();
    const created = await call('ann@x.nl', '/products', { method: 'POST', body: newProduct() });
    expect(created.status).toBe(201);
    const { product } = (await created.json()) as { product: { id: number } };

    expect(await (await call('ann@x.nl', '/products')).json()).toHaveLength(1);
    expect(await (await call('bob@x.nl', '/products')).json()).toEqual([]);
    for (const [method, path] of [
      ['GET', `/products/${product.id}`],
      ['PATCH', `/products/${product.id}`],
      ['POST', `/products/${product.id}/check`],
      ['GET', `/products/${product.id}/export.csv`],
      ['PUT', `/products/${product.id}/alerts`],
    ] as const) {
      const res = await call('bob@x.nl', path, {
        method,
        body: method === 'GET' ? undefined : '[]',
      });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect(await (await call('bob@x.nl', '/search?q=sony')).json()).toEqual({ followed: [] });
    expect(
      (await (await call('ann@x.nl', '/search?q=sony')).json()) as { followed: unknown[] },
    ).toMatchObject({ followed: [{ id: product.id }] });
  });

  it('suggests a product someone already follows, and only lets you follow it with the token', async () => {
    const top = 'https://www.coolblue.nl/product/1/sony-wh-1000xm6.html';
    const { ctx, call } = setup({}, {});
    ctx.http = ((orig) =>
      (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url.startsWith('http://searx.test/search'))
          return Response.json({
            results: [{ url: top, title: 'Sony WH-1000XM6 koptelefoon', content: '' }],
          });
        return orig(input, init);
      }) as typeof fetch)(ctx.http);
    const created = await call('ann@x.nl', '/products', { method: 'POST', body: newProduct() });
    const { product } = (await created.json()) as { product: { id: number } };

    const proposal = (await (
      await call('bob@x.nl', '/discovery/fingerprint', {
        method: 'POST',
        body: JSON.stringify({ query: 'sony wh-1000xm6' }),
      })
    ).json()) as { existing: { id: number; name: string; token: string; following: boolean }[] };
    expect(proposal.existing).toEqual([
      expect.objectContaining({ id: product.id, following: false, token: expect.any(String) }),
    ]);
    // Nothing tells who follows it.
    expect(JSON.stringify(proposal)).not.toContain('ann@');

    const followIt = (token: string) =>
      call('bob@x.nl', `/products/${product.id}/follow`, {
        method: 'POST',
        body: JSON.stringify({ token }),
      });
    expect((await followIt('guess')).status).toBe(404);
    // Ann's token is hers.
    const annToken = (
      (await (
        await call('ann@x.nl', '/discovery/fingerprint', {
          method: 'POST',
          body: JSON.stringify({ query: 'sony wh-1000xm6' }),
        })
      ).json()) as { existing: { token: string }[] }
    ).existing[0]!.token;
    expect((await followIt(annToken)).status).toBe(404);
    expect((await followIt(proposal.existing[0]!.token)).status).toBe(201);

    const bob = ctx.db.select().from(users).where(eq(users.subject, 'bob@x.nl')).get()!;
    const ann = ctx.db.select().from(users).where(eq(users.subject, 'ann@x.nl')).get()!;
    // Same product, own settings: Ann's target price is not Bob's.
    expect(productDetail(ctx, product.id, ann.id)!.targetPriceCents).toBe(29900);
    expect(productDetail(ctx, product.id, bob.id)!.targetPriceCents).toBeNull();
    expect(ctx.db.select().from(products).all()).toHaveLength(1);
    expect(
      ctx.db
        .select()
        .from(alerts)
        .where(eq(alerts.userId, bob.id))
        .all()
        .map((a) => a.kind),
    ).toEqual(expect.arrayContaining(['all_time_low', 'fake_discount']));

    // Archiving is per person.
    await call('bob@x.nl', `/products/${product.id}`, {
      method: 'PATCH',
      body: JSON.stringify({ archived: true }),
    });
    expect(await (await call('bob@x.nl', '/products')).json()).toEqual([]);
    expect(await (await call('ann@x.nl', '/products')).json()).toHaveLength(1);
  });

  it('keeps notifications, push devices and discovery runs personal', async () => {
    const { ctx, call } = setup();
    const ann = ensureUser(ctx, 'ann@x.nl', 'ann@x.nl');
    await notify(ctx, ann.id, { kind: 'deal', title: 'For Ann', body: 'B' });
    expect(await (await call('bob@x.nl', '/notifications')).json()).toEqual([]);
    await call('bob@x.nl', '/notifications/read', { method: 'POST', body: '{}' });
    expect(ctx.db.select().from(notifications).get()!.readAt).toBeNull();

    const sub = { endpoint: 'https://push.example/1', keys: { p256dh: 'k', auth: 'a' } };
    await call('ann@x.nl', '/push/subscribe', { method: 'POST', body: JSON.stringify(sub) });
    await call('bob@x.nl', '/push/subscribe', { method: 'POST', body: JSON.stringify(sub) });
    // The same device signed in as Bob now: it belongs to Bob.
    const rows = ctx.db.select().from(pushSubscriptions).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.userId).not.toBe(ann.id);

    const run = (await (
      await call('ann@x.nl', '/discovery', {
        method: 'POST',
        body: JSON.stringify({ query: 'cadeau voor bob', fingerprint: sony }),
      })
    ).json()) as { runId: number };
    expect((await call('bob@x.nl', `/discovery/${run.runId}`)).status).toBe(404);
    expect((await call('ann@x.nl', `/discovery/${run.runId}`)).status).toBe(200);
  });

  it('sends installation channels only to their owner', async () => {
    const { ctx } = setup({ NTFY_URL: 'https://ntfy.test/gier', GIER_CHANNELS_OWNER: 'Ann@x.nl' });
    const posted: string[] = [];
    const http = ctx.http;
    ctx.http = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith('https://ntfy.test')) {
        posted.push(String(init?.body));
        return new Response('ok');
      }
      return http(input, init);
    }) as typeof fetch;
    const ann = ensureUser(ctx, 'ann@x.nl', 'ann@x.nl');
    const bob = ensureUser(ctx, 'bob@x.nl', 'bob@x.nl');
    await notify(ctx, ann.id, { kind: 'deal', title: 'A', body: 'for ann', urgent: true });
    await notify(ctx, bob.id, { kind: 'deal', title: 'B', body: 'for bob', urgent: true });
    expect(posted).toEqual(['for ann']);
  });
});

describe('store logins are personal', () => {
  it('reads a login store once per login and shows each price only to its user', async () => {
    const page = 'https://www.sligro.nl/p/123/koffie';
    const web = {
      [page]: () => productPage({ name: 'Douwe Egberts koffie 1 kg', price: 9.99 }),
    };
    const { ctx } = setup({}, web);
    // The fake web answers by cookie: Ann has a business price, Bob a different one.
    const fetchImpl = ctx.fetcher;
    const original = fetchImpl.get.bind(fetchImpl);
    fetchImpl.get = (async (url: string, o: { cookie?: string } = {}) => {
      const res = await original(url, o);
      if (!res.ok || !o.cookie) return res;
      const price = o.cookie.includes('ann') ? 8.49 : 9.25;
      return { ...res, html: productPage({ name: 'Douwe Egberts koffie 1 kg', price }) };
    }) as typeof fetchImpl.get;

    const sligro = ctx.db.select().from(stores).where(eq(stores.domain, 'sligro.nl')).get()!;
    ctx.db.update(stores).set({ requiresLogin: true }).where(eq(stores.id, sligro.id)).run();
    const ann = ensureUser(ctx, 'ann@x.nl', 'ann@x.nl');
    const bob = ensureUser(ctx, 'bob@x.nl', 'bob@x.nl');
    const carl = ensureUser(ctx, 'carl@x.nl', 'carl@x.nl');
    const product = ctx.db
      .insert(products)
      .values({
        name: 'Douwe Egberts koffie 1 kg',
        fingerprint: fingerprintFromTitle('Douwe Egberts koffie 1 kg'),
      })
      .returning()
      .get();
    for (const u of [ann, bob, carl]) follow(ctx, u.id, product.id);
    const listing = ctx.db
      .insert(listings)
      .values({ productId: product.id, storeId: sligro.id, url: page })
      .returning()
      .get();
    const cookie = (v: string) => [{ name: 'sid', value: v, domain: '.sligro.nl' }];
    saveSession(ctx, ann.id, sligro.id, cookie('ann'));
    saveSession(ctx, bob.id, sligro.id, cookie('bob'));

    const out = await checkListing(ctx, listing);
    expect(out.status).toBe('changed');
    // Sligro shows prices without VAT; Gier adds it (ADR-013).
    const points = ctx.db.select().from(pricePoints).all();
    expect(points.map((p) => [p.userId, p.priceCents]).sort()).toEqual(
      [
        [ann.id, 1027],
        [bob.id, 1119],
      ].sort(),
    );
    expect(productDetail(ctx, product.id, ann.id)!.lowestCents).toBe(1027);
    expect(productDetail(ctx, product.id, bob.id)!.lowestCents).toBe(1119);
    // No login, no price: Carl sees neither of theirs.
    expect(productDetail(ctx, product.id, carl.id)!.lowestCents).toBeNull();
    // Logins are stored per user, encrypted.
    expect(ctx.db.select().from(storeSessions).all()).toHaveLength(2);
    expect(JSON.stringify(ctx.db.select().from(storeSessions).all())).not.toContain('"ann"');
  });

  it('asks only the user whose login broke to log in again', async () => {
    const page = 'https://www.makro.nl/p/9';
    const { ctx } = setup({}, {});
    const makro = ctx.db.select().from(stores).where(eq(stores.domain, 'makro.nl')).get()!;
    ctx.db.update(stores).set({ requiresLogin: true }).where(eq(stores.id, makro.id)).run();
    const ann = ensureUser(ctx, 'ann@x.nl', 'ann@x.nl');
    const bob = ensureUser(ctx, 'bob@x.nl', 'bob@x.nl');
    const product = ctx.db
      .insert(products)
      .values({ name: 'Koffie', fingerprint: fingerprintFromTitle('Koffie') })
      .returning()
      .get();
    follow(ctx, ann.id, product.id);
    follow(ctx, bob.id, product.id);
    const listing = ctx.db
      .insert(listings)
      .values({ productId: product.id, storeId: makro.id, url: page })
      .returning()
      .get();
    ctx.db
      .insert(storeSessions)
      .values({
        userId: ann.id,
        storeId: makro.id,
        sessionEncrypted: encrypt('[]', ctx.env.GIER_SECRET),
        updatedAt: new Date(),
      })
      .run();
    for (let i = 0; i < 3; i += 1) await checkListing(ctx, listing);
    const inbox = ctx.db.select().from(notifications).all();
    expect(inbox.map((n) => [n.userId, n.kind])).toEqual([[ann.id, 'login']]);
  });
});

describe('handing over single-user products (owners.json)', () => {
  function legacyInstallation(env: Record<string, string> = {}) {
    const ctx = makeCtx({}, { env: { GIER_AUTH: 'header', ...env } });
    const legacy = defaultUser(ctx);
    const add = (name: string, target: number | null = null) => {
      const p = ctx.db
        .insert(products)
        .values({ name, fingerprint: fingerprintFromTitle(name) })
        .returning()
        .get();
      ctx.db
        .insert(watches)
        .values({ userId: legacy.id, productId: p.id, targetPriceCents: target })
        .run();
      ctx.db
        .insert(alerts)
        .values({ userId: legacy.id, productId: p.id, kind: 'all_time_low' })
        .run();
      return p;
    };
    return { ctx, legacy, add };
  }

  it('gives each product to its owners and the rest to one person, once', () => {
    const { ctx, legacy, add } = legacyInstallation();
    const sony = add('Sony WH-1000XM6', 29900);
    const deo = add('Rexona deo');
    const lego = add('LEGO Technic 42171');
    const whey = add('Whey Prote\u0069\u0308nepoeder Double Rich Chocolate'); // ï written as i + ¨
    const sligro = ctx.db.select().from(stores).where(eq(stores.domain, 'sligro.nl')).get()!;
    saveSession(ctx, legacy.id, sligro.id, []);
    ctx.db
      .insert(pushSubscriptions)
      .values({ userId: legacy.id, endpoint: 'https://push/1', p256dh: 'k', auth: 'a' })
      .run();
    ctx.db
      .insert(notifications)
      .values([
        { userId: legacy.id, productId: lego.id, kind: 'deal', title: 'Lego', body: '' },
        { userId: legacy.id, productId: null, kind: 'digest', title: 'Week', body: '' },
      ])
      .run();

    const dir = mkdtempSync(join(tmpdir(), 'gier-owners-'));
    const file = join(dir, 'owners.json');
    writeFileSync(
      file,
      JSON.stringify({
        owners: {
          'Ann@x.nl': [sony.id, 'rexona DEO'],
          'bob@x.nl': [sony.id, 'LEGO  Technic 42171 ', 'Does not exist'],
          'S.M.Carl@x.nl': ['whey proteïnepoeder double rich chocolate'],
        },
        rest: 'ann@x.nl',
      }),
    );
    const report = applyOwnersFile(ctx, file)!;
    expect(report.join('\n')).toContain('"Does not exist" not found');
    expect(existsSync(file)).toBe(false);
    expect(existsSync(join(dir, 'owners.applied.json'))).toBe(true);
    expect(applyOwnersFile(ctx, file)).toBeNull();

    const ann = ctx.db.select().from(users).where(eq(users.subject, 'ann@x.nl')).get()!;
    const bob = ctx.db.select().from(users).where(eq(users.subject, 'bob@x.nl')).get()!;
    const following = (userId: number) =>
      ctx.db
        .select()
        .from(watches)
        .where(eq(watches.userId, userId))
        .all()
        .map((w) => w.productId)
        .sort();
    expect(following(ann.id)).toEqual([sony.id, deo.id].sort());
    expect(following(bob.id)).toEqual([sony.id, lego.id].sort());
    expect(following(legacy.id)).toEqual([]);
    const carl = ctx.db.select().from(users).where(eq(users.subject, 's.m.carl@x.nl')).get()!;
    expect(following(carl.id)).toEqual([whey.id]);
    // Both owners keep the target price and alerts.
    expect(productDetail(ctx, sony.id, bob.id)!.targetPriceCents).toBe(29900);
    expect(ctx.db.select().from(alerts).where(eq(alerts.userId, bob.id)).all()).toHaveLength(2);
    // The store login, the loose notification and the language go to "rest"; Lego's to Bob.
    expect(
      ctx.db
        .select()
        .from(storeSessions)
        .all()
        .map((s) => s.userId),
    ).toEqual([ann.id]);
    const inbox = ctx.db.select().from(notifications).all();
    expect(inbox.find((n) => n.title === 'Lego')!.userId).toBe(bob.id);
    expect(inbox.find((n) => n.title === 'Week')!.userId).toBe(ann.id);
    // Devices register again for whoever uses them.
    expect(ctx.db.select().from(pushSubscriptions).all()).toEqual([]);
  });

  it('does nothing without accounts', () => {
    const ctx = makeCtx({});
    const dir = mkdtempSync(join(tmpdir(), 'gier-owners-'));
    const file = join(dir, 'owners.json');
    writeFileSync(file, JSON.stringify({ owners: {}, rest: 'ann@x.nl' }));
    expect(applyOwnersFile(ctx, file)![0]).toMatch(/accounts are off/);
    expect(existsSync(file)).toBe(true);
  });
});

describe('a login at a store without a login requirement', () => {
  it('reads the public page only for those without a login, and keeps the own price steady', async () => {
    const page = 'https://www.kruidvat.nl/p/77';
    const { ctx } = setup({}, { [page]: productPage({ name: 'Rexona deo', price: 4.99 }) });
    const original = ctx.fetcher.get.bind(ctx.fetcher);
    const reads: string[] = [];
    ctx.fetcher.get = (async (url: string, o: { cookie?: string } = {}) => {
      reads.push(o.cookie ? 'login' : 'public');
      const res = await original(url, o);
      return o.cookie ? { ...res, html: productPage({ name: 'Rexona deo', price: 3.99 }) } : res;
    }) as typeof ctx.fetcher.get;
    const kruidvat = ctx.db.select().from(stores).where(eq(stores.domain, 'kruidvat.nl')).get()!;
    const ann = ensureUser(ctx, 'ann@x.nl', 'ann@x.nl');
    const bob = ensureUser(ctx, 'bob@x.nl', 'bob@x.nl');
    const product = ctx.db
      .insert(products)
      .values({ name: 'Rexona deo', fingerprint: fingerprintFromTitle('Rexona deo') })
      .returning()
      .get();
    follow(ctx, ann.id, product.id);
    const listing = ctx.db
      .insert(listings)
      .values({ productId: product.id, storeId: kruidvat.id, url: page })
      .returning()
      .get();
    await checkListing(ctx, listing);
    saveSession(ctx, ann.id, kruidvat.id, [{ name: 'sid', value: 'ann', domain: '.kruidvat.nl' }]);
    reads.length = 0;
    // Only Ann follows it and she has a login: no public read.
    await checkListing(ctx, listing);
    expect(reads).toEqual(['login']);
    follow(ctx, bob.id, product.id);
    reads.length = 0;
    await checkListing(ctx, { ...listing, failStreak: 0 });
    expect(reads.sort()).toEqual(['login', 'public']);
    // Ann sees her own price, not the public one read after it.
    expect(productDetail(ctx, product.id, ann.id)!.lowestCents).toBe(399);
    expect(productDetail(ctx, product.id, bob.id)!.lowestCents).toBe(499);
  });
});
