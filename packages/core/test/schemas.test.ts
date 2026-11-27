import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  apiTokenSchema,
  attributeValueSchema,
  auditEntrySchema,
  cueSchema,
  cuelistSchema,
  effectInstanceSchema,
  fixtureProfileSchema,
  fixtureSchema,
  groupSchema,
  storedGroupSchema,
  layoutSchema,
  newId,
  DEFAULT_OUTPUT_CONFIG,
  defaultOutputConfig,
  outputConfigSchema,
  patchOverflows,
  presetSchema,
  showSchema,
  userSchema,
  venueSchema,
} from '../src/index.js';
import type {
  CueId,
  CuelistId,
  EffectId,
  FixtureId,
  FixtureModeId,
  FixtureProfileId,
  GroupId,
  PresetId,
  ShowId,
  UserId,
  VenueId,
  TokenId,
  LayoutId,
  AuditId,
} from '../src/index.js';

const NOW = '2026-11-16T20:40:00.000Z';

function profile() {
  return {
    id: newId<FixtureProfileId>(),
    manufacturer: 'Acme',
    model: 'LED Par 64',
    shortName: 'Par64',
    source: 'user',
    modes: [
      {
        id: newId<FixtureModeId>(),
        name: '5ch',
        footprint: 5,
        channels: [
          { offset: 0, attribute: 'Dimmer', resolution: 16 },
          { offset: 2, attribute: 'ColorAdd_R' },
          { offset: 3, attribute: 'ColorAdd_G' },
          { offset: 4, attribute: 'ColorAdd_B' },
        ],
      },
    ],
  };
}

describe('fixtureProfileSchema', () => {
  it('accepts a good profile and applies defaults', () => {
    const parsed = fixtureProfileSchema.parse(profile());
    expect(parsed.revision).toBe('1');
    const dim = parsed.modes[0]?.channels[0];
    expect(dim?.resolution).toBe(16);
    expect(parsed.modes[0]?.channels[1]).toMatchObject({ resolution: 8, default: 0 });
  });

  it('rejects overlapping channels (16-bit takes two addresses)', () => {
    const p = profile();
    p.modes[0]!.channels[1]!.offset = 1;
    const result = fixtureProfileSchema.safeParse(p);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain('overlaps');
  });

  it('rejects channels beyond the footprint', () => {
    const p = profile();
    p.modes[0]!.footprint = 4;
    expect(fixtureProfileSchema.safeParse(p).success).toBe(false);
  });

  it('rejects capability ranges outside the channel resolution and duplicates', () => {
    const p = profile();
    const channel = p.modes[0]!.channels[2] as Record<string, unknown>;
    channel['capabilities'] = [{ id: 'a', name: 'A', dmxFrom: 0, dmxTo: 300 }];
    expect(fixtureProfileSchema.safeParse(p).success).toBe(false);
    channel['capabilities'] = [
      { id: 'a', name: 'A', dmxFrom: 0, dmxTo: 10 },
      { id: 'a', name: 'B', dmxFrom: 11, dmxTo: 20 },
    ];
    expect(fixtureProfileSchema.safeParse(p).success).toBe(false);
    channel['capabilities'] = [{ id: 'a', name: 'A', dmxFrom: 20, dmxTo: 10 }];
    expect(fixtureProfileSchema.safeParse(p).success).toBe(false);
    channel['capabilities'] = [{ id: 'open', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 255 }];
    expect(fixtureProfileSchema.safeParse(p).success).toBe(true);
  });

  it('rejects a channel in an unknown cell', () => {
    const p = profile();
    (p.modes[0] as Record<string, unknown>)['cells'] = [{ index: 0, name: 'Cell 1' }];
    (p.modes[0]!.channels[1] as Record<string, unknown>)['cell'] = 3;
    expect(fixtureProfileSchema.safeParse(p).success).toBe(false);
  });

  it('accepts the optional channel name, precedence, cell members and resources', () => {
    const p = profile() as Record<string, unknown>;
    const mode = (p['modes'] as Record<string, unknown>[])[0]!;
    mode['cells'] = [
      { index: 0, name: 'Pixel 1' },
      { index: 1, name: 'Pixel 2' },
      { index: 2, name: 'Group', members: [0, 1] },
    ];
    const channels = mode['channels'] as Record<string, unknown>[];
    channels[0]!['name'] = 'Master dimmer';
    channels[0]!['precedence'] = 'HTP';
    p['resources'] = { thumbnail: 'thumb', models: ['models/a.glb'], images: ['wheels/a.png'] };
    const parsed = fixtureProfileSchema.parse(p);
    expect(parsed.modes[0]?.channels[0]).toMatchObject({
      name: 'Master dimmer',
      precedence: 'HTP',
    });
    expect(parsed.modes[0]?.cells?.[2]?.members).toEqual([0, 1]);
    expect(parsed.resources?.models).toEqual(['models/a.glb']);
    channels[0]!['precedence'] = 'FIFO';
    expect(fixtureProfileSchema.safeParse(p).success).toBe(false);
  });

  it('rejects cell members that name an unknown cell', () => {
    const p = profile() as Record<string, unknown>;
    const mode = (p['modes'] as Record<string, unknown>[])[0]!;
    mode['cells'] = [{ index: 0, name: 'Group', members: [0, 9] }];
    expect(fixtureProfileSchema.safeParse(p).success).toBe(false);
  });

  it('requires at least one mode and a known source', () => {
    expect(fixtureProfileSchema.safeParse({ ...profile(), modes: [] }).success).toBe(false);
    expect(fixtureProfileSchema.safeParse({ ...profile(), source: 'vista' }).success).toBe(false);
  });
});

