import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SHOW_MIGRATIONS, SYSTEM_MIGRATIONS, VENUE_MIGRATIONS } from '../src/db/migrations.js';
import { SchemaTooNewError, openDatabase } from '../src/db/migrate.js';
import type { Migration } from '../src/db/migrate.js';
import { SystemDb } from '../src/system/system-db.js';
import { Catalog } from '../src/catalog/catalog.js';
import { disposeAll, makeTempDir } from './helpers.js';

afterEach(disposeAll);

const tables = (db: Database.Database): string[] =>
  (
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as {
      name: string;
    }[]
  ).map((r) => r.name);

describe('migration runner', () => {
  it('creates a fresh database at the latest version in WAL mode, without a backup', () => {
    const dir = makeTempDir();
    const { db, migration } = openDatabase(join(dir, 'system.sqlite'), {
      kind: 'system',
      migrations: SYSTEM_MIGRATIONS,
      backupDir: join(dir, 'backups'),
    });
    expect(migration).toEqual({ kind: 'system', from: 0, to: SYSTEM_MIGRATIONS.length });
    expect(db.pragma('user_version', { simple: true })).toBe(SYSTEM_MIGRATIONS.length);
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(tables(db)).toEqual(
      expect.arrayContaining([
        'users',
        'sessions',
        'api_tokens',
        'settings',
        'audit_log',
        'role_permission_overrides',
      ]),
    );
    db.close();
    expect(existsSync(join(dir, 'backups'))).toBe(false);
  });

  it('upgrades an existing database and backs it up first', () => {
    const dir = makeTempDir();
    const path = join(dir, 'system.sqlite');
    const backupDir = join(dir, 'backups');

    // An "old" install: only migration 1 applied, with data in it.
    const old = openDatabase(path, {
      kind: 'system',
      migrations: SYSTEM_MIGRATIONS.slice(0, 1),
      backupDir,
    });
    old.db
      .prepare(
        `INSERT INTO users (id, name, role, credential_kind, secret_hash, created_at, updated_at)
         VALUES ('u1', 'Old Admin', 'admin', 'pin', 'x', 't', 't')`,
      )
      .run();
    expect(old.db.pragma('user_version', { simple: true })).toBe(1);
    expect(tables(old.db)).not.toContain('audit_log');
    old.db.close();
    expect(existsSync(backupDir)).toBe(false);

    const upgraded = openDatabase(path, {
      kind: 'system',
      migrations: SYSTEM_MIGRATIONS,
      backupDir,
      now: () => new Date('2026-11-16T12:00:00.000Z'),
    });
    expect(upgraded.migration.from).toBe(1);
    expect(upgraded.migration.to).toBe(SYSTEM_MIGRATIONS.length);
    expect(upgraded.migration.backupPath).toBeDefined();
    expect(tables(upgraded.db)).toContain('audit_log');
    // Data survived the upgrade.
    expect(upgraded.db.prepare('SELECT name FROM users').all()).toEqual([{ name: 'Old Admin' }]);
    upgraded.db.close();

    // The backup is a standalone copy of the pre-migration database.
    const backups = readdirSync(backupDir);
    expect(backups).toEqual(['system.v1.2026-11-16T12-00-00-000Z.sqlite']);
    const backup = new Database(join(backupDir, backups[0] as string), { readonly: true });
    expect(backup.pragma('user_version', { simple: true })).toBe(1);
    expect(tables(backup)).not.toContain('audit_log');
    expect(backup.prepare('SELECT name FROM users').all()).toEqual([{ name: 'Old Admin' }]);
    backup.close();
  });

  it('migration 3 clears the placeholder role of custom-permission tokens', () => {
    const dir = makeTempDir();
    const path = join(dir, 'system.sqlite');
    const old = openDatabase(path, {
      kind: 'system',
      migrations: SYSTEM_MIGRATIONS.slice(0, 2),
      backupDir: join(dir, 'backups'),
    });
    const insert = old.db.prepare(
      `INSERT INTO api_tokens (id, name, secret_hash, role, permissions, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, 'u1', 't')`,
    );
    insert.run('t-role', 'by role', 'h1', 'operator', null);
    insert.run('t-custom', 'custom', 'h2', 'admin', '["show.view"]');
    old.db.close();

    const upgraded = openDatabase(path, {
      kind: 'system',
      migrations: SYSTEM_MIGRATIONS,
      backupDir: join(dir, 'backups'),
    });
    expect(
      upgraded.db.prepare('SELECT id, role, permissions FROM api_tokens ORDER BY id').all(),
    ).toEqual([
      { id: 't-custom', role: null, permissions: '["show.view"]' },
      { id: 't-role', role: 'operator', permissions: null },
    ]);
    // A token must have a role xor a custom permission list.
    expect(() => insert.run('bad', 'x', 'h3', null, null)).toThrow();
    expect(() => insert.run('bad2', 'x', 'h4', 'admin', '["show.view"]')).toThrow();
    upgraded.db.close();
  });

  it('migration 10 maps the Art-Net nodes that already had a port override, and no other', () => {
    const dir = makeTempDir();
    const path = join(dir, 'system.sqlite');
    const old = openDatabase(path, {
      kind: 'system',
      migrations: SYSTEM_MIGRATIONS.slice(0, 9),
      backupDir: join(dir, 'backups'),
    });
    const insert = old.db.prepare('INSERT INTO artnet_overrides (id, data) VALUES (?, ?)');
    const override = (deviceId: string, port: number) =>
      JSON.stringify({ id: `${deviceId}/${port}/0`, deviceId, deviceName: 'Box', universe: 17 });
    insert.run('aa:bb:cc:00:00:05/1/0', override('aa:bb:cc:00:00:05', 1));
    insert.run('aa:bb:cc:00:00:05/2/0', override('aa:bb:cc:00:00:05', 2));
    old.db.close();

    const upgraded = openDatabase(path, {
      kind: 'system',
      migrations: SYSTEM_MIGRATIONS,
      backupDir: join(dir, 'backups'),
    });
    const rows = upgraded.db.prepare('SELECT id FROM artnet_mapped_nodes').all();
    expect(rows).toEqual([{ id: 'aa:bb:cc:00:00:05' }]);
    upgraded.db.close();
  });

  it('migration 7 drops the obsolete clearAfterRecord setting; a stale row never breaks loading', () => {
    const dir = makeTempDir();
    const path = join(dir, 'system.sqlite');
    const old = openDatabase(path, {
      kind: 'system',
      migrations: SYSTEM_MIGRATIONS.slice(0, 6),
      backupDir: join(dir, 'backups'),
    });
    const put = old.db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 't')");
    put.run('programmer.clearAfterRecord', 'false');
    put.run('venue.createHouseLook', 'false');
    old.db.close();

    // The settings store reads only the keys it knows, so a database that still has the row
    // loads fine (this is also what happens before the migration runs).
    const sys = new SystemDb(dir);
    expect(sys.migration.to).toBe(SYSTEM_MIGRATIONS.length);
    expect(sys.db.prepare('SELECT key FROM settings ORDER BY key').all()).toEqual([
      { key: 'venue.createHouseLook' },
    ]);
    expect(sys.settings.all()).not.toHaveProperty('programmer.clearAfterRecord');
    expect(sys.settings.get('venue.createHouseLook')).toBe(false);
    sys.close();
  });

  it('a settings row of an unknown key is ignored, not an error', () => {
    const dir = makeTempDir();
    const sys = new SystemDb(dir);
    sys.db
      .prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, 't')")
      .run('programmer.clearAfterRecord', 'true');
    expect(sys.settings.all()).not.toHaveProperty('programmer.clearAfterRecord');
    expect(sys.settings.get('network.port')).toBe(8080);
    sys.close();
  });

  it('migration 4 adds layouts and layout_locked, keeping users, after a backup', () => {
    const dir = makeTempDir();
    const path = join(dir, 'system.sqlite');
    const old = openDatabase(path, {
      kind: 'system',
      migrations: SYSTEM_MIGRATIONS.slice(0, 3),
      backupDir: join(dir, 'backups'),
    });
    old.db
      .prepare(
        `INSERT INTO users (id, name, role, credential_kind, secret_hash, created_at, updated_at)
         VALUES ('u1', 'Ann', 'operator', 'pin', 'h', 't', 't')`,
      )
      .run();
    expect(tables(old.db)).not.toContain('layouts');
    old.db.close();

    const upgraded = openDatabase(path, {
      kind: 'system',
      migrations: SYSTEM_MIGRATIONS,
      backupDir: join(dir, 'backups'),
    });
    expect(upgraded.migration).toMatchObject({
      kind: 'system',
      from: 3,
      to: SYSTEM_MIGRATIONS.length,
    });
    expect(upgraded.migration.backupPath).toBeDefined();
    expect(tables(upgraded.db)).toContain('layouts');
    expect(upgraded.db.prepare('SELECT id, layout_locked FROM users').all()).toEqual([
      { id: 'u1', layout_locked: 0 },
    ]);

    const insert = upgraded.db.prepare(
      `INSERT INTO layouts (id, name, scope, owner_id, role, current, payload, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '{}', 't', 't')`,
    );
    insert.run('l1', 'Main', 'user', 'u1', null, 0);
    insert.run('l2', 'Current', 'user', 'u1', null, 1);
    insert.run('r1', 'Default', 'role', null, 'operator', 0);
    // One working layout per user, one default per role, unique names per user.
    expect(() => insert.run('l3', 'Other', 'user', 'u1', null, 1)).toThrow();
    expect(() => insert.run('r2', 'Default 2', 'role', null, 'operator', 0)).toThrow();
    expect(() => insert.run('l4', 'main', 'user', 'u1', null, 0)).toThrow();
    // A user layout needs an owner; a role default must not have one.
    expect(() => insert.run('l5', 'x', 'user', null, null, 0)).toThrow();
    expect(() => insert.run('r3', 'x', 'role', 'u1', 'admin', 0)).toThrow();
    // Deleting the user deletes their layouts, not the role default.
    upgraded.db.prepare("DELETE FROM users WHERE id = 'u1'").run();
    expect(upgraded.db.prepare('SELECT id FROM layouts').all()).toEqual([{ id: 'r1' }]);
    upgraded.db.close();
  });

  it('does not back up or touch a database that is already current', () => {
    const dir = makeTempDir();
    const path = join(dir, 'venue.sqlite');
    const options = {
      kind: 'venue' as const,
      migrations: VENUE_MIGRATIONS,
      backupDir: join(dir, 'backups'),
    };
    openDatabase(path, options).db.close();
    const again = openDatabase(path, options);
    expect(again.migration).toMatchObject({
      from: VENUE_MIGRATIONS.length,
      to: VENUE_MIGRATIONS.length,
    });
    expect(again.migration.backupPath).toBeUndefined();
    again.db.close();
    expect(existsSync(options.backupDir)).toBe(false);
  });

  it('show migration 5 turns split cue timing into one fadeSec, after a backup', () => {
    const dir = makeTempDir();
    const path = join(dir, 'show.sqlite');
    // A show database at the old schema version (4) holding cues with the old split timing.
    const old = openDatabase(path, {
      kind: 'show',
      migrations: SHOW_MIGRATIONS.slice(0, 4),
      backupDir: join(dir, 'backups'),
    });
    old.db
      .prepare("INSERT INTO cuelists (id, data) VALUES ('l1', ?)")
      .run(JSON.stringify({ id: 'l1', number: 1, name: 'Service' }));
    const insert = old.db.prepare('INSERT INTO cues (id, cuelist_id, data) VALUES (?, ?, ?)');
    const cueJson = (id: string, number: string, timing: unknown, extra: object = {}): string =>
      JSON.stringify({ id, number, name: `Cue ${number}`, timing, values: {}, ...extra });
    insert.run(
      'c1',
      'l1',
      cueJson('c1', '1', {
        fadeInSec: 1.5,
        fadeOutSec: 4,
        delayInSec: 0.5,
        delayOutSec: 2,
        byCategory: { Color: { fadeSec: 9, delaySec: 1 } },
        curve: 'ease',
      }),
    );
    insert.run(
      'c2',
      'l1',
      cueJson('c2', '2', { fadeInSec: 6, fadeOutSec: 3, delayInSec: 0, delayOutSec: 0 }),
    );
    // A cue pending review keeps its old self in `review.previous`.
    insert.run(
      'c3',
      'l1',
      cueJson(
        'c3',
        '3',
        { fadeInSec: 2, fadeOutSec: 2, delayInSec: 0, delayOutSec: 0 },
        {
          review: {
            status: 'pending',
            previous: { id: 'c3', number: '3', timing: { fadeInSec: 1, fadeOutSec: 7 } },
          },
        },
      ),
    );
    insert.run(
      'c4',
      'l1',
      JSON.stringify({ id: 'c4', number: '4', name: 'No timing', values: {} }),
    );
    old.db.close();

    const upgraded = openDatabase(path, {
      kind: 'show',
      migrations: SHOW_MIGRATIONS,
      backupDir: join(dir, 'backups'),
    });
    expect(upgraded.migration).toMatchObject({ kind: 'show', from: 4, to: SHOW_MIGRATIONS.length });
    expect(upgraded.migration.backupPath).toBeDefined();
    const timingOf = (id: string): unknown =>
      (
        JSON.parse(
          (upgraded.db.prepare('SELECT data FROM cues WHERE id = ?').get(id) as { data: string })
            .data,
        ) as { timing?: unknown; review?: { previous: { timing: unknown } } }
      ).timing;
    // fadeSec = max(fade in, fade out); the delays and per-category overrides are gone.
    expect(timingOf('c1')).toEqual({ fadeSec: 4, curve: 'ease' });
    expect(timingOf('c2')).toEqual({ fadeSec: 6 });
    expect(timingOf('c3')).toEqual({ fadeSec: 2 });
    const c3 = JSON.parse(
      (upgraded.db.prepare("SELECT data FROM cues WHERE id = 'c3'").get() as { data: string }).data,
    ) as { review: { previous: { timing: unknown } } };
    expect(c3.review.previous.timing).toEqual({ fadeSec: 7 });
    expect(timingOf('c4')).toBeUndefined(); // no timing stored: the schema default (2 s) applies
    // The unique cue numbers still work.
    expect(upgraded.db.prepare('SELECT count(*) AS n FROM cues').get()).toEqual({ n: 4 });
    upgraded.db.close();

    // The backup is the untouched old database.
    const backup = new Database(upgraded.migration.backupPath ?? '', { readonly: true });
    expect(backup.pragma('user_version', { simple: true })).toBe(4);
    expect(
      (backup.prepare("SELECT data FROM cues WHERE id = 'c1'").get() as { data: string }).data,
    ).toContain('fadeInSec');
    backup.close();

    // Running it again is a no-op.
    const again = openDatabase(path, {
      kind: 'show',
      migrations: SHOW_MIGRATIONS,
      backupDir: join(dir, 'backups'),
    });
    expect(again.migration.from).toBe(SHOW_MIGRATIONS.length);
    again.db.close();
  });

  it('show migrations 6 and 8 seed the six preset categories and keep every preset in its own', () => {
    const dir = makeTempDir();
    const path = join(dir, 'show.sqlite');
    const old = openDatabase(path, {
      kind: 'show',
      migrations: SHOW_MIGRATIONS.slice(0, 5),
      backupDir: join(dir, 'backups'),
    });
    const insert = old.db.prepare('INSERT INTO presets (id, data) VALUES (?, ?)');
    for (const [id, category] of [
      ['p1', 'Color'],
      ['p2', 'All'],
    ] as const) {
      insert.run(
        id,
        JSON.stringify({ id, number: 1, name: id, category, scope: 'show', values: {} }),
      );
    }
    old.db.close();
    const upgraded = openDatabase(path, {
      kind: 'show',
      migrations: SHOW_MIGRATIONS,
      backupDir: join(dir, 'backups'),
    });
    const categories = (
      upgraded.db.prepare('SELECT data FROM preset_categories').all() as { data: string }[]
    )
      .map((row) => JSON.parse(row.data) as { id: string; order: number; families: string[] })
      .sort((a, b) => a.order - b.order);
    expect(categories.map((c) => c.id)).toEqual([
      'Intensity',
      'Position',
      'Color',
      'Beam',
      'All',
      'Effects',
    ]);
    expect(categories[4]?.families).toEqual(['Intensity', 'Color', 'Position', 'Beam', 'Other']);
    expect(categories[5]).toEqual({
      id: 'Effects',
      name: 'Effects',
      order: 5,
      families: ['Effects'],
    });
    expect(upgraded.db.prepare('SELECT id, category FROM presets ORDER BY id').all()).toEqual([
      { id: 'p1', category: 'Color' },
      { id: 'p2', category: 'All' },
    ]);
    upgraded.db.close();
  });

  it('show migration 7 gives every cuelist `backFromFirst: "default"` and keeps an existing one', () => {
    const dir = makeTempDir();
    const path = join(dir, 'show.sqlite');
    const old = openDatabase(path, {
      kind: 'show',
      migrations: SHOW_MIGRATIONS.slice(0, 6),
      backupDir: join(dir, 'backups'),
    });
    const insert = old.db.prepare('INSERT INTO cuelists (id, data) VALUES (?, ?)');
    insert.run('l1', JSON.stringify({ id: 'l1', number: 1, name: 'Service', wrap: true }));
    insert.run(
      'l2',
      JSON.stringify({ id: 'l2', number: 2, name: 'Offering', backFromFirst: 'last' }),
    );
    old.db.close();
    const upgraded = openDatabase(path, {
      kind: 'show',
      migrations: SHOW_MIGRATIONS,
      backupDir: join(dir, 'backups'),
    });
    expect(upgraded.migration).toMatchObject({ from: 6, to: SHOW_MIGRATIONS.length });
    const stored = (
      upgraded.db.prepare('SELECT data FROM cuelists ORDER BY number').all() as { data: string }[]
    ).map((row) => JSON.parse(row.data) as { wrap?: boolean; backFromFirst?: string });
    expect(stored.map((l) => l.backFromFirst)).toEqual(['default', 'last']);
    expect(stored[0]?.wrap).toBe(true); // nothing else changed
    upgraded.db.close();
  });

  it('rolls a failing migration back and keeps the previous version', () => {
    const dir = makeTempDir();
    const path = join(dir, 'show.sqlite');
    const good: Migration = {
      version: 1,
      name: 'one',
      up: (db) => void db.exec('CREATE TABLE a (id INTEGER)'),
    };
    const bad: Migration = {
      version: 2,
      name: 'two',
      up(db) {
        db.exec('CREATE TABLE b (id INTEGER)');
        throw new Error('boom');
      },
    };
    const options = { kind: 'show' as const, backupDir: join(dir, 'backups') };
    openDatabase(path, { ...options, migrations: [good] }).db.close();
    expect(() => openDatabase(path, { ...options, migrations: [good, bad] })).toThrow('boom');

    const check = openDatabase(path, { ...options, migrations: [good] });
    expect(check.db.pragma('user_version', { simple: true })).toBe(1);
    expect(tables(check.db)).not.toContain('b');
    check.db.close();
    // The backup taken before the failed attempt exists.
    expect(readdirSync(options.backupDir)).toHaveLength(1);
  });

  it('refuses a database written by a newer version', () => {
    const dir = makeTempDir();
    const path = join(dir, 'show.sqlite');
    const raw = new Database(path);
    raw.pragma('user_version = 99');
    raw.exec('CREATE TABLE x (id INTEGER)');
    raw.close();
    expect(() =>
      openDatabase(path, {
        kind: 'show',
        migrations: SHOW_MIGRATIONS,
        backupDir: join(dir, 'backups'),
      }),
    ).toThrow(SchemaTooNewError);
  });

  it('requires consecutive migration versions', () => {
    const dir = makeTempDir();
    expect(() =>
      openDatabase(join(dir, 'x.sqlite'), {
        kind: 'show',
        migrations: [{ version: 2, name: 'gap', up: () => undefined }],
        backupDir: dir,
      }),
    ).toThrow(/expected 1/);
  });
});

