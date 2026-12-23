import { describe, expect, it } from 'vitest';
import {
  LimitSet,
  NO_COLOR_MODEL,
  buildLimitRig,
  checkEffect,
  clashingRule,
  enforceEffectLimits,
  hexToLinear,
  enforceLimits,
  enforceMasterLimit,
  findBreaches,
  fixtureProfileSchema,
  keepValues,
  limitRuleDraftSchema,
  limitRuleSchema,
} from '../src/index.js';
import type {
  AttributeValue,
  AttributeValues,
  Group,
  LimitRig,
  LimitRule,
  Preset,
  PresetSource,
} from '../src/index.js';

const id = (n: number) => `01a2a16c-0000-7000-8000-${String(n).padStart(12, '0')}`;
const HOUSE_1 = id(1);
const HOUSE_2 = id(2);
const STAGE = id(3);
const GROUP = id(10);
const PRESET = id(20);

const fixtures = [
  { id: HOUSE_1, tags: ['house'] },
  { id: HOUSE_2 },
  { id: STAGE, tags: ['stage'] },
] as never[];
const groups = [
  {
    id: GROUP,
    number: 1,
    name: 'House',
    members: [{ fixtureId: HOUSE_1 }, { fixtureId: HOUSE_2 }],
  },
] as unknown as Group[];
const rig = { fixtures, groups };

let next = 100;
const rule = (fields: Record<string, unknown> = {}): LimitRule =>
  limitRuleSchema.parse({
    id: id(next++),
    order: 0,
    name: 'House lights stay readable',
    mode: 'restrict',
    applyTo: { groupIds: [GROUP] },
    attributes: 'Intensity',
    constraint: { kind: 'range', min: 0.4, max: 0.8 },
    ...fields,
  });
const raw = (value: number): AttributeValue => ({ kind: 'raw', value });
const preset = {
  id: PRESET,
  category: 'All',
  values: { byFixture: { [HOUSE_1]: { Dimmer: raw(1), Pan: raw(0.3) } }, byProfile: {} },
} as unknown as Preset;
const source: PresetSource = {
  preset: (p) => (p === PRESET ? preset : undefined),
  profileOf: () => undefined,
};
const lights: LimitRig = {
  levelOf: () => 0.9,
  functionOf: () => undefined,
  functionsBetween: () => [],
  drivenKeys: (_, attributes) => (attributes === 'Intensity' ? ['Dimmer'] : []),
  colorModel: () => NO_COLOR_MODEL,
};
const ref = { kind: 'preset', presetId: PRESET } as AttributeValue;
const enforce = (
  rules: LimitRule[],
  nextValues: AttributeValues,
  before: AttributeValues = {},
  exempt = false,
  fixtureId = HOUSE_1,
) =>
  enforceLimits(new LimitSet({ rules, ...rig }), {
    fixtureId,
    next: nextValues,
    before,
    source,
    rig: lights,
    exempt,
  });

