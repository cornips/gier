import { eq } from 'drizzle-orm';
import { users } from '@gier/db';
import type { Ctx } from '../context';
import { notify } from './notify';
import { listProducts } from './products';
import { spentThisMonthEur } from './ai';
import { translator } from '../i18n';

const WEEK = 7 * 86_400_000;

/** Sunday 10:00 in Europe/Amsterdam, or later that day if the server was down. */
export function digestDue(now: Date, lastSentAt: number | null): boolean {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      weekday: 'short',
      hour: 'numeric',
      hour12: false,
      timeZone: 'Europe/Amsterdam',
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  if (parts.weekday !== 'Sun' || Number(parts.hour) < 10) return false;
  return lastSentAt === null || now.getTime() - lastSentAt > WEEK - 86_400_000;
}

/** F17: one weekly summary of what moved, instead of many small pings. One per user (ADR-017). */
export async function sendDigestIfDue(ctx: Ctx): Promise<number> {
  const now = ctx.now();
  let sent = 0;
  for (const user of ctx.db.select().from(users).all()) {
    if (!user.digestEnabled) continue;
    if (!digestDue(now, user.digestSentAt?.getTime() ?? null)) continue;
    if (await sendDigest(ctx, user.id)) {
      ctx.db.update(users).set({ digestSentAt: now }).where(eq(users.id, user.id)).run();
      sent += 1;
    }
  }
  return sent;
}

async function sendDigest(ctx: Ctx, userId: number): Promise<boolean> {
  const summaries = listProducts(ctx, userId);
  if (!summaries.length) return false;

  const deals = summaries.filter((s) => s.label === 'topdeal' || s.label === 'good');
  const lows = summaries.filter(
    (s) => s.lowestCents != null && s.allTimeLow != null && s.lowestCents <= s.allTimeLow,
  );
  const fakes = summaries.reduce((n, s) => n + s.fakeDiscounts, 0);
  const { t, money } = translator(ctx, userId);
  const lines = [
    ...deals.slice(0, 5).map((s) =>
      t('digest.deal', {
        product: s.name,
        price: money(s.lowestCents),
        store: s.lowestStore ?? '',
      }),
    ),
    lows.length ? t('digest.lows', { count: lows.length }) : '',
    fakes ? t('digest.fakes', { count: fakes }) : '',
    t('digest.ai', { cost: money(Math.round(spentThisMonthEur(ctx) * 100)) }),
  ].filter(Boolean);

  await notify(ctx, userId, {
    kind: 'digest',
    title: deals.length ? t('digest.title.deals', { count: deals.length }) : t('digest.title.none'),
    body: lines.join('\n'),
  });
  return true;
}
