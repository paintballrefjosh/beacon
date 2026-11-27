import { BeaconError, resolveGroupFixtures, stageArea, venuePlanSchema } from '@beacon/core';
import type {
  Fixture,
  FixtureMode,
  FixtureProfile,
  Group,
  Preset,
  PresetCategory,
  Show,
  Vec3,
  Venue,
  VenuePlan,
} from '@beacon/core';
import { readRoomObjects } from '../catalog/room.js';
import { openProgramReader } from '../commands/program-support.js';
import { openRigReader } from '../commands/rig-support.js';
import type { Services } from '../services.js';

// The rig as an AI wants to read it: fixtures with a type, capabilities in words, groups and a
// position described in stage terms. Coordinate system (venue plan): origin downstage centre,
// +x toward the audience's right = STAGE LEFT, +y upstage, z height.

export type Side = 'left' | 'right' | 'center';
export type Depth = 'front of house' | 'downstage' | 'mid-stage' | 'upstage';
export type Height = 'floor' | 'mid' | 'high';

export interface Zone {
  /** False when the fixture still has the default position (0, 0, 0). */
  placed: boolean;
  side: Side;
  /** Far out to the side (outer third of the stage width). */
  far: boolean;
  depth: Depth;
  height: Height;
}

/** The stage as a box: size, and centre when the stage is not centred on the origin. */
export type StageBox = Pick<VenuePlan, 'widthM' | 'depthM'> & { x?: number; y?: number };

/** Where a position is, in stage words. */
export function zoneOf(position: Vec3, plan: StageBox): Zone {
  const placed = !(position.x === 0 && position.y === 0 && position.z === 0);
  const half = plan.widthM / 2;
  const frac = half > 0 ? (position.x - (plan.x ?? 0)) / half : 0;
  const side: Side = Math.abs(frac) < 0.2 ? 'center' : frac > 0 ? 'left' : 'right';
  // Depth is measured from the stage's downstage edge (y = 0 for the default stage).
  const front = plan.y === undefined ? 0 : plan.y - plan.depthM / 2;
  const up = position.y - front;
  let depth: Depth;
  if (position.y < front - 0.01) depth = 'front of house';
  else if (up < plan.depthM / 3) depth = 'downstage';
  else if (up < (plan.depthM * 2) / 3) depth = 'mid-stage';
  else depth = 'upstage';
  const height: Height = position.z >= 3 ? 'high' : position.z < 0.3 ? 'floor' : 'mid';
  return { placed, side, far: Math.abs(frac) > 0.66, depth, height };
}

export function describeZone(zone: Zone): string {
  if (!zone.placed) return 'position not set';
  const parts: string[] = [];
  if (zone.side === 'center') parts.push('center');
  else parts.push(`${zone.far ? 'far ' : ''}stage ${zone.side}`);
  parts.push(zone.depth);
  if (zone.height === 'high') parts.push('high');
  else if (zone.height === 'floor') parts.push('floor level');
  return parts.join(', ');
}

/** Does the zone match a free-text region ("stage left", "downstage", "overhead", "FOH")? */
export function zoneMatches(zone: Zone, region: string): boolean {
  const text = region
    .toLowerCase()
    .replace(/centre/g, 'center')
    .replace(/[-_]/g, ' ');
  const audience = text.includes('audience');
  const wants: ((z: Zone) => boolean)[] = [];
  const flip = (side: Side): Side =>
    audience ? (side === 'left' ? 'right' : side === 'right' ? 'left' : side) : side;
  if (/\bleft\b/.test(text)) wants.push((z) => z.side === flip('left'));
  if (/\bright\b/.test(text)) wants.push((z) => z.side === flip('right'));
  if (/\bcenter\b|\bmiddle\b/.test(text) && !/mid stage|midstage/.test(text)) {
    wants.push((z) => z.side === 'center');
  }
  if (/\bfar\b|\bwide\b/.test(text)) wants.push((z) => z.far);
  if (/\bfoh\b|front of house|\bhouse\b/.test(text))
    wants.push((z) => z.depth === 'front of house');
  if (/\bdownstage\b|\bdown stage\b/.test(text)) wants.push((z) => z.depth === 'downstage');
  if (/\bupstage\b|\bup stage\b/.test(text)) wants.push((z) => z.depth === 'upstage');
  if (/mid ?stage/.test(text)) wants.push((z) => z.depth === 'mid-stage');
  if (/overhead|\bhigh\b|\btruss\b|\brig\b/.test(text)) wants.push((z) => z.height === 'high');
  if (/\bfloor\b|\bground\b|\blow\b/.test(text)) wants.push((z) => z.height === 'floor');
  if (wants.length === 0) {
    throw BeaconError.validation(
      `Could not understand the region "${region}". Use words like "stage left", "stage right", "center", "downstage", "upstage", "mid-stage", "front of house" or "overhead", and combine them ("upstage center").`,
      [{ path: ['region'], message: `unknown region "${region}"` }],
    );
  }
  return zone.placed && wants.every((want) => want(zone));
}

