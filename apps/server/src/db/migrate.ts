import { existsSync, mkdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import Database from 'better-sqlite3';
import type { Database as Db } from 'better-sqlite3';

/** The three kinds of database file Beacon keeps (SPEC §4.1, §13). */
export type DbKind = 'system' | 'venue' | 'show';

export interface Migration {
  /** 1-based and consecutive; stored in SQLite's `user_version`. */
  version: number;
  name: string;
  up(db: Db): void;
}

export interface MigrationResult {
  kind: DbKind;
  /** `user_version` before migrating (0 for a brand-new file). */
  from: number;
  /** `user_version` after migrating. */
  to: number;
  /** Path of the automatic pre-migration backup, when one was taken. */
  backupPath?: string;
}

export interface OpenDatabaseOptions {
  kind: DbKind;
  migrations: readonly Migration[];
  /** Where pre-migration backups go. Backups are only taken for existing, non-empty files. */
  backupDir: string;
  /** Clock seam for backup file names (tests). */
  now?: () => Date;
}

export class SchemaTooNewError extends Error {
  constructor(file: string, found: number, supported: number) {
    super(
      `Database "${file}" has schema version ${found}, but this Beacon supports up to ${supported}. ` +
        'It was probably written by a newer version; refusing to open it.',
    );
    this.name = 'SchemaTooNewError';
  }
}

function assertConsecutive(migrations: readonly Migration[]): void {
  migrations.forEach((m, i) => {
    if (m.version !== i + 1) {
      throw new Error(`Migration "${m.name}" has version ${m.version}, expected ${i + 1}`);
    }
  });
}

/** Latest schema version defined by a migration list. */
export function latestVersion(migrations: readonly Migration[]): number {
  return migrations.length;
}

/**
 * Open (creating if needed) a SQLite file in WAL mode and bring it to the latest schema.
 *
 * Before running migrations on an **existing** file we take a consistent backup (SPEC §13) with
 * `VACUUM INTO`, which is synchronous (so opening stays synchronous) and produces a standalone,
 * defragmented copy. Each migration runs in its own transaction and bumps `user_version`, so a
 * failure leaves the file at the last good version.
 */
export function openDatabase(
  path: string,
  options: OpenDatabaseOptions,
): { db: Db; migration: MigrationResult } {
  assertConsecutive(options.migrations);
  const latest = latestVersion(options.migrations);
  const existedWithData = existsSync(path) && statSync(path).size > 0;

  const db = new Database(path);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');

    const from = db.pragma('user_version', { simple: true }) as number;
    if (from > latest) throw new SchemaTooNewError(basename(path), from, latest);

    const result: MigrationResult = { kind: options.kind, from, to: from };
    if (from < latest) {
      if (existedWithData && from > 0) {
        mkdirSync(options.backupDir, { recursive: true });
        const stamp = (options.now?.() ?? new Date()).toISOString().replace(/[:.]/g, '-');
        const backupPath = join(
          options.backupDir,
          `${basename(path, '.sqlite')}.v${from}.${stamp}.sqlite`,
        );
        db.exec(`VACUUM INTO '${backupPath.replaceAll("'", "''")}'`);
        result.backupPath = backupPath;
      }
      for (const migration of options.migrations) {
        if (migration.version <= from) continue;
        db.transaction(() => {
          migration.up(db);
          db.pragma(`user_version = ${migration.version}`);
        })();
        result.to = migration.version;
      }
    }
    return { db, migration: result };
  } catch (error) {
    db.close();
    throw error;
  }
}
