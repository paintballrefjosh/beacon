import { BeaconError, compareCueNumbers, plainValues } from '@beacon/core';
import type {
  AttributeValues,
  CueRecord,
  FixtureValues,
  Group,
  Preset,
  ShowId,
  VenueId,
} from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { ProgramReader } from '../catalog/program.js';
import { RigReader } from '../catalog/rig.js';
import { holdCue, holdPreset, withApproval } from '../limits/enforce.js';
import type { LimitCheck } from '../limits/enforce.js';
import type { ServerContext } from '../services.js';
import { inheritedValues } from '../playback/unlink.js';
import { deepEqual } from '../undo/doc-json.js';
import { EntityWriter } from '../undo/doc-tables.js';
import { stampReview } from './review.js';
import { listSome } from './rig-support.js';

/**
 * What a programming command works on: the open show (cuelists, cues, show presets) and the
 * venue it uses (groups, venue presets, fixtures). Each database has its own `EntityWriter`;
 * both record into the call's recorder, so one call is one undo step across the two files.
 */
export interface ProgramSession {
  showId: ShowId;
  venueId: VenueId;
  showDb: Db;
  venueDb: Db;
  rig: RigReader;
  program: ProgramReader;
  showWriter: EntityWriter;
  venueWriter: EntityWriter;
  /** Run `fn` in a transaction on both databases. */
  atomic<T>(fn: () => T): T;
  /**
   * Write a cue (call inside `atomic`). Cues written by an MCP actor are stamped as pending
   * review (see `stampReview`), and values are held inside the venue's limits; the stored cue is
   * returned and must be what the command outputs.
   */
  putCue(cue: CueRecord, before: CueRecord | null): CueRecord;
  /** Write a preset the same way (call inside `atomic`). */
  putPreset(preset: Preset, before: Preset | null): Preset;
}

/** What the caller's changes are checked against (see `limits/enforce.ts`). */
export function limitCheckFor(
  ctx: ServerContext,
  s: Pick<ProgramSession, 'rig' | 'program'>,
): LimitCheck {
  const { limits } = ctx.services;
  const presets = new Map<string, Preset | undefined>();
  const profiles = new Map<string, string | undefined>();
  const memo = <T>(cache: Map<string, T>, id: string, read: () => T): T => {
    if (!cache.has(id)) cache.set(id, read());
    return cache.get(id) as T;
  };
  return {
    set: limits.set,
    exempt: limits.exempt(ctx.actor),
    source: {
      preset: (id) => memo(presets, id, () => s.program.preset(id)),
      profileOf: (id) => memo(profiles, id, () => s.rig.fixture(id)?.profileId),
    },
    rig: limits.rig,
    groups: limits.set.isEmpty ? [] : s.program.groups(),
    presets: () => new Map(s.program.presets().map((p) => [p.id as string, p])),
  };
}

/** {@link limitCheckFor} for a cue: what it tracks completes a color it sets only in part. */
export function checkForCue(
  ctx: ServerContext,
  s: Pick<ProgramSession, 'rig' | 'program'>,
  cue: CueRecord,
): LimitCheck {
  const check = limitCheckFor(ctx, s);
  let tracked: Record<string, AttributeValues> | null = null;
  const read = () => {
    const list = s.program.cuelist(cue.cuelistId);
    if (!list) return {};
    const cues = [...s.program.cues(cue.cuelistId).filter((c) => c.id !== cue.id), cue].sort(
      (a, b) => compareCueNumbers(a.number, b.number),
    );
    return inheritedValues({ ...list, cues }, cue.id, check.source);
  };
  return {
    ...check,
    under: (fixtureId) => {
      const own = (tracked ??= read())[fixtureId];
      return own && plainValues(own, fixtureId, check.source);
    },
  };
}

export function openProgramSession(ctx: ServerContext): ProgramSession {
  const { services } = ctx;
  const showId = services.system.settings.currentShowId;
  if (!showId) throw BeaconError.conflict('No show is open. Open a show to edit it.');
  const show = services.catalog.shows.require(showId);
  const venueDb = services.catalog.venues.handle(show.venueId);
  const showDb = services.catalog.shows.handle(showId);
  const showWriter = new EntityWriter(ctx.recorder, 'show', showId, showDb);
  const venueWriter = new EntityWriter(ctx.recorder, 'venue', show.venueId, venueDb);
  const rig = new RigReader(venueDb);
  const program = new ProgramReader(venueDb, showDb);
  return {
    showId,
    venueId: show.venueId,
    showDb,
    venueDb,
    rig,
    program,
    showWriter,
    venueWriter,
    atomic: (fn) => venueDb.transaction(() => showDb.transaction(fn)())(),
    putCue(cue, before) {
      const held = services.limits.set.isEmpty
        ? cue
        : holdCue(ctx, checkForCue(ctx, { rig, program }, cue), cue, before);
      const stored = stampReview(ctx, held, before);
      showWriter.put('cues', stored, before);
      return stored;
    },
    putPreset(preset, before) {
      const next = withApproval(ctx, preset, before);
      const stored = services.limits.set.isEmpty
        ? next
        : holdPreset(ctx, limitCheckFor(ctx, { rig, program }), next, before, rig.fixtures());
      (preset.scope === 'venue' ? venueWriter : showWriter).put('presets', stored, before);
      return stored;
    },
  };
}

/** Same lookup for read endpoints. */
export function openProgramReader(services: ServerContext['services']): {
  showId: ShowId;
  venueId: VenueId;
  program: ProgramReader;
  rig: RigReader;
} {
  const showId = services.system.settings.currentShowId;
  if (!showId) throw BeaconError.conflict('No show is open. Open a show to see its programming.');
  const show = services.catalog.shows.require(showId);
  const venueDb = services.catalog.venues.handle(show.venueId);
  return {
    showId,
    venueId: show.venueId,
    program: new ProgramReader(venueDb, services.catalog.shows.handle(showId)),
    rig: new RigReader(venueDb),
  };
}

