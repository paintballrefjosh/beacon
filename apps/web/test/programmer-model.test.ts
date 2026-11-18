import { fixtureProfileSchema, newId } from '@beacon/core';
import type { Fixture, FixtureModeId, FixtureProfile, FixtureProfileId } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  COLOR_SWATCHES,
  hsvToRgb,
  intentFromSrgb,
  parseHex,
  rgbToHex,
  rgbToHsv,
  srgbOfIntent,
} from '../src/lib/color-math.js';
import {
  deriveLayout,
  programmedAttributes,
  remainingProgrammerCalls,
  summarizeRaw,
} from '../src/lib/programmer-model.js';
import { makeFixture } from './rig-fixtures.js';

function profile(
  channels: { attribute: string; name?: string; capabilities?: unknown[] }[],
  extra: Record<string, unknown> = {},
): FixtureProfile {
  return fixtureProfileSchema.parse({
    id: newId<FixtureProfileId>(),
    manufacturer: 'Acme',
    model: 'Test',
    shortName: 'T',
    source: 'user',
    ...extra,
    modes: [
      {
        id: newId<FixtureModeId>(),
        name: 'Std',
        footprint: channels.length,
        channels: channels.map((c, offset) => ({ offset, ...c })),
      },
    ],
  });
}

const maps = (profiles: FixtureProfile[], fixtures: Fixture[]) => ({
  fixtures: new Map<string, Fixture>(fixtures.map((f) => [f.id, f])),
  profiles: new Map<string, FixtureProfile>(profiles.map((p) => [p.id, p])),
});

describe('deriveLayout', () => {
  const par = profile(
    ['Dimmer', 'ColorAdd_R', 'ColorAdd_G', 'ColorAdd_B'].map((a) => ({ attribute: a })),
  );
  const mover = profile(
    [
      { attribute: 'Pan' },
      { attribute: 'Tilt' },
      { attribute: 'Dimmer' },
      {
        attribute: 'Color1',
        capabilities: [
          {
            id: 'red',
            name: 'Red',
            kind: 'slot',
            dmxFrom: 0,
            dmxTo: 9,
            wheelId: 'cw',
            slotIndex: 0,
          },
          { id: 'open', name: 'Open', kind: 'open', dmxFrom: 10, dmxTo: 19 },
        ],
      },
      {
        attribute: 'Shutter1Strobe',
        name: 'Strobe',
        capabilities: [
          { id: 'open', name: 'Open', kind: 'open', dmxFrom: 0, dmxTo: 9 },
          { id: 'strobe', name: 'Strobe slow to fast', kind: 'strobe', dmxFrom: 10, dmxTo: 255 },
        ],
      },
      { attribute: 'Gobo1' },
      { attribute: 'Control1' },
    ],
    {
      wheels: [
        { id: 'cw', name: 'Colour', kind: 'color', slots: [{ name: 'Red', color: '#ff0000' }] },
      ],
    },
  );
  const wheelOnly = profile([{ attribute: 'Dimmer' }, { attribute: 'Color1', capabilities: [] }]);
  const p1 = makeFixture(par, 1);
  const m1 = makeFixture(mover, 2);
  const w1 = makeFixture(wheelOnly, 3);
  const { fixtures, profiles } = maps([par, mover, wheelOnly], [p1, m1, w1]);

  it('offers only what the selected fixtures have', () => {
    const layout = deriveLayout([p1.id], fixtures, profiles);
    expect(layout.intensity?.fixtureIds).toEqual([p1.id]);
    expect(layout.color).toMatchObject({ rgb: true, cmy: false, wheels: [] });
    expect(layout.position).toBeNull();
    expect(layout.beam).toEqual([]);
  });

  it('merges a mixed selection: position only for movers, wheel slots with profile colours', () => {
    const layout = deriveLayout([p1.id, m1.id], fixtures, profiles);
    expect(layout.intensity?.fixtureIds).toEqual([p1.id, m1.id]);
    expect(layout.position).toMatchObject({ pan: [m1.id], tilt: [m1.id] });
    expect(layout.color?.wheels).toEqual([
      {
        attribute: 'Color1',
        slots: [
          { capabilityId: 'red', name: 'Red', color: '#ff0000' },
          { capabilityId: 'open', name: 'Open', color: null },
        ],
      },
    ]);
    // Strobe and gobo are beam rows with their capabilities; Control1 goes to Control.
    expect(layout.beam.map((b) => b.attribute)).toEqual(['Gobo1', 'Shutter1Strobe']);
    const strobe = layout.beam.find((b) => b.attribute === 'Shutter1Strobe');
    expect(strobe?.label).toBe('Strobe');
    expect(strobe?.capabilities.map((c) => c.id)).toEqual(['open', 'strobe']);
    expect(layout.control.map((c) => c.attribute)).toEqual(['Control1']);
  });

  it('shows colour wheel slots for wheel-only fixtures and skips unknown fixtures', () => {
    const layout = deriveLayout([w1.id, 'gone'], fixtures, profiles);
    expect(layout.fixtures.map((f) => f.id)).toEqual([w1.id]);
    expect(layout.color).toMatchObject({ rgb: false, wheels: [{ attribute: 'Color1' }] });
  });
});