export interface FixtureEntry {
  fixture: Fixture;
  profile: FixtureProfile;
  mode: FixtureMode | undefined;
  /** "RGBW color mixing", "moving head (pan/tilt)", ... */
  capabilities: string[];
  groups: Group[];
  zone: Zone;
  where: string;
  /** Manufacturer + model + mode. */
  typeName: string;
}

export interface RigModel {
  show: Show;
  venue: Venue;
  /** The stage (the box around the `stage` room objects, else the plan's default area). */
  plan: StageBox;
  fixtures: FixtureEntry[];
  groups: Group[];
  /** Each group's fixture ids with nested groups expanded (group id -> fixture ids, in order). */
  groupFixtures: Map<string, string[]>;
  presets: Preset[];
  /** The show's preset categories (their names label presets: "Worship Looks 3"). */
  presetCategories: PresetCategory[];
}

/** The display name of a preset's category (its id when the category no longer exists). */
export function categoryName(rig: Pick<RigModel, 'presetCategories'>, preset: Preset): string {
  return rig.presetCategories.find((c) => c.id === preset.category)?.name ?? preset.category;
}

/** Capabilities of a mode in words, from its channel attributes. */
export function capabilitiesOf(mode: FixtureMode | undefined): string[] {
  if (!mode) return [];
  const attrs = new Set(mode.channels.map((c) => c.attribute));
  const has = (name: string): boolean => attrs.has(name);
  const caps: string[] = [];
  if (has('Dimmer')) caps.push('dimmer');
  const emitters: string[] = [];
  if (has('ColorAdd_R') || has('ColorAdd_G') || has('ColorAdd_B')) {
    emitters.push('RGB');
    if (has('ColorAdd_A')) emitters.push('A');
    if (has('ColorAdd_L')) emitters.push('L');
    if (has('ColorAdd_W') || has('ColorAdd_WW') || has('ColorAdd_CW')) emitters.push('W');
    if (has('ColorAdd_UV')) emitters.push('UV');
    caps.push(`${emitters.join('')} color mixing`);
  } else if (has('ColorAdd_WW') && has('ColorAdd_CW')) {
    caps.push('warm/cool white mixing');
  }
  if (has('ColorSub_C') || has('ColorSub_M') || has('ColorSub_Y')) caps.push('CMY color mixing');
  if ([...attrs].some((a) => /^Color\d$/.test(a))) caps.push('color wheel');
  if (has('CTO') || has('CTC') || has('CTB')) caps.push('color temperature control');
  if (has('Pan') || has('Tilt')) caps.push('moving head (pan/tilt)');
  if (has('Zoom')) caps.push('zoom');
  if (has('Focus1')) caps.push('focus');
  if (has('Iris')) caps.push('iris');
  if (has('Frost1')) caps.push('frost');
  if ([...attrs].some((a) => /^Gobo\d$/.test(a))) caps.push('gobos');
  if ([...attrs].some((a) => /^Prism\d$/.test(a))) caps.push('prism');
  if ([...attrs].some((a) => /^Shutter\d?(Strobe)?$/.test(a))) caps.push('shutter/strobe');
  const cells = mode.cells?.filter((c) => !c.members).length ?? 0;
  if (cells > 1) caps.push(`${cells} cells (pixels)`);
  return caps;
}

/** Normalise capability words so "color mixing" and "color mixing" match. */
export function normalizeCapabilityText(text: string): string {
  return text.toLowerCase().replace(/colou?r/g, 'color');
}

const FILLER = new Set(['has', 'have', 'with', 'a', 'an', 'the', 'capability', 'capable', 'can']);

export function capabilityMatches(entry: FixtureEntry, query: string): boolean {
  const haystack = normalizeCapabilityText(entry.capabilities.join(' '));
  const words = normalizeCapabilityText(query)
    .split(/[^a-z0-9/]+/)
    .filter((w) => w.length > 0 && !FILLER.has(w));
  if (words.length === 0) return true;
  return words.every((w) => haystack.includes(w));
}

