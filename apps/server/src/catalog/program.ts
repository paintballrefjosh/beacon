import {
  compareCueNumbers,
  cueRecordSchema,
  cuelistRecordSchema,
  effectTemplateSchema,
  storedGroupSchema,
  presetCategorySchema,
  presetSchema,
} from '@beacon/core';
import type {
  CueRecord,
  CuelistRecord,
  CuelistWithCues,
  EffectTemplate,
  Group,
  Preset,
  PresetCategory,
  PresetCategoryId,
} from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';

interface DataRow {
  data: string;
}

/**
 * Read access to the programming data of the open show and its venue (SPEC §4.4-4.7): groups
 * and venue presets in the venue database, cuelists, cues and show presets in the show
 * database. Rows are `(id, data JSON)` documents validated with the `@beacon/core` schemas on
 * the way out; writes go through an `EntityWriter` so they are recorded for undo and events.
 *
 * A cue document carries its `cuelistId` (the `cuelist_id` column mirrors it).
 */
export class ProgramReader {
  /**
   * @param cueCache optional memo of parsed cues keyed by cue id and valid for the exact
   *   stored text: schema validation of big cues is the slowest part of a recompile, and most
   *   cues do not change between compiles. Cached records are shared, so callers that use it
   *   (the program compiler) must treat them as read-only.
   */
  constructor(
    readonly venueDb: Db,
    readonly showDb: Db,
    private readonly cueCache?: Map<string, { raw: string; cue: CueRecord }>,
  ) {}

