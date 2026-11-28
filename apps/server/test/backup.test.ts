import { describe, expect, it } from 'vitest';
import { openDb } from '@gier/db';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshotIfDue } from '../src/services/backup';

describe('daily database copies', () => {
  it('writes one whole copy a day and keeps the last days', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gier-backup-'));
    const { sqlite } = openDb(join(dir, 'gier.db'));
    sqlite.exec('CREATE TABLE t (v); INSERT INTO t VALUES (42);');
    const backups = join(dir, 'backups');
    writeFileSync(join(dir, 'secrets.json'), '{}');
    const first = await snapshotIfDue(sqlite, backups, new Date('2026-11-28T03:00:00Z'), 2);
    expect(first).toMatch(/gier-2026-11-28\.db$/);
    expect(await snapshotIfDue(sqlite, backups, new Date('2026-11-28T20:00:00Z'), 2)).toBeNull();
    await snapshotIfDue(sqlite, backups, new Date('2026-11-29T03:00:00Z'), 2);
    await snapshotIfDue(sqlite, backups, new Date('2026-11-30T03:00:00Z'), 2);
    expect(readdirSync(backups).sort()).toEqual(['gier-2026-11-29.db', 'gier-2026-11-30.db']);
    const copy = openDb(join(backups, 'gier-2026-11-30.db')).sqlite;
    expect(copy.prepare('SELECT v FROM t').get()).toEqual({ v: 42 });
    copy.close();
    expect(await snapshotIfDue(sqlite, backups, new Date('2026-12-01T03:00:00Z'), 0)).toBeNull();
  });
});
