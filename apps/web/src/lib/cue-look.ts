import {
  ATTRIBUTE_CATEGORIES,
  KNOWN_ATTRIBUTES,
  attributeCategory,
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

/**
 * The look of one cue, fixture by fixture, for the Cue Editor. It is computed on the client with
 * `resolveCuelist` from `@beacon/core` over all the cuelist's cues (cues must be in number
 * order, as the API returns them), so tracked values name the cue they come from.
 *
 * Fixtures are ordered by fixture number. Returns `null` when the cue is not in the cuelist.
 */
export function buildCueLook(
  cuelist: Pick<CuelistWithCues, 'id' | 'unrecordedFixtures' | 'cues'>,
  cueId: string,
  fixtures: readonly Fixture[],
  profiles: readonly FixtureProfile[],
): FixtureLookRows[] | null {
  const index = cuelist.cues.findIndex((c) => c.id === cueId);
  if (index < 0) return null;
  const resolved = resolveCuelist(cuelist, { upTo: index }).cues[index];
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