describe('fixtureSchema', () => {
  const base = () => ({
    id: newId<FixtureId>(),
    number: 101,
    name: 'Par 1',
    profileId: newId<FixtureProfileId>(),
    modeId: newId<FixtureModeId>(),
  });

  it('applies defaults (unpatched, origin, linear)', () => {
    const f = fixtureSchema.parse(base());
    expect(f.patch).toBeNull();
    expect(f.position).toEqual({ x: 0, y: 0, z: 0 });
    expect(f.dimmerCurve).toBe('linear');
    expect(f.invertPan).toBe(false);
  });

  it('validates patch bounds', () => {
    expect(
      fixtureSchema.safeParse({ ...base(), patch: { universe: 1, address: 512 } }).success,
    ).toBe(true);
    expect(
      fixtureSchema.safeParse({ ...base(), patch: { universe: 1, address: 513 } }).success,
    ).toBe(false);
    expect(fixtureSchema.safeParse({ ...base(), patch: { universe: 0, address: 1 } }).success).toBe(
      false,
    );
    expect(fixtureSchema.safeParse({ ...base(), dimmerCurve: 'cubic' }).success).toBe(false);
    expect(fixtureSchema.safeParse({ ...base(), number: 0 }).success).toBe(false);
  });

  it('patchOverflows flags footprints past 512', () => {
    expect(patchOverflows({ universe: 1, address: 509 }, 5)).toBe(true);
    expect(patchOverflows({ universe: 1, address: 508 }, 5)).toBe(false);
  });
});

describe('groupSchema', () => {
  it('requires unique members, fixtures and groups', () => {
    const f = newId<FixtureId>();
    const child = newId<GroupId>();
    const g = { id: newId<GroupId>(), number: 1, name: 'Wash', members: [{ fixtureId: f }] };
    expect(groupSchema.safeParse(g).success).toBe(true);
    const twice = [{ fixtureId: f }, { fixtureId: f }];
    expect(groupSchema.safeParse({ ...g, members: twice }).success).toBe(false);
    const nested = { ...g, members: [{ fixtureId: f }, { groupId: child }] };
    expect(groupSchema.safeParse(nested).success).toBe(true);
    const nestedTwice = { ...g, members: [{ groupId: child }, { groupId: child }] };
    expect(groupSchema.safeParse(nestedTwice).success).toBe(false);
    expect(
      groupSchema.safeParse({ ...g, members: [{ fixtureId: f, groupId: child }] }).success,
    ).toBe(false);
  });

  it('keeps an optional plan icon in plan meters', () => {
    const g = { id: newId<GroupId>(), number: 1, name: 'Wash', members: [] };
    expect(groupSchema.parse({ ...g, planIcon: { x: -2.5, y: 4 } }).planIcon).toEqual({
      x: -2.5,
      y: 4,
    });
    expect(groupSchema.safeParse({ ...g, planIcon: { x: Number.NaN, y: 0 } }).success).toBe(false);
  });

  it('reads old documents: fixtureIds become members in the same order', () => {
    const a = newId<FixtureId>();
    const b = newId<FixtureId>();
    const old = { id: newId<GroupId>(), number: 2, name: 'Old', fixtureIds: [b, a] };
    expect(storedGroupSchema.parse(old)).toEqual({
      id: old.id,
      number: 2,
      name: 'Old',
      members: [{ fixtureId: b }, { fixtureId: a }],
    });
    // A current document passes through unchanged.
    const current = { id: old.id, number: 2, name: 'New', members: [{ fixtureId: a }] };
    expect(storedGroupSchema.parse(current)).toEqual(current);
  });
});

