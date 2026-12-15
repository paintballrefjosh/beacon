import {
  ATTRIBUTE_CATEGORIES,
  KNOWN_ATTRIBUTES,
  attributeCategory,
  isEndedRef,
  refGives,
  parseAttributeKey,
  resolveCuelist,
} from '@beacon/core';
import type {
  AttributeCategory,
  AttributeValue,
  ChannelDef,
  CuelistWithCues,
  Fixture,
  FixtureProfile,
  FixtureValues,
  Preset,
  PresetSource,
  ResolvedCue,
} from '@beacon/core';

/**
 * Where a value in the Cue Editor comes from (SPEC §5.2):
 *  - `recorded`: stored in this cue;
 *  - `tracked`: carried over from an earlier cue (tracking mode);
 *  - `held`: not in this cue, kept at the previous value because the cuelist holds unrecorded
 *    fixtures;
 *  - `released`: a fixture the cuelist uses elsewhere but this cue does not (no values).
 */
export type ValueState = 'recorded' | 'tracked' | 'held' | 'released';

export interface LookRow {
  /** Attribute key as stored (`Dimmer`, `ColorAdd_R.3`). */
  key: string;
  attribute: string;
  cell: number | undefined;
  category: AttributeCategory;
  value: AttributeValue;
  state: Exclude<ValueState, 'released'>;
  /** For tracked values: the cue that recorded it. */
  from: { cueId: string; cueNumber: string } | null;
  /** The profile channel this attribute drives, when the profile has one. */
  channel: ChannelDef | null;
}

export interface FixtureLookRows {
  fixtureId: string;
  /** `null` when the fixture no longer exists in the venue. */
  fixture: Fixture | null;
  profile: FixtureProfile | null;
  /** The fixture's overall state: recorded when any value is recorded here. */
  state: ValueState;
  rows: LookRow[];
}

const CATEGORY_INDEX = new Map<string, number>(ATTRIBUTE_CATEGORIES.map((c, i) => [c, i]));
const KNOWN_INDEX = new Map<string, number>(KNOWN_ATTRIBUTES.map((a, i) => [a, i]));

/** The profile channel an attribute key drives (cell-specific first, then any cell). */
export function findChannel(
  profile: FixtureProfile | null,
  fixture: Fixture | null,
  key: string,
): ChannelDef | null {
  if (!profile || !fixture) return null;
  const mode = profile.modes.find((m) => m.id === fixture.modeId);
  if (!mode) return null;
  const { attribute, cell } = parseAttributeKey(key);
  const exact = mode.channels.find((c) => c.attribute === attribute && c.cell === cell);
  if (exact) return exact;
  return mode.channels.find((c) => c.attribute === attribute) ?? null;
}

function sortRows(a: LookRow, b: LookRow): number {
  const ca = CATEGORY_INDEX.get(a.category) ?? 99;
  const cb = CATEGORY_INDEX.get(b.category) ?? 99;
  if (ca !== cb) return ca - cb;
  const ka = KNOWN_INDEX.get(a.attribute) ?? 999;
  const kb = KNOWN_INDEX.get(b.attribute) ?? 999;
  if (ka !== kb) return ka - kb;
  if (a.attribute !== b.attribute) return a.attribute < b.attribute ? -1 : 1;
  return (a.cell ?? -1) - (b.cell ?? -1);
}

/** The cuelist fields the resolver reads. */
type LookCuelist = Pick<CuelistWithCues, 'id' | 'unrecordedFixtures' | 'cues'>;

/**
 * Resolved cues by cuelist object and cue index. A cuelist object is a revision of the cuelist
 * (the query cache hands out a new one on every change), so a cue is resolved once per revision
 * however many panels show it, and only the cues the user looks at are resolved (up to that cue,
 * never the ones after it).
 */
const resolvedCache = new WeakMap<
  object,
  { presets: PresetSource | undefined; byIndex: Map<number, ResolvedCue | null> }
