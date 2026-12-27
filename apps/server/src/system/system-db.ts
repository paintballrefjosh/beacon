import { join } from 'node:path';
import type { Database as Db } from 'better-sqlite3';
import { SYSTEM_MIGRATIONS } from '../db/migrations.js';
import { openDatabase } from '../db/migrate.js';
import type { MigrationResult } from '../db/migrate.js';
import { RoleOverrideStore, SessionStore, TokenStore, UserStore } from './accounts-store.js';
import { ArtnetAliasStore } from './artnet-alias-store.js';
import { ArtnetMappedStore } from './artnet-mapped-store.js';
import { ArtnetOverrideStore } from './artnet-override-store.js';
import { AuditStore } from './audit-store.js';
import { LayoutStore } from './layout-store.js';
import { protectDataDir } from './protect-data-dir.js';
import { SettingsStore } from './settings-store.js';
import { SurfaceStore } from './surface-store.js';

export const SYSTEM_DB_FILE = 'system.sqlite';
const PRIVATE_FILES = ['', '-wal', '-shm'].map((end) => `${SYSTEM_DB_FILE}${end}`);

/** `<dataDir>/system.sqlite` with its stores. */
export class SystemDb {
  readonly db: Db;
  readonly migration: MigrationResult;
  /** What other accounts on this computer can still open (see `protectDataDir`). */
  readonly unprotected: readonly string[];
  readonly users: UserStore;
  readonly sessions: SessionStore;
  readonly tokens: TokenStore;
  readonly roleOverrides: RoleOverrideStore;
  readonly settings: SettingsStore;
  readonly audit: AuditStore;
  readonly layouts: LayoutStore;
  readonly surfaces: SurfaceStore;
  readonly artnetOverrides: ArtnetOverrideStore;
  readonly artnetMapped: ArtnetMappedStore;
  readonly artnetAliases: ArtnetAliasStore;

  constructor(dataDir: string, now: () => number = Date.now) {
    // Before opening, so SQLite's side files get the same mode; again after, for a new database.
    protectDataDir(dataDir, PRIVATE_FILES);
    const { db, migration } = openDatabase(join(dataDir, SYSTEM_DB_FILE), {
      kind: 'system',
      migrations: SYSTEM_MIGRATIONS,
      backupDir: join(dataDir, 'backups'),
      now: () => new Date(now()),
    });
    this.db = db;
    this.migration = migration;
    this.unprotected = protectDataDir(dataDir, PRIVATE_FILES);
    this.users = new UserStore(db, now);
    this.sessions = new SessionStore(db, now);
    this.tokens = new TokenStore(db, now);
    this.roleOverrides = new RoleOverrideStore(db);
    this.settings = new SettingsStore(db, now);
    this.audit = new AuditStore(db, now);
    this.layouts = new LayoutStore(db, now);
    this.surfaces = new SurfaceStore(db);
    this.artnetOverrides = new ArtnetOverrideStore(db);
    this.artnetMapped = new ArtnetMappedStore(db);
    this.artnetAliases = new ArtnetAliasStore(db);
  }

  close(): void {
    if (!this.db.open) return;
    this.audit.close();
    this.db.close();
  }
}