describe('Limit rules: what they cover', () => {
  it('covers fixtures by group, tag and id', () => {
    const byGroup = new LimitSet({ rules: [rule()], ...rig });
    expect([HOUSE_1, HOUSE_2, STAGE].map((f) => byGroup.covers(f))).toEqual([true, true, false]);
    const byTag = new LimitSet({ rules: [rule({ applyTo: { tags: ['stage'] } })], ...rig });
    expect([HOUSE_1, STAGE].map((f) => byTag.covers(f))).toEqual([false, true]);
    const off = new LimitSet({ rules: [rule({ enabled: false })], ...rig });
    expect(off.isEmpty).toBe(true);
  });

  it('covers every cell, and only the attributes named', () => {
    const set = new LimitSet({ rules: [rule()], ...rig });
    expect(set.allowed(HOUSE_1, 'Dimmer.3')).toEqual({ min: 0.4, max: 0.8 });
    expect(set.allowed(HOUSE_1, 'Pan')).toBeNull();
    const zoom = new LimitSet({ rules: [rule({ attributes: ['Zoom'] })], ...rig });
    expect(zoom.allowed(HOUSE_1, 'Zoom')).not.toBeNull();
    expect(zoom.allowed(HOUSE_1, 'Dimmer')).toBeNull();
  });

  it('refuses a rule without fixtures, without a range, upside down or on color', () => {
    const draft = { name: 'x', mode: 'report', attributes: 'Intensity' };
    const ok = { ...draft, applyTo: { tags: ['a'] }, constraint: { kind: 'range', max: 0.5 } };
    expect(limitRuleDraftSchema.safeParse(ok).success).toBe(true);
    for (const bad of [
      { ...ok, applyTo: {} },
      { ...ok, constraint: { kind: 'range' } },
      { ...ok, constraint: { kind: 'range', min: 0.6, max: 0.5 } },
      { ...ok, attributes: ['ColorAdd_R'] },
    ]) {
      expect(limitRuleDraftSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('finds a rule that cannot be met together with another', () => {
    const low = rule({ constraint: { kind: 'range', max: 0.3 } });
    const high = rule({ constraint: { kind: 'range', min: 0.5 }, applyTo: { tags: ['house'] } });
    expect(clashingRule(low, [low, high], rig)).toBe(high);
    expect(clashingRule(low, [{ ...high, mode: 'report' }], rig)).toBeNull();
    const elsewhere = { ...high, applyTo: { ...high.applyTo, tags: ['stage'] } };
    expect(clashingRule(low, [elsewhere], rig)).toBeNull();
  });
});

describe('Limit rules: values', () => {
  it('holds a value past the limit at the nearest allowed level', () => {
    expect(enforce([rule()], { Dimmer: raw(1) }).set).toEqual({ Dimmer: raw(0.8) });
    expect(enforce([rule()], { Dimmer: raw(0) }).set).toEqual({ Dimmer: raw(0.4) });
    expect(enforce([rule()], { Dimmer: raw(0.8) })).toEqual({ set: {}, keep: [], hits: [] });
    expect(enforce([rule()], { Dimmer: raw(1) }, {}, false, STAGE)).toEqual({
      set: {},
      keep: [],
      hits: [],
    });
  });

  it('several rules: the strictest wins', () => {
    const both = [rule(), rule({ constraint: { kind: 'range', max: 0.6 } })];
    const { set, hits } = enforce(both, { Dimmer: raw(1) });
    expect(set).toEqual({ Dimmer: raw(0.6) });
    expect(hits).toHaveLength(2);
  });

  it('report lets it through and notes it; an admin is not held', () => {
    const reported = enforce([rule({ mode: 'report' })], { Dimmer: raw(1) });
    expect(reported.set).toEqual({});
    expect(reported.hits).toMatchObject([{ outcome: 'reported', asked: 1, allowed: 0.8 }]);
    const admin = enforce([rule()], { Dimmer: raw(1) }, {}, true);
    expect(admin.set).toEqual({});
    expect(admin.hits).toMatchObject([{ outcome: 'override' }]);
  });

  it('leaves a value alone that was already past the limit', () => {
    const before = { Dimmer: raw(1) };
    expect(enforce([rule()], { Dimmer: raw(1), Pan: raw(0.1) }, before).hits).toEqual([]);
    expect(enforce([rule()], { Dimmer: raw(0.95) }, before).set).toEqual({ Dimmer: raw(0.8) });
  });

  it('checks what a preset gives, and says which preset', () => {
    const { set, hits } = enforce([rule()], { Preset_All: ref });
    expect(set).toEqual({ Dimmer: raw(0.8) });
    expect(hits).toMatchObject([{ presetId: PRESET, attribute: 'Dimmer', outcome: 'clamped' }]);
    // The fixture's own value wins over the preset's.
    expect(enforce([rule()], { Preset_All: ref, Dimmer: raw(0.5) }).hits).toEqual([]);
  });

  it('checks a capability by its level', () => {
    const value: AttributeValue = { kind: 'capability', id: 'full' };
    expect(enforce([rule()], { Dimmer: value }).set).toEqual({ Dimmer: raw(0.8) });
  });

  it('lists every breach, also those that were there before', () => {
    const set = new LimitSet({ rules: [rule(), rule({ mode: 'report' })], ...rig });
    const found = findBreaches(set, {
      fixtureId: HOUSE_1,
      values: { Preset_All: ref },
      source,
      rig: lights,
    });
    expect(found.map((b) => [b.key, b.level, b.allowed])).toEqual([
      ['Dimmer', 1, 0.8],
      ['Dimmer', 1, 0.8],
    ]);
  });
});

describe('Limit rules: effects', () => {
  const swing = {
    kind: 'waveform' as const,
    mode: 'absolute' as const,
    offset: 0,
    size: 1,
    attributes: 'Intensity' as const,
  };

  const held = { rig: lights, exempt: false };

  it('keeps an intensity swing inside the range', () => {
    const set = new LimitSet({ rules: [rule()], ...rig });
    const { effect, hits } = enforceEffectLimits(set, swing, [HOUSE_1, STAGE], held);
    expect(effect?.offset).toBeCloseTo(0.4);
    expect(effect?.size).toBeCloseTo(0.4);
    expect(hits).toMatchObject([{ outcome: 'clamped' }]);
    expect(enforceEffectLimits(set, swing, [STAGE], held)).toEqual({ effect: swing, hits: [] });
    expect(enforceEffectLimits(set, swing, [HOUSE_1], { ...held, exempt: true }).effect).toBe(
      swing,
    );
  });

  it('refuses a swing no level of which fits every fixture', () => {
    const rules = [
      rule({ constraint: { kind: 'range', max: 0.3 } }),
      rule({ applyTo: { tags: ['stage'] }, constraint: { kind: 'range', min: 0.5 } }),
    ];
    const set = new LimitSet({ rules, ...rig });
    const { effect, hits } = enforceEffectLimits(set, swing, [HOUSE_1, STAGE], held);
    expect(effect).toBeNull();
    expect(hits.every((hit) => hit.outcome === 'refused')).toBe(true);
  });

  it('says so when it cannot work an effect out', () => {
    const set = new LimitSet({ rules: [rule()], ...rig });
    const relative = checkEffect(set, { ...swing, mode: 'relative' }, [HOUSE_1], held);
    expect(relative.breaches).toEqual([]);
    expect(relative.unchecked).toHaveLength(1);
    const color = checkEffect(set, { ...swing, attributes: 'Color' }, [HOUSE_1], held);
    expect(color.unchecked).toEqual([]);
  });
});

describe('Limit rules: colors, functions and presets only', () => {
  const channel = (offset: number, attribute: string, more: object = {}) => ({
    offset,
    attribute,
    resolution: 8,
    ...more,
  });
  const strobe = [
    { id: 'open', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
    { id: 'strobe', name: 'Strobe', kind: 'strobe', dmxFrom: 10, dmxTo: 255 },
  ];
  const wheel = ['#ffffff', '#ff0000', '#0000ff'].map((color, i) => ({ name: `${i}`, color }));
  const profile = fixtureProfileSchema.parse({
    id: id(30),
    manufacturer: 'Test',
    model: 'Wash',
    shortName: 'Wash',
    source: 'user',
    wheels: [{ id: 'c', name: 'Color', kind: 'color', slots: wheel }],
    modes: [
      {
        id: id(31),
        name: 'RGBW',
        footprint: 5,
        channels: [
          channel(0, 'ColorAdd_R'),
          channel(1, 'ColorAdd_G'),
          channel(2, 'ColorAdd_B'),
          channel(3, 'ColorAdd_W'),
          channel(4, 'Shutter1', { capabilities: strobe }),
        ],
      },
      {
        id: id(32),
        name: 'Wheel',
        footprint: 1,
        channels: [
          channel(0, 'Color1', {
            capabilities: wheel.map((w, i) => ({
              id: w.name,
              name: w.name,
              kind: 'slot',
              dmxFrom: i * 10,
              dmxTo: i * 10 + 9,
              wheelId: 'c',
              slotIndex: i,
            })),
          }),
        ],
      },
    ],
  });
  const real = buildLimitRig(
    (f) => ({ profileId: profile.id, modeId: id(f === HOUSE_2 ? 32 : 31) }) as never,
    () => profile,
  );
  const rgbw = (r: number, g: number, b: number, w = 0): AttributeValues => ({
    ColorAdd_R: raw(r),
    ColorAdd_G: raw(g),
    ColorAdd_B: raw(b),
    ColorAdd_W: raw(w),
  });
  const warm = rule({
    attributes: 'Color',
    constraint: { kind: 'colors', allowed: [{ name: 'Warm', hex: '#ffb46b' }] },
  });
  const run = (
    rules: LimitRule[],
    nextValues: AttributeValues,
    more: Partial<Parameters<typeof enforceLimits>[1]> = {},
  ) =>
    enforceLimits(new LimitSet({ rules, ...rig }), {
      fixtureId: HOUSE_1,
      next: nextValues,
      before: {},
      source,
      rig: real,
      exempt: false,
      ...more,
    });
  // #ffb46b in linear light.
  const WARM = [1, 0.456, 0.147] as const;

  it('allows only the colors listed, at any brightness, and black', () => {
    expect(run([warm], rgbw(...WARM)).keep).toEqual([]);
    expect(run([warm], rgbw(0.3, 0.137, 0.044)).keep).toEqual([]);
    // The same color made with the white emitter.
    expect(run([warm], rgbw(1 - 0.147, 0.456 - 0.147, 0, 0.147)).keep).toEqual([]);
    expect(run([warm], rgbw(0, 0, 0)).keep).toEqual([]);
    const { keep, set, hits } = run([warm], rgbw(0, 0, 1));
    expect(keep).toEqual(['Color']);
    expect(set).toEqual({});
    expect(hits).toMatchObject([{ outcome: 'kept', found: '#0000ff', only: ['Warm'] }]);
    const intent = { kind: 'color', color: { r: 0, g: 0, b: 1, whiteBoost: false } } as const;
    expect(run([warm], { Color: intent }).keep).toEqual(['Color']);
  });

  it('reads one channel together with what the light shows', () => {
    const under = () => rgbw(...WARM);
    expect(run([warm], { ColorAdd_R: raw(0.98) }, { under }).keep).toEqual([]);
    expect(run([warm], { ColorAdd_B: raw(1) }, { under }).keep).toEqual(['Color']);
  });

  it('a color wheel may use its nearest color to an allowed one', () => {
    const red = rule({
      attributes: 'Color',
      constraint: {
        kind: 'colors',
        allowed: [{ name: 'Deep red', hex: '#c01020' }],
        tolerance: 'exact',
      },
    });
    const slot = (name: string): AttributeValues => ({ Color1: { kind: 'capability', id: name } });
    expect(run([red], slot('1'), { fixtureId: HOUSE_2 }).keep).toEqual([]);
    expect(run([red], slot('2'), { fixtureId: HOUSE_2 }).keep).toEqual(['Color']);
  });

  it('Fix sets the nearest allowed color, as bright as before', () => {
    const two = rule({
      attributes: 'Color',
      constraint: {
        kind: 'colors',
        allowed: [
          { name: 'Warm', hex: '#ffb46b' },
          { name: 'Blue', hex: '#0000ff' },
        ],
      },
    });
    const { set } = run([two], rgbw(0.1, 0, 0.5), { fix: true });
    expect(set).toEqual(rgbw(0, 0, 0.5));
    expect(run([two], { ...set }).keep).toEqual([]);
  });

  it('finds a function by its kind or name, as a level too', () => {
    const none = (forbidden: object) =>
      rule({ attributes: 'All', constraint: { kind: 'capabilities', forbidden: [forbidden] } });
    const picked: AttributeValues = { Shutter1: { kind: 'capability', id: 'strobe' } };
    for (const r of [none({ kind: 'strobe' }), none({ attribute: 'Shutter1', name: 'Strobe' })]) {
      expect(run([r], picked).keep).toEqual(['Shutter1']);
      expect(run([r], { Shutter1: raw(0.5) }).hits).toMatchObject([{ found: 'Strobe' }]);
      expect(run([r], { Shutter1: raw(0) }).keep).toEqual([]);
      // Fix has nothing to set it to.
      expect(run([r], picked, { fix: true })).toEqual({ set: {}, keep: [], hits: [] });
    }
  });

  it('presets only: a typed value stays out, a preset gets in', () => {
    const only = rule({ constraint: { kind: 'presetsOnly' } });
    expect(run([only], { Dimmer: raw(0.5) }).keep).toEqual(['Dimmer']);
    expect(run([only], { Preset_All: ref }).keep).toEqual([]);
    const intensity = rule({ constraint: { kind: 'presetsOnly', categories: ['Intensity'] } });
    expect(run([intensity], { Preset_All: ref }).keep).toEqual(['Dimmer']);
    // In a preset every value is typed.
    expect(run([only], { Dimmer: raw(1) }, { preset: { approved: false } }).keep).toEqual([]);
  });

  it('an approved preset may go past a rule that says so', () => {
    const approving: PresetSource = {
      ...source,
      preset: () => ({ ...preset, approved: { by: 'A', at: 'now' } }),
    };
    const may = rule({ approvedPresetsMayExceed: true });
    expect(run([may], { Preset_All: ref }).set).toEqual({ Dimmer: raw(0.8) });
    expect(run([may], { Preset_All: ref }, { source: approving }).set).toEqual({});
    expect(run([rule()], { Preset_All: ref }, { source: approving }).set).not.toEqual({});
    // Its values typed in are not the preset.
    expect(run([may], { Dimmer: raw(1) }, { source: approving }).set).not.toEqual({});
  });

  it('refuses rules that say and cover different things, and colors that never meet', () => {
    const draft = { name: 'x', mode: 'report', applyTo: { tags: ['a'] } };
    const colors = { kind: 'colors', allowed: [{ name: 'Blue', hex: '#0000ff' }] };
    for (const bad of [
      { ...draft, attributes: 'Intensity', constraint: colors },
      { ...draft, attributes: 'Color', constraint: { kind: 'range', max: 0.5 } },
      {
        ...draft,
        attributes: 'Beam',
        constraint: { kind: 'capabilities', forbidden: [{ kind: 'strobe' }] },
      },
    ]) {
      expect(limitRuleDraftSchema.safeParse(bad).success).toBe(false);
    }
    const blue = rule({ attributes: 'Color', constraint: colors });
    expect(clashingRule(blue, [warm], rig)).toBe(warm);
    expect(clashingRule(blue, [rule()], rig)).toBeNull();
  });

  describe('effects', () => {
    const wave = {
      kind: 'waveform' as const,
      waveform: 'sine' as const,
      mode: 'relative' as const,
      offset: 0,
      size: 0.4,
      attributes: 'Intensity' as const,
    };
    const lit = (value: number) => ({
      rig: real,
      exempt: false,
      under: () => ({ Dimmer: raw(value) }),
    });
    const set = (...rules: LimitRule[]) => new LimitSet({ rules, ...rig });
    const chase = (...hex: string[]) => ({
      ...wave,
      kind: 'color-chase' as const,
      attributes: 'Color' as const,
      colors: hex.map((h) => {
        const [r, g, b] = hexToLinear(h);
        return { r, g, b, whiteBoost: false };
      }),
    });
    const on = { rig: real, exempt: false };

    it('makes a relative swing smaller around what the light is set to', () => {
      const house = set(rule());
      expect(enforceEffectLimits(house, wave, [HOUSE_1], lit(0.6)).effect).toBe(wave);
      const { effect, hits } = enforceEffectLimits(house, wave, [HOUSE_1], lit(0.7));
      // 0.5 to 0.8, seen from 0.7.
      expect(effect?.offset).toBeCloseTo(-0.05);
      expect(effect?.size).toBeCloseTo(0.3);
      expect(hits).toMatchObject([{ outcome: 'clamped', allowed: 0.8 }]);
      expect(hits[0]?.asked).toBeCloseTo(0.9);
      expect(checkEffect(house, wave, [HOUSE_1], on).unchecked).toHaveLength(1);
    });

    it('checks every color of a chase, and Fix takes the nearest allowed ones', () => {
      const good = chase('#ffb46b', '#000000');
      expect(checkEffect(set(warm), good, [HOUSE_1], on).breaches).toEqual([]);
      const bad = chase('#ffb46b', '#0000ff');
      const refused = enforceEffectLimits(set(warm), bad, [HOUSE_1], on);
      expect(refused.effect).toBeNull();
      expect(refused.hits).toMatchObject([
        { outcome: 'refused', constraint: 'colors', found: '#0000ff', only: ['Warm'] },
      ]);
      const fixed = enforceEffectLimits(set(warm), bad, [HOUSE_1], { ...on, fix: true }).effect;
      expect(fixed?.colors?.[0]).toEqual(bad.colors[0]);
      expect(checkEffect(set(warm), fixed ?? bad, [HOUSE_1], on).breaches).toEqual([]);
      // An admin is not held, and what was there before may stay while the rest changes.
      expect(enforceEffectLimits(set(warm), bad, [HOUSE_1], { ...on, exempt: true })).toMatchObject(
        { effect: bad, hits: [{ outcome: 'override' }] },
      );
      const faster = enforceEffectLimits(set(warm), bad, [HOUSE_1], { ...on, before: bad });
      expect(faster).toEqual({ effect: bad, hits: [] });
    });

    it('works out the colors of a wave on color channels', () => {
      const blue = { ...wave, attributes: ['ColorAdd_B'], mode: 'absolute' as const, size: 1 };
      const under = () => rgbw(1, 0, 0);
      const { breaches } = checkEffect(set(warm), blue, [HOUSE_1], { ...on, under });
      expect(breaches[0]?.found).toContain('#ff00ff');
      // Without the other channels nobody knows, and random mixes can be anything.
      expect(checkEffect(set(warm), blue, [HOUSE_1], on).unchecked).toHaveLength(1);
      const random = { ...blue, attributes: 'Color' as const, waveform: 'random' as const };
      expect(checkEffect(set(warm), random, [HOUSE_1], { ...on, under }).unchecked).toHaveLength(1);
      const all = { ...random, waveform: 'sine' as const };
      expect(checkEffect(set(warm), all, [HOUSE_1], on).breaches[0]?.found).toEqual(['#ffffff']);
    });

    it('finds the functions a channel passes, and only the ends of a square wave', () => {
      const noStrobe = set(
        rule({
          attributes: 'All',
          constraint: { kind: 'capabilities', forbidden: [{ kind: 'strobe' }] },
        }),
      );
      const shutter = { ...wave, attributes: ['Shutter1'], mode: 'absolute' as const };
      expect(checkEffect(noStrobe, shutter, [HOUSE_1], on).breaches[0]?.found).toEqual(['Strobe']);
      const open = { ...shutter, size: 0.01 };
      expect(checkEffect(noStrobe, open, [HOUSE_1], on).breaches).toEqual([]);
      expect(checkEffect(noStrobe, wave, [HOUSE_1], on)).toEqual({ breaches: [], unchecked: [] });
    });

    it('presets only: an effect has to come from a preset of the right kind', () => {
      const only = set(
        rule({ constraint: { kind: 'presetsOnly', categories: ['Intensity'] }, attributes: 'All' }),
      );
      const by = (category?: string) =>
        checkEffect(only, wave, [HOUSE_1], {
          ...on,
          ...(category ? { preset: { approved: false, category } } : {}),
        }).breaches.length;
      expect([by(), by('Color'), by('Intensity')]).toEqual([1, 1, 0]);
    });

    it('an approved preset may take its effect past a rule that says so', () => {
      const open = set(rule({ approvedPresetsMayExceed: true }));
      const past = (approved: boolean) =>
        checkEffect(open, wave, [HOUSE_1], { ...lit(0.8), preset: { approved } }).breaches.length;
      expect([past(false), past(true)]).toEqual([1, 0]);
    });
  });

  it('never these colors: by name, at any brightness, with nothing to fix them to', () => {
    const noRed = rule({
      attributes: 'Color',
      constraint: { kind: 'notColors', forbidden: [{ name: 'Red', hex: '#ff0000' }] },
    });
    expect(run([noRed], rgbw(0, 0, 1)).hits).toEqual([]);
    expect(run([noRed], rgbw(0.3, 0, 0))).toMatchObject({
      keep: ['Color'],
      hits: [{ outcome: 'kept', constraint: 'notColors', found: 'Red' }],
    });
    expect(run([noRed], rgbw(1, 0, 0), { fix: true }).set).toEqual({});
    // Together with a list of allowed colors, Fix has something to go to.
    const list = (hex: string) =>
      rule({
        attributes: 'Color',
        constraint: {
          kind: 'colors',
          allowed: [
            { name: 'Pure', hex: '#ff0000' },
            { name: 'Other', hex },
          ],
        },
      });
    expect(run([noRed, list('#0000ff')], rgbw(1, 0, 0), { fix: true }).set).toMatchObject({
      ColorAdd_B: raw(1),
    });
    expect(clashingRule(noRed, [list('#0000ff')], rig)).toBeNull();
    const clash = list('#fe0000');
    expect(clashingRule(noRed, [clash], rig)).toBe(clash);
  });

  describe('keeping what was there', () => {
    const colorPreset = {
      id: PRESET,
      values: { byFixture: { [HOUSE_1]: { ...rgbw(1, 1, 1), Dimmer: raw(1) } }, byProfile: {} },
    } as unknown as Preset;
    const OTHER = id(21);
    const other = {
      id: OTHER,
      values: { byFixture: { [HOUSE_1]: { ...rgbw(0, 0, 1), Dimmer: raw(0.2) } }, byProfile: {} },
    } as unknown as Preset;
    const both: PresetSource = {
      preset: (p) => [colorPreset, other].find((x) => x.id === p),
      profileOf: () => undefined,
    };
    const keep = (nextValues: AttributeValues, before: AttributeValues, keys = ['Color']) =>
      keepValues({
        fixtureId: HOUSE_1,
        next: nextValues,
        before,
        keys,
        source: both,
        colorModel: real.colorModel(HOUSE_1),
      });
    const linked = (presetId: string, except?: string[]) =>
      ({ kind: 'preset', presetId, ...(except ? { except } : {}) }) as AttributeValue;

    it('puts a dragged color back and stays linked to the preset', () => {
      const before = { Preset_All: linked(PRESET) };
      expect(keep({ Preset_All: linked(PRESET, ['Color']), ...rgbw(0, 0, 1) }, before)).toBe(
        before,
      );
      // The level changed too: only the color follows the preset again.
      const next = {
        Preset_All: linked(PRESET, ['Intensity', 'Color']),
        ...rgbw(0, 0, 1),
        Dimmer: raw(0.4),
      };
      expect(keep(next, before)).toEqual({
        Preset_All: linked(PRESET, ['Intensity']),
        Dimmer: raw(0.4),
      });
    });

    it('takes the rest of a preset', () => {
      expect(keep({ Preset_All: linked(OTHER) }, {})).toEqual({
        Preset_All: linked(OTHER, ['Color']),
      });
      expect(keep({ Preset_All: linked(OTHER) }, { Preset_All: linked(PRESET) })).toEqual({
        Preset_All: linked(OTHER, ['Color']),
        ...rgbw(1, 1, 1),
      });
    });

    it('lets a cue go on tracking an earlier cue', () => {
      const ended = linked(PRESET, ['Intensity', 'Color', 'Position', 'Beam', 'Other', 'Effects']);
      expect(keep({ Preset_All: ended, ...rgbw(0, 0, 1) }, {})).toEqual({});
    });

    it('keeps one attribute without touching the others', () => {
      expect(
        keep({ Zoom: raw(1), Shutter1: raw(0.5) }, { Shutter1: raw(0) }, ['Shutter1']),
      ).toEqual({ Zoom: raw(1), Shutter1: raw(0) });
    });
  });
});

describe('Master limits', () => {
  it('holds the level, reports it, or lets an admin through', () => {
    const limit = { id: 'grand', mode: 'restrict', min: 0.5, blackout: 'allow' } as const;
    expect(enforceMasterLimit(limit, 'Grand master', 0.2, false).level).toBe(0.5);
    expect(enforceMasterLimit({ ...limit, mode: 'report' }, 'G', 0.2, false).level).toBe(0.2);
    expect(enforceMasterLimit(limit, 'G', 0.2, true)).toMatchObject({
      level: 0.2,
      hits: [{ outcome: 'override' }],
    });
    expect(enforceMasterLimit(undefined, 'G', 0.2, false)).toEqual({ level: 0.2, hits: [] });
  });
});
