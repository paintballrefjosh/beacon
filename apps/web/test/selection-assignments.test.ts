import type { EffectInstance, FixtureValues, Group } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { assignmentsOf } from '../src/api/selection-assignments.js';

const group = (id: string, members: Group['members']): Group =>
  ({ id, number: 1, name: id, members }) as Group;
const effect = (id: string, targets: { groupId?: string; fixtureIds?: string[] }): EffectInstance =>
  ({ id, targets }) as unknown as EffectInstance;

const groups = [
  group('front', [{ fixtureId: 'a' }, { fixtureId: 'b' }] as Group['members']),
  group('back', [{ fixtureId: 'c' }] as Group['members']),
  group('stage', [{ groupId: 'front' }] as Group['members']),
];
const values = {
  a: {
    Preset_Color: { kind: 'preset', presetId: 'red' },
    Dimmer: { kind: 'raw', value: 1 },
  },
  c: { Preset_Position: { kind: 'preset', presetId: 'pulpit' } },
} as unknown as FixtureValues;
const effects = [
  effect('chase', { groupId: 'front' }),
  effect('pulse', { fixtureIds: ['c'] }),
  effect('sweep', { fixtureIds: ['b'] }),
];

describe('assignmentsOf', () => {
  it('finds the presets, groups (nested too) and effects of the selected fixtures', () => {
    const found = assignmentsOf({ selection: ['a'], values, effects, groups });
    expect([...found.presetIds]).toEqual(['red']);
    expect([...found.groupIds].sort()).toEqual(['front', 'stage']);
    // Through its group, not by listing the fixture.
    expect([...found.effectIds]).toEqual(['chase']);
  });

  it('collects across every selected fixture', () => {
    const found = assignmentsOf({ selection: ['b', 'c'], values, effects, groups });
    expect([...found.presetIds]).toEqual(['pulpit']);
    expect([...found.groupIds].sort()).toEqual(['back', 'front', 'stage']);
    expect([...found.effectIds].sort()).toEqual(['chase', 'pulse', 'sweep']);
  });

  it('marks nothing without a selection', () => {
    const found = assignmentsOf({ selection: [], values, effects, groups });
    expect(found.presetIds.size + found.groupIds.size + found.effectIds.size).toBe(0);
  });
});
