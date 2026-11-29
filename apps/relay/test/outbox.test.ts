import { describe, expect, it } from 'vitest';
import { OUTBOX_LIMITS, OutboxCore, type OutboxItem } from '../src/outbox-core';
import { TelegramError } from '../src/telegram';
import { fakeSql } from './harness';

/** An outbox with a fake clock and a fake Telegram that records when each chat got a message. */
function setup(fail: (chat: string, n: number) => TelegramError | null = () => null) {
  let now = 1_000_000;
  const sent: { chat: string; at: number }[] = [];
  const gone: string[] = [];
  const tries = new Map<string, number>();
  const core = new OutboxCore({
    sql: fakeSql(),
    now: () => now,
    send: async (chat) => {
      const n = (tries.get(chat) ?? 0) + 1;
      tries.set(chat, n);
      const err = fail(chat, n);
      if (err) throw err;
      sent.push({ chat, at: now });
      now += 5; // a send takes a few milliseconds
    },
    gone: async (chatHash) => void gone.push(chatHash),
  });
  const item = (chat: string, i = 0): OutboxItem => ({
    link_id: `lnk_${chat}`,
    installation_id: 'inst',
    chat_hash: `h_${chat}`,
    chat_enc: chat,
    html: `msg ${i}`,
  });
  /** Runs the outbox like the alarm would, until it is empty or `maxMs` passed. */
  const drain = async (maxMs = 600_000) => {
    const end = now + maxMs;
    for (let i = 0; i < 10_000 && now < end; i++) {
      const next = await core.run();
      if (next === null) return;
      now = Math.max(now, next);
    }
  };
  return {
    core,
    sent,
    gone,
    item,
    drain,
    clock: () => now,
    advance: (ms: number) => (now += ms),
  };
}

const maxInAnySecond = (times: number[]) =>
  Math.max(...times.map((t) => times.filter((u) => u >= t && u < t + 1000).length));

describe('outbox', () => {
  it('never sends more than the global limit in any second', async () => {
    const o = setup();
    o.core.enqueue(Array.from({ length: 200 }, (_, i) => o.item(`c${i}`)));
    await o.drain();
    expect(o.sent).toHaveLength(200);
    expect(maxInAnySecond(o.sent.map((s) => s.at))).toBeLessThanOrEqual(OUTBOX_LIMITS.perSecond);
  });

  it('spaces messages to one chat by at least a second, without holding up other chats', async () => {
    const o = setup();
    o.core.enqueue(Array.from({ length: 5 }, (_, i) => o.item('busy', i)));
    o.core.enqueue([o.item('quiet')]);
    await o.drain();
    const busy = o.sent.filter((s) => s.chat === 'busy').map((s) => s.at);
    for (let i = 1; i < busy.length; i++)
      expect(busy[i]! - busy[i - 1]!).toBeGreaterThanOrEqual(OUTBOX_LIMITS.chatSpacingMs);
    // The quiet chat goes out right after the first busy message, not after all five.
    expect(o.sent.findIndex((s) => s.chat === 'quiet')).toBe(1);
  });

  it('pauses everything on a 429 and resumes after retry_after', async () => {
    const o = setup((chat, n) =>
      chat === 'a' && n === 1 ? new TelegramError(429, 'Too Many Requests', 7) : null,
    );
    o.core.enqueue([o.item('a'), o.item('b')]);
    const start = o.clock();
    const next = await o.core.run();
    expect(next).toBeGreaterThanOrEqual(start + 7000);
    expect(o.sent).toHaveLength(0);
    await o.drain();
    expect(o.sent.map((s) => s.chat)).toEqual(['a', 'b']);
    expect(o.sent[0]!.at).toBeGreaterThanOrEqual(start + 7000);
  });

  it('drops a chat that blocked the bot, with its whole queue', async () => {
    const o = setup((chat) =>
      chat === 'blocked' ? new TelegramError(403, 'Forbidden: bot was blocked by the user') : null,
    );
    o.core.enqueue([o.item('blocked', 1), o.item('blocked', 2), o.item('ok')]);
    await o.drain();
    expect(o.gone).toEqual(['h_blocked']);
    expect(o.sent.map((s) => s.chat)).toEqual(['ok']);
    expect(o.core.size()).toBe(0);
  });

  it('retries temporary failures with backoff and gives up eventually', async () => {
    const flaky = setup((chat, n) => (n < 3 ? new TelegramError(502, 'Bad Gateway') : null));
    flaky.core.enqueue([flaky.item('a')]);
    await flaky.drain();
    expect(flaky.sent).toHaveLength(1);

    const broken = setup(() => new TelegramError(500, 'down'));
    broken.core.enqueue([broken.item('a')]);
    await broken.drain();
    expect(broken.sent).toHaveLength(0);
    expect(broken.core.size()).toBe(0);
  });

  it('drops a message Telegram rejects as invalid right away', async () => {
    const o = setup(() => new TelegramError(400, "Bad Request: can't parse entities"));
    o.core.enqueue([o.item('a')]);
    await o.core.run();
    expect(o.core.size()).toBe(0);
  });

  it('drops messages that waited too long', async () => {
    const o = setup();
    o.core.enqueue([o.item('a')]);
    o.advance(OUTBOX_LIMITS.ttlMs + 1);
    expect(await o.core.run()).toBeNull();
    expect(o.sent).toHaveLength(0);
  });

  it('tells the alarm when to come back', async () => {
    const o = setup();
    expect(await o.core.run()).toBeNull();
    o.core.enqueue([o.item('a', 1), o.item('a', 2)]);
    const next = await o.core.run();
    expect(o.sent).toHaveLength(1);
    // Not before the chat may receive its next message.
    expect(next).toBeGreaterThanOrEqual(o.sent[0]!.at + OUTBOX_LIMITS.chatSpacingMs);
    expect(next).toBeLessThan(o.sent[0]!.at + OUTBOX_LIMITS.chatSpacingMs + 100);
  });
});