  #parseCue(raw: string): CueRecord {
    if (!this.cueCache) return cueRecordSchema.parse(JSON.parse(raw));
    // The row's id is inside the JSON; a cheap key avoids parsing before the lookup.
    const key = raw.slice(0, 120);
    this.usedCueKeys.add(key);
    const hit = this.cueCache.get(key);
    if (hit?.raw === raw) return hit.cue;
    const cue = cueRecordSchema.parse(JSON.parse(raw));
    this.cueCache.set(key, { raw, cue });
    return cue;
  }

  /** Cache keys read through this reader; the owner prunes the cache to these. */
  readonly usedCueKeys = new Set<string>();

  // ---- groups ----------------------------------------------------------------------------

  groups(): Group[] {
    return (this.venueDb.prepare('SELECT data FROM groups ORDER BY number').all() as DataRow[]).map(
      (row) => storedGroupSchema.parse(JSON.parse(row.data)),
    );
  }

  group(id: string): Group | undefined {
    const row = this.venueDb.prepare('SELECT data FROM groups WHERE id = ?').get(id) as
      DataRow | undefined;
    return row ? storedGroupSchema.parse(JSON.parse(row.data)) : undefined;
  }

  groupByNumber(number: number): Group | undefined {
    const row = this.venueDb.prepare('SELECT data FROM groups WHERE number = ?').get(number) as
      DataRow | undefined;
    return row ? storedGroupSchema.parse(JSON.parse(row.data)) : undefined;
  }

  // ---- preset categories -----------------------------------------------------------------

  /** The show's preset categories in display order. */
  presetCategories(): PresetCategory[] {
    return (this.showDb.prepare('SELECT data FROM preset_categories').all() as DataRow[])
      .map((row) => presetCategorySchema.parse(JSON.parse(row.data)))
      .sort(
        (a, b) => a.order - b.order || a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
      );
  }

  presetCategory(id: string): PresetCategory | undefined {
    const row = this.showDb.prepare('SELECT data FROM preset_categories WHERE id = ?').get(id) as
      DataRow | undefined;
    return row ? presetCategorySchema.parse(JSON.parse(row.data)) : undefined;
  }

  // ---- presets ---------------------------------------------------------------------------

  /** Venue presets then show presets, each ordered by category and number. */
  presets(filter: { scope?: 'venue' | 'show'; category?: PresetCategoryId } = {}): Preset[] {
    const result: Preset[] = [];
    for (const scope of ['venue', 'show'] as const) {
      if (filter.scope && filter.scope !== scope) continue;
      const db = scope === 'venue' ? this.venueDb : this.showDb;
      const rows = (
        filter.category
          ? db
              .prepare('SELECT data FROM presets WHERE category = ? ORDER BY number')
              .all(filter.category)
          : db.prepare('SELECT data FROM presets ORDER BY category, number').all()
      ) as DataRow[];
      for (const row of rows) result.push(presetSchema.parse(JSON.parse(row.data)));
    }
    return result;
  }

  preset(id: string): Preset | undefined {
    for (const db of [this.showDb, this.venueDb]) {
      const row = db.prepare('SELECT data FROM presets WHERE id = ?').get(id) as
        DataRow | undefined;
      if (row) return presetSchema.parse(JSON.parse(row.data));
    }
    return undefined;
  }

  presetByNumber(
    scope: 'venue' | 'show',
    category: PresetCategoryId,
    number: number,
  ): Preset | undefined {
    const db = scope === 'venue' ? this.venueDb : this.showDb;
    const row = db
      .prepare('SELECT data FROM presets WHERE category = ? AND number = ?')
      .get(category, number) as DataRow | undefined;
    return row ? presetSchema.parse(JSON.parse(row.data)) : undefined;
  }

  // ---- effect library --------------------------------------------------------------------

  /** The show's effect templates, ordered by name. */
  effects(): EffectTemplate[] {
    return (
      this.showDb
        .prepare('SELECT data FROM effects ORDER BY name COLLATE NOCASE, id')
        .all() as DataRow[]
    ).map((row) => effectTemplateSchema.parse(JSON.parse(row.data)));
  }

  effect(id: string): EffectTemplate | undefined {
    const row = this.showDb.prepare('SELECT data FROM effects WHERE id = ?').get(id) as
      DataRow | undefined;
    return row ? effectTemplateSchema.parse(JSON.parse(row.data)) : undefined;
  }

  // ---- cuelists and cues -----------------------------------------------------------------

  cuelists(): CuelistRecord[] {
    return (
      this.showDb.prepare('SELECT data FROM cuelists ORDER BY number').all() as DataRow[]
    ).map((row) => cuelistRecordSchema.parse(JSON.parse(row.data)));
  }

  cuelist(id: string): CuelistRecord | undefined {
    const row = this.showDb.prepare('SELECT data FROM cuelists WHERE id = ?').get(id) as
      DataRow | undefined;
    return row ? cuelistRecordSchema.parse(JSON.parse(row.data)) : undefined;
  }

  cuelistByNumber(number: number): CuelistRecord | undefined {
    const row = this.showDb.prepare('SELECT data FROM cuelists WHERE number = ?').get(number) as
      DataRow | undefined;
    return row ? cuelistRecordSchema.parse(JSON.parse(row.data)) : undefined;
  }

  /** The cues of a cuelist in cue-number order. */
  cues(cuelistId: string): CueRecord[] {
    return (
      this.showDb.prepare('SELECT data FROM cues WHERE cuelist_id = ?').all(cuelistId) as DataRow[]
    )
      .map((row) => this.#parseCue(row.data))
      .sort((a, b) => compareCueNumbers(a.number, b.number));
  }

  cue(id: string): CueRecord | undefined {
    const row = this.showDb.prepare('SELECT data FROM cues WHERE id = ?').get(id) as
      DataRow | undefined;
    return row ? cueRecordSchema.parse(JSON.parse(row.data)) : undefined;
  }

  /** Every cue of the show (all cuelists), for reference scans. */
  allCues(): CueRecord[] {
    return (this.showDb.prepare('SELECT data FROM cues').all() as DataRow[]).map((row) =>
      cueRecordSchema.parse(JSON.parse(row.data)),
    );
  }

  cuelistWithCues(id: string): CuelistWithCues | undefined {
    const list = this.cuelist(id);
    return list ? { ...list, cues: this.cues(id) } : undefined;
  }

  cueCount(cuelistId: string): number {
    const row = this.showDb
      .prepare('SELECT COUNT(*) AS n FROM cues WHERE cuelist_id = ?')
      .get(cuelistId) as { n: number };
    return row.n;
  }
}
