import { and, eq, inArray } from 'drizzle-orm';
import { storeSessions, type StoreSession } from '@gier/db';
import type { Ctx } from '../context';
import { decrypt, encrypt } from '../lib/crypto';
import type { StoredCookie } from './browser-run';

/**
 * Store logins are personal (ADR-014, ADR-017): each user logs in with their own account, and prices
 * read with it are only theirs.
 */
export function sessionOf(ctx: Ctx, userId: number, storeId: number): StoreSession | null {
  return (
    ctx.db
      .select()
      .from(storeSessions)
      .where(and(eq(storeSessions.userId, userId), eq(storeSessions.storeId, storeId)))
      .get() ?? null
  );
}

export function cookiesOf(ctx: Ctx, session: StoreSession | null): StoredCookie[] {
  if (!session) return [];
  try {
    return JSON.parse(decrypt(session.sessionEncrypted, ctx.env.GIER_SECRET)) as StoredCookie[];
  } catch {
    return [];
  }
}

/** Sessions at a store of the given users (e.g. everyone who follows a product). */
export function sessionsAt(ctx: Ctx, storeId: number, userIds: number[]): StoreSession[] {
  if (!userIds.length) return [];
  return ctx.db
    .select()
    .from(storeSessions)
    .where(and(eq(storeSessions.storeId, storeId), inArray(storeSessions.userId, userIds)))
    .all();
}

export function saveSession(ctx: Ctx, userId: number, storeId: number, cookies: StoredCookie[]) {
  const sessionEncrypted = encrypt(JSON.stringify(cookies), ctx.env.GIER_SECRET);
  ctx.db
    .insert(storeSessions)
    .values({ userId, storeId, sessionEncrypted, updatedAt: ctx.now(), failStreak: 0 })
    .onConflictDoUpdate({
      target: [storeSessions.userId, storeSessions.storeId],
      set: { sessionEncrypted, updatedAt: ctx.now(), failStreak: 0 },
    })
    .run();
}

export function forgetSession(ctx: Ctx, userId: number, storeId: number) {
  ctx.db
    .delete(storeSessions)
    .where(and(eq(storeSessions.userId, userId), eq(storeSessions.storeId, storeId)))
    .run();
}
