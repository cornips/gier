import { and, eq, sql } from 'drizzle-orm';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { z } from 'zod';
import {
  alerts,
  notifications,
  products,
  pushSubscriptions,
  storeSessions,
  users,
  watches,
  type User,
} from '@gier/db';
import type { Ctx } from '../context';
import { DEFAULT_SUBJECT, ensureUser } from './users';

/**
 * Hands the products of an installation that had no accounts to the people who use it (ADR-017).
 *
 * owners.json in the data folder, applied once at startup and then renamed to owners.applied.json:
 *
 *   {
 *     "owners": { "ann@example.com": [12, "Sony WH-1000XM6"], "bob@example.com": [12, 31] },
 *     "rest": "ann@example.com"
 *   }
 *
 * A product is named by its id (the number in /p/<id>) or its exact name. A product may have several
 * owners; each gets their own copy of its target price, notes and alerts. "rest" gets the products
 * nobody is named for, the store logins, the language and the notifications that belong to no one
 * else. Push subscriptions are dropped: every device registers again for whoever uses it, the next
 * time the app opens. Telegram links need nothing: they were made per email address already.
 */
const fileSchema = z.object({
  owners: z.record(
    z.string().email(),
    z.array(z.union([z.number().int().positive(), z.string().min(1)])),
  ),
  rest: z.string().email().optional(),
});

export type OwnersFile = z.infer<typeof fileSchema>;

export function applyOwnersFile(ctx: Ctx, file: string): string[] | null {
  if (!existsSync(file)) return null;
  if (ctx.env.GIER_AUTH === 'none')
    return ['ignored: accounts are off (set GIER_AUTH first); the file was left in place'];
  let parsed: OwnersFile;
  try {
    parsed = fileSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  } catch (e) {
    return [`not applied, the file is invalid: ${e instanceof Error ? e.message : String(e)}`];
  }
  const report = assignOwners(ctx, parsed);
  try {
    renameSync(file, file.replace(/\.json$/, '.applied.json'));
  } catch {
    // A read-only or mounted file cannot be renamed. Applying it again later hands over nothing.
    report.push('applied, but the file could not be renamed: remove it yourself');
  }
  return report;
}

export function assignOwners(ctx: Ctx, input: OwnersFile): string[] {
  const report: string[] = [];
  const legacy = ctx.db.select().from(users).where(eq(users.subject, DEFAULT_SUBJECT)).get();
  if (!legacy) return ['nothing to hand over: there is no single-user data'];

  ctx.db.transaction(() => {
    // Names as people copy them from the app: case, accents written either way and extra spaces
    // do not matter.
    const key = (v: string) => v.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
    const byName = new Map<string, number[]>();
    for (const p of ctx.db.select({ id: products.id, name: products.name }).from(products).all())
      byName.set(key(p.name), [...(byName.get(key(p.name)) ?? []), p.id]);
    const resolve = (ref: number | string): number | null => {
      if (typeof ref === 'number')
        return (
          ctx.db.select({ id: products.id }).from(products).where(eq(products.id, ref)).get()?.id ??
          null
        );
      const ids = byName.get(key(ref)) ?? [];
      if (ids.length > 1) report.push(`"${ref}" matches ${ids.length} products: use the id`);
      return ids.length === 1 ? ids[0]! : null;
    };

    const ownersOf = new Map<number, User[]>();
    for (const [email, refs] of Object.entries(input.owners)) {
      const user = ensureUser(ctx, email, email);
      for (const ref of refs) {
        const id = resolve(ref);
        if (id == null) {
          if (typeof ref === 'number' || !report.some((l) => l.startsWith(`"${ref}"`)))
            report.push(`${email}: product ${JSON.stringify(ref)} not found`);
          continue;
        }
        const list = ownersOf.get(id) ?? [];
        if (!list.some((u) => u.id === user.id)) list.push(user);
        ownersOf.set(id, list);
      }
    }
    const rest = input.rest ? ensureUser(ctx, input.rest, input.rest) : null;

    const legacyWatches = ctx.db.select().from(watches).where(eq(watches.userId, legacy.id)).all();
    let unowned = 0;
    for (const w of legacyWatches) {
      const owners = ownersOf.get(w.productId) ?? (rest ? [rest] : []);
      if (!owners.length) unowned += 1;
      for (const owner of owners) handOver(ctx, legacy.id, owner.id, w);
    }
    // Products someone is named for that the single user did not follow (yet).
    for (const [productId, owners] of ownersOf)
      if (!legacyWatches.some((w) => w.productId === productId))
        for (const owner of owners)
          ctx.db
            .insert(watches)
            .values({ userId: owner.id, productId })
            .onConflictDoNothing()
            .run();

    // Notifications: to the (first) owner of their product, otherwise to "rest".
    for (const n of ctx.db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, legacy.id))
      .all()) {
      const to = (n.productId ? ownersOf.get(n.productId)?.[0] : undefined) ?? rest;
      if (to)
        ctx.db.update(notifications).set({ userId: to.id }).where(eq(notifications.id, n.id)).run();
    }

    if (rest) {
      for (const s of ctx.db
        .select()
        .from(storeSessions)
        .where(eq(storeSessions.userId, legacy.id))
        .all())
        ctx.db
          .insert(storeSessions)
          .values({ ...s, id: undefined, userId: rest.id })
          .onConflictDoNothing()
          .run();
      ctx.db
        .update(users)
        .set({
          language: sql`coalesce(${users.language}, ${legacy.language})`,
          digestSentAt: sql`coalesce(${users.digestSentAt}, ${legacy.digestSentAt?.getTime() ?? null})`,
        })
        .where(eq(users.id, rest.id))
        .run();
    }

    ctx.db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, legacy.id)).run();
    if (rest) {
      ctx.db.delete(storeSessions).where(eq(storeSessions.userId, legacy.id)).run();
      ctx.db.delete(notifications).where(eq(notifications.userId, legacy.id)).run();
    }
    ctx.db.delete(watches).where(eq(watches.userId, legacy.id)).run();
    ctx.db.delete(alerts).where(eq(alerts.userId, legacy.id)).run();

    const people = new Set([...ownersOf.values()].flat().map((u) => u.email));
    if (rest) people.add(rest.email);
    report.push(
      `handed over ${legacyWatches.length - unowned} of ${legacyWatches.length} products to ${people.size} user(s)`,
    );
    if (unowned)
      report.push(`${unowned} product(s) have no owner (no "rest"): nobody follows them now`);
  });
  return report;
}

/** Gives one owner the single user's watch on a product: target price, notes, archive and alerts. */
function handOver(ctx: Ctx, fromUserId: number, toUserId: number, w: typeof watches.$inferSelect) {
  const inserted = ctx.db
    .insert(watches)
    .values({
      userId: toUserId,
      productId: w.productId,
      targetPriceCents: w.targetPriceCents,
      notes: w.notes,
      archivedAt: w.archivedAt,
      createdAt: w.createdAt,
    })
    .onConflictDoNothing()
    .returning()
    .all();
  if (!inserted.length) return; // Already theirs: keep what they set themselves.
  const rules = ctx.db
    .select()
    .from(alerts)
    .where(and(eq(alerts.userId, fromUserId), eq(alerts.productId, w.productId)))
    .all();
  if (rules.length)
    ctx.db
      .insert(alerts)
      .values(rules.map(({ id: _id, ...r }) => ({ ...r, userId: toUserId })))
      .run();
}