describe('attributeValueSchema', () => {
  it('accepts each kind', () => {
    const ok = [
      { kind: 'raw', value: 0.5 },
      { kind: 'capability', id: 'Gobo 3' },
      { kind: 'capability', id: 'Strobe', value: 0.2 },
      { kind: 'color', color: { r: 1, g: 0.5, b: 0 } },
      { kind: 'preset', presetId: newId<PresetId>() },
    ];
    for (const v of ok)
      expect(attributeValueSchema.safeParse(v).success, JSON.stringify(v)).toBe(true);
  });

  it('rejects out of range and unknown kinds', () => {
    expect(attributeValueSchema.safeParse({ kind: 'raw', value: 1.5 }).success).toBe(false);
    expect(attributeValueSchema.safeParse({ kind: 'raw', value: -0.1 }).success).toBe(false);
    expect(
      attributeValueSchema.safeParse({ kind: 'color', color: { r: 2, g: 0, b: 0 } }).success,
    ).toBe(false);
    expect(attributeValueSchema.safeParse({ kind: 'preset', presetId: 'x' }).success).toBe(false);
    expect(attributeValueSchema.safeParse({ kind: 'wat' }).success).toBe(false);
  });
});

describe('cueSchema / cuelistSchema', () => {
  const cue = (number: string) => ({ id: newId<CueId>(), number });

  it('applies defaults to a minimal cue', () => {
    const c = cueSchema.parse(cue('1'));
    expect(c).toMatchObject({
      name: '',
      mode: 'blocked',
      markEnabled: true,
      trigger: { kind: 'go' },
      effects: [],
      values: {},
    });
    expect(c.timing).toEqual({ fadeSec: 2 });
  });

  it('validates cue numbers', () => {
    expect(cueSchema.safeParse(cue('1.5')).success).toBe(true);
    expect(cueSchema.safeParse(cue('1.555')).success).toBe(false);
    expect(cueSchema.safeParse(cue('0')).success).toBe(false);
    expect(cueSchema.safeParse(cue('-2')).success).toBe(false);
  });

  it('validates triggers and timing', () => {
    expect(
      cueSchema.safeParse({ ...cue('1'), trigger: { kind: 'follow', waitSec: 2 } }).success,
    ).toBe(true);
    expect(cueSchema.safeParse({ ...cue('1'), trigger: { kind: 'follow' } }).success).toBe(false);
    expect(cueSchema.safeParse({ ...cue('1'), trigger: { kind: 'bogus' } }).success).toBe(false);
    expect(cueSchema.safeParse({ ...cue('1'), timing: { fadeSec: -1 } }).success).toBe(false);
    expect(
      cueSchema.safeParse({
        ...cue('1'),
        timing: { fadeSec: 5, curve: 'ease' },
        link: { cueId: newId<CueId>(), loopCount: 2 },
      }).success,
    ).toBe(true);
  });

  it('rejects the old split-timing fields with an error that names fadeSec', () => {
    for (const old of ['fadeInSec', 'fadeOutSec', 'delayInSec', 'delayOutSec', 'byCategory']) {
      const result = cueSchema.safeParse({ ...cue('1'), timing: { [old]: 3 } });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues[0]?.message).toMatch(/fadeSec/);
    }
    expect(cueSchema.parse({ ...cue('1'), timing: {} }).timing.fadeSec).toBe(2);
  });

  it('cuelist applies defaults and rejects duplicate cue numbers/ids', () => {
    const base = { id: newId<CuelistId>(), number: 1, name: 'Service' };
    const list = cuelistSchema.parse(base);
    expect(list).toMatchObject({
      priority: 0,
      intensityMerge: 'HTP',
      unrecordedFixtures: 'release',
      releaseTimeSec: 2,
      wrap: false,
      backFromFirst: 'default',
      masterLevel: 1,
      cues: [],
    });
    expect(cuelistSchema.parse({ ...base, backFromFirst: 'release' }).backFromFirst).toBe(
      'release',
    );
    expect(cuelistSchema.safeParse({ ...base, backFromFirst: 'never' }).success).toBe(false);
    expect(
      cuelistSchema.safeParse({ ...base, cues: [cue('1'), cue('2'), cue('1.5')] }).success,
    ).toBe(true);
    expect(cuelistSchema.safeParse({ ...base, cues: [cue('1.5'), cue('1.50')] }).success).toBe(
      false,
    );
    const dup = cue('3');
    expect(cuelistSchema.safeParse({ ...base, cues: [dup, { ...dup, number: '4' }] }).success).toBe(
      false,
    );
    expect(cuelistSchema.safeParse({ ...base, masterLevel: 2 }).success).toBe(false);
  });
});

