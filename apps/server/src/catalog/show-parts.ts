import type {
  CueRecord,
  CuelistRecord,
  Fixture,
  FixtureProfile,
  Group,
  Preset,
  PresetCategory,
  VenueId,
} from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { ProgramReader } from './program.js';
import { RigReader } from './rig.js';

/** Everything of another show that `show.importParts` can use, read once. */
export interface PartsSource {
  show: string;
  venue: { id: VenueId; name: string };
  fixtures: Fixture[];
  profiles: FixtureProfile[];
  groups: Group[];
  presets: Preset[];
  categories: PresetCategory[];
  cuelists: CuelistRecord[];
  cues: CueRecord[];
}

export function readPartsSource(args: {
  show: string;
  venue: PartsSource['venue'];
  venueDb: Db;
  showDb: Db;
}): PartsSource {
  const rig = new RigReader(args.venueDb);
  const program = new ProgramReader(args.venueDb, args.showDb);
  return {
    show: args.show,
    venue: args.venue,
    fixtures: rig.fixtures(),
    profiles: rig.profiles(),
    groups: program.groups(),
    presets: program.presets(),
    categories: program.presetCategories(),
    cuelists: program.cuelists(),
    cues: program.allCues(),
  };
}

const modelKey = (p: FixtureProfile): string =>
  `${p.manufacturer.trim().toLowerCase()}\n${p.model.trim().toLowerCase()}`;

export interface FixtureMatch {
  /** Fixture id there -> fixture id here. */
  fixtures: Map<string, Fixture['id']>;
  /** Profile id there -> profile id here. */
  profiles: Map<string, FixtureProfile['id']>;
  /** Fixtures there with no counterpart here. */
  missing: Map<string, Fixture>;
}

/**
 * Pair the lights of two venues: the same light (its id survives an export and a copy of the
 * venue), else the same number with the same make and model. A light is never used twice.
 */
export function matchFixtures(
  from: Pick<PartsSource, 'fixtures' | 'profiles'>,
  to: Pick<PartsSource, 'fixtures' | 'profiles'>,
): FixtureMatch {
  const profiles: FixtureMatch['profiles'] = new Map();
  const toProfiles = new Set<string>(to.profiles.map((p) => p.id));
  const toModels = new Map(to.profiles.map((p) => [modelKey(p), p.id]));
  for (const profile of from.profiles) {
    const match = toProfiles.has(profile.id) ? profile.id : toModels.get(modelKey(profile));
    if (match) profiles.set(profile.id, match);
  }
  const fixtures: FixtureMatch['fixtures'] = new Map();
  const missing: FixtureMatch['missing'] = new Map();
  const free = new Map<string, Fixture>(to.fixtures.map((f) => [f.id, f]));
  for (const { id } of from.fixtures) {
    if (free.delete(id)) fixtures.set(id, id);
  }
  const fromModels = new Map<string, string>(from.profiles.map((p) => [p.id, modelKey(p)]));
  const hereModels = new Map<string, string>(to.profiles.map((p) => [p.id, modelKey(p)]));
  const byNumber = new Map([...free.values()].map((f) => [f.number, f]));
  for (const fixture of from.fixtures) {
    if (fixtures.has(fixture.id)) continue;
    const other = byNumber.get(fixture.number);
    const model = fromModels.get(fixture.profileId);
    if (other && model !== undefined && hereModels.get(other.profileId) === model) {
      fixtures.set(fixture.id, other.id);
    } else {
      missing.set(fixture.id, fixture);
    }
  }
  return { fixtures, profiles, missing };
}
