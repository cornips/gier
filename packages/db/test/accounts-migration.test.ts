import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const folder = resolve(dirname(fileURLToPath(import.meta.url)), '../drizzle');

/** A migrations folder with only the migrations up to (and including) `last`. */
function folderUpTo(last: string) {
  const dir = mkdtempSync(join(tmpdir(), 'gier-mig-'));
  cpSync(folder, dir, { recursive: true });
  const journalFile = join(dir, 'meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as {
    entries: { tag: string }[];
  };
  const end = journal.entries.findIndex((e) => e.tag === last);
  journal.entries = journal.entries.slice(0, end + 1);
  writeFileSync(journalFile, JSON.stringify(journal));
  return dir;
}

describe('0003_accounts migration', () => {
  it('gives everything that existed to the single user and keeps it', () => {
    const sqlite = new Database(':memory:');
    sqlite.pragma('foreign_keys = ON');
    const db = drizzle(sqlite);
    migrate(db, { migrationsFolder: folderUpTo('0002_dismissed_promotions') });
    sqlite.exec(`
      INSERT INTO products (id, name, fingerprint, target_price_cents, notes, archived_at)
        VALUES (1, 'Rexona', '{}', 399, 'for the gym', NULL), (2, 'Old', '{}', NULL, NULL, 1700000000000);
      INSERT INTO stores (id, name, domain, session_encrypted, session_updated_at)
        VALUES (1, 'Sligro', 'sligro.nl', 'sealed-cookies', 1700000000000);
      INSERT INTO listings (id, product_id, store_id, url) VALUES (1, 1, 1, 'https://sligro.nl/p/1');
      INSERT INTO price_points (listing_id, observed_at, price_cents) VALUES (1, 1700000000000, 449);
      INSERT INTO alerts (id, product_id, kind) VALUES (7, 1, 'all_time_low');
      INSERT INTO notifications (id, product_id, kind, title, body) VALUES (3, 1, 'deal', 't', 'b');
      INSERT INTO push_subscriptions (endpoint, p256dh, auth) VALUES ('https://push/1', 'k', 'a');
      INSERT INTO settings (key, value) VALUES ('ui.language', '"nl"'), ('digest.lastSentAt', '1700000000000');
    `);

    migrate(db, { migrationsFolder: folder });

    const one = (q: string) => sqlite.prepare(q).get() as Record<string, unknown>;
    const all = (q: string) => sqlite.prepare(q).all() as Record<string, unknown>[];
    expect(one('SELECT * FROM users')).toMatchObject({
      id: 1,
      subject: 'default',
      language: 'nl',
      digest_sent_at: 1700000000000,
    });
    expect(
      all('SELECT user_id, product_id, target_price_cents, notes, archived_at FROM watches'),
    ).toEqual([
      {
        user_id: 1,
        product_id: 1,
        target_price_cents: 399,
        notes: 'for the gym',
        archived_at: null,
      },
      {
        user_id: 1,
        product_id: 2,
        target_price_cents: null,
        notes: null,
        archived_at: 1700000000000,
      },
    ]);
    expect(one('SELECT user_id, store_id, session_encrypted FROM store_sessions')).toEqual({
      user_id: 1,
      store_id: 1,
      session_encrypted: 'sealed-cookies',
    });
    expect(one('SELECT id, user_id, kind FROM alerts')).toEqual({
      id: 7,
      user_id: 1,
      kind: 'all_time_low',
    });
    expect(one('SELECT id, user_id FROM notifications')).toEqual({ id: 3, user_id: 1 });
    expect(one('SELECT user_id FROM push_subscriptions')).toEqual({ user_id: 1 });
    expect(one('SELECT user_id, price_cents FROM price_points')).toEqual({
      user_id: null,
      price_cents: 449,
    });
    expect(all('SELECT key FROM settings')).toEqual([]);
    expect(all('PRAGMA foreign_key_check')).toEqual([]);
    // Deleting a product still cascades to the rebuilt tables.
    sqlite.exec('DELETE FROM products WHERE id = 1');
    expect(all('SELECT * FROM alerts')).toEqual([]);
    expect(all('SELECT * FROM watches WHERE product_id = 1')).toEqual([]);
    sqlite.close();
  });
});