describe('presetSchema', () => {
  it('accepts a preset with by-fixture values', () => {
    const fx = newId<FixtureId>();
    const p = presetSchema.parse({
      id: newId<PresetId>(),
      number: 1,
      name: 'Warm Blue',
      category: 'Color',
      scope: 'show',
      values: { byFixture: { [fx]: { ColorAdd_B: { kind: 'raw', value: 1 } } } },
    });
    expect(p.values.byProfile).toEqual({});
  });

  it('rejects malformed category ids, scopes and non-uuid fixture keys', () => {
    const good = {
      id: newId<PresetId>(),
      number: 1,
      name: 'x',
      category: 'Color',
      scope: 'show',
      values: {},
    };
    expect(presetSchema.safeParse(good).success).toBe(true);
    expect(presetSchema.safeParse({ ...good, values: undefined }).success).toBe(false);
    expect(
      presetSchema.safeParse({ ...good, values: { byFixture: {} }, category: 'not a valid id' })
        .success,
    ).toBe(false);
    expect(
      presetSchema.safeParse({ ...good, values: { byFixture: {} }, scope: 'global' }).success,
    ).toBe(false);
    expect(
      presetSchema.safeParse({
        ...good,
        values: { byFixture: { notauuid: { Dimmer: { kind: 'raw', value: 1 } } } },
      }).success,
    ).toBe(false);
  });
});

describe('effectInstanceSchema', () => {
  const base = () => ({
    id: newId<EffectId>(),
    name: 'Chase',
    targets: { groupId: newId<GroupId>() },
    kind: 'waveform',
    attributes: ['Dimmer'],
    waveform: 'sine',
    rate: { mode: 'tempo', multiplier: 1 },
    size: 0.5,
  });

  it('accepts a waveform effect with defaults', () => {
    const fx = effectInstanceSchema.parse(base());
    expect(fx.mode).toBe('relative');
    expect(fx.phase).toEqual({ start: 0, spreadDeg: 0 });
    expect(fx.grouping).toEqual({ blocks: 1, wings: 1, direction: 'forward' });
  });

  it('accepts a category as attributes', () => {
    expect(effectInstanceSchema.safeParse({ ...base(), attributes: 'Color' }).success).toBe(true);
    expect(effectInstanceSchema.safeParse({ ...base(), attributes: 'Bogus' }).success).toBe(false);
  });

  it('requires kind-specific fields and targets', () => {
    expect(effectInstanceSchema.safeParse({ ...base(), waveform: undefined }).success).toBe(false);
    expect(
      effectInstanceSchema.safeParse({ ...base(), kind: 'color-chase', waveform: undefined })
        .success,
    ).toBe(false);
    expect(
      effectInstanceSchema.safeParse({
        ...base(),
        kind: 'color-chase',
        colors: [{ r: 1, g: 0, b: 0 }],
      }).success,
    ).toBe(true);
    expect(
      effectInstanceSchema.safeParse({
        ...base(),
        kind: 'spatial',
        spatial: { axis: 'x', widthM: 2 },
      }).success,
    ).toBe(true);
    expect(effectInstanceSchema.safeParse({ ...base(), targets: {} }).success).toBe(false);
    expect(effectInstanceSchema.safeParse({ ...base(), rate: { mode: 'hz', hz: 0 } }).success).toBe(
      false,
    );
  });
});