/** Load the open show's rig, groups and presets for the high-level read tools. */
export function loadRig(services: Services): RigModel {
  const { program, rig, showId } = openProgramReader(services);
  const show = services.catalog.shows.require(showId);
  const venue = services.catalog.venues.require(show.venueId);
  const plan = stageArea(
    readRoomObjects(openRigReader(services).rig.db),
    venue.plan ?? venuePlanSchema.parse({}),
  );
  const profiles = new Map(rig.profiles().map((p) => [p.id as string, p]));
  const groups = program.groups();
  const groupFixtures = new Map(
    groups.map((g) => [g.id as string, resolveGroupFixtures(g.id, groups)] as const),
  );
  const fixtures: FixtureEntry[] = rig.fixtures().map((fixture) => {
    const profile = profiles.get(fixture.profileId);
    if (!profile) throw new Error(`fixture ${fixture.number} has no profile`);
    const mode = profile.modes.find((m) => m.id === fixture.modeId);
    const zone = zoneOf(fixture.position, plan);
    return {
      fixture,
      profile,
      mode,
      capabilities: capabilitiesOf(mode),
      groups: groups.filter((g) => groupFixtures.get(g.id)?.includes(fixture.id)),
      zone,
      where: describeZone(zone),
      typeName: `${profile.manufacturer} ${profile.model}${mode ? ` (${mode.name})` : ''}`,
    };
  });
  return {
    show,
    venue,
    plan,
    fixtures,
    groups,
    groupFixtures,
    presets: program.presets(),
    presetCategories: program.presetCategories(),
  };
}

/** "101-108, 110, 112-113" from fixture (or any) numbers. */
export function rangeText(numbers: readonly number[]): string {
  const sorted = [...new Set(numbers)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length;) {
    let j = i;
    while (j + 1 < sorted.length && (sorted[j + 1] as number) === (sorted[j] as number) + 1) j++;
    const a = sorted[i] as number;
    const b = sorted[j] as number;
    parts.push(j - i >= 2 ? `${a}–${b}` : j - i === 1 ? `${a}, ${b}` : String(a));
    i = j + 1;
  }
  return parts.join(', ');
}

export function plural(n: number, word: string, many = `${word}s`): string {
  return `${n} ${n === 1 ? word : many}`;
}

// ---- resolving what a caller means -------------------------------------------------------------

export interface ResolvedTargets {
  fixtureIds: string[];
  /** The fixtures, in order. */
  entries: FixtureEntry[];
  /** Human label: "Front wash (101-108)". */
  label: string;
}

const norm = (s: string): string => s.trim().toLowerCase();

/**
 * Turn the targets of a tool call into fixtures. Each target is a fixture number ("101"), a
 * range ("101-108"), a group name or number ("Front wash", "group 3"), a fixture name, an id
 * or "all". Unknown targets are a clear NOT_FOUND listing what exists.
 */
