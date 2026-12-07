import { newId } from '@beacon/core';
import type {
  Fixture,
  FixtureId,
  FixtureModeId,
  FixtureProfile,
  FixtureProfileId,
} from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  PREVIEW_MAX_COLORS,
  PREVIEW_MAX_DOTS,
  hasPreview,
  presetFits,
  presetPreview,
  splitSwatchBackground,
} from '../src/lib/preset-preview.js';
import { makePreset } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-helpers.js';

const raw = (value: number) => ({ kind: 'raw' as const, value });

function wheelProfile(): FixtureProfile {
  return {
    id: newId<FixtureProfileId>(),
    manufacturer: 'Test',
    model: 'Wheel head',
    revision: '1',
    source: 'user',
    wheels: [
      {
        id: 'cw',
        name: 'Colors',
        kind: 'color',
        slots: [
          { name: 'Open' },
          { name: 'Red', color: '#ff0000' },
          { name: 'Blue', color: '#0000ff' },
        ],
      },
    ],
    modes: [
      {
        id: newId<FixtureModeId>(),
        name: 'Wheel',
        footprint: 2,
        channels: [
          { offset: 0, attribute: 'Dimmer', resolution: 8, default: 0 },
          {
            offset: 1,
            attribute: 'Color1',
            resolution: 8,
            default: 0,
            capabilities: [
              {
                id: 'open',
                name: 'Open',
                kind: 'open',
                dmxFrom: 0,
                dmxTo: 9,
                wheelId: 'cw',
                slotIndex: 0,
              },
              {
                id: 'red',
                name: 'Red',
                kind: 'slot',
                dmxFrom: 10,
                dmxTo: 19,
                wheelId: 'cw',
                slotIndex: 1,
              },
              {
                id: 'blue',
                name: 'Blue',
                kind: 'slot',
                dmxFrom: 20,
                dmxTo: 29,
                wheelId: 'cw',
                slotIndex: 2,
              },
            ],
          },
        ],
      },
    ],
  } as FixtureProfile;
}

function maps(fixtures: Fixture[], profiles: FixtureProfile[]) {
  return {
    fixtures: new Map(fixtures.map((f) => [f.id as string, f])),
    profiles: new Map(profiles.map((p) => [p.id as string, p])),
  };
}