describe('programmer values', () => {
  const raw = (value: number) => ({ kind: 'raw' as const, value });

  it('summarises raw levels and flags mixed ones', () => {
    expect(summarizeRaw([])).toEqual({ kind: 'none' });
    expect(summarizeRaw([raw(0.5), raw(0.5)])).toEqual({ kind: 'value', value: 0.5, mixed: false });
    expect(summarizeRaw([raw(0), raw(1)])).toEqual({ kind: 'value', value: 0.5, mixed: true });
  });

  it('folds cell keys into attribute names', () => {
    const values = { a: { Dimmer: raw(1), 'ColorAdd_R.3': raw(1) } } as never;
    expect([...programmedAttributes(values, ['a'])].sort()).toEqual(['ColorAdd_R', 'Dimmer']);
  });

  it('rebuilds the programmer without the released attributes, grouping equal values', () => {
    const values = {
      a: { Dimmer: raw(1), Pan: raw(0.2) },
      b: { Dimmer: raw(1), Pan: raw(0.9) },
      c: { Dimmer: raw(0.4) },
    } as never;
    const calls = remainingProgrammerCalls(values, new Set(['Pan']), new Set(['a']));
    expect(calls).toEqual([
      { fixtureIds: ['a', 'b'], attribute: 'Dimmer', value: raw(1) },
      { fixtureIds: ['b'], attribute: 'Pan', value: raw(0.9) },
      { fixtureIds: ['c'], attribute: 'Dimmer', value: raw(0.4) },
    ]);
    expect(remainingProgrammerCalls(values, new Set(['Dimmer', 'Pan']))).toEqual([]);
  });
});

describe('colour maths', () => {
  it('round-trips sRGB through linear intents and HSV', () => {
    for (const rgb of [
      [255, 0, 0],
      [12, 200, 90],
      [255, 255, 255],
      [0, 0, 0],
    ] as const) {
      expect(srgbOfIntent(intentFromSrgb(rgb))).toEqual(rgb);
      expect(hsvToRgb(rgbToHsv(rgb))).toEqual(rgb);
    }
    // Half grey in sRGB is much darker in linear light.
    expect(intentFromSrgb([128, 128, 128]).r).toBeCloseTo(0.216, 2);
  });

  it('parses and formats hex colours', () => {
    expect(parseHex('#ff8000')).toEqual([255, 128, 0]);
    expect(parseHex('0f0')).toEqual([0, 255, 0]);
    expect(parseHex('#12')).toBeNull();
    expect(rgbToHex([255, 128, 0])).toBe('#ff8000');
    expect(COLOR_SWATCHES.every((s) => parseHex(s.hex) !== null)).toBe(true);
  });
});