describe('persistence layout', () => {
  it('keeps each venue and show in its own SQLite file with metadata', () => {
    const dir = makeTempDir();
    const catalog = new Catalog(dir);
    const venue = catalog.venues.create({ name: 'Chapel', createHouseLook: true });
    const show = catalog.shows.create({ name: 'Easter', venueId: venue.id });
    catalog.close();

    expect(readdirSync(join(dir, 'venues'))).toContain(`${venue.id}.sqlite`);
    expect(readdirSync(join(dir, 'shows'))).toContain(`${show.id}.sqlite`);

    const showDb = new Database(join(dir, 'shows', `${show.id}.sqlite`), { readonly: true });
    expect(showDb.pragma('user_version', { simple: true })).toBe(SHOW_MIGRATIONS.length);
    expect(tables(showDb)).toEqual(
      expect.arrayContaining(['show', 'cuelists', 'cues', 'presets', 'effects']),
    );
    expect(showDb.prepare('SELECT venue_id FROM show').get()).toEqual({ venue_id: venue.id });
    showDb.close();

    const venueDb = new Database(join(dir, 'venues', `${venue.id}.sqlite`), { readonly: true });
    expect(tables(venueDb)).toEqual(
      expect.arrayContaining(['venue', 'fixtures', 'groups', 'presets', 'profiles']),
    );
    venueDb.close();
  });

  it('reopens data after a restart and skips unreadable files', () => {
    const dir = makeTempDir();
    const first = new Catalog(dir);
    const venue = first.venues.create({ name: 'Chapel', createHouseLook: false });
    first.close();

    const errors: string[] = [];
    const second = new Catalog(dir, Date.now, (_error, id) => errors.push(id));
    expect(second.venues.list().map((v) => v.id)).toEqual([venue.id]);
    expect(second.venues.require(venue.id).settings.createHouseLook).toBe(false);
    second.close();
    expect(errors).toEqual([]);
  });

  it('stores the system database under the data directory and persists settings', () => {
    const dir = makeTempDir();
    const first = new SystemDb(dir);
    first.settings.set('network.host', '0.0.0.0');
    first.close();
    expect(existsSync(join(dir, 'system.sqlite'))).toBe(true);
    const second = new SystemDb(dir);
    expect(second.settings.get('network.host')).toBe('0.0.0.0');
    expect(second.settings.get('startup.mode')).toBe('onOpen');
    expect(second.settings.get('network.port')).toBe(8080);
    second.close();
  });
});
