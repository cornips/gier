import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { fingerprintFromTitle } from '@gier/core';
import { notifications, products } from '@gier/db';
import { createApp } from '../src/app';
import { sendDigestIfDue } from '../src/services/digest';
import { defaultUser, ensureUser, follow } from '../src/services/users';
import { makeCtx } from './helpers';

describe('weekly digest preference', () => {
  it('is on by default and can be turned off per user', async () => {
    const sunday = new Date('2026-11-29T10:30:00Z'); // 11:30 in Amsterdam
    const ctx = makeCtx({}, { now: () => sunday });
    const [product] = ctx.db
      .insert(products)
      .values({
        name: 'Syoss Max Hold',
        fingerprint: fingerprintFromTitle('Syoss Max Hold 300 ml'),
      })
      .returning()
      .all();
    const me = defaultUser(ctx);
    const other = ensureUser(ctx, 'other@example.com', 'other@example.com');
    follow(ctx, me.id, product!.id);
    follow(ctx, other.id, product!.id);

    const app = createApp(ctx);
    expect(await (await app.request('/gier/api/settings/digest')).json()).toEqual({
      enabled: true,
    });
    const off = await app.request('/gier/api/settings/digest', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(await off.json()).toEqual({ enabled: false });

    expect(await sendDigestIfDue(ctx)).toBe(1);
    const digests = (userId: number) =>
      ctx.db
        .select()
        .from(notifications)
        .where(eq(notifications.userId, userId))
        .all()
        .filter((n) => n.kind === 'digest');
    expect(digests(me.id)).toHaveLength(0);
    expect(digests(other.id)).toHaveLength(1);
  });
});
