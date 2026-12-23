import { describe, expect, it } from 'vitest';
import {
  LimitSet,
  checkEffect,
  clashingRule,
  enforceEffectLimits,
  enforceLimits,
  enforceMasterLimit,
  findBreaches,
  limitRuleDraftSchema,
  limitRuleSchema,
} from '../src/index.js';
import type {
  AttributeValue,
  AttributeValues,
  Group,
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
  values: { byFixture: { [HOUSE_1]: { Dimmer: raw(1), Pan: raw(0.3) } }, byProfile: {} },
} as unknown as Preset;
const source: PresetSource = {
  preset: (p) => (p === PRESET ? preset : undefined),
  profileOf: () => undefined,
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
    levelOf: () => 0.9,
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
    expect(enforce([rule()], { Dimmer: raw(0.8) })).toEqual({ set: {}, hits: [] });
    expect(enforce([rule()], { Dimmer: raw(1) }, {}, false, STAGE)).toEqual({ set: {}, hits: [] });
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
    const found = findBreaches(set, HOUSE_1, { Preset_All: ref }, source, () => undefined);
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

  it('keeps an intensity swing inside the range', () => {
    const set = new LimitSet({ rules: [rule()], ...rig });
    const { effect, hits } = enforceEffectLimits(set, swing, [HOUSE_1, STAGE], false);
    expect(effect?.offset).toBeCloseTo(0.4);
    expect(effect?.size).toBeCloseTo(0.4);
    expect(hits).toMatchObject([{ outcome: 'clamped' }]);
    expect(enforceEffectLimits(set, swing, [STAGE], false)).toEqual({ effect: swing, hits: [] });
    expect(enforceEffectLimits(set, swing, [HOUSE_1], true).effect).toBe(swing);
  });

  it('refuses a swing no level of which fits every fixture', () => {
    const rules = [
      rule({ constraint: { kind: 'range', max: 0.3 } }),
      rule({ applyTo: { tags: ['stage'] }, constraint: { kind: 'range', min: 0.5 } }),
    ];
    const set = new LimitSet({ rules, ...rig });
    const { effect, hits } = enforceEffectLimits(set, swing, [HOUSE_1, STAGE], false);
    expect(effect).toBeNull();
    expect(hits.every((hit) => hit.outcome === 'refused')).toBe(true);
  });

  it('says so when it cannot work an effect out', () => {
    const set = new LimitSet({ rules: [rule()], ...rig });
    const relative = checkEffect(set, { ...swing, mode: 'relative' }, [HOUSE_1]);
    expect(relative.breaches).toEqual([]);
    expect(relative.unchecked).toHaveLength(1);
    expect(checkEffect(set, { ...swing, attributes: 'Color' }, [HOUSE_1]).unchecked).toEqual([]);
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
