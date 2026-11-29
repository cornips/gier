/**
 * Extension points for plugins (docs/plugins.md). Events tell a plugin what happened; filters let a
 * plugin adjust a value Gier is about to use. Without plugins, events go nowhere and every filter
 * returns the value it was given.
 *
 * A plugin that throws never breaks Gier: the error is logged, events carry on to the next handler
 * and a filter keeps the value it had before that handler.
 */

export interface HookEvents {
  /** A person signed in for the first time (with accounts) or the default user was created. */
  'user.created': { userId: number; email: string | null };
  /** A signed-in person used the app; at most once an hour per person. */
  'user.active': { userId: number; at: Date };
  /** A price was stored for a listing (a change, or the daily heartbeat). */
  'price.recorded': {
    listingId: number;
    productId: number;
    /** Whose store login read it (ADR-017); null = public price. */
    userId: number | null;
    priceCents: number;
    changed: boolean;
    at: Date;
  };
  /** An AI call finished and its cost was logged (ADR-009). */
  'ai.completed': {
    callId: number;
    userId: number | null;
    productId: number | null;
    purpose: string;
    costEur: number;
  };
}

export interface HookFilters {
  /**
   * May this AI call run? Return `true`, or a short reason code to decline it. Runs after Gier's own
   * budget checks passed.
   */
  'ai.allow': {
    value: true | string;
    args: { userId: number | null; productId: number | null; purpose: string; estimateEur: number };
  };
  /** Earliest price history one person sees of a product; null = all of it. Must answer synchronously. */
  'history.since': { value: Date | null; args: { userId: number; productId: number } };
}

type EventName = keyof HookEvents;
type FilterName = keyof HookFilters;
type EventHandler<E extends EventName> = (payload: HookEvents[E]) => void | Promise<void>;
type FilterHandler<F extends FilterName> = (
  value: HookFilters[F]['value'],
  args: HookFilters[F]['args'],
) => HookFilters[F]['value'] | Promise<HookFilters[F]['value']>;

const isThenable = (v: unknown): v is PromiseLike<unknown> =>
  typeof v === 'object' && v !== null && typeof (v as { then?: unknown }).then === 'function';

type Stored = { owner: string; fn: (a: unknown, b?: unknown) => unknown };

export class Hooks {
  private events = new Map<EventName, Stored[]>();
  private filters = new Map<FilterName, Stored[]>();

  constructor(private readonly log: (msg: string, e: unknown) => void = console.warn) {}

  on<E extends EventName>(event: E, fn: EventHandler<E>, owner = 'unknown'): () => void {
    const list = this.events.get(event) ?? [];
    const entry: Stored = { owner, fn: fn as unknown as Stored['fn'] };
    list.push(entry);
    this.events.set(event, list);
    return () =>
      this.events.set(
        event,
        (this.events.get(event) ?? []).filter((x) => x !== entry),
      );
  }

  filter<F extends FilterName>(name: F, fn: FilterHandler<F>, owner = 'unknown'): () => void {
    const list = this.filters.get(name) ?? [];
    const entry: Stored = { owner, fn: fn as unknown as Stored['fn'] };
    list.push(entry);
    this.filters.set(name, list);
    return () =>
      this.filters.set(
        name,
        (this.filters.get(name) ?? []).filter((x) => x !== entry),
      );
  }

  has(name: EventName | FilterName): boolean {
    return Boolean(
      this.events.get(name as EventName)?.length || this.filters.get(name as FilterName)?.length,
    );
  }

  /** Calls every handler in order; never throws. Callers usually do not wait for it. */
  async emit<E extends EventName>(event: E, payload: HookEvents[E]): Promise<void> {
    for (const { owner, fn } of this.events.get(event) ?? []) {
      try {
        await fn(payload);
      } catch (e) {
        this.log(`Plugin ${owner} failed on ${event}`, e);
      }
    }
  }

  async apply<F extends FilterName>(
    name: F,
    value: HookFilters[F]['value'],
    args: HookFilters[F]['args'],
  ): Promise<HookFilters[F]['value']> {
    let current = value;
    for (const { owner, fn } of this.filters.get(name) ?? []) {
      try {
        current = (await fn(current, args)) as HookFilters[F]['value'];
      } catch (e) {
        this.log(`Plugin ${owner} failed on ${name}`, e);
      }
    }
    return current;
  }

  /** For filters Gier needs inside synchronous code; a handler that returns a promise is skipped. */
  applySync<F extends FilterName>(
    name: F,
    value: HookFilters[F]['value'],
    args: HookFilters[F]['args'],
  ): HookFilters[F]['value'] {
    let current = value;
    for (const { owner, fn } of this.filters.get(name) ?? []) {
      try {
        const next = fn(current, args);
        if (isThenable(next)) {
          this.log(`Plugin ${owner} answered ${name} asynchronously; ignored`, null);
          continue;
        }
        current = next as HookFilters[F]['value'];
      } catch (e) {
        this.log(`Plugin ${owner} failed on ${name}`, e);
      }
    }
    return current;
  }
}

/** Shared by everything that has no plugins (tests, scripts). */
export const NO_HOOKS = new Hooks();
