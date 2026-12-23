import {
  artnetAliasSchema,
  artnetMappedNodeSchema,
  artnetOverrideSchema,
  bindingSchema,
  surfaceSchema,
  cueRecordSchema,
  cuelistRecordSchema,
  effectTemplateSchema,
  fixtureProfileSchema,
  fixtureSchema,
  complianceAcceptedSchema,
  limitRuleSchema,
  masterLimitSchema,
  storedGroupSchema,
  roomObjectSchema,
  presetCategorySchema,
  presetSchema,
  proPresenterConnectionSchema,
  proPresenterTriggerSchema,
} from '@beacon/core';
import type { ChangeEntity, JsonValue } from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { planDocSchema } from '../catalog/plan.js';
import { sceneDocSchema } from '../catalog/scene.js';
import { deepEqual, toJsonDoc } from './doc-json.js';
import type { ChangeRecorder, ChangeScope } from './recorder.js';

/**
 * A table of `(id, data JSON)` entity documents that commands edit and undo can restore.
 * Register one per entity table; the undo service looks the spec up by `(scope, table)`.
 */
export interface DocTableSpec {
  scope: ChangeScope;
  table: string;
  /** The `show.changes` entity name. */
  entity: ChangeEntity;
  /** Validate (and normalise) a document before undo writes it back. Throws when invalid. */
  parse(doc: unknown): JsonValue;
  /** Short human label for warnings, e.g. `fixture 101 "Wash 1"`. */
  label(doc: JsonValue, id: string): string;
  /** Parent id for events (e.g. a cue's cuelist). */
  parentId?(doc: JsonValue): string | undefined;
  /** Custom insert for tables with extra columns (default: `INSERT INTO t (id, data)`). */
  insert?(db: Db, id: string, json: string, doc: JsonValue): void;
  /**
   * Rewrite an existing row in place. By default a changed row is deleted and re-inserted (which
   * lets a set of rows trade unique values in one call); tables that other rows reference with
   * `ON DELETE CASCADE` must update in place instead, or replacing the row would delete its
   * children.
   */
  update?(db: Db, id: string, json: string, doc: JsonValue): void;
}

const specs = new Map<string, DocTableSpec>();
const specKey = (scope: ChangeScope, table: string): string => `${scope}:${table}`;

/** Register an entity table. M3 registers cues, presets, cuelists, ... the same way. */
export function registerDocTable(spec: DocTableSpec): void {
  specs.set(specKey(spec.scope, spec.table), spec);
}

export function docTable(scope: ChangeScope, table: string): DocTableSpec {
  const spec = specs.get(specKey(scope, table));
  if (!spec) throw new Error(`no entity table registered for ${scope}.${table}`);
  return spec;
}

const str = (value: JsonValue | undefined): string => (typeof value === 'string' ? value : '');
const num = (value: JsonValue | undefined): string =>
  typeof value === 'number' ? String(value) : '?';
const field = (doc: JsonValue, key: string): JsonValue | undefined =>
  typeof doc === 'object' && doc !== null && !Array.isArray(doc) ? doc[key] : undefined;

registerDocTable({
  scope: 'venue',
  table: 'profiles',
  entity: 'profile',
  parse: (doc) => toJsonDoc(fixtureProfileSchema.parse(doc)),
  label: (doc, id) =>
    `profile "${str(field(doc, 'manufacturer'))} ${str(field(doc, 'model'))}" (${id})`.replace(
      '  ',
      ' ',
    ),
});

registerDocTable({
  scope: 'venue',
  table: 'fixtures',
  entity: 'fixture',
  parse: (doc) => toJsonDoc(fixtureSchema.parse(doc)),
  label: (doc) => `fixture ${num(field(doc, 'number'))} "${str(field(doc, 'name'))}"`,
});

registerDocTable({
  scope: 'venue',
  table: 'groups',
  entity: 'group',
  parse: (doc) => toJsonDoc(storedGroupSchema.parse(doc)),
  label: (doc) => `group ${num(field(doc, 'number'))} "${str(field(doc, 'name'))}"`,
});

registerDocTable({
  scope: 'venue',
  table: 'limit_rules',
  entity: 'limitRule',
  parse: (doc) => toJsonDoc(limitRuleSchema.parse(doc)),
  label: (doc) => `limit "${str(field(doc, 'name'))}"`,
});

registerDocTable({
  scope: 'venue',
  table: 'master_limits',
  entity: 'masterLimit',
  parse: (doc) => toJsonDoc(masterLimitSchema.parse(doc)),
  label: (_doc, id) => (id === 'grand' ? 'grand master limit' : 'cuelist master limit'),
});

const presetLabel = (doc: JsonValue): string =>
  `${str(field(doc, 'category'))} preset ${num(field(doc, 'number'))} "${str(field(doc, 'name'))}"`;