describe('presetPreview', () => {
  const profile = makeProfile();
  const f1 = makeFixture(profile, { number: 1, name: 'A', modeIndex: 1 });
  const f2 = makeFixture(profile, { number: 2, name: 'B', modeIndex: 1 });
  const { fixtures, profiles } = maps([f1, f2], [profile]);

  it('mixes RGB emitters into one color at full intensity', () => {
    const preset = makePreset('Color', 1, 'Red', {
      [f1.id]: { ColorAdd_R: raw(1), ColorAdd_G: raw(0), ColorAdd_B: raw(0) },
    });
    const preview = presetPreview(preset, fixtures, profiles);
    expect(preview.colors).toEqual(['#ff0000']);
    expect(preview.dots).toEqual([]);
    expect(preview.level).toBeNull();
  });

  it('uses a color intent, and lists distinct colors in fixture order', () => {
    const blue = { kind: 'color' as const, color: { r: 0, g: 0, b: 1, whiteBoost: false } };
    const preset = makePreset('Color', 2, 'Split', {
      [f2.id]: { Color: blue },
      [f1.id]: { ColorAdd_R: raw(1) },
    });
    expect(presetPreview(preset, fixtures, profiles).colors).toEqual(['#ff0000', '#0000ff']);
  });

  it('shows the same color once and caps the list', () => {
    const many: Fixture[] = [];
    const byFixture: Record<string, Record<string, ReturnType<typeof raw>>> = {};
    for (let i = 0; i < 8; i++) {
      const f = makeFixture(profile, { number: i + 1, name: `F${i}` });
      many.push(f);
      byFixture[f.id] = { ColorAdd_R: raw(i / 8), ColorAdd_G: raw(1) };
    }
    const m = maps(many, [profile]);
    const preview = presetPreview(
      makePreset('Color', 3, 'Many', byFixture),
      m.fixtures,
      m.profiles,
    );
    expect(preview.colors).toHaveLength(PREVIEW_MAX_COLORS);
    const same = makePreset('Color', 4, 'Same', {
      [f1.id]: { ColorAdd_R: raw(1) },
      [f2.id]: { ColorAdd_R: raw(1) },
    });
    expect(presetPreview(same, fixtures, profiles).colors).toEqual(['#ff0000']);
  });

  it('subtracts CMY and mixes amber like the visualizer', () => {
    const preset = makePreset('Color', 5, 'Red', {
      [newId<FixtureId>()]: { ColorSub_C: raw(0), ColorSub_M: raw(1), ColorSub_Y: raw(1) },
    });
    expect(presetPreview(preset, fixtures, profiles).colors).toEqual(['#ff0000']);
    const amber = makePreset('Color', 6, 'Amber', {
      [newId<FixtureId>()]: { ColorAdd_R: raw(1), ColorAdd_A: raw(1) },
    });
    // R (1,0,0) + A (1,.5,0) clamps to (1,.5,0); sRGB-encoded 0.5 is 188 (bc).
    expect(presetPreview(amber, fixtures, profiles).colors).toEqual(['#ffbc00']);
  });

  it('shows the slot color of a color wheel, by value and by capability', () => {
    const wp = wheelProfile();
    const head = makeFixture(wp, { number: 3, name: 'Head' });
    const m = maps([head], [wp]);
    // 15/255 is in the Red range (10..19).
    const byValue = makePreset('Color', 7, 'Red', { [head.id]: { Color1: raw(15 / 255) } });
    expect(presetPreview(byValue, m.fixtures, m.profiles).colors).toEqual(['#ff0000']);
    const byCap = makePreset('Color', 8, 'Blue', {
      [head.id]: { Color1: { kind: 'capability', id: 'blue' } },
    });
    expect(presetPreview(byCap, m.fixtures, m.profiles).colors).toEqual(['#0000ff']);
    const open = makePreset('Color', 9, 'Open', {
      [head.id]: { Color1: { kind: 'capability', id: 'open' } },
    });
    expect(presetPreview(open, m.fixtures, m.profiles).colors).toEqual(['#ffffff']);
  });

  it('shows pan/tilt dots, merging near-equal positions and capping them', () => {
    const preset = makePreset('Position', 1, 'Center', {
      [f1.id]: { Pan: raw(0.5), Tilt: raw(0.25) },
      [f2.id]: { Pan: raw(0.501), Tilt: raw(0.251) },
    });
    const preview = presetPreview(preset, fixtures, profiles);
    expect(preview.dots).toEqual([{ pan: 0.5, tilt: 0.25 }]);
    expect(preview.colors).toEqual([]);
    const byFixture: Record<string, Record<string, ReturnType<typeof raw>>> = {};
    for (let i = 0; i < 9; i++) byFixture[newId<FixtureId>()] = { Pan: raw(i / 9), Tilt: raw(0.5) };
    const fan = makePreset('Position', 2, 'Fan', byFixture);
    expect(presetPreview(fan, fixtures, profiles).dots).toHaveLength(PREVIEW_MAX_DOTS);
    // A preset that sets only pan keeps tilt centered.
    const panOnly = makePreset('Position', 3, 'Pan', { [f1.id]: { Pan: raw(1) } });
    expect(presetPreview(panOnly, fixtures, profiles).dots).toEqual([{ pan: 1, tilt: 0.5 }]);
  });

  it('gives the intensity range, and nothing for values with no preview', () => {
    const preset = makePreset('Intensity', 1, 'Mix', {
      [f1.id]: { Dimmer: raw(0.2) },
      [f2.id]: { Dimmer: raw(0.8) },
    });
    expect(presetPreview(preset, fixtures, profiles).level).toEqual({ min: 0.2, max: 0.8 });
    const beam = makePreset('Beam', 1, 'Strobe', { [f1.id]: { Shutter1Strobe: raw(1) } });
    expect(hasPreview(presetPreview(beam, fixtures, profiles))).toBe(false);
    expect(hasPreview(presetPreview(makePreset('All', 1, 'None'), fixtures, profiles))).toBe(false);
  });

  it('previews mixed presets and profile fallbacks, and fixtures that no longer exist', () => {
    const preset = makePreset('All', 2, 'Look', {
      [newId<FixtureId>()]: { Dimmer: raw(1), ColorAdd_B: raw(1), Pan: raw(0.1), Tilt: raw(0.9) },
    });
    preset.values.byProfile[profile.id] = { ColorAdd_G: raw(1) };
    const preview = presetPreview(preset, fixtures, profiles);
    expect(preview.colors).toEqual(['#0000ff', '#00ff00']);
    expect(preview.dots).toEqual([{ pan: 0.1, tilt: 0.9 }]);
    expect(preview.level).toEqual({ min: 1, max: 1 });
    expect(hasPreview(preview)).toBe(true);
  });
});

describe('splitSwatchBackground', () => {
  it('is flat for one color and hard stops for several', () => {
    expect(splitSwatchBackground([])).toBe('transparent');
    expect(splitSwatchBackground(['#ff0000'])).toBe('#ff0000');
    expect(splitSwatchBackground(['#ff0000', '#0000ff'])).toBe(
      'linear-gradient(90deg, #ff0000 0% 50%, #0000ff 50% 100%)',
    );
  });
});

describe('presetFits', () => {
  it('fits when a selected fixture, or its type, has values; FX presets always fit', () => {
    const profile = makeProfile();
    const a = makeFixture(profile, { number: 1, name: 'A' });
    const b = makeFixture(profile, { number: 2, name: 'B' });
    const fixtures = new Map([a, b].map((x) => [x.id as string, x]));
    const own = makePreset('Color', 1, 'Own', { [a.id]: { ColorAdd_R: raw(1) } });
    expect(presetFits(own, [a.id], fixtures)).toBe(true);
    expect(presetFits(own, [b.id], fixtures)).toBe(false);
    expect(presetFits(own, [], fixtures)).toBe(true);
    const perType = makePreset('Color', 2, 'Type', {});
    perType.values.byProfile = { [profile.id]: { ColorAdd_R: raw(1) } };
    expect(presetFits(perType, [b.id], fixtures)).toBe(true);
    const fx = makePreset('All', 3, 'Chase', {});
    expect(presetFits(fx, [b.id], fixtures)).toBe(false);
    fx.effects = [{} as never];
    expect(presetFits(fx, [b.id], fixtures)).toBe(true);
  });
});