export const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Fixture ids that do not exist in the venue. */
export function missingFixtures(session: ProgramSession, ids: Iterable<string>): string[] {
  const unique = [...new Set(ids)];
  const found = session.rig.fixturesByIds(unique);
  return unique.filter((id) => !found.has(id));
}

export function assertFixturesExist(session: ProgramSession, ids: Iterable<string>): void {
  const missing = missingFixtures(session, ids);
  if (missing.length > 0) {
    throw BeaconError.notFound(
      `Unknown fixture${missing.length === 1 ? '' : 's'}: ${listSome(missing)}`,
      { ids: missing },
    );
  }
}

/** True for an attribute value that references a preset. */
const isPresetRef = (value: { kind: string }): value is { kind: 'preset'; presetId: string } =>
  value.kind === 'preset';

/**
 * Check the values a command writes: fixtures must exist in the venue and preset references
 * must point at an existing preset. Entries identical to `previous` are not re-checked, so a
 * cue that already holds a dangling reference can still be edited elsewhere.
 */
export function assertValuesValid(
  session: ProgramSession,
  values: FixtureValues,
  previous: Readonly<Record<string, AttributeValues>> = {},
): void {
  const fresh: [string, string, AttributeValues[string]][] = [];
  for (const [fixtureId, attrs] of Object.entries(values)) {
    for (const [attribute, value] of Object.entries(attrs)) {
      if (!deepEqual(previous[fixtureId]?.[attribute], value)) {
        fresh.push([fixtureId, attribute, value]);
      }
    }
  }
  assertFixturesExist(session, new Set(fresh.map(([fixtureId]) => fixtureId)));
  const missing = new Set<string>();
  for (const [, , value] of fresh) {
    if (isPresetRef(value) && !session.program.preset(value.presetId)) missing.add(value.presetId);
  }
  if (missing.size > 0) {
    throw BeaconError.notFound(`Unknown preset: ${listSome([...missing])}`, {
      presetIds: [...missing],
    });
  }
}

/** A fixture- or profile-keyed value map indexable by plain strings. */
export const keyed = (
  values: Readonly<Record<string, AttributeValues>>,
): Readonly<Record<string, AttributeValues>> => values;

export interface PresetReferences {
  cues: number;
  cuelists: number;
  entries: number;
}

/** Cue entries in the open show that reference a preset. */
export function findPresetReferences(
  cues: readonly CueRecord[],
  presetId: string,
): { counts: PresetReferences; cues: CueRecord[] } {
  const referencing: CueRecord[] = [];
  let entries = 0;
  for (const cue of cues) {
    let hit = 0;
    for (const attrs of Object.values(cue.values)) {
      for (const value of Object.values(attrs)) {
        if (isPresetRef(value) && value.presetId === presetId) hit++;
      }
    }
    if (hit > 0) {
      entries += hit;
      referencing.push(cue);
    }
  }
  return {
    counts: {
      cues: referencing.length,
      cuelists: new Set(referencing.map((c) => c.cuelistId)).size,
      entries,
    },
    cues: referencing,
  };
}

/** The writer for the database a preset scope lives in. */
export function writerFor(s: ProgramSession, scope: 'venue' | 'show'): EntityWriter {
  return scope === 'venue' ? s.venueWriter : s.showWriter;
}

export interface RemovedFromProgramming {
  groups: number;
  presets: number;
  cues: number;
}

/**
 * Remove fixtures from everything that references them in the open show and its venue: group
 * membership, preset `byFixture` values (venue and show presets) and cue values. Writes go
 * through the session's writers, so they are part of the calling command's undo step. Other
 * shows of the same venue are not touched: their dangling fixture ids are ignored by the
 * compiler.
 */
export function removeFixturesFromProgramming(
  s: ProgramSession,
  fixtureIds: ReadonlySet<string>,
): RemovedFromProgramming {
  const removed: RemovedFromProgramming = { groups: 0, presets: 0, cues: 0 };

  const holds = (m: Group['members'][number]): boolean =>
    'fixtureId' in m && fixtureIds.has(m.fixtureId);
  const groups = s.program.groups().filter((g) => g.members.some(holds));
  s.venueWriter.putMany(
    'groups',
    groups.map((g) => ({
      after: { ...g, members: g.members.filter((m) => !holds(m)) },
      before: g,
    })),
  );
  removed.groups = groups.length;

  for (const scope of ['venue', 'show'] as const) {
    const presets = s.program
      .presets({ scope })
      .filter((p) => Object.keys(p.values.byFixture).some((id) => fixtureIds.has(id)));
    writerFor(s, scope).putMany(
      'presets',
      presets.map((p) => ({
        after: {
          ...p,
          values: {
            ...p.values,
            byFixture: Object.fromEntries(
              Object.entries(p.values.byFixture).filter(([id]) => !fixtureIds.has(id)),
            ),
          },
        },
        before: p,
      })),
    );
    removed.presets += presets.length;
  }

  const cues = s.program
    .allCues()
    .filter((c) => Object.keys(c.values).some((id) => fixtureIds.has(id)));
  s.showWriter.putMany(
    'cues',
    cues.map((c) => ({
      after: {
        ...c,
        values: Object.fromEntries(Object.entries(c.values).filter(([id]) => !fixtureIds.has(id))),
      },
      before: c,
    })),
  );
  removed.cues = cues.length;
  return removed;
}
