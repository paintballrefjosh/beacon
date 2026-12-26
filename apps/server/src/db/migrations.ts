import {
  defaultStageObjects,
  newId,
  normalizeRoomObject,
  roomObjectSchema,
  upgradeGroupDoc,
  venuePlanSchema,
} from '@beacon/core';
import type { RoomObjectId } from '@beacon/core';
import type { Migration } from './migrate.js';

/**
 * System database (`system.sqlite`): accounts, sessions, tokens, settings, audit.
 * Timestamps are ISO-8601 UTC strings; ids are UUIDv7 strings.
 */
export const SYSTEM_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'accounts, sessions, tokens, settings',
    up(db) {
      db.exec(`
        CREATE TABLE users (
          id             TEXT PRIMARY KEY,
          name           TEXT NOT NULL UNIQUE COLLATE NOCASE,
          role           TEXT NOT NULL CHECK (role IN ('operator', 'programmer', 'admin')),
          credential_kind TEXT NOT NULL CHECK (credential_kind IN ('pin', 'password')),
          secret_hash    TEXT NOT NULL,
          disabled       INTEGER NOT NULL DEFAULT 0,
          created_at     TEXT NOT NULL,
          updated_at     TEXT NOT NULL,
          last_login_at  TEXT
        );

        -- Admin-configured per-role permission toggles (SPEC §2.1). Absent row = role default.
        CREATE TABLE role_permission_overrides (
          role       TEXT NOT NULL CHECK (role IN ('operator', 'programmer', 'admin')),
          permission TEXT NOT NULL,
          granted    INTEGER NOT NULL,
          PRIMARY KEY (role, permission)
        );

        -- The session id itself is only ever stored as a SHA-256 hash.
        CREATE TABLE sessions (
          id_hash      TEXT PRIMARY KEY,
          user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          created_at   TEXT NOT NULL,
          expires_at   TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          ip           TEXT,
          user_agent   TEXT
        );
        CREATE INDEX sessions_user ON sessions(user_id);
        CREATE INDEX sessions_expiry ON sessions(expires_at);

        -- created_by is deliberately not a foreign key: tokens outlive the user who made them.
        CREATE TABLE api_tokens (
          id           TEXT PRIMARY KEY,
          name         TEXT NOT NULL,
          secret_hash  TEXT NOT NULL UNIQUE,
          role         TEXT NOT NULL CHECK (role IN ('operator', 'programmer', 'admin')),
          permissions  TEXT,
          created_by   TEXT NOT NULL,
          created_at   TEXT NOT NULL,
          expires_at   TEXT,
          last_used_at TEXT,
          revoked_at   TEXT
        );

        CREATE TABLE settings (
          key        TEXT PRIMARY KEY,
          value      TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 2,
    name: 'audit log',
    up(db) {
      db.exec(`
        CREATE TABLE audit_log (
          id          TEXT PRIMARY KEY,
          at          TEXT NOT NULL,
          actor_kind  TEXT NOT NULL,
          actor_id    TEXT NOT NULL,
          actor_name  TEXT NOT NULL,
          via         TEXT NOT NULL,
          command     TEXT NOT NULL,
          show_id     TEXT,
          input       TEXT,
          ok          INTEGER NOT NULL,
          error_code  TEXT,
          undoable    INTEGER NOT NULL DEFAULT 0,
          duration_ms REAL
        );
        CREATE INDEX audit_at ON audit_log(at);
        CREATE INDEX audit_actor ON audit_log(actor_id, at);
      `);
    },
  },
  {
    version: 3,
    name: 'tokens: role is null for custom-permission tokens',
    up(db) {
      // SQLite cannot relax a NOT NULL/CHECK in place, so rebuild the table. A token has either
      // a role or a custom permission list (`apiTokenSchema`); existing custom-permission tokens
      // lose the placeholder role they were created with.
      db.exec(`
        CREATE TABLE api_tokens_new (
          id           TEXT PRIMARY KEY,
          name         TEXT NOT NULL,
          secret_hash  TEXT NOT NULL UNIQUE,
          role         TEXT CHECK (role IN ('operator', 'programmer', 'admin')),
          permissions  TEXT,
          created_by   TEXT NOT NULL,
          created_at   TEXT NOT NULL,
          expires_at   TEXT,
          last_used_at TEXT,
          revoked_at   TEXT,
          CHECK ((role IS NULL) <> (permissions IS NULL))
        );
        INSERT INTO api_tokens_new
          (id, name, secret_hash, role, permissions, created_by, created_at, expires_at,
           last_used_at, revoked_at)
        SELECT id, name, secret_hash,
               CASE WHEN permissions IS NULL THEN role ELSE NULL END,
               permissions, created_by, created_at, expires_at, last_used_at, revoked_at
        FROM api_tokens;
        DROP TABLE api_tokens;
        ALTER TABLE api_tokens_new RENAME TO api_tokens;
      `);
    },
  },
  {
    version: 4,
    name: 'layouts and the per-user layout lock',
    up(db) {
      // Layouts (SPEC §10.1) are opaque JSON documents. `scope = 'user'` rows belong to
      // `owner_id` (named layouts, plus at most one working layout with `current = 1`);
      // `scope = 'role'` rows are the published default of `role` (at most one per role).
      // Deleting a user deletes their layouts. `layout_locked` stops a user from changing
      // their own layouts (an Admin sets it with `user.update`).
      db.exec(`
        ALTER TABLE users ADD COLUMN layout_locked INTEGER NOT NULL DEFAULT 0;

        CREATE TABLE layouts (
          id         TEXT PRIMARY KEY,
          name       TEXT NOT NULL,
          scope      TEXT NOT NULL CHECK (scope IN ('user', 'role')),
          owner_id   TEXT REFERENCES users(id) ON DELETE CASCADE,
          role       TEXT CHECK (role IN ('operator', 'programmer', 'admin')),
          current    INTEGER NOT NULL DEFAULT 0,
          payload    TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          CHECK ((scope = 'user' AND owner_id IS NOT NULL AND role IS NULL)
              OR (scope = 'role' AND owner_id IS NULL AND role IS NOT NULL AND current = 0))
        );
        CREATE UNIQUE INDEX layouts_role_default ON layouts(role) WHERE scope = 'role';
        CREATE UNIQUE INDEX layouts_user_current ON layouts(owner_id) WHERE current = 1;
        CREATE UNIQUE INDEX layouts_user_name ON layouts(owner_id, name COLLATE NOCASE)
          WHERE scope = 'user' AND current = 0;
      `);
    },
  },
  {
    version: 5,
    name: 'control surfaces and bindings',
    up(db) {
      // Control surfaces (SPEC §12.1) are machine-level: they describe the MIDI/OSC hardware of
      // THIS server, so they live here and not in a venue or show. Rows are `(id, data JSON)`
      // documents validated with the `@beacon/core` schemas (`surfaceSchema`, `bindingSchema`),
      // like the venue/show entity tables, so they take part in undo and change events.
      // `bindings.surface_id` is a virtual generated column over the document (indexed for the
      // per-surface listing); there is no foreign key, `surface.delete` removes the bindings.
      db.exec(`
        CREATE TABLE surfaces (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE bindings (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        ALTER TABLE bindings ADD COLUMN surface_id TEXT
          GENERATED ALWAYS AS (json_extract(data, '$.surfaceId')) VIRTUAL;
        CREATE INDEX bindings_surface ON bindings(surface_id);
      `);
    },
  },
  {
    version: 6,
    name: 'ProPresenter connections',
    up(db) {
      // ProPresenter machines Beacon follows (SPEC §12.2): machine-level like control surfaces,
      // `(id, data JSON)` documents validated with `proPresenterConnectionSchema`.
      db.exec(`CREATE TABLE propresenter_connections (id TEXT PRIMARY KEY, data TEXT NOT NULL);`);
    },
  },
  {
    version: 7,
    name: 'drop the obsolete "clear Live after recording" setting',
    up(db) {
      // Live never records into a cue any more, so the setting is gone. The settings store
      // already ignores rows of unknown keys; this just removes the leftover row.
      db.prepare('DELETE FROM settings WHERE key = ?').run('programmer.clearAfterRecord');
    },
  },
  {
    version: 8,
    name: 'Art-Net port universe overrides',
    up(db) {
      // Per-port overrides (SPEC §8.1.1) belong to the output configuration of this server, so
      // they live here: `(id, data JSON)` documents validated with `artnetOverrideSchema`, so
      // they take part in undo and change events.
      db.exec(`CREATE TABLE artnet_overrides (id TEXT PRIMARY KEY, data TEXT NOT NULL);`);
    },
  },
  {
    version: 9,
    name: 'shared layouts and a working layout per computer',
    up(db) {
      // A layout can now be `shared` (a whole-workspace layout every user can load, no owner),
      // and a user's working layout belongs to one computer (`computer_id`; NULL is the one from
      // before computers had their own, which seeds a computer that has none yet). SQLite cannot
      // change a CHECK constraint, so the table is rebuilt.
      db.exec(`
        CREATE TABLE layouts_new (
          id          TEXT PRIMARY KEY,
          name        TEXT NOT NULL,
          scope       TEXT NOT NULL CHECK (scope IN ('user', 'role', 'shared')),
          owner_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
          role        TEXT CHECK (role IN ('operator', 'programmer', 'admin')),
          current     INTEGER NOT NULL DEFAULT 0,
          computer_id TEXT,
          payload     TEXT NOT NULL,
          created_at  TEXT NOT NULL,
          updated_at  TEXT NOT NULL,
          CHECK ((scope = 'user' AND owner_id IS NOT NULL AND role IS NULL)
              OR (scope = 'role' AND owner_id IS NULL AND role IS NOT NULL AND current = 0)
              OR (scope = 'shared' AND owner_id IS NULL AND role IS NULL AND current = 0))
        );
        INSERT INTO layouts_new
          (id, name, scope, owner_id, role, current, computer_id, payload, created_at, updated_at)
        SELECT id, name, scope, owner_id, role, current, NULL, payload, created_at, updated_at
        FROM layouts;
        DROP TABLE layouts;
        ALTER TABLE layouts_new RENAME TO layouts;
        CREATE UNIQUE INDEX layouts_role_default ON layouts(role) WHERE scope = 'role';
        CREATE UNIQUE INDEX layouts_user_current ON layouts(owner_id, COALESCE(computer_id, ''))
          WHERE current = 1;
        CREATE UNIQUE INDEX layouts_user_name ON layouts(owner_id, name COLLATE NOCASE)
          WHERE scope = 'user' AND current = 0;
        CREATE UNIQUE INDEX layouts_shared_name ON layouts(name COLLATE NOCASE)
          WHERE scope = 'shared';
      `);
    },
  },
  {
    version: 10,
    name: 'Art-Net mapped nodes',
    up(db) {
      // Beacon sends Art-Net only to nodes an Admin has mapped (SPEC §8.1.1): `(id, data JSON)`
      // documents validated with `artnetMappedNodeSchema`. A node that already has a port
      // override was chosen by an Admin, so it starts out mapped; every other node must be
      // mapped once.
      db.exec(`CREATE TABLE artnet_mapped_nodes (id TEXT PRIMARY KEY, data TEXT NOT NULL);`);
      const rows = db.prepare('SELECT data FROM artnet_overrides ORDER BY id').all() as {
        data: string;
      }[];
      const insert = db.prepare(
        'INSERT OR IGNORE INTO artnet_mapped_nodes (id, data) VALUES (?, ?)',
      );
      for (const row of rows) {
        const override = JSON.parse(row.data) as { deviceId?: string; deviceName?: string };
        if (typeof override.deviceId !== 'string') continue;
        const node = {
          id: override.deviceId,
          deviceName: override.deviceName ?? override.deviceId,
          ip: '',
          snapshot: null,
        };
        insert.run(node.id, JSON.stringify(node));
      }
    },
  },
  {
    version: 11,
    name: 'Art-Net node names',
    up(db) {
      // A name given to a node in Beacon (some nodes cannot be named from their own software):
      // `(id, data JSON)` documents validated with `artnetAliasSchema`.
      db.exec(`CREATE TABLE artnet_aliases (id TEXT PRIMARY KEY, data TEXT NOT NULL);`);
    },
  },
  {
    version: 12,
    name: 'connected apps',
    up(db) {
      // What a program with an API token offered (`app.announce`) and which way Beacon works with
      // it, one JSON document per token (SPEC §12.2).
      db.exec(`CREATE TABLE apps (
        token_id TEXT PRIMARY KEY REFERENCES api_tokens(id) ON DELETE CASCADE,
        data     TEXT NOT NULL
      );`);
    },
  },
];

/**
 * Venue database (`venues/<id>.sqlite`). M1 stores only the venue metadata; the entity tables
 * are created empty so later milestones can fill them without a destructive migration.
 * Entity rows are `(id, data JSON)` documents validated with the `@beacon/core` schemas.
 */
export const VENUE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'venue metadata and rig tables',
    up(db) {
      db.exec(`
        CREATE TABLE venue (
          id         TEXT PRIMARY KEY,
          name       TEXT NOT NULL,
          notes      TEXT,
          settings   TEXT NOT NULL,
          plan       TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE profiles (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE fixtures (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE groups   (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE presets  (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      `);
    },
  },
  {
    version: 2,
    name: 'fixtures: unique number and lookup indexes',
    up(db) {
      // Virtual generated columns over the fixture JSON, indexed. UNIQUE(number) makes the
      // database itself refuse duplicate fixture numbers (belt and braces next to the command
      // validation, and the only guard for undo and future importers); the other two serve
      // `?universe=` filters and "which fixtures use this profile". A VIRTUAL column costs no
      // storage and can be added to a populated table, so existing venues migrate in place.
      db.exec(`
        ALTER TABLE fixtures ADD COLUMN number INTEGER
          GENERATED ALWAYS AS (json_extract(data, '$.number')) VIRTUAL;
        ALTER TABLE fixtures ADD COLUMN universe INTEGER
          GENERATED ALWAYS AS (json_extract(data, '$.patch.universe')) VIRTUAL;
        ALTER TABLE fixtures ADD COLUMN profile_id TEXT
          GENERATED ALWAYS AS (json_extract(data, '$.profileId')) VIRTUAL;
        CREATE UNIQUE INDEX fixtures_number ON fixtures(number);
        CREATE INDEX fixtures_universe ON fixtures(universe);
        CREATE INDEX fixtures_profile ON fixtures(profile_id);
      `);
    },
  },
  {
    version: 3,
    name: '2D plan settings and background images',
    up(db) {
      // `plan` is a one-row `(id, data JSON)` document table (id = the venue id) so that plan
      // edits take part in undo and `show.changes` like every other venue entity. Background
      // images are BLOBs in the venue's own file: the plan then travels with the venue in
      // backups, snapshots and the `.beacon` export without a separate asset directory.
      db.exec(`
        CREATE TABLE plan (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE plan_images (
          id         TEXT PRIMARY KEY,
          mime       TEXT NOT NULL,
          bytes      BLOB NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 4,
    name: 'groups and presets: unique numbers',
    up(db) {
      // Same idea as migration 2: virtual generated columns over the JSON documents, indexed,
      // so the database refuses two groups with one number and two venue presets with one
      // number in a category (the commands check first; this guards undo and importers).
      db.exec(`
        ALTER TABLE groups ADD COLUMN number INTEGER
          GENERATED ALWAYS AS (json_extract(data, '$.number')) VIRTUAL;
        CREATE UNIQUE INDEX groups_number ON groups(number);
        ALTER TABLE presets ADD COLUMN category TEXT
          GENERATED ALWAYS AS (json_extract(data, '$.category')) VIRTUAL;
        ALTER TABLE presets ADD COLUMN number INTEGER
          GENERATED ALWAYS AS (json_extract(data, '$.number')) VIRTUAL;
        CREATE UNIQUE INDEX presets_category_number ON presets(category, number);
      `);
    },
  },
  {
    version: 5,
    name: '3D scene settings, room models and profile resources',
    up(db) {
      // `scene` is a one-row `(id, data JSON)` document table (id = the venue id), like `plan`,
      // so scene edits take part in undo and `show.changes`. Room model files (glTF/GLB) and
      // profile pictures (gobo images) are BLOBs in the venue's own file, so they travel with the
      // venue in backups and snapshots (same reasoning as `plan_images`).
      db.exec(`
        CREATE TABLE scene (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE scene_models (
          id         TEXT PRIMARY KEY,
          name       TEXT NOT NULL,
          format     TEXT NOT NULL,
          bytes      BLOB NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE TABLE profile_resources (
          profile_id TEXT NOT NULL,
          name       TEXT NOT NULL,
          mime       TEXT NOT NULL,
          bytes      BLOB NOT NULL,
          PRIMARY KEY (profile_id, name)
        );
      `);
    },
  },
  {
    version: 6,
    name: 'room objects (set pieces on the plan and in 3D)',
    up(db) {
      // `(id, data JSON)` documents validated with `roomObjectSchema`, like fixtures, so they
      // take part in undo and `show.changes` and travel with the venue. A virtual column over
      // the drawing order serves the ordered listing; it is not unique.
      db.exec(`
        CREATE TABLE room_objects (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        ALTER TABLE room_objects ADD COLUMN z_order INTEGER
          GENERATED ALWAYS AS (json_extract(data, '$.order')) VIRTUAL;
        CREATE INDEX room_objects_order ON room_objects(z_order);
      `);
    },
  },
  {
    version: 7,
    name: 'the stage and its UPSTAGE / AUDIENCE captions become room objects',
    up(db) {
      // Until now the stage was a box drawn from the plan's width and depth, with two captions.
      // They are now ordinary room objects so a user can move, reshape, rename or delete them.
      // This runs once per venue file (also for a brand-new file, which then starts with the
      // default stage): a deleted stage is never put back. The plan's width and depth stay as
      // they were, they only size the seeded stage. The captions are English: the language of
      // the venue is not known on the server.
      const row = db.prepare('SELECT data FROM plan LIMIT 1').get() as { data: string } | undefined;
      let plan = venuePlanSchema.parse({});
      if (row) {
        try {
          const parsed = venuePlanSchema.safeParse(JSON.parse(row.data));
          if (parsed.success) plan = parsed.data;
        } catch {
          // an unreadable plan document: seed the default stage
        }
      }
      const lowest = (
        db.prepare('SELECT MIN(z_order) AS min FROM room_objects').get() as { min: number | null }
      ).min;
      const base = Math.min(0, lowest ?? 0) - 3;
      const insert = db.prepare('INSERT INTO room_objects (id, data) VALUES (?, ?)');
      for (const input of defaultStageObjects(plan, undefined, base)) {
        const object = normalizeRoomObject(
          roomObjectSchema.parse({ ...input, id: newId<RoomObjectId>() }),
        );
        insert.run(object.id, JSON.stringify(object));
      }
    },
  },
  {
    version: 8,
    name: 'groups: ordered members (fixtures and groups) instead of fixtureIds',
    up(db) {
      // Groups can hold other groups, so the ordered fixture list became an ordered `members`
      // list of `{ fixtureId }` entries (groups add `{ groupId }`). The order is unchanged.
      const rows = db.prepare('SELECT id, data FROM groups').all() as {
        id: string;
        data: string;
      }[];
      const update = db.prepare('UPDATE groups SET data = ? WHERE id = ?');
      for (const row of rows) {
        const doc = JSON.parse(row.data) as Record<string, unknown>;
        if (!('fixtureIds' in doc) && 'members' in doc) continue;
        update.run(JSON.stringify(upgradeGroupDoc(doc)), row.id);
      }
    },
  },
  {
    version: 9,
    name: 'limits on fixtures and masters',
    up(db) {
      // `(id, data JSON)` documents like groups, so they take part in undo and `show.changes` and
      // travel with the venue (docs/design/limits.md).
      db.exec(`
        CREATE TABLE limit_rules (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE master_limits (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      `);
    },
  },
];

const OLD_TIMING_FIELDS = ['fadeInSec', 'fadeOutSec', 'delayInSec', 'delayOutSec', 'byCategory'];

/** Convert one stored cue (and its review's previous cue) to a single `fadeSec`. True if changed. */
export function collapseCueTiming(cue: Record<string, unknown>): boolean {
  let changed = false;
  const timing = cue['timing'];
  if (typeof timing === 'object' && timing !== null && !Array.isArray(timing)) {
    const t = timing as Record<string, unknown>;
    if (OLD_TIMING_FIELDS.some((k) => k in t) || !('fadeSec' in t)) {
      const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 2);
      t['fadeSec'] =
        'fadeSec' in t ? num(t['fadeSec']) : Math.max(num(t['fadeInSec']), num(t['fadeOutSec']));
      for (const key of OLD_TIMING_FIELDS) delete t[key];
      changed = true;
    }
  }
  const review = cue['review'];
  if (typeof review === 'object' && review !== null) {
    const previous = (review as Record<string, unknown>)['previous'];
    if (typeof previous === 'object' && previous !== null && !Array.isArray(previous)) {
      if (collapseCueTiming(previous as Record<string, unknown>)) changed = true;
    }
  }
  return changed;
}

/** Show database (`shows/<id>.sqlite`): show metadata plus empty programming tables. */
export const SHOW_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'show metadata and programming tables',
    up(db) {
      db.exec(`
        CREATE TABLE show (
          id          TEXT PRIMARY KEY,
          name        TEXT NOT NULL,
          description TEXT,
          venue_id    TEXT NOT NULL,
          settings    TEXT NOT NULL,
          created_at  TEXT NOT NULL,
          updated_at  TEXT NOT NULL
        );
        CREATE TABLE cuelists (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE cues (
          id         TEXT PRIMARY KEY,
          cuelist_id TEXT NOT NULL REFERENCES cuelists(id) ON DELETE CASCADE,
          data       TEXT NOT NULL
        );
        CREATE INDEX cues_cuelist ON cues(cuelist_id);
        CREATE TABLE presets (id TEXT PRIMARY KEY, data TEXT NOT NULL);
        CREATE TABLE effects (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      `);
    },
  },
  {
    version: 2,
    name: 'cuelists, cues and presets: unique numbers',
    up(db) {
      // Virtual generated columns over the JSON documents, indexed (see venue migration 2).
      // `cue_hundredths` is the cue number as an integer count of hundredths ("1.5" -> 150),
      // so "1.5" and "1.50" count as the same number.
      db.exec(`
        ALTER TABLE cuelists ADD COLUMN number INTEGER
          GENERATED ALWAYS AS (json_extract(data, '$.number')) VIRTUAL;
        CREATE UNIQUE INDEX cuelists_number ON cuelists(number);
        ALTER TABLE cues ADD COLUMN cue_hundredths INTEGER
          GENERATED ALWAYS AS (
            CAST(ROUND(CAST(json_extract(data, '$.number') AS REAL) * 100) AS INTEGER)
          ) VIRTUAL;
        CREATE UNIQUE INDEX cues_number ON cues(cuelist_id, cue_hundredths);
        ALTER TABLE presets ADD COLUMN category TEXT
          GENERATED ALWAYS AS (json_extract(data, '$.category')) VIRTUAL;
        ALTER TABLE presets ADD COLUMN number INTEGER
          GENERATED ALWAYS AS (json_extract(data, '$.number')) VIRTUAL;
        CREATE UNIQUE INDEX presets_category_number ON presets(category, number);
      `);
    },
  },
  {
    version: 3,
    name: 'effect library: name index',
    up(db) {
      // The effect library (SPEC §9.2) lists templates by name. `effects` itself exists since
      // version 1 (empty); this adds a virtual `name` column over the JSON document and an index
      // for it, so listings are ordered by the database.
      db.exec(`
        ALTER TABLE effects ADD COLUMN name TEXT
          GENERATED ALWAYS AS (json_extract(data, '$.name')) VIRTUAL;
        CREATE INDEX effects_name ON effects(name COLLATE NOCASE);
      `);
    },
  },
  {
    version: 4,
    name: 'ProPresenter triggers',
    up(db) {
      // Show-level trigger rules (SPEC §12.2): `(id, data JSON)` documents validated with
      // `proPresenterTriggerSchema`; they refer to cuelists by number and travel with the show.
      db.exec(`CREATE TABLE propresenter_triggers (id TEXT PRIMARY KEY, data TEXT NOT NULL);`);
    },
  },
  {
    version: 5,
    name: 'cue timing: one fade time',
    up(db) {
      // Split timing (fade in/out, delay in/out, per-category overrides) was removed (SPEC §4.7).
      // Every cue gets `timing.fadeSec = max(fadeInSec, fadeOutSec)` (an absent field was the
      // default 2) and the old fields are dropped, also in a pending review's `previous` cue.
      const rows = db.prepare('SELECT id, data FROM cues').all() as { id: string; data: string }[];
      const update = db.prepare('UPDATE cues SET data = ? WHERE id = ?');
      for (const row of rows) {
        const cue = JSON.parse(row.data) as Record<string, unknown>;
        if (collapseCueTiming(cue)) update.run(JSON.stringify(cue), row.id);
      }
    },
  },
  {
    version: 6,
    name: 'preset categories',
    up(db) {
      // Preset categories (pools) became show data (SPEC §4.6): `(id, data JSON)` documents
      // validated with `presetCategorySchema`. The five categories that used to be fixed are
      // seeded with their old names as ids, so every stored preset keeps its category.
      db.exec(`CREATE TABLE preset_categories (id TEXT PRIMARY KEY, data TEXT NOT NULL);`);
      const all = ['Intensity', 'Color', 'Position', 'Beam', 'Other'];
      const seed = [
        { id: 'Intensity', name: 'Intensity', order: 0, families: ['Intensity'] },
        { id: 'Position', name: 'Position', order: 1, families: ['Position'] },
        { id: 'Color', name: 'Color', order: 2, families: ['Color'] },
        { id: 'Beam', name: 'Beam', order: 3, families: ['Beam'] },
        { id: 'All', name: 'All', order: 4, families: all },
      ];
      const insert = db.prepare('INSERT INTO preset_categories (id, data) VALUES (?, ?)');
      for (const category of seed) insert.run(category.id, JSON.stringify(category));
    },
  },
  {
    version: 7,
    name: 'cuelist: what Back does on the first cue',
    up(db) {
      // Every cuelist gets `backFromFirst: "default"` (follow the general `playback.backFromFirst`
      // setting, which itself defaults to "stay": what Back always did), so a stored document
      // names the field. A cuelist that already has one keeps it.
      const rows = db.prepare('SELECT id, data FROM cuelists').all() as {
        id: string;
        data: string;
      }[];
      const update = db.prepare('UPDATE cuelists SET data = ? WHERE id = ?');
      for (const row of rows) {
        const list = JSON.parse(row.data) as Record<string, unknown>;
        if (list['backFromFirst'] !== undefined) continue;
        list['backFromFirst'] = 'default';
        update.run(JSON.stringify(list), row.id);
      }
    },
  },
  {
    version: 8,
    name: 'preset categories: Effects',
    up(db) {
      // FX presets get a built-in category of their own, after the existing ones. A show that
      // already has a category with the id keeps it.
      const rows = db.prepare('SELECT id, data FROM preset_categories').all() as {
        id: string;
        data: string;
      }[];
      if (rows.some((row) => row.id === 'Effects')) return;
      const order = rows.reduce(
        (max, row) => Math.max(max, (JSON.parse(row.data) as { order?: number }).order ?? 0),
        -1,
      );
      const category = { id: 'Effects', name: 'Effects', order: order + 1, families: ['Effects'] };
      db.prepare('INSERT INTO preset_categories (id, data) VALUES (?, ?)').run(
        category.id,
        JSON.stringify(category),
      );
    },
  },
  {
    version: 9,
    name: 'accepted exceptions to limits',
    up(db) {
      // `(id, data JSON)` documents; the id is that of a line of the Compliance page.
      db.exec('CREATE TABLE compliance_accepted (id TEXT PRIMARY KEY, data TEXT NOT NULL);');
    },
  },
];