describe('venue / show', () => {
  it('venue defaults createHouseLook on and no house look target', () => {
    const v = venueSchema.parse({
      id: newId<VenueId>(),
      name: 'Sanctuary',
      createdAt: NOW,
      updatedAt: NOW,
    });
    expect(v.settings).toEqual({ createHouseLook: true, houseLook: null, parked: {} });
  });

  it('venue accepts a house look target', () => {
    const v = venueSchema.parse({
      id: newId<VenueId>(),
      name: 'Sanctuary',
      createdAt: NOW,
      updatedAt: NOW,
      settings: { createHouseLook: false, houseLook: { cuelistNumber: 1000, cueNumber: '1' } },
    });
    expect(v.settings.createHouseLook).toBe(false);
    expect(v.settings.houseLook).toEqual({ cuelistNumber: 1000, cueNumber: '1' });
  });

  it('show requires a venue and valid timestamps', () => {
    const good = {
      id: newId<ShowId>(),
      name: 'Sunday',
      venueId: newId<VenueId>(),
      createdAt: NOW,
      updatedAt: NOW,
    };
    expect(showSchema.parse(good).settings.tempoBpm).toBe(120);
    expect(showSchema.safeParse({ ...good, venueId: undefined }).success).toBe(false);
    expect(showSchema.safeParse({ ...good, createdAt: 'yesterday' }).success).toBe(false);
  });
});

describe('user / token', () => {
  it('user has no secret fields and strips them', () => {
    const u = userSchema.parse({
      id: newId<UserId>(),
      name: 'Sarah',
      role: 'programmer',
      createdAt: NOW,
      pinHash: 'secret',
      password: 'secret',
    });
    expect(u).not.toHaveProperty('pinHash');
    expect(u).not.toHaveProperty('password');
    expect(Object.keys(userSchema.shape)).not.toContain('pinHash');
    expect(userSchema.safeParse({ ...u, role: 'superuser' }).success).toBe(false);
  });

  it('token metadata has no secret and a role', () => {
    const t = apiTokenSchema.parse({
      id: newId<TokenId>(),
      name: 'Companion',
      role: 'operator',
      createdBy: newId<UserId>(),
      createdAt: NOW,
      secret: 'btk_abc',
    });
    expect(t).not.toHaveProperty('secret');
    expect(
      apiTokenSchema.safeParse({ ...t, permissions: ['playback.run', 'bogus.perm'] }).success,
    ).toBe(false);
  });

  it('has either a role or a non-empty custom permissions list', () => {
    const base = {
      id: newId<TokenId>(),
      name: 'Companion',
      createdBy: newId<UserId>(),
      createdAt: NOW,
    };
    const ok = (v: object) => apiTokenSchema.safeParse({ ...base, ...v }).success;
    expect(ok({ role: 'operator' })).toBe(true);
    // Custom-permission tokens have `role: null`, matching `Actor.role`.
    expect(ok({ role: null, permissions: ['playback.run'] })).toBe(true);
    expect(ok({ role: null })).toBe(false);
    expect(ok({ role: null, permissions: [] })).toBe(false);
    expect(ok({ role: 'operator', permissions: ['playback.run'] })).toBe(false);
    expect(ok({ permissions: ['playback.run'] })).toBe(false);
    expect(ok({ role: 'superuser' })).toBe(false);
    const parsed = apiTokenSchema.parse({ ...base, role: null, permissions: ['show.view'] });
    expect(parsed.role).toBeNull();
    expect(parsed.permissions).toEqual(['show.view']);
  });
});