export function resolveTargets(rig: RigModel, targets: readonly string[]): ResolvedTargets {
  const entries: FixtureEntry[] = [];
  const seen = new Set<string>();
  const labels: string[] = [];
  const add = (list: readonly FixtureEntry[]): void => {
    for (const e of list) {
      if (seen.has(e.fixture.id)) continue;
      seen.add(e.fixture.id);
      entries.push(e);
    }
  };
  const byId = new Map(rig.fixtures.map((e) => [e.fixture.id as string, e]));
  const byNumber = new Map(rig.fixtures.map((e) => [e.fixture.number, e]));
  const problems: string[] = [];

  for (const raw of targets) {
    const t = norm(raw);
    if (t === 'all' || t === 'everything' || t === 'all fixtures') {
      add(rig.fixtures);
      labels.push('all fixtures');
      continue;
    }
    const range = /^(\d+)\s*(?:-|–|to|\.\.)\s*(\d+)$/.exec(t);
    if (range) {
      const lo = Number(range[1]);
      const hi = Number(range[2]);
      const hit = rig.fixtures.filter((e) => e.fixture.number >= lo && e.fixture.number <= hi);
      if (hit.length === 0) problems.push(`no fixtures numbered ${lo}-${hi}`);
      else {
        add(hit);
        labels.push(`fixtures ${rangeText(hit.map((e) => e.fixture.number))}`);
      }
      continue;
    }
    // A group by exact name beats a fixture by number only when the target is not numeric.
    const group = rig.groups.find((g) => norm(g.name) === t);
    if (group) {
      const hit = (rig.groupFixtures.get(group.id) ?? [])
        .map((id) => byId.get(id))
        .filter((e) => e !== undefined);
      add(hit);
      labels.push(
        `${group.name} (${rangeText(hit.map((e) => e.fixture.number)) || 'no fixtures'})`,
      );
      continue;
    }
    const groupNumber = /^group\s+(\d+)$/.exec(t);
    if (groupNumber) {
      const g = rig.groups.find((x) => x.number === Number(groupNumber[1]));
      if (!g) problems.push(`no group ${groupNumber[1]}`);
      else {
        const hit = (rig.groupFixtures.get(g.id) ?? [])
          .map((id) => byId.get(id))
          .filter((e) => e !== undefined);
        add(hit);
        labels.push(`${g.name} (${rangeText(hit.map((e) => e.fixture.number))})`);
      }
      continue;
    }
    const fixtureNumber = /^(?:fixture\s+)?#?(\d+)$/.exec(t);
    if (fixtureNumber) {
      const e = byNumber.get(Number(fixtureNumber[1]));
      if (!e) problems.push(`no fixture ${fixtureNumber[1]}`);
      else {
        add([e]);
        labels.push(`fixture ${e.fixture.number}`);
      }
      continue;
    }
    const byName = rig.fixtures.filter((e) => norm(e.fixture.name) === t);
    if (byName.length > 0) {
      add(byName);
      labels.push(byName.map((e) => `${e.fixture.name} (${e.fixture.number})`).join(', '));
      continue;
    }
    const byUuid = byId.get(raw.trim());
    if (byUuid) {
      add([byUuid]);
      labels.push(`fixture ${byUuid.fixture.number}`);
      continue;
    }
    const groupById = rig.groups.find((g) => g.id === raw.trim());
    if (groupById) {
      const hit = (rig.groupFixtures.get(groupById.id) ?? [])
        .map((id) => byId.get(id))
        .filter((e) => e !== undefined);
      add(hit);
      labels.push(`${groupById.name} (${rangeText(hit.map((e) => e.fixture.number))})`);
      continue;
    }
    problems.push(`"${raw}"`);
  }

  if (problems.length > 0) {
    const groups = rig.groups.map((g) => g.name);
    throw BeaconError.notFound(
      `Could not find ${problems.join(', ')} in this rig. Groups: ${
        groups.length > 0 ? groups.join(', ') : '(none)'
      }. Fixture numbers: ${rangeText(rig.fixtures.map((e) => e.fixture.number)) || '(none)'}. Use describe_rig to see everything.`,
      { unknown: problems },
    );
  }
  if (entries.length === 0) {
    throw BeaconError.validation('No fixtures matched the targets', [
      { path: ['targets'], message: 'the targets resolve to no fixtures' },
    ]);
  }
  return { fixtureIds: entries.map((e) => e.fixture.id), entries, label: labels.join('; ') };
}

/** Find a preset by name ("Pulpit Focus"), by "Category N" ("Color 3") or by id. */
export function findPreset(rig: RigModel, ref: string): Preset {
  const t = norm(ref);
  const byName = rig.presets.filter((p) => norm(p.name) === t);
  if (byName.length === 1) return byName[0] as Preset;
  if (byName.length > 1) {
    throw BeaconError.conflict(
      `Several presets are named "${ref}" (${byName
        .map((p) => `${categoryName(rig, p)} ${p.number}`)
        .join(
          ', ',
        )}). Use "Category number", e.g. "${byName[0] ? categoryName(rig, byName[0]) : ''} ${byName[0]?.number}".`,
    );
  }
  const numbered = /^(.+?)\s*#?(\d+)$/.exec(t);
  if (numbered) {
    const wanted = norm((numbered[1] as string) === 'colour' ? 'color' : (numbered[1] as string));
    const hit = rig.presets.find(
      (p) =>
        (norm(categoryName(rig, p)) === wanted || p.category.toLowerCase() === wanted) &&
        p.number === Number(numbered[2]),
    );
    if (hit) return hit;
  }
  const byId = rig.presets.find((p) => p.id === ref.trim());
  if (byId) return byId;
  throw BeaconError.notFound(
    `No preset named "${ref}". Presets: ${
      rig.presets.map((p) => `${p.name} (${categoryName(rig, p)} ${p.number})`).join(', ') ||
      '(none)'
    }.`,
    { preset: ref },
  );
}
