import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fingerprintFromTitle } from '@gier/core';
import { listings, pricePoints, products, stores } from '@gier/db';
import { createApp } from '../src/app';
import { Hooks } from '../src/plugins/hooks';
import { loadPlugins } from '../src/plugins/loader';
import { APP_VERSION } from '../src/version';
import { AiUnavailable, callClaude } from '../src/services/ai';
import { recordObservation } from '../src/services/checker';
import { loadSeries } from '../src/services/products';
import { asUser, defaultUser, follow } from '../src/services/users';
import { makeCtx } from './helpers';

const silent = () => {};

describe('hooks', () => {
  it('keeps going when a handler throws', async () => {
    const hooks = new Hooks(silent);
    const seen: number[] = [];
    hooks.on('user.created', () => {
      throw new Error('boom');
    });
    hooks.on('user.created', (p) => void seen.push(p.userId));
    await hooks.emit('user.created', { userId: 7, email: null });
    expect(seen).toEqual([7]);
  });

  it('chains filters and keeps the value when one fails', async () => {
    const hooks = new Hooks(silent);
    hooks.filter('ai.allow', () => {
      throw new Error('boom');
    });
    hooks.filter('ai.allow', async (v, a) => (a.estimateEur > 1 ? 'too_much' : v));
    const args = { userId: 1, productId: null, purpose: 'advice', estimateEur: 2 };
    expect(await hooks.apply('ai.allow', true, args)).toBe('too_much');
    expect(await hooks.apply('ai.allow', true, { ...args, estimateEur: 0.1 })).toBe(true);
  });

  it('skips asynchronous answers to a synchronous filter', () => {
    const hooks = new Hooks(silent);
    const since = new Date('2026-01-01');
    hooks.filter('history.since', async () => since);
    expect(hooks.applySync('history.since', null, { userId: 1, productId: 1 })).toBeNull();
    hooks.filter('history.since', () => since);
    expect(hooks.applySync('history.since', null, { userId: 1, productId: 1 })).toBe(since);
  });
});

function pluginFolder(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'gier-plugins-'));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

const DEMO = `
export default (gier) => {
  gier.routes.get('/hello', (c) =>
    c.json({ hello: c.get('user').id, name: gier.name, version: gier.version }),
  );
  gier.routes.get('/view/:id', (c) => {
    const view = gier.products.view(Number(c.req.param('id')));
    return view ? c.json(view) : c.json({ error: 'not_found' }, 404);
  });
  gier.hooks.filter('ai.allow', () => 'no_credit');
  gier.ui((user) => ({
    nav: [
      { path: '/overview', label: { en: 'Demo', nl: 'Demo' }, icon: 'rocket' },
      { path: 'money', label: { en: 'Money' }, icon: 'wallet', replaces: 'costs' },
      { path: 'nope', label: { en: 'Nope' }, replaces: 'settings' },
    ],
    entry: 'app.js',
    slots: ['product.history', 'nowhere'],
    actions: [
      { id: 'contact', place: 'app.info', label: 'demo.contact', icon: 'message',
        form: { title: 't', submit: 's', success: 'ok', error: 'err', post: '/contact',
          fields: [{ name: 'message', type: 'text', label: 'm', minLength: 3 }] } },
      { id: 'elsewhere', place: 'nowhere', label: 'x', form: { post: '/x', fields: [] } },
      { id: 'BAD ID', place: 'app.info', label: 'x', form: { post: '/x', fields: [] } },
    ],
    messages: { en: { 'reason.no_credit': 'No credit left' } },
  }));
};
`;

