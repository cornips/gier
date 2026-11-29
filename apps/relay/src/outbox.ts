import { DurableObject } from 'cloudflare:workers';
import type { Bindings, Deps } from './env';
import { dataKeys } from './keys';
import { OutboxCore, type OutboxItem, type Sql } from './outbox-core';
import { Store } from './store';
import { Telegram } from './telegram';

/**
 * One outbox per bot (ADR-016): Telegram's limits apply to the bot as a whole, so a single Durable
 * Object coordinates every send. Its SQLite storage keeps the queue across restarts; an alarm
 * drains it at the pace the limits allow. A few dozen messages per second is far below what one
 * Durable Object handles.
 */
export class Outbox extends DurableObject<Bindings> {
  private readonly core: OutboxCore;

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    const deps: Deps = {
      env,
      now: () => new Date(),
      fetch: (input, init) => fetch(input, init),
      defer: (p) => ctx.waitUntil(p),
    };
    const telegram = new Telegram(deps);
    const store = new Store(env.DB);
    this.core = new OutboxCore({
      sql: ctx.storage.sql as unknown as Sql,
      now: () => Date.now(),
      send: async (chatEnc, html, keyboard) => {
        const keys = await dataKeys(env.DATA_KEY);
        await telegram.send(await keys.decrypt(chatEnc), html, keyboard);
      },
      gone: async (chatHash) => {
        await store.deleteLinksForChat(chatHash);
      },
      log: (message, data) => console.log(message, data ?? {}),
    });
  }

  /** Queues messages and makes sure the alarm runs. */
  async enqueue(items: OutboxItem[]): Promise<number> {
    const n = this.core.enqueue(items);
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > Date.now()) await this.ctx.storage.setAlarm(Date.now());
    return n;
  }

  async size(): Promise<number> {
    return this.core.size();
  }

  override async alarm(): Promise<void> {
    try {
      const next = await this.core.run();
      if (next !== null) await this.ctx.storage.setAlarm(next);
    } catch (e) {
      // Never let the alarm die with messages still queued.
      console.error('outbox run failed', e);
      await this.ctx.storage.setAlarm(Date.now() + 10_000);
    }
  }
}
