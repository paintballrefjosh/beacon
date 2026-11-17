import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BeaconError } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { openDatabase } from '../db/migrate.js';
import type { DbKind, Migration } from '../db/migrate.js';

const UUID_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.sqlite$/i;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface FileRepoOptions {
  kind: DbKind;
  /** Directory holding `<id>.sqlite` files. */
  dir: string;
  backupDir: string;
  migrations: readonly Migration[];
  now: () => number;
  /** Called for files that cannot be opened (corrupt, newer schema). */
  onError?: (error: unknown, id: string) => void;
}

/**
 * Base for repositories where every entity is its own SQLite file (`<id>.sqlite`, SPEC §4.1).
 * Open handles are cached for the lifetime of the repository and closed with {@link close}.
 */
export abstract class FileRepo {
  protected readonly options: FileRepoOptions;
  readonly #handles = new Map<string, Db>();

  constructor(options: FileRepoOptions) {
    this.options = options;
    mkdirSync(options.dir, { recursive: true });
  }

  /** The file path for an id. Ids must be UUIDs, so no caller input can escape the directory. */
  path(id: string): string {
    if (!UUID.test(id)) throw BeaconError.validation(`Invalid ${this.options.kind} id`);
    return join(this.options.dir, `${id.toLowerCase()}.sqlite`);
  }

  exists(id: string): boolean {
    return UUID.test(id) && existsSync(this.path(id));
  }

  /** All ids with a file on disk. */
  ids(): string[] {
    return readdirSync(this.options.dir)
      .map((file) => UUID_FILE.exec(file)?.[1]?.toLowerCase())
      .filter((id): id is string => id !== undefined);
  }

  /** Open (and migrate) an existing entity file, or create it when `create` is set. */
  protected open(id: string, create = false): Db {
    const key = id.toLowerCase();
    const cached = this.#handles.get(key);
    if (cached?.open) return cached;
    const path = this.path(key);
    if (!create && !existsSync(path)) {
      throw BeaconError.notFound(`${this.options.kind} not found`, { id });
    }
    const { db } = openDatabase(path, {
      kind: this.options.kind,
      migrations: this.options.migrations,
      backupDir: this.options.backupDir,
      now: () => new Date(this.options.now()),
    });
    this.#handles.set(key, db);
    return db;
  }

  /** The open handle for an existing file (used by snapshot/duplicate backups). */
  handle(id: string): Db {
    return this.open(id);
  }

  /** Close the handle and delete the file and its WAL/SHM companions. */
  protected removeFile(id: string): void {
    const key = id.toLowerCase();
    const db = this.#handles.get(key);
    if (db?.open) db.close();
    this.#handles.delete(key);
    const path = this.path(key);
    for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
  }

  protected tryOpenAll<T>(read: (db: Db, id: string) => T): T[] {
    const result: T[] = [];
    for (const id of this.ids()) {
      try {
        result.push(read(this.open(id), id));
      } catch (error) {
        this.options.onError?.(error, id);
      }
    }
    return result;
  }

  close(): void {
    for (const db of this.#handles.values()) if (db.open) db.close();
    this.#handles.clear();
  }
}