describe('plugins', () => {
  it('loads a plugin folder: routes, screens and static files', async () => {
    const dir = pluginFolder({
      'demo/index.mjs': DEMO,
      'demo/public/app.js': 'export function mount() {}',
      'Bad Name/index.mjs': 'export default () => {}',
      'broken/index.mjs': 'export default () => { throw new Error("nope"); }',
    });
    const ctx = makeCtx({});
    const errors = vi.spyOn(console, 'error').mockImplementation(silent);
    const warns = vi.spyOn(console, 'warn').mockImplementation(silent);
    vi.spyOn(console, 'log').mockImplementation(silent);
    const plugins = await loadPlugins(ctx, dir);
    expect(plugins.map((p) => p.name)).toEqual(['demo']);
    expect(errors).toHaveBeenCalled();
    expect(warns).toHaveBeenCalled();
    vi.restoreAllMocks();

    const app = createApp(ctx, plugins);
    const list = await (await app.request('/gier/api/plugins')).json();
    expect(list).toEqual([
      {
        name: 'demo',
        nav: [
          { path: 'overview', label: { en: 'Demo', nl: 'Demo' }, icon: 'puzzle' },
          { path: 'money', label: { en: 'Money' }, icon: 'wallet', replaces: 'costs' },
          { path: 'nope', label: { en: 'Nope' }, icon: 'puzzle' },
        ],
        entry: '/gier/plugins/demo/app.js',
        slots: ['product.history'],
        actions: [
          {
            id: 'contact',
            place: 'app.info',
            label: 'demo.contact',
            icon: 'message',
            form: {
              title: 't',
              submit: 's',
              success: 'ok',
              error: 'err',
              post: '/plugins/demo/contact',
              fields: [{ name: 'message', type: 'text', label: 'm', minLength: 3 }],
            },
          },
        ],
        messages: { en: { 'reason.no_credit': 'No credit left' } },
      },
    ]);
    const hello = await (await app.request('/gier/api/plugins/demo/hello')).json();
    expect(hello).toEqual({ hello: defaultUser(ctx).id, name: 'demo', version: APP_VERSION });
    const [product] = ctx.db
      .insert(products)
      .values({ name: 'Kettle', fingerprint: fingerprintFromTitle('Weber kettle 57 cm') })
      .returning()
      .all();
    const view = (await (
      await app.request(`/gier/api/plugins/demo/view/${product!.id}`)
    ).json()) as {
      name: string;
      alertRules: unknown[];
    };
    expect(view.name).toBe('Kettle');
    expect((await app.request('/gier/api/plugins/demo/view/999')).status).toBe(404);
    const file = await app.request('/gier/plugins/demo/app.js');
    expect(file.status).toBe(200);
    expect(await file.text()).toContain('mount');
    expect((await app.request('/gier/plugins/demo/missing.js')).status).toBe(404);
  });

  it('without a plugin folder there is nothing to load', async () => {
    const ctx = makeCtx({});
    expect(await loadPlugins(ctx, join(tmpdir(), 'gier-no-such-folder'))).toEqual([]);
    const app = createApp(ctx);
    expect(await (await app.request('/gier/api/plugins')).json()).toEqual([]);
  });

  it('lets a plugin decline an AI call before anything is sent', async () => {
    const ctx = makeCtx({}, { env: { ANTHROPIC_API_KEY: 'test' } });
    const sent = vi.fn();
    ctx.http = (async (input: string | URL | Request) => {
      if (String(input).includes('ecb.europa.eu'))
        return new Response(`<Cube currency='USD' rate='1.1500'/>`);
      sent();
      return new Response('{}');
    }) as typeof fetch;
    ctx.hooks = new Hooks(silent);
    const asked: unknown[] = [];
    ctx.hooks.filter('ai.allow', (_v, args) => {
      asked.push(args);
      return 'no_credit';
    });
    const user = defaultUser(ctx);
    const call = asUser(user.id, () =>
      callClaude(ctx, {
        productId: null,
        purpose: 'fingerprint',
        system: 's',
        prompt: 'p',
        maxTokens: 10,
      }),
    );
    await expect(call).rejects.toEqual(new AiUnavailable('no_credit'));
    expect(sent).not.toHaveBeenCalled();
    expect(asked).toEqual([
      expect.objectContaining({ userId: user.id, productId: null, purpose: 'fingerprint' }),
    ]);
  });

  it('tells plugins about stored prices and can narrow the history someone sees', () => {
    const t0 = new Date('2026-11-01T12:00:00Z');
    let now = t0;
    const ctx = makeCtx({}, { now: () => now });
    ctx.hooks = new Hooks(silent);
    const recorded: { changed: boolean; priceCents: number }[] = [];
    ctx.hooks.on('price.recorded', (p) => void recorded.push(p));
    const [product] = ctx.db
      .insert(products)
      .values({ name: 'Syoss', fingerprint: fingerprintFromTitle('Syoss Max Hold 300 ml') })
      .returning()
      .all();
    const user = defaultUser(ctx);
    follow(ctx, user.id, product!.id);
    const store = ctx.db.select().from(stores).all()[0]!;
    const [listing] = ctx.db
      .insert(listings)
      .values({ productId: product!.id, storeId: store.id, url: 'https://x.test/p' })
      .returning()
      .all();
    const offer = { priceCents: 499, availability: 'in_stock' } as Parameters<
      typeof recordObservation
    >[2];
    recordObservation(ctx, listing!, offer);
    now = new Date('2026-11-20T12:00:00Z');
    recordObservation(ctx, listing!, { ...offer, priceCents: 449 });
    expect(recorded.map((r) => [r.changed, r.priceCents])).toEqual([
      [true, 499],
      [true, 449],
    ]);
    expect(ctx.db.select().from(pricePoints).all()).toHaveLength(2);

    const all = loadSeries(ctx, product!, user.id)[0]!.points;
    expect(all).toHaveLength(2);
    ctx.hooks.filter('history.since', () => new Date('2026-11-10T00:00:00Z'));
    const recent = loadSeries(ctx, product!, user.id)[0]!.points;
    expect(recent.map((p) => p.priceCents)).toEqual([449]);
    // Public views (no viewer) are not narrowed.
    expect(loadSeries(ctx, product!, null)[0]!.points).toHaveLength(2);
  });
});