>();

function resolvedCue(
  cuelist: LookCuelist,
  index: number,
  presets?: PresetSource,
): ResolvedCue | null {
  let cached = resolvedCache.get(cuelist);
  if (!cached || (presets && cached.presets !== presets)) {
    cached = { presets, byIndex: new Map() };
    resolvedCache.set(cuelist, cached);
  }
  const { byIndex } = cached;
  if (!byIndex.has(index)) {
    byIndex.set(index, resolveCuelist(cuelist, { upTo: index, presets }).cues[index] ?? null);
  }
  return byIndex.get(index) ?? null;
}

/**
 * The look of one cue, fixture by fixture, for the Cue Editor. It is computed on the client with
 * `resolveCuelist` from `@beacon/core` over all the cuelist's cues (cues must be in number
 * order, as the API returns them), so tracked values name the cue they come from.
 *
 * Fixtures are ordered by fixture number. Returns `null` when the cue is not in the cuelist.
 */
export function buildCueLook(
  cuelist: LookCuelist,
  cueId: string,
  fixtures: readonly Fixture[],
  profiles: readonly FixtureProfile[],
  presets?: PresetSource,
): FixtureLookRows[] | null {
  const index = cuelist.cues.findIndex((c) => c.id === cueId);
  if (index < 0) return null;
  const resolved = resolvedCue(cuelist, index, presets);
  if (!resolved) return null;

  const fixtureById = new Map<string, Fixture>(fixtures.map((f) => [f.id, f]));
  const profileById = new Map<string, FixtureProfile>(profiles.map((p) => [p.id, p]));

  const out: FixtureLookRows[] = [];
  const add = (
    fixtureId: string,
    entries: Record<string, { value: AttributeValue; source: { kind: string } }> | undefined,
    held: boolean,
  ) => {
    const fixture = fixtureById.get(fixtureId) ?? null;
    const profile = fixture ? (profileById.get(fixture.profileId) ?? null) : null;
    const rows: LookRow[] = [];
    for (const [key, entry] of Object.entries(entries ?? {})) {
      // It only ends a preset an earlier cue applied: there is no value to show.
      if (isEndedRef(entry.value)) continue;
      const { attribute, cell } = parseAttributeKey(key);
      const source = entry.source as
        { kind: 'recorded' } | { kind: 'tracked'; cueId: string; cueNumber: string };
      rows.push({
        key,
        attribute,
        cell,
        category: attributeCategory(attribute),
        value: entry.value,
        state: held ? 'held' : source.kind === 'tracked' ? 'tracked' : 'recorded',
        from:
          !held && source.kind === 'tracked'
            ? { cueId: source.cueId, cueNumber: source.cueNumber }
            : null,
        channel: findChannel(profile, fixture, key),
      });
    }
    rows.sort(sortRows);
    const state: ValueState =
      rows.length === 0
        ? 'released'
        : rows.some((r) => r.state === 'recorded')
          ? 'recorded'
          : (rows[0]?.state ?? 'recorded');
    out.push({ fixtureId, fixture, profile, state, rows });
  };

  for (const [fixtureId, entries] of Object.entries(resolved.look)) add(fixtureId, entries, false);
  for (const [fixtureId, entries] of Object.entries(resolved.held)) add(fixtureId, entries, true);
  for (const fixtureId of resolved.released) add(fixtureId, undefined, false);

  out.sort((a, b) => {
    const na = a.fixture?.number ?? Number.MAX_SAFE_INTEGER;
    const nb = b.fixture?.number ?? Number.MAX_SAFE_INTEGER;
    return na !== nb ? na - nb : a.fixtureId < b.fixtureId ? -1 : 1;
  });
  return out;
}

/**
 * How many effects a cue runs: its own and tracked ones, plus those of the FX presets its values
 * reference (what "include effects" stores when a preset is recorded from the cue).
 */
