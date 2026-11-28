import type { openDb } from '@gier/db';
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

type Sqlite = ReturnType<typeof openDb>['sqlite'];

const NAME = /^gier-(\d{4}-\d{2}-\d{2})\.db$/;

/**
 * Once a day, a consistent copy of the database in `<data>/backups`, keeping the last `keep` days.
 * A file backup of a live SQLite database (with its -wal file) can catch it halfway through a write;
 * these copies are always whole, so a file-level backup of the data folder is enough to restore from.
 */
export async function snapshotIfDue(
  sqlite: Sqlite,
  dir: string,
  now: Date,
  keep: number,
): Promise<string | null> {
  if (keep <= 0) return null;
  mkdirSync(dir, { recursive: true });
  const day = now.toISOString().slice(0, 10);
  const file = join(dir, `gier-${day}.db`);
  if (existsSync(file)) return null;
  const tmp = `${file}.partial`;
  rmSync(tmp, { force: true });
  await sqlite.backup(tmp);
  renameSync(tmp, file);
  const old = readdirSync(dir)
    .filter((f) => NAME.test(f))
    .sort()
    .reverse()
    .slice(keep);
  for (const f of old) rmSync(join(dir, f), { force: true });
  return file;
}