registerDocTable({
  scope: 'venue',
  table: 'presets',
  entity: 'preset',
  parse: (doc) => toJsonDoc(presetSchema.parse(doc)),
  label: presetLabel,
});

registerDocTable({
  scope: 'show',
  table: 'presets',
  entity: 'preset',
  parse: (doc) => toJsonDoc(presetSchema.parse(doc)),
  label: presetLabel,
});

registerDocTable({
  scope: 'show',
  table: 'compliance_accepted',
  entity: 'complianceAccepted',
  parse: (doc) => toJsonDoc(complianceAcceptedSchema.parse(doc)),
  label: () => 'accepted exception',
});

registerDocTable({
  scope: 'show',
  table: 'preset_categories',
  entity: 'presetCategory',
  parse: (doc) => toJsonDoc(presetCategorySchema.parse(doc)),
  label: (doc) => `preset category "${str(field(doc, 'name'))}"`,
});

registerDocTable({
  scope: 'show',
  table: 'effects',
  entity: 'effect',
  parse: (doc) => toJsonDoc(effectTemplateSchema.parse(doc)),
  label: (doc) => `effect "${str(field(doc, 'name'))}"`,
});

registerDocTable({
  scope: 'show',
  table: 'cuelists',
  entity: 'cuelist',
  parse: (doc) => toJsonDoc(cuelistRecordSchema.parse(doc)),
  label: (doc) => `cuelist ${num(field(doc, 'number'))} "${str(field(doc, 'name'))}"`,
  update: (db, id, json) => {
    db.prepare('UPDATE cuelists SET data = ? WHERE id = ?').run(json, id);
  },
});

registerDocTable({
  scope: 'show',
  table: 'cues',
  entity: 'cue',
  // A cue document carries its cuelist id; the `cuelist_id` column is filled from it.
  parse: (doc) => toJsonDoc(cueRecordSchema.parse(doc)),
  label: (doc) => `cue ${str(field(doc, 'number'))} "${str(field(doc, 'name'))}"`,
  parentId: (doc) => str(field(doc, 'cuelistId')) || undefined,
  insert: (db, id, json, doc) => {
    db.prepare('INSERT INTO cues (id, cuelist_id, data) VALUES (?, ?, ?)').run(
      id,
      str(field(doc, 'cuelistId')),
      json,
    );
  },
});

registerDocTable({
  scope: 'venue',
  table: 'room_objects',
  entity: 'roomObject',
  parse: (doc) => toJsonDoc(roomObjectSchema.parse(doc)),
  label: (doc) => {
    const name = str(field(doc, 'name'));
    return `${str(field(doc, 'type')) || 'room object'}${name ? ` "${name}"` : ''}`;
  },
});

registerDocTable({
  scope: 'venue',
  table: 'plan',
  entity: 'plan',
  parse: (doc) => toJsonDoc(planDocSchema.parse(doc)),
  label: () => '2D plan',
});

registerDocTable({
  scope: 'venue',
  table: 'scene',
  entity: 'scene',
  parse: (doc) => toJsonDoc(sceneDocSchema.parse(doc)),
  label: () => '3D scene',
});

// Machine-level tables in `system.sqlite` (control surfaces, SPEC §12.1).
registerDocTable({
  scope: 'system',
  table: 'surfaces',
  entity: 'surface',
  parse: (doc) => toJsonDoc(surfaceSchema.parse(doc)),
  label: (doc) => `surface "${str(field(doc, 'name'))}"`,
  update: (db, id, json) => {
    db.prepare('UPDATE surfaces SET data = ? WHERE id = ?').run(json, id);
  },
});

registerDocTable({
  scope: 'system',
  table: 'bindings',
  // Reported as `surface` changes (see `eventsFromChanges`): a binding belongs to its surface.
  entity: 'surface',
  parse: (doc) => toJsonDoc(bindingSchema.parse(doc)),
  label: (doc) => `binding ${str(field(doc, 'command'))}`,
  parentId: (doc) => str(field(doc, 'surfaceId')) || undefined,
  update: (db, id, json) => {
    db.prepare('UPDATE bindings SET data = ? WHERE id = ?').run(json, id);
  },
});

// Art-Net per-port universe overrides (SPEC §8.1.1), part of the output configuration.
registerDocTable({
  scope: 'system',
  table: 'artnet_overrides',
  entity: 'artnetOverride',
  parse: (doc) => toJsonDoc(artnetOverrideSchema.parse(doc)),
  label: (doc) =>
    `Art-Net override of ${str(field(doc, 'deviceName'))} port ${num(field(doc, 'port'))}`,
});