export function cueEffectCount(
  cuelist: LookCuelist,
  cueId: string,
  presets: readonly Preset[],
): number {
  const index = cuelist.cues.findIndex((c) => c.id === cueId);
  const resolved = index < 0 ? null : resolvedCue(cuelist, index);
  if (!resolved) return 0;
  const referenced = new Set<string>();
  for (const entries of Object.values(resolved.look)) {
    for (const { value } of Object.values(entries)) {
      if (value.kind === 'preset' && refGives(value, 'Effects')) referenced.add(value.presetId);
    }
  }
  return presets.reduce(
    (n, p) => (referenced.has(p.id) ? n + (p.effects?.length ?? 0) : n),
    resolved.effects.length,
  );
}

/**
 * The programmer's held values as the same fixture-by-fixture rows a cue shows, so the Live tab
 * and a cue use one viewer. Every row is `recorded` (nothing is tracked or held in a programmer).
 * Fixtures are ordered by fixture number; a fixture that no longer exists keeps its id.
 */
export function buildProgrammerLook(
  values: FixtureValues,
  fixtures: readonly Fixture[],
  profiles: readonly FixtureProfile[],
): FixtureLookRows[] {
  const fixtureById = new Map<string, Fixture>(fixtures.map((f) => [f.id, f]));
  const profileById = new Map<string, FixtureProfile>(profiles.map((p) => [p.id, p]));
  const out: FixtureLookRows[] = [];
  for (const [fixtureId, own] of Object.entries(values)) {
    const fixture = fixtureById.get(fixtureId) ?? null;
    const profile = fixture ? (profileById.get(fixture.profileId) ?? null) : null;
    const rows: LookRow[] = Object.entries(own ?? {}).map(([key, value]) => {
      const { attribute, cell } = parseAttributeKey(key);
      return {
        key,
        attribute,
        cell,
        category: attributeCategory(attribute),
        value,
        state: 'recorded',
        from: null,
        channel: findChannel(profile, fixture, key),
      };
    });
    if (rows.length === 0) continue;
    rows.sort(sortRows);
    out.push({ fixtureId, fixture, profile, state: 'recorded', rows });
  }
  out.sort((a, b) => {
    const na = a.fixture?.number ?? Number.MAX_SAFE_INTEGER;
    const nb = b.fixture?.number ?? Number.MAX_SAFE_INTEGER;
    return na !== nb ? na - nb : a.fixtureId < b.fixtureId ? -1 : 1;
  });
  return out;
}

/** The name of a capability on a channel, when the profile defines it. */
export function capabilityName(channel: ChannelDef | null, capabilityId: string): string | null {
  return channel?.capabilities?.find((c) => c.id === capabilityId)?.name ?? null;
}

/**
 * Is this value carried over rather than set by the cue? A tracking cue carries what earlier cues
 * recorded (`tracked`) and a cuelist that holds unrecorded fixtures carries the previous cue's
 * values for the fixtures the cue leaves out (`held`). Both come from the engine's own
 * resolution (`resolveCuelist`), so the Cue Editor shows what playback plays.
 */
export const isCarried = (row: Pick<LookRow, 'state'>): boolean =>
  row.state === 'tracked' || row.state === 'held';

/** How many values of the look are carried over. */
export function carriedCount(look: readonly FixtureLookRows[]): number {
  let count = 0;
  for (const group of look) for (const row of group.rows) if (isCarried(row)) count++;
  return count;
}

/**
 * The look with only what the cue sets itself: carried values are dropped, and so are fixtures
 * that had nothing else. A fixture the cue releases (no values at all) stays.
 */
export function withoutCarried(look: readonly FixtureLookRows[]): FixtureLookRows[] {
  const out: FixtureLookRows[] = [];
  for (const group of look) {
    if (group.rows.length === 0) {
      out.push(group);
      continue;
    }
    const rows = group.rows.filter((row) => !isCarried(row));
    if (rows.length > 0) out.push({ ...group, rows });
  }
  return out;
}
