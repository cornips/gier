import type { Keyboard } from './telegram';
import { TelegramError } from './telegram';

/**
 * The outbox: every notification goes through one queue per bot, so the relay stays within
 * Telegram's limits (bots/faq): about 30 messages per second in total, and no more than one per
 * second in a single chat.
 *
 * - Global: at most `perSecond` sends in any rolling second (25, leaving room for the bot's direct
 *   replies to commands, which do not queue).
 * - Per chat: at least `chatSpacingMs` between two messages to the same chat. A chat with a burst
 *   waits its turn while other chats keep flowing, so one busy user never delays the rest.
 * - 429 from Telegram: everything pauses for `retry_after`, then resumes. Nothing is dropped.
 * - Blocked bot / deleted chat: the link is removed and that chat's queue is cleared.
 * - Other errors: retried with backoff, dropped after `maxAttempts`. Messages older than `ttlMs`
 *   are dropped: a price alert that arrives hours late is noise.
 *
 * This file is storage- and runtime-agnostic so it can be tested in Node; `outbox.ts` wraps it in a
 * Durable Object with SQLite storage and alarms.
 */

/** The bit of SQL storage the outbox needs (Durable Object SqlStorage, or SQLite in tests). */
export interface Sql {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): T[] };
}

export interface OutboxItem {
  link_id: string;
  installation_id: string;
  chat_hash: string;
  chat_enc: string;
  html: string;
  keyboard?: Keyboard;
}

export interface OutboxDeps {
  sql: Sql;
  now: () => number;
  /** Sends one message; throws TelegramError on failure. */
  send: (chatEnc: string, html: string, keyboard?: Keyboard) => Promise<void>;
  /** The chat blocked the bot or no longer exists: every link of that chat is dead. */
  gone: (chatHash: string) => Promise<void>;
  log?: (message: string, data?: Record<string, unknown>) => void;
}

export const OUTBOX_LIMITS = {
  perSecond: 25,
  chatSpacingMs: 1100,
  /** Stay well under the subrequest limit of one invocation. */
  maxSendsPerRun: 25,
  maxAttempts: 6,
  ttlMs: 6 * 3600_000,
  defaultPauseMs: 5_000,
} as const;

interface Row {
  id: number;
  link_id: string;
  installation_id: string;
  chat_hash: string;
  chat_enc: string;
  html: string;
  keyboard: string | null;
  attempts: number;
  enqueued_at: number;
  [key: string]: unknown;
}

export const OUTBOX_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS queue (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     link_id TEXT NOT NULL,
     installation_id TEXT NOT NULL,
     chat_hash TEXT NOT NULL,
     chat_enc TEXT NOT NULL,
     html TEXT NOT NULL,
     keyboard TEXT,
     attempts INTEGER NOT NULL DEFAULT 0,
     not_before INTEGER NOT NULL,
     enqueued_at INTEGER NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS queue_due ON queue (not_before, id)`,
  `CREATE INDEX IF NOT EXISTS queue_chat ON queue (chat_hash)`,
  // Last send per chat, for the one-per-second spacing.
  `CREATE TABLE IF NOT EXISTS chats (chat_hash TEXT PRIMARY KEY, last_sent INTEGER NOT NULL)`,
  // Single-row state: global pause after a 429.
  `CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
];

export class OutboxCore {
  /** Send times of the last second, for the global rate. Memory only: losing it is harmless. */
  private recent: number[] = [];

  constructor(private readonly d: OutboxDeps) {
    for (const statement of OUTBOX_SCHEMA) d.sql.exec(statement);
  }

