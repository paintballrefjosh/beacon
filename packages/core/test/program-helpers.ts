import type {
  AttributeValue,
  AttributeValues,
  Capability,
  ChannelDef,
  Cue,
  CueId,
  Cuelist,
  CuelistId,
  Fixture,
  FixtureId,
  FixtureMode,
  FixtureModeId,
  FixtureProfile,
  FixtureProfileId,
  Group,
  GroupId,
  Preset,
  PresetId,
  Wheel,
} from '../src/index.js';
import { createProgramContext } from '../src/index.js';
import type { CompileInput, ProgramContext } from '../src/index.js';

/** Deterministic, valid-looking ids. */
export function tid<T extends string>(prefix: string, n: number): T {
  return `${prefix}-${String(n).padStart(8, '0')}` as T;
}

export const MODE_ID = 'mode-1' as FixtureModeId;

type CapabilityInput = Omit<Capability, 'kind'> & { kind?: Capability['kind'] };

export function ch(
  offset: number,
  attribute: string,
  extra: Omit<Partial<ChannelDef>, 'capabilities'> & { capabilities?: CapabilityInput[] } = {},
): ChannelDef {
  const { capabilities, ...rest } = extra;
  return {
    offset,
    attribute,
    resolution: 8,
    default: 0,
    ...rest,
    ...(capabilities
      ? { capabilities: capabilities.map((c) => ({ kind: 'generic' as const, ...c })) }
      : {}),
  };
}

let profileCounter = 0;

export function profile(
  channels: ChannelDef[],
  extra: Partial<FixtureProfile> & { cells?: number } = {},
): FixtureProfile {
  const { cells, ...rest } = extra;
  const footprint = Math.max(1, ...channels.map((c) => c.offset + c.resolution / 8));
  const mode: FixtureMode = {
    id: MODE_ID,
    name: 'Mode',
    footprint,
    channels,
    ...(cells
      ? { cells: Array.from({ length: cells }, (_, i) => ({ index: i, name: `C${i}` })) }
      : {}),
  };
  return {
    id: tid<FixtureProfileId>('profile', ++profileCounter),
    manufacturer: 'Acme',
    model: 'Test',
    shortName: 'Test',
    revision: '1',
    source: 'user',
    modes: [mode],
    ...rest,
  };
}

export function fixture(n: number, p: FixtureProfile, extra: Partial<Fixture> = {}): Fixture {
  return {
    id: tid<FixtureId>('fixture', n),
    number: n,
    name: `Fixture ${n}`,
    profileId: p.id,
    modeId: MODE_ID,
    patch: { universe: 1, address: 1 },
    position: { x: 0, y: 0, z: 0 },
    rotation: { x: 0, y: 0, z: 0 },
    invertPan: false,
    invertTilt: false,
    swapPanTilt: false,
    panOffsetDeg: 0,
    tiltOffsetDeg: 0,
    dimmerCurve: 'linear',
    ...extra,
  };
}

export function fid(n: number): FixtureId {
  return tid<FixtureId>('fixture', n);
}

export function raw(value: number): AttributeValue {
  return { kind: 'raw', value };
}

export function color(r: number, g: number, b: number, whiteBoost = false): AttributeValue {
  return { kind: 'color', color: { r, g, b, whiteBoost } };
}

export function presetRef(n: number): AttributeValue {
  return { kind: 'preset', presetId: tid<PresetId>('preset', n) };
}

export function preset(
  n: number,
  category: Preset['category'],
  values: Preset['values'] extends infer V ? Partial<V> : never,
): Preset {
  return {
    id: tid<PresetId>('preset', n),
    number: n,
    name: `Preset ${n}`,
    category,
    scope: 'show',
    values: { byFixture: {}, byProfile: {}, ...values },
  };
}

export function group(n: number, fixtureIds: FixtureId[], nested: GroupId[] = []): Group {
  return {
    id: tid<GroupId>('group', n),
    number: n,
    name: `Group ${n}`,
    members: [
      ...fixtureIds.map((fixtureId) => ({ fixtureId })),
      ...nested.map((groupId) => ({ groupId })),
    ],
  };
}

export function cue(
  n: number | string,
  values: Record<string, AttributeValues> = {},
  extra: Partial<Cue> = {},
): Cue {
  return {
    id: tid<CueId>('cue', Number(n) * 100),
    number: String(n),
    name: `Cue ${n}`,
    mode: 'blocked',
    values,
    effects: [],
    timing: { fadeSec: 2 },
    trigger: { kind: 'go' },
    markEnabled: true,
    ...extra,
  };
}

export function cuelist(cues: Cue[], extra: Partial<Cuelist> = {}): Cuelist {
  return {
    id: tid<CuelistId>('cuelist', 1),
    number: 1,
    name: 'Main',
    priority: 0,
    intensityMerge: 'HTP',
    unrecordedFixtures: 'release',
    releaseTimeSec: 2,
    wrap: false,
    backFromFirst: 'default',
    masterLevel: 1,
    autoPlay: false,
    macrosOnDirect: false,
    effectSync: 'cuelist',
    cues,
    ...extra,
  };
}

export function wheel(id: string, kind: Wheel['kind'], colors: (string | undefined)[]): Wheel {
  return {
    id,
    name: id,
    kind,
    slots: colors.map((c, i) => ({ name: `Slot ${i}`, ...(c ? { color: c } : {}) })),
  };
}

export function ctxFor(
  fixtures: Fixture[],
  profiles: FixtureProfile[],
  extra: { presets?: Preset[]; groups?: Group[] } = {},
): ProgramContext {
  return createProgramContext({ fixtures, profiles, ...extra }).ctx;
}

export function compileInput(overrides: Partial<CompileInput> = {}): CompileInput {
  return {
    version: 1,
    fixtures: [],
    profiles: [],
    groups: [],
    presets: [],
    cuelists: [],
    settings: { backTimeSec: null, backFromFirst: 'stay', snapAt: 0 },
    ...overrides,
  };
}

/** A standard RGB-no-dimmer profile: R, G, B at offsets 0..2. */
export function rgbProfile(): FixtureProfile {
  return profile([ch(0, 'ColorAdd_R'), ch(1, 'ColorAdd_G'), ch(2, 'ColorAdd_B')]);
}
