import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { SYSTEM_MIGRATIONS } from '../db/migrations.js';
import { readRunInfo } from '../system/run-control.js';
import { SYSTEM_DB_FILE } from '../system/system-db.js';
import { BACKUP_FORMAT, DATA_DIR, listBackups, readManifest } from './backup-files.js';

/** What a backup replaces in the data folder. */
const PARTS = [
  SYSTEM_DB_FILE,
  `${SYSTEM_DB_FILE}-wal`,
  `${SYSTEM_DB_FILE}-shm`,
  'shows',
  'venues',
  'library',
  // What was playing belongs to the data that is replaced.
  'playback.resume.json',
] as const;

function isRunning(dataDir: string): boolean {
  const info = readRunInfo(dataDir);
  if (!info) return false;
  try {
    process.kill(info.pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM';
  }
}

export interface RestoreResult {
  backup: string;
  createdAt: string;
  shows: string[];
  /** Where the data that was there before went; null when there was none. */
  replaced: string | null;
}

/**
 * Put a backup back into the data folder of a server that is not running. `from` is a backup, or the
 * folder with the backups (then the newest is used). The present data is moved aside, never deleted.
 */
export async function restoreBackup(options: {
  dataDir: string;
  from: string;
  now?: Date;
}): Promise<RestoreResult> {
  const { dataDir } = options;
  let backup = resolve(options.from);
  if (!existsSync(backup)) throw new Error(`There is no folder ${backup}`);
  let manifest = await readManifest(backup);
  if (!manifest) {
    const newest = (await listBackups(backup))[0];
    if (!newest) throw new Error(`${backup} is not a Beacon backup and has none in it`);
    backup = join(backup, newest.name);
    manifest = await readManifest(backup);
  }
  const source = join(backup, DATA_DIR);
  if (!manifest || !existsSync(join(source, SYSTEM_DB_FILE))) {
    throw new Error(`${backup} is not a complete backup`);
  }
  if (manifest.format > BACKUP_FORMAT) {
    throw new Error('This backup was made by a newer Beacon. Install that version first.');
  }
  if (isRunning(dataDir)) throw new Error('Beacon is running. Stop it first.');

  mkdirSync(dataDir, { recursive: true });
  // Copy first: whatever goes wrong with the backup drive, the present data is still in place.
  const staged = join(dataDir, 'restore-work');
  rmSync(staged, { recursive: true, force: true });
  try {
    cpSync(source, staged, { recursive: true });
    const db = new Database(join(staged, SYSTEM_DB_FILE), { readonly: true });
    try {
      if (db.pragma('quick_check', { simple: true }) !== 'ok') {
        throw new Error('The backup is damaged. Try an older one.');
      }
      if ((db.pragma('user_version', { simple: true }) as number) > SYSTEM_MIGRATIONS.length) {
        throw new Error('This backup was made by a newer Beacon. Install that version first.');
      }
    } finally {
      db.close();
    }

    const present = PARTS.filter((part) => existsSync(join(dataDir, part)));
    const stamp = (options.now ?? new Date()).toISOString().replace(/[:.]/g, '-');
    const replaced = present.length > 0 ? join(dataDir, `replaced-${stamp}`) : null;
    const moved: string[] = [];
    const placed: string[] = [];
    try {
      if (replaced) {
        mkdirSync(replaced);
        for (const part of present) {
          renameSync(join(dataDir, part), join(replaced, part));
          moved.push(part);
        }
      }
      for (const part of PARTS) {
        if (!existsSync(join(staged, part))) continue;
        renameSync(join(staged, part), join(dataDir, part));
        placed.push(part);
      }
    } catch (error) {
      // Half old and half new would be worse than either: put the old data back.
      for (const part of placed) rmSync(join(dataDir, part), { recursive: true, force: true });
      if (replaced) {
        for (const part of moved) renameSync(join(replaced, part), join(dataDir, part));
        rmSync(replaced, { recursive: true, force: true });
      }
      throw error;
    }
    return { backup, createdAt: manifest.createdAt, shows: manifest.shows, replaced };
  } finally {
    rmSync(staged, { recursive: true, force: true });
  }
}