  enqueue(items: OutboxItem[]): number {
    const now = this.d.now();
    for (const i of items) {
      this.d.sql.exec(
        `INSERT INTO queue (link_id, installation_id, chat_hash, chat_enc, html, keyboard, not_before, enqueued_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        i.link_id,
        i.installation_id,
        i.chat_hash,
        i.chat_enc,
        i.html,
        i.keyboard ? JSON.stringify(i.keyboard) : null,
        now,
        now,
      );
    }
    return items.length;
  }

  size(): number {
    return Number(
      this.d.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM queue').toArray()[0]?.n ?? 0,
    );
  }

  private pausedUntil(): number {
    return Number(
      this.d.sql.exec<{ value: number }>("SELECT value FROM state WHERE key = 'pause'").toArray()[0]
        ?.value ?? 0,
    );
  }

  private pause(until: number) {
    this.d.sql.exec(
      "INSERT INTO state (key, value) VALUES ('pause', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      until,
    );
  }

  /** Next message that may go out now: due, not in a chat that was messaged less than a second ago. */
  private next(now: number): Row | undefined {
    return this.d.sql
      .exec<Row>(
        `SELECT q.* FROM queue q LEFT JOIN chats c ON c.chat_hash = q.chat_hash
         WHERE q.not_before <= ? AND (c.last_sent IS NULL OR c.last_sent + ? <= ?)
         ORDER BY q.id LIMIT 1`,
        now,
        OUTBOX_LIMITS.chatSpacingMs,
        now,
      )
      .toArray()[0];
  }

  /** Earliest moment something in the queue may be sent, or null when the queue is empty. */
  private earliest(): number | null {
    const row = this.d.sql
      .exec<{ t: number | null }>(
        `SELECT MIN(MAX(q.not_before, COALESCE(c.last_sent + ?, 0))) AS t
         FROM queue q LEFT JOIN chats c ON c.chat_hash = q.chat_hash`,
        OUTBOX_LIMITS.chatSpacingMs,
      )
      .toArray()[0];
    return row?.t == null ? null : Number(row.t);
  }

  /**
   * Sends what may be sent now and returns when to run again (null = queue empty).
   * Called from the Durable Object alarm.
   */
  async run(): Promise<number | null> {
    let now = this.d.now();
    this.d.sql.exec('DELETE FROM queue WHERE enqueued_at < ?', now - OUTBOX_LIMITS.ttlMs);

    const paused = this.pausedUntil();
    if (paused > now) return paused;

    let sends = 0;
    while (sends < OUTBOX_LIMITS.maxSendsPerRun) {
      now = this.d.now();
      this.recent = this.recent.filter((t) => t > now - 1000);
      if (this.recent.length >= OUTBOX_LIMITS.perSecond) return this.recent[0]! + 1000;

      const row = this.next(now);
      if (!row) break;
      sends++;
      try {
        await this.d.send(
          row.chat_enc,
          row.html,
          row.keyboard ? (JSON.parse(row.keyboard) as Keyboard) : undefined,
        );
        const sentAt = this.d.now();
        this.recent.push(sentAt);
        this.d.sql.exec('DELETE FROM queue WHERE id = ?', row.id);
        this.d.sql.exec(
          `INSERT INTO chats (chat_hash, last_sent) VALUES (?, ?)
           ON CONFLICT (chat_hash) DO UPDATE SET last_sent = excluded.last_sent`,
          row.chat_hash,
          sentAt,
        );
      } catch (e) {
        const err = e instanceof TelegramError ? e : null;
        if (err?.status === 429) {
          // Telegram asks everyone to wait: pause the whole outbox, keep the message.
          const until =
            this.d.now() + (err.retryAfter ? err.retryAfter * 1000 : OUTBOX_LIMITS.defaultPauseMs);
          this.pause(until);
          this.d.log?.('outbox paused', { retryAfter: err.retryAfter });
          return until;
        }
        if (err?.gone) {
          this.d.sql.exec('DELETE FROM queue WHERE chat_hash = ?', row.chat_hash);
          this.d.sql.exec('DELETE FROM chats WHERE chat_hash = ?', row.chat_hash);
          await this.d.gone(row.chat_hash);
          continue;
        }
        // 400 = the message itself is wrong; retrying will not help.
        const attempts = row.attempts + 1;
        if (err?.status === 400 || attempts >= OUTBOX_LIMITS.maxAttempts) {
          this.d.sql.exec('DELETE FROM queue WHERE id = ?', row.id);
          this.d.log?.('outbox dropped message', { status: err?.status, attempts });
        } else {
          this.d.sql.exec(
            'UPDATE queue SET attempts = ?, not_before = ? WHERE id = ?',
            attempts,
            this.d.now() + 5000 * 2 ** (attempts - 1),
            row.id,
          );
        }
      }
    }
    const earliest = this.earliest();
    if (earliest === null) return null;
    // Hit the per-run cap: continue right away (next invocation, fresh subrequest budget).
    return Math.max(earliest, this.d.now());
  }
}