describe('outputConfigSchema', () => {
  it('accepts sACN, Art-Net and Enttec outputs with defaults', () => {
    const cfg = outputConfigSchema.parse({
      universes: [
        { universe: 1, outputs: [{ protocol: 'sacn' }, { protocol: 'artnet', portAddress: 0 }] },
        { universe: 2, outputs: [{ protocol: 'enttec', devicePath: '/dev/ttyUSB0' }] },
        {
          universe: 3,
          outputs: [{ protocol: 'sacn', mode: 'unicast', unicastAddresses: ['10.0.0.5'] }],
        },
      ],
    });
    expect(cfg.frameRateHz).toBe(44);
    expect(cfg.universes[0]?.outputs[0]).toMatchObject({
      protocol: 'sacn',
      mode: 'multicast',
      priority: 100,
      previewData: false,
    });
    expect(cfg.universes[1]?.outputs[0]).toMatchObject({ model: 'pro', port: 1 });
  });

  it('rejects bad protocol, priority, address, and duplicate universes', () => {
    const bad = (u: unknown) => outputConfigSchema.safeParse({ universes: u }).success;
    expect(bad([{ universe: 1, outputs: [{ protocol: 'dmx512' }] }])).toBe(false);
    expect(bad([{ universe: 1, outputs: [{ protocol: 'sacn', priority: 201 }] }])).toBe(false);
    expect(
      bad([{ universe: 1, outputs: [{ protocol: 'sacn', unicastAddresses: ['not-an-ip'] }] }]),
    ).toBe(false);
    expect(bad([{ universe: 0, outputs: [] }])).toBe(false);
    expect(
      bad([
        { universe: 1, outputs: [] },
        { universe: 1, outputs: [] },
      ]),
    ).toBe(false);
    expect(outputConfigSchema.safeParse({ frameRateHz: 60 }).success).toBe(false);
  });

  it('requires a destination for unicast outputs', () => {
    const bad = (output: unknown) =>
      outputConfigSchema.safeParse({ universes: [{ universe: 1, outputs: [output] }] }).success;
    expect(bad({ protocol: 'sacn', mode: 'unicast' })).toBe(false);
    expect(bad({ protocol: 'artnet', mode: 'unicast', unicastAddresses: [] })).toBe(false);
    expect(bad({ protocol: 'artnet', mode: 'unicast', unicastAddresses: ['10.0.0.9'] })).toBe(true);
  });

  it('has a documented default: sACN multicast, universes 1-16, priority 100, "Beacon"', () => {
    expect(DEFAULT_OUTPUT_CONFIG.frameRateHz).toBe(44);
    expect(DEFAULT_OUTPUT_CONFIG.universes.map((u) => u.universe)).toEqual(
      Array.from({ length: 16 }, (_, i) => i + 1),
    );
    for (const u of DEFAULT_OUTPUT_CONFIG.universes) {
      expect(u.enabled).toBe(true);
      expect(u.outputs).toEqual([
        expect.objectContaining({
          protocol: 'sacn',
          mode: 'multicast',
          priority: 100,
          sourceName: 'Beacon',
        }),
      ]);
    }
    // The default passes validation unchanged, and copies are independent.
    expect(outputConfigSchema.parse(DEFAULT_OUTPUT_CONFIG)).toEqual(DEFAULT_OUTPUT_CONFIG);
    const copy = defaultOutputConfig();
    copy.universes.pop();
    expect(DEFAULT_OUTPUT_CONFIG.universes).toHaveLength(16);
    expect(Object.isFrozen(DEFAULT_OUTPUT_CONFIG)).toBe(true);
    expect(Object.isFrozen(DEFAULT_OUTPUT_CONFIG.universes[0]?.outputs[0])).toBe(true);
  });
});

describe('layoutSchema', () => {
  const base = () => ({
    id: newId<LayoutId>(),
    name: 'Programming',
    scope: 'user',
    ownerId: newId<UserId>(),
    payload: { grid: { panels: [1, 2, 3] }, nested: [{ a: null }] },
    createdAt: NOW,
    updatedAt: NOW,
  });

  it('accepts an opaque JSON payload', () => {
    expect(layoutSchema.parse(base()).payload).toEqual(base().payload);
    expect(layoutSchema.safeParse({ ...base(), payload: 'x' }).success).toBe(true);
  });

  it('rejects non-JSON payloads and inconsistent scope', () => {
    expect(layoutSchema.safeParse({ ...base(), payload: undefined }).success).toBe(false);
    expect(layoutSchema.safeParse({ ...base(), payload: () => 1 }).success).toBe(false);
    expect(layoutSchema.safeParse({ ...base(), scope: 'role' }).success).toBe(false);
    expect(
      layoutSchema.safeParse({ ...base(), scope: 'role', role: 'operator', ownerId: null }).success,
    ).toBe(true);
    expect(layoutSchema.safeParse({ ...base(), ownerId: null }).success).toBe(false);
  });
});

describe('auditEntrySchema', () => {
  it('accepts an entry', () => {
    const e = auditEntrySchema.parse({
      id: newId<AuditId>(),
      at: NOW,
      actor: { kind: 'token', id: 't1', displayName: 'AI', via: 'mcp' },
      command: 'cuelist.go',
      ok: false,
      errorCode: 'SHOW_LOCKED',
    });
    expect(e.undoable).toBe(false);
    expect(e.showId).toBeNull();
  });
});

describe('JSON Schema generation for domain schemas', () => {
  const schemas = {
    fixtureProfileSchema,
    fixtureSchema,
    groupSchema,
    presetSchema,
    cuelistSchema,
    effectInstanceSchema,
    venueSchema,
    showSchema,
    userSchema,
    apiTokenSchema,
    outputConfigSchema,
    layoutSchema,
    auditEntrySchema,
  };
  for (const [name, schema] of Object.entries(schemas)) {
    it(`${name} converts to JSON Schema`, () => {
      const js = z.toJSONSchema(schema as z.ZodType, { io: 'input', unrepresentable: 'any' });
      expect(JSON.stringify(js).length).toBeGreaterThan(10);
    });
  }
});
