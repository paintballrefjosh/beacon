import { presetRefValues } from '@beacon/core';
import type {
  AttributeValue,
  FixtureValues,
  Preset,
  PresetRef,
  ShowChangeEvent,
} from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { affectsProgram } from '../src/playback/program-service.js';
import {
  expandFixtureValues,
  expandPresetRefs,
  inFamilies,
  isEmptyValues,
  mergeFixtureValues,
  mergeOver,
  presetRefKey,
} from '../src/playback/values.js';

const fv = (values: object): FixtureValues => values as FixtureValues;
const raw = (value: number): AttributeValue => ({ kind: 'raw', value });
const ref = (presetId: string): AttributeValue => ({ kind: 'preset', presetId }) as AttributeValue;
const color = (r: number, g: number, b: number): AttributeValue => ({
  kind: 'color',
  color: { r, g, b, whiteBoost: false },
});

const red = {
  id: 'P1',
  number: 1,
  name: 'Red',
  category: 'Color',
  scope: 'show',
  values: {
    byFixture: { F1: { ColorAdd_R: raw(1) } },
    byProfile: { PROFILE: { ColorAdd_R: raw(0.8) } },
  },
} as unknown as Preset;
const lookup = (id: string): Preset | undefined => (id === 'P1' ? red : undefined);

describe('preset values', () => {
  const given = (fixtureId: string, profileId: string) =>
    presetRefValues(ref('P1') as PresetRef, fixtureId, {
      preset: lookup,
      profileOf: () => profileId,
    });

  it('applies what a preset holds and falls back to the profile', () => {
    expect(given('F1', 'PROFILE')).toEqual({ ColorAdd_R: raw(1) });
    expect(given('F2', 'PROFILE')).toEqual({ ColorAdd_R: raw(0.8) });
    expect(given('F3', 'OTHER')).toEqual({});
    const intensity = new Set(['Intensity'] as const);
    expect(inFamilies('Dimmer', raw(1), intensity)).toBe(true);
    expect(inFamilies('ColorAdd_R', raw(1), intensity)).toBe(false);
    expect(inFamilies('Color', color(1, 0, 0), new Set(['Color'] as const))).toBe(true);
    expect(inFamilies('Reset', raw(1), new Set(['Other'] as const))).toBe(true);
    expect(presetRefKey('Color')).toBe('Preset_Color');
  });
});

describe('mergeOver', () => {
  it('replaces equal keys and keeps the rest', () => {
    expect(
      mergeOver({ Dimmer: raw(0.2), Pan: raw(0.1) }, { Dimmer: raw(0.9) }, 'F1', 'PROFILE', lookup),
    ).toEqual({ Dimmer: raw(0.9), Pan: raw(0.1) });
  });

  it('a preset reference drops the explicit values and color intents it covers', () => {
    const merged = mergeOver(
      { ColorAdd_R: raw(0.2), Color: color(0, 1, 0), Pan: raw(0.1) },
      { Preset_Color: ref('P1') },
      'F1',
      'PROFILE',
      lookup,
    );
    expect(merged).toEqual({ Pan: raw(0.1), Preset_Color: ref('P1') });
  });

  it('a color intent drops explicit color values but not other attributes', () => {
    const merged = mergeOver(
      { ColorAdd_G: raw(0.4), Dimmer: raw(1) },
      { Color: color(1, 0, 0) },
      'F1',
      'PROFILE',
      lookup,
    );
    expect(merged).toEqual({ Dimmer: raw(1), Color: color(1, 0, 0) });
  });

  it('never mutates its inputs and merges fixture by fixture', () => {
    const base = { F1: { Dimmer: raw(0.1) } };
    const incoming = { F2: { Dimmer: raw(0.2) }, F1: { Pan: raw(0.3) } };
    const out = mergeFixtureValues(base, incoming, () => 'PROFILE', lookup);
    expect(out).toEqual({ F1: { Dimmer: raw(0.1), Pan: raw(0.3) }, F2: { Dimmer: raw(0.2) } });
    expect(base).toEqual({ F1: { Dimmer: raw(0.1) } });
  });
});

describe('expanding references', () => {
  it('resolves references to values with explicit values winning, dropping missing presets', () => {
    expect(
      expandPresetRefs({ Preset_Color: ref('P1'), ColorAdd_R: raw(0.3) }, 'F1', 'PROFILE', lookup),
    ).toEqual({ ColorAdd_R: raw(0.3) });
    expect(expandPresetRefs({ Preset_Color: ref('P1') }, 'F1', 'PROFILE', lookup)).toEqual({
      ColorAdd_R: raw(1),
    });
    expect(expandPresetRefs({ Preset_Color: ref('GONE') }, 'F1', 'PROFILE', lookup)).toEqual({});
    expect(
      expandFixtureValues(fv({ F1: { Preset_Color: ref('GONE') } }), () => undefined, lookup),
    ).toEqual({});
  });

  it('knows when values are empty', () => {
    expect(isEmptyValues({})).toBe(true);
    expect(isEmptyValues(fv({ F1: {} }))).toBe(true);
    expect(isEmptyValues(fv({ F1: { Dimmer: raw(1) } }))).toBe(false);
  });
});

describe('affectsProgram', () => {
  const change = (entity: string, patch: unknown[] = [], ids: string[] = ['x']) =>
    ({ entity, op: 'update', ids, patch, at: '' }) as unknown as ShowChangeEvent;

  it('recompiles for data that feeds the program, show switches and restores', () => {
    for (const entity of ['fixture', 'profile', 'group', 'preset', 'cuelist', 'cue']) {
      expect(affectsProgram(change(entity)), entity).toBe(true);
    }
    expect(affectsProgram(change('settings', [], ['currentShowId']))).toBe(true);
    expect(affectsProgram(change('settings', [], ['playback.snapAt']))).toBe(true);
    expect(affectsProgram(change('show', []))).toBe(true); // snapshot restore
    expect(
      affectsProgram(change('venue', [{ op: 'replace', path: '/settings/parked', value: {} }])),
    ).toBe(true);
  });

  it('ignores what the program does not use', () => {
    expect(affectsProgram(change('settings', [], ['showLock']))).toBe(false);
    expect(affectsProgram(change('snapshot'))).toBe(false);
    expect(affectsProgram(change('user'))).toBe(false);
    expect(affectsProgram(change('show', [{ op: 'replace', path: '/name', value: 'x' }]))).toBe(
      false,
    );
    expect(affectsProgram(change('venue', [{ op: 'replace', path: '/name', value: 'x' }]))).toBe(
      false,
    );
  });
});
