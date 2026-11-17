import { BeaconError, findOverlaps, spanEnd, spanOverflows } from '@beacon/core';
import type {
  Fixture,
  FixtureProfile,
  PatchOverlap,
  PatchSpan,
  ShowId,
  VenueId,
} from '@beacon/core';
import type { Database as Db } from 'better-sqlite3';
import { RigReader, findMode } from '../catalog/rig.js';
import type { ServerContext } from '../services.js';
import { EntityWriter } from '../undo/doc-tables.js';

/**
 * What a rig command works on: the venue of the currently open show. Repository code below is
 * keyed by venue id only, so a later "edit any venue" feature just resolves a different id.
 */
export interface RigSession {
  showId: ShowId;
  venueId: VenueId;
  db: Db;
  rig: RigReader;
  /** Records every write for undo and `show.changes`. */
  writer: EntityWriter;
}

export function openRigSession(ctx: ServerContext): RigSession {
  const { services } = ctx;
  const showId = services.system.settings.currentShowId;
  if (!showId) {
    throw BeaconError.conflict('No show is open. Open a show to edit its venue.');
  }
  const show = services.catalog.shows.require(showId);
  const venueId = show.venueId;
  const db = services.catalog.venues.handle(venueId);
  return {
    showId,
    venueId,
    db,
    rig: new RigReader(db),
    writer: new EntityWriter(ctx.recorder, 'venue', venueId, db),
  };
}

/** Same lookup for read endpoints (no recorder involved). */
export function openRigReader(services: ServerContext['services']): {
  showId: ShowId;
  venueId: VenueId;
  rig: RigReader;
} {
  const showId = services.system.settings.currentShowId;
  if (!showId) throw BeaconError.conflict('No show is open. Open a show to see its venue.');
  const venueId = services.catalog.shows.require(showId).venueId;
  return { showId, venueId, rig: new RigReader(services.catalog.venues.handle(venueId)) };
}

export type ProfileMap = ReadonlyMap<string, FixtureProfile>;

export function profileMap(profiles: readonly FixtureProfile[]): Map<string, FixtureProfile> {
  return new Map(profiles.map((p) => [p.id, p]));
}

/** A fixture as people refer to it: `101 "Wash 1"`. */
export function fixtureLabel(fixture: Pick<Fixture, 'number' | 'name'>): string {
  return `${fixture.number} "${fixture.name}"`;
}

export function footprintOf(fixture: Fixture, profiles: ProfileMap): number | undefined {
  const profile = profiles.get(fixture.profileId);
  return profile ? findMode(profile, fixture.modeId)?.footprint : undefined;
}

/** The DMX span of every patched fixture whose profile and mode are known. */
export function spansOf(fixtures: readonly Fixture[], profiles: ProfileMap): PatchSpan[] {
  const spans: PatchSpan[] = [];
  for (const fixture of fixtures) {
    if (!fixture.patch) continue;
    const footprint = footprintOf(fixture, profiles);
    if (footprint === undefined) continue;
    spans.push({
      id: fixture.id,
      universe: fixture.patch.universe,
      address: fixture.patch.address,
      footprint,
    });
  }
  return spans;
}

function listSome(items: readonly string[], max = 5): string {
  return items.length <= max
    ? items.join('; ')
    : `${items.slice(0, max).join('; ')}; and ${items.length - max} more`;
}

function describeOverlap(overlap: PatchOverlap, byId: ReadonlyMap<string, Fixture>): string {
  const a = byId.get(overlap.a);
  const b = byId.get(overlap.b);
  const range = overlap.from === overlap.to ? `${overlap.from}` : `${overlap.from}-${overlap.to}`;
  return `fixture ${a ? fixtureLabel(a) : overlap.a} overlaps fixture ${b ? fixtureLabel(b) : overlap.b} in universe ${overlap.universe} at address ${range}`;
}

const overlapDetails = (overlaps: PatchOverlap[], byId: ReadonlyMap<string, Fixture>) =>
  overlaps.map((o) => ({
    universe: o.universe,
    from: o.from,
    to: o.to,
    fixtures: [o.a, o.b].map((id) => {
      const f = byId.get(id);
      return { id, number: f?.number ?? null, name: f?.name ?? null };
    }),
  }));

