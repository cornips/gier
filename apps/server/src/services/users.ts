import { AsyncLocalStorage } from 'node:async_hooks';
import { and, eq, isNull } from 'drizzle-orm';
import { users, watches, type User, type Watch } from '@gier/db';
import { hooksOf, type Ctx } from '../context';

/** Subject of the one user of an installation without accounts (ADR-017). */
export const DEFAULT_SUBJECT = 'default';

export const multiUser = (ctx: Ctx) => ctx.env.GIER_AUTH !== 'none';

export function defaultUser(ctx: Ctx): User {
  return ensureUser(ctx, DEFAULT_SUBJECT, null);
}

/** Finds or creates the user for a signed-in email address (or the default user). */
export function ensureUser(ctx: Ctx, subject: string, email: string | null): User {
  const key = subject.trim().toLowerCase();
  const known = ctx.db.select().from(users).where(eq(users.subject, key)).get();
  if (known) return known;
  const user = ctx.db
    .insert(users)
    .values({ subject: key, email: email?.trim().toLowerCase() ?? null })
    .onConflictDoUpdate({ target: users.subject, set: { subject: key } })
    .returning()
    .get();
  void hooksOf(ctx).emit('user.created', { userId: user.id, email: user.email });
  return user;
}

export function userById(ctx: Ctx, id: number): User | null {
  return ctx.db.select().from(users).where(eq(users.id, id)).get() ?? null;
}

/** A user's own watch on a product; null when they do not follow it. */
export function watchOf(ctx: Ctx, userId: number, productId: number): Watch | null {
  return (
    ctx.db
      .select()
      .from(watches)
      .where(and(eq(watches.userId, userId), eq(watches.productId, productId)))
      .get() ?? null
  );
}

/** Everyone who follows a product and has not archived it: they get its notifications. */
export function watcherIds(ctx: Ctx, productId: number): number[] {
  return ctx.db
    .select({ userId: watches.userId })
    .from(watches)
    .where(and(eq(watches.productId, productId), isNull(watches.archivedAt)))
    .all()
    .map((r) => r.userId);
}

/** Starts following a product. Returns the watch and whether it is new. */
export function follow(
  ctx: Ctx,
  userId: number,
  productId: number,
  fields: { targetPriceCents?: number | null } = {},
): { watch: Watch; created: boolean } {
  const existing = watchOf(ctx, userId, productId);
  if (existing) {
    if (existing.archivedAt)
      ctx.db.update(watches).set({ archivedAt: null }).where(eq(watches.id, existing.id)).run();
    return { watch: { ...existing, archivedAt: null }, created: false };
  }
  const watch = ctx.db
    .insert(watches)
    .values({ userId, productId, targetPriceCents: fields.targetPriceCents ?? null })
    .returning()
    .get();
  return { watch, created: true };
}

/**
 * The user a piece of work is done for, so AI costs can be attributed (ADR-009) without passing the
 * user through every call. Set per request and for the work a request starts.
 */
const scope = new AsyncLocalStorage<number>();
export const asUser = <T>(userId: number | null, fn: () => T): T =>
  userId == null ? fn() : scope.run(userId, fn);
export const currentUserId = (): number | null => scope.getStore() ?? null;
