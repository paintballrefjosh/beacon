import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { copyFile, cp, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { BeaconError } from '@beacon/core';
import type { BackupState, BackupStatus } from '@beacon/core';
import Database from 'better-sqlite3';
import type { Catalog } from '../catalog/catalog.js';
import { zip } from '../catalog/show-export.js';
import { PCO_SETTINGS_KEY } from '../integrations/pco/pco-service.js';
import type { SystemDb } from '../system/system-db.js';
import { SYSTEM_DB_FILE } from '../system/system-db.js';
import { SERVER_VERSION } from '../version.js';
import {
  BACKUP_FORMAT,
  BackupError,
  DATA_DIR,
  MANIFEST_FILE,
  PARTIAL,
  README_FILE,
  README_TEXT,
  SHOWS_DIR,
  backupName,
  checkFolder,
  inTime,
  listBackups,
  readManifest,
  toBackupError,
} from './backup-files.js';
import type { BackupManifest } from './backup-files.js';

const TICK_MS = 60_000;
/** Leave the server alone while people start it, open a show and get going. */
export const BACKUP_START_DELAY_MS = 10 * 60_000;
export const BACKUP_RETRY_MS = 60 * 60_000;
const ANSWER_MS = 8_000;
const COPY_MS = 10 * 60_000;
const WORK_DIR = 'backup-work';

export interface BackupServiceOptions {
  dataDir: string;
  system: SystemDb;
  catalog: Catalog;
  now: () => number;
  logger: { warn: (object: object, message: string) => void };
}

/**
 * Daily backups to another drive or network folder (SPEC §13). The copies are made and checked on
 * the local drive first (SQLite does not like network folders), then copied to
 * `<folder>/<name>.partial` and renamed, so that a folder with a backup's name is a whole backup.
 */
export class BackupService {
  readonly #o: BackupServiceOptions;
  readonly #startedAt: number;
  #timer: NodeJS.Timeout | undefined;
  #running: Promise<void> | null = null;
  #stopped = false;

  constructor(options: BackupServiceOptions) {
    this.#o = options;
    this.#startedAt = options.now();
  }

  start(): void {
    this.#timer = setInterval(() => this.tick(), TICK_MS).unref();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    clearInterval(this.#timer);
    // The databases close next. A copy to a folder that hangs must not keep the server from stopping.
    if (this.#running) await inTime(this.#running, ANSWER_MS).catch(() => undefined);
  }

  /** Make the scheduled backup if it is due (once a minute). */
  tick(): void {
    const now = this.#o.now();
    if (now - this.#startedAt < BACKUP_START_DELAY_MS || this.#running) return;
    const failedAt = Date.parse(this.#state().failure?.at ?? '');
    if (now - failedAt < BACKUP_RETRY_MS) return;
    const due = this.#dueAt();
    if (due !== null && due <= now) this.#begin(true);
  }

  /** "Back up now". Refuses at once when the folder cannot be used; else runs in the background. */
  async runNow(): Promise<BackupStatus> {
    if (!this.#running) {
      try {
        await inTime(checkFolder(this.#folder(), this.#o.dataDir), ANSWER_MS);
      } catch (error) {
        const { problem, message } = toBackupError(error);
        throw BeaconError.conflict(message, { problem });
      }
      this.#begin(false);
    }
    return this.status();
  }

  /** Resolves when the backup being made (if any) is done (tests). */
  async settled(): Promise<void> {
    await this.#running;
  }

  async status(): Promise<BackupStatus> {
    const folder = this.#folder();
    const state = this.#state();
    const last = state.last?.folder === folder ? state.last : null;
    const due = this.#dueAt();
    const status: BackupStatus = {
      running: this.#running !== null,
      last: last && { name: last.name, at: last.at, bytes: last.bytes },
      failure: state.failure,
      nextAt: due === null ? null : new Date(Math.max(due, this.#o.now())).toISOString(),
      problem: null,
      sameDrive: false,
      backups: [],
    };
    try {
      await inTime(
        (async () => {
          status.sameDrive = (await checkFolder(folder, this.#o.dataDir)).sameDrive;
          this.#checkConnected(folder);
          status.backups = await listBackups(folder, state.serverId);
        })(),
        ANSWER_MS,
      );
    } catch (error) {
      status.problem = toBackupError(error).problem;
    }
    return status;
  }

  // ---- schedule ------------------------------------------------------------------------------

  #folder(): string {
    return this.#o.system.settings.get('backup.folder');
  }

  #state(): BackupState {
    return (
      this.#o.system.settings.get('backupState') ?? {
        serverId: randomUUID(),
        last: null,
        failure: null,
      }
    );
  }

  /** When the next backup is due (in the past: now), or null when they are off. */
  #dueAt(): number | null {
    const { settings } = this.#o.system;
    const folder = this.#folder();
    if (!settings.get('backup.enabled') || folder === '') return null;
    const [hours = 0, minutes = 0] = settings.get('backup.time').split(':').map(Number);
    const now = this.#o.now();
    const at = new Date(now);
    at.setHours(hours, minutes, 0, 0);
    if (at.getTime() > now) at.setDate(at.getDate() - 1);
    const latest = at.getTime();
    const { last } = this.#state();
    if (last?.folder !== folder || Date.parse(last.at) < latest) return latest;
    at.setDate(at.getDate() + 1);
    return at.getTime();
  }

  // ---- making one ----------------------------------------------------------------------------

  #begin(scheduled: boolean): void {
    // Stored before the first copy is made: a restored server then knows its own backups.
    const { settings } = this.#o.system;
    if (!settings.get('backupState')) settings.set('backupState', this.#state());
    this.#running = this.#run(scheduled)
      .then(
        ({ last, serverId }) => settings.set('backupState', { serverId, last, failure: null }),
        (error: unknown) => {
          if (this.#stopped) return;
          this.#o.logger.warn({ err: error }, 'backup failed');
          const { problem, message } = toBackupError(error);
          const at = new Date(this.#o.now()).toISOString();
          settings.set('backupState', {
            ...this.#state(),
            failure: { at, problem, message },
          });
        },
      )
      .catch((error: unknown) => {
        this.#o.logger.warn({ err: error }, 'the result of a backup could not be stored');
      })
      .finally(() => {
        this.#running = null;
      });
  }

  /**
   * An unplugged drive can leave its empty mount folder behind, and a backup written there would
   * fill the computer's own drive. So a folder that had backups must still have the file.
   */
  #checkConnected(folder: string): void {
    if (this.#state().last?.folder === folder && !existsSync(join(folder, README_FILE))) {
      throw new BackupError('empty', 'The earlier backups are not in this folder');
    }
  }

  #alive(): void {
    if (this.#stopped) throw new BackupError('other', 'Beacon is stopping');
  }

  async #run(scheduled: boolean): Promise<{
    serverId: string;
    last: NonNullable<BackupState['last']>;
  }> {
    const folder = this.#folder();
    const { serverId } = this.#state();
    const work = join(this.#o.dataDir, WORK_DIR);
    const at = new Date(this.#o.now());
    const name = backupName(at);
    const target = join(folder, name);
    const partial = `${target}${PARTIAL}`;
    try {
      await inTime(checkFolder(folder, this.#o.dataDir), ANSWER_MS);
      if (scheduled) this.#checkConnected(folder);

      rmSync(work, { recursive: true, force: true });
      const shows = await this.#stage(work);
      const files = await filesIn(work);
      const manifest: BackupManifest = {
        format: BACKUP_FORMAT,
        serverId,
        createdAt: at.toISOString(),
        version: SERVER_VERSION,
        bytes: files.reduce((sum, file) => sum + file.bytes, 0),
        shows,
      };

      await inTime(mkdir(partial), ANSWER_MS);
      for (const file of files) {
        this.#alive();
        const to = join(partial, file.path);
        await inTime(copyChecked(join(work, file.path), to, file.bytes), COPY_MS);
      }
      const json = `${JSON.stringify(manifest, null, 2)}\n`;
      await inTime(writeFile(join(partial, MANIFEST_FILE), json), ANSWER_MS);
      await inTime(rename(partial, target), ANSWER_MS);
      await inTime(writeFile(join(folder, README_FILE), README_TEXT), ANSWER_MS);
      await this.#prune(folder, serverId, name).catch((error: unknown) => {
        this.#o.logger.warn({ err: error }, 'old backups could not be deleted');
      });
      return {
        serverId,
        last: { folder, name, at: manifest.createdAt, bytes: manifest.bytes },
      };
    } catch (error) {
      await inTime(rm(partial, { recursive: true, force: true }), ANSWER_MS).catch(() => undefined);
      throw error;
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  /** Consistent copies of everything worth keeping, in `work`. Returns the shows' names. */
  async #stage(work: string): Promise<string[]> {
    const { system, catalog, dataDir } = this.#o;
    const data = join(work, DATA_DIR);
    for (const dir of [data, join(data, 'shows'), join(data, 'venues'), join(work, SHOWS_DIR)]) {
      mkdirSync(dir, { recursive: true });
    }

    const systemCopy = join(data, SYSTEM_DB_FILE);
    await system.db.backup(systemCopy);
    finish(systemCopy, (db) => {
      db.prepare('DELETE FROM settings WHERE key = ?').run(PCO_SETTINGS_KEY);
      db.prepare('DELETE FROM sessions').run();
      // Rewrites the file, so nothing deleted now or earlier is left in its unused parts.
      db.exec('VACUUM');
    });

    for (const [repo, dir] of [
      [catalog.venues, 'venues'],
      [catalog.shows, 'shows'],
    ] as const) {
      for (const id of repo.ids()) {
        this.#alive();
        const to = join(data, dir, `${id}.sqlite`);
        try {
          await repo.handle(id).backup(to);
          finish(to);
        } catch (error) {
          if (this.#stopped) throw error;
          // A file Beacon cannot open still belongs in a backup; it must not stop the others.
          this.#o.logger.warn({ err: error, id }, 'a damaged file was backed up as it is');
          for (const suffix of ['', '-wal', '-shm', '-journal']) {
            rmSync(to + suffix, { force: true });
          }
          await copyFile(repo.path(id), to);
        }
      }
    }

    const library = join(dataDir, 'library');
    if (existsSync(library)) await cp(library, join(data, 'library'), { recursive: true });

    const names: string[] = [];
    const used = new Set<string>();
    for (const show of catalog.shows.list()) {
      this.#alive();
      const showFile = join(data, 'shows', `${show.id}.sqlite`);
      const venueFile = join(data, 'venues', `${show.venueId}.sqlite`);
      if (!existsSync(showFile) || !existsSync(venueFile)) continue;
      const venue = catalog.venues.get(show.venueId);
      const manifest = {
        format: 1,
        exportedAt: new Date(this.#o.now()).toISOString(),
        show: { id: show.id, name: show.name },
        venue: { id: show.venueId, name: venue?.name ?? '' },
      };
      const archive = zip([
        { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2)) },
        { name: 'show.sqlite', data: readFileSync(showFile) },
        { name: 'venue.sqlite', data: readFileSync(venueFile) },
      ]);
      const safe =
        show.name
          .replace(/[^\p{L}\p{N} _-]+/gu, '')
          .trim()
          .slice(0, 80) || 'Show';
      let file = safe;
      for (let n = 2; used.has(file.toLowerCase()); n++) file = `${safe} (${n})`;
      used.add(file.toLowerCase());
      writeFileSync(join(work, SHOWS_DIR, `${file}.beaconshow`), archive);
      names.push(show.name);
    }
    return names;
  }

  /** Delete this server's backups past the number to keep, and what a failed one left. */
  async #prune(folder: string, serverId: string, newest: string): Promise<void> {
    const keep = this.#o.system.settings.get('backup.keep');
    const backups = await inTime(listBackups(folder, serverId), COPY_MS);
    const old = backups.filter((backup) => backup.name !== newest).slice(keep - 1);
    for (const { name } of old) {
      const dir = join(folder, name);
      // Checked again right before deleting: only ever a backup this server made.
      if ((await readManifest(dir))?.serverId !== serverId) continue;
      await inTime(rm(dir, { recursive: true, force: true }), COPY_MS);
    }
  }
}

/** Make a copied database one plain file (no WAL), and refuse a damaged one. */
function finish(path: string, edit?: (db: Database.Database) => void): void {
  const db = new Database(path);
  try {
    db.pragma('journal_mode = DELETE');
    edit?.(db);
    if (db.pragma('quick_check', { simple: true }) !== 'ok') {
      throw new BackupError('other', 'A database is damaged');
    }
  } finally {
    db.close();
  }
}

async function filesIn(root: string): Promise<{ path: string; bytes: number }[]> {
  const files: { path: string; bytes: number }[] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files.push({ path: relative(root, path), bytes: (await stat(path)).size });
  }
  return files;
}

async function copyChecked(from: string, to: string, bytes: number): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  await copyFile(from, to);
  if ((await stat(to)).size !== bytes) {
    throw new BackupError('other', `A copied file is not complete: ${to}`);
  }
}