// Art-Net nodes an Admin has mapped (SPEC §8.1.1), also part of the output configuration.
registerDocTable({
  scope: 'system',
  table: 'artnet_mapped_nodes',
  entity: 'artnetMapped',
  parse: (doc) => toJsonDoc(artnetMappedNodeSchema.parse(doc)),
  label: (doc) => `Art-Net node ${str(field(doc, 'deviceName'))}`,
});

// Names given to Art-Net nodes in Beacon (SPEC §8.1.1).
registerDocTable({
  scope: 'system',
  table: 'artnet_aliases',
  entity: 'artnetAlias',
  parse: (doc) => toJsonDoc(artnetAliasSchema.parse(doc)),
  label: (doc) => `Name of Art-Net node ${str(field(doc, 'alias'))}`,
});

// ProPresenter integration (SPEC §12.2): connections are machine-level, triggers belong to a show.
registerDocTable({
  scope: 'system',
  table: 'propresenter_connections',
  entity: 'propresenter',
  parse: (doc) => toJsonDoc(proPresenterConnectionSchema.parse(doc)),
  label: (doc) => `ProPresenter connection "${str(field(doc, 'name'))}"`,
  update: (db, id, json) => {
    db.prepare('UPDATE propresenter_connections SET data = ? WHERE id = ?').run(json, id);
  },
});

registerDocTable({
  scope: 'show',
  table: 'propresenter_triggers',
  entity: 'propresenterTrigger',
  parse: (doc) => toJsonDoc(proPresenterTriggerSchema.parse(doc)),
  label: (doc) => `ProPresenter trigger "${str(field(doc, 'name')) || 'unnamed'}"`,
});

export interface WriteItem {
  after: { id: string };
  /**
   * The document as it is now. Pass it when already loaded (saves a read); `null` means the
   * entity does not exist yet. Omit to have the writer look it up.
   */
  before?: unknown;
}

/**
 * Writes entity documents to one database file and records every real change in a
 * {@link ChangeRecorder}: this is how a command takes part in undo and `show.changes`.
 *
 * Call inside a transaction (`db.transaction(...)`). `putMany` deletes the rows being replaced
 * before inserting, so a set of documents can trade values that carry a unique index (two
 * fixtures swapping numbers) in one call; a violation still surfaces as the SQLite error.
 */
export class EntityWriter {
  constructor(
    readonly recorder: ChangeRecorder,
    readonly scope: ChangeScope,
    readonly scopeId: string,
    readonly db: Db,
  ) {}

  /** The stored document, or undefined. */
  get(table: string, id: string): JsonValue | undefined {
    const row = this.db.prepare(`SELECT data FROM ${table} WHERE id = ?`).get(id) as
      { data: string } | undefined;
    return row ? (JSON.parse(row.data) as JsonValue) : undefined;
  }

  put(table: string, after: { id: string }, before?: unknown): void {
    this.putMany(table, [before === undefined ? { after } : { after, before }]);
  }

  putMany(table: string, items: readonly WriteItem[]): void {
    const spec = docTable(this.scope, table);
    const planned: { id: string; before: JsonValue | null; after: JsonValue; json: string }[] = [];
    for (const item of items) {
      const after = toJsonDoc(item.after);
      const before =
        item.before === undefined
          ? (this.get(table, item.after.id) ?? null)
          : item.before === null
            ? null
            : toJsonDoc(item.before);
      if (deepEqual(before, after)) continue;
      planned.push({ id: item.after.id, before, after, json: JSON.stringify(after) });
    }
    if (planned.length === 0) return;
    const del = this.db.prepare(`DELETE FROM ${table} WHERE id = ?`);
    for (const p of planned) if (p.before !== null && !spec.update) del.run(p.id);
    const ins = this.db.prepare(`INSERT INTO ${table} (id, data) VALUES (?, ?)`);
    for (const p of planned) {
      if (p.before !== null && spec.update) spec.update(this.db, p.id, p.json, p.after);
      else if (spec.insert) spec.insert(this.db, p.id, p.json, p.after);
      else ins.run(p.id, p.json);
      this.#record(spec, p.id, p.before, p.after);
    }
  }

  remove(table: string, docs: readonly { id: string; before?: unknown }[]): void {
    const spec = docTable(this.scope, table);
    const del = this.db.prepare(`DELETE FROM ${table} WHERE id = ?`);
    for (const { id, before } of docs) {
      const current = before === undefined ? this.get(table, id) : toJsonDoc(before);
      if (current === undefined) continue;
      del.run(id);
      this.#record(spec, id, current, null);
    }
  }

  #record(spec: DocTableSpec, id: string, before: JsonValue | null, after: JsonValue | null): void {
    const doc = after ?? before;
    const parentId = doc === null ? undefined : spec.parentId?.(doc);
    this.recorder.record({
      scope: this.scope,
      scopeId: this.scopeId,
      table: spec.table,
      entity: spec.entity,
      id,
      parentId,
      before,
      after,
    });
  }
}