/** Fixture numbers must be unique; only conflicts involving `changed` fixtures are reported. */
export function assertUniqueNumbers(final: readonly Fixture[], changed: ReadonlySet<string>): void {
  const byNumber = new Map<number, Fixture[]>();
  for (const fixture of final) {
    const list = byNumber.get(fixture.number);
    if (list) list.push(fixture);
    else byNumber.set(fixture.number, [fixture]);
  }
  const clashes = [...byNumber.entries()].filter(
    ([, list]) => list.length > 1 && list.some((f) => changed.has(f.id)),
  );
  if (clashes.length === 0) return;
  throw BeaconError.conflict(
    `Fixture number ${listSome(
      clashes.map(
        ([number, list]) => `${number} is used by ${list.map((f) => `"${f.name}"`).join(' and ')}`,
      ),
    )}`,
    {
      numbers: clashes.map(([number, list]) => ({
        number,
        fixtures: list.map((f) => ({ id: f.id, name: f.name })),
      })),
    },
  );
}

export interface PatchCheck {
  /** The fixtures as they will be once the command is applied. */
  final: readonly Fixture[];
  profiles: ProfileMap;
  /** Fixtures whose patch or footprint the command changed: only these are checked. */
  changed: ReadonlySet<string>;
  allowOverlap: boolean;
  /** Universes that have at least one output in the output configuration. */
  outputUniverses: ReadonlySet<number>;
}

/**
 * Validate the patch of the fixtures a command touched.
 *  - past address 512: CONFLICT (never allowed);
 *  - overlap with another fixture: CONFLICT listing the pairs, unless `allowOverlap` (then a
 *    warning);
 *  - a universe without output: a warning only.
 * Returns the warnings.
 */
export function checkPatch(check: PatchCheck): string[] {
  const byId = new Map<string, Fixture>(check.final.map((f) => [f.id, f]));
  const spans = spansOf(check.final, check.profiles);
  const touched = spans.filter((s) => check.changed.has(s.id));

  const overflowing = touched.filter(spanOverflows);
  if (overflowing.length > 0) {
    const labels = overflowing.map((s) => {
      const f = byId.get(s.id);
      return `fixture ${f ? fixtureLabel(f) : s.id} (${s.footprint} channels at ${s.address}) would end at address ${spanEnd(s)}, past 512`;
    });
    throw BeaconError.conflict(`Does not fit in universe: ${listSome(labels)}`, {
      fixtures: overflowing.map((s) => ({ id: s.id, address: s.address, footprint: s.footprint })),
    });
  }

  const warnings: string[] = [];
  const overlaps = findOverlaps(spans, check.changed);
  if (overlaps.length > 0) {
    const text = overlaps.map((o) => describeOverlap(o, byId));
    if (!check.allowOverlap) {
      throw BeaconError.conflict(
        `Patch overlap: ${listSome(text)}. Pass allowOverlap to patch them on top of each other on purpose.`,
        { overlaps: overlapDetails(overlaps, byId) },
      );
    }
    warnings.push(...text.slice(0, 10).map((t) => `Overlap allowed: ${t}`));
    if (text.length > 10) warnings.push(`...and ${text.length - 10} more overlaps`);
  }

  const missingOutput = [
    ...new Set(
      touched.map((s) => s.universe).filter((universe) => !check.outputUniverses.has(universe)),
    ),
  ].sort((a, b) => a - b);
  if (missingOutput.length > 0) {
    warnings.push(
      `Universe ${missingOutput.join(', ')} ${missingOutput.length === 1 ? 'has' : 'have'} no output configured; fixtures patched there will not send DMX until outputs are added`,
    );
  }
  return warnings;
}

/** Universes that have an enabled output in the output configuration. */
export function outputUniverses(services: ServerContext['services']): Set<number> {
  return new Set(
    services.system.settings.outputs.universes
      .filter((u) => u.enabled && u.outputs.length > 0)
      .map((u) => u.universe),
  );
}

export { listSome };
