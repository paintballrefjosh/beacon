import { fixtureProfileSchema, newId } from '@beacon/core';
import type { Fixture, FixtureModeId, FixtureProfile, FixtureProfileId } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  fanAttributes,
  fanDefaults,
  fanFixtureValues,
  fanLimits,
  fanRows,
} from '../src/lib/fan.js';
import { deriveLayout } from '../src/lib/programmer-model.js';
import { makeFixture } from './rig-fixtures.js';

/** The Fan dialog's model: which attributes can be fanned and the values a fan writes. */

function profile(
  channels: { attribute: string; capabilities?: unknown[] }[],
  physical?: { panRangeDeg?: number; tiltRangeDeg?: number },
): FixtureProfile {
  return fixtureProfileSchema.parse({
    id: newId<FixtureProfileId>(),
    manufacturer: 'Acme',
    model: 'Test',
    shortName: 'T',
    source: 'user',
    ...(physical ? { physical } : {}),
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

const par = profile([
  { attribute: 'Dimmer' },
  { attribute: 'ColorAdd_R' },
  { attribute: 'ColorAdd_G' },
  { attribute: 'ColorAdd_B' },
]);
const mover = profile(
  [
    { attribute: 'Dimmer' },
    { attribute: 'Pan' },
    { attribute: 'Tilt' },
    { attribute: 'Zoom' },
    { attribute: 'Reset' },
    {
      attribute: 'Gobo1',
      capabilities: [
        { id: 'open', name: 'Open', dmxFrom: 0, dmxTo: 0 },
        { id: 'g1', name: 'Gobo 1', dmxFrom: 1, dmxTo: 1 },
      ],
    },
  ],
  { panRangeDeg: 540, tiltRangeDeg: 270 },
);
const shortMover = profile([{ attribute: 'Pan' }, { attribute: 'Tilt' }], {
  panRangeDeg: 270,
  tiltRangeDeg: 135,
});
const bareMover = profile([{ attribute: 'Pan' }, { attribute: 'Tilt' }]);

function attributesFor(fixtures: Fixture[], profiles: FixtureProfile[]) {
  const fixtureById = new Map(fixtures.map((f) => [f.id as string, f]));
  const profileById = new Map(profiles.map((p) => [p.id as string, p]));
  const layout = deriveLayout(
    fixtures.map((f) => f.id),
    fixtureById,
    profileById,
  );
  return fanAttributes(layout, fixtureById, profileById);
}

const settings = {
  shape: 'linear' as const,
  from: 0,
  to: 100,
  fromColor: { r: 1, g: 0, b: 0, whiteBoost: false },
  toColor: { r: 0, g: 0, b: 1, whiteBoost: false },
};

describe('fanAttributes', () => {
  it('offers intensity and color for pars, in selection order', () => {
    const fixtures = [makeFixture(par, 3), makeFixture(par, 1), makeFixture(par, 2)];
    const list = attributesFor(fixtures, [par]);
    expect(list.map((a) => a.id)).toEqual(['Dimmer', 'Color']);
    expect(list[0]?.fixtureIds).toEqual(fixtures.map((f) => f.id));
  });

  it('offers nothing for a single fixture', () => {
    expect(attributesFor([makeFixture(par, 1)], [par])).toEqual([]);
  });

  it('needs two fixtures that have the attribute: a mover among pars does not make a pan fan', () => {
    const fixtures = [makeFixture(par, 1), makeFixture(par, 2), makeFixture(mover, 3)];
    const ids = attributesFor(fixtures, [par, mover]).map((a) => a.id);
    expect(ids).toEqual(['Dimmer', 'Color']);
    const dimmer = attributesFor(fixtures, [par, mover])[0];
    expect(dimmer?.fixtureIds).toHaveLength(3);
  });

  it('fans pan and tilt in degrees when every profile states the travel', () => {
    const fixtures = [makeFixture(mover, 1), makeFixture(shortMover, 2)];
    const list = attributesFor(fixtures, [mover, shortMover]);
    const pan = list.find((a) => a.id === 'Pan');
    expect(pan?.kind).toBe('angle');
    expect(pan?.rangesDeg).toEqual([540, 270]);
    expect(list.find((a) => a.id === 'Tilt')?.rangesDeg).toEqual([270, 135]);
  });

  it('falls back to percent of the travel when a profile has no range', () => {
    const fixtures = [makeFixture(mover, 1), makeFixture(bareMover, 2)];
    const pan = attributesFor(fixtures, [mover, bareMover]).find((a) => a.id === 'Pan');
    expect(pan?.kind).toBe('level');
    expect(pan?.rangesDeg).toBeUndefined();
  });

  it('leaves out control channels and channels that only have discrete slots', () => {
    const fixtures = [makeFixture(mover, 1), makeFixture(mover, 2)];
    const ids = attributesFor(fixtures, [mover]).map((a) => a.id);
    expect(ids).toContain('Zoom');
    expect(ids).not.toContain('Reset');
    expect(ids).not.toContain('Gobo1');
  });
});

describe('fanRows and fanFixtureValues', () => {
  const fixtures = [makeFixture(par, 1), makeFixture(par, 2), makeFixture(par, 3)];
  const dimmer = attributesFor(fixtures, [par]).find((a) => a.id === 'Dimmer');
  const color = attributesFor(fixtures, [par]).find((a) => a.id === 'Color');
  const ids = fixtures.map((f) => f.id as string);

  it('writes intensity as raw values, 0..100 percent', () => {
    const rows = fanRows(dimmer as never, { ...settings, from: 20, to: 80 });
    expect(rows.map((r) => r.value)).toEqual([
      { kind: 'raw', value: 0.2 },
      { kind: 'raw', value: 0.5 },
      { kind: 'raw', value: 0.8 },
    ]);
    expect(fanFixtureValues(dimmer as never, rows)).toEqual({
      [ids[0] as string]: { Dimmer: { kind: 'raw', value: 0.2 } },
      [ids[1] as string]: { Dimmer: { kind: 'raw', value: 0.5 } },
      [ids[2] as string]: { Dimmer: { kind: 'raw', value: 0.8 } },
    });
  });

  it('from center puts From in the middle', () => {
    const rows = fanRows(dimmer as never, { ...settings, shape: 'fromCenter' });
    expect(rows.map((r) => r.level)).toEqual([1, 0, 1]);
  });

  it('clamps values outside 0..100 percent', () => {
    const rows = fanRows(dimmer as never, { ...settings, from: -50, to: 150 });
    expect(rows.map((r) => r.level)).toEqual([0, 0.5, 1]);
  });

  it('writes color as a color intent under the Color key', () => {
    const rows = fanRows(color as never, settings);
    expect(rows[1]?.value).toEqual({
      kind: 'color',
      color: { r: 0.5, g: 0, b: 0.5, whiteBoost: false },
    });
    expect(Object.keys(fanFixtureValues(color as never, rows)[ids[0] as never] ?? {})).toEqual([
      'Color',
    ]);
  });

  it('writes pan as the raw value of the angle for each head', () => {
    const heads = [makeFixture(mover, 1), makeFixture(shortMover, 2)];
    const pan = attributesFor(heads, [mover, shortMover]).find((a) => a.id === 'Pan');
    const rows = fanRows(pan as never, { ...settings, from: -90, to: 90 });
    expect(rows[0]?.degrees).toBe(-90);
    expect((rows[0]?.value as { value: number }).value).toBeCloseTo(0.5 - 90 / 540, 9);
    expect((rows[1]?.value as { value: number }).value).toBeCloseTo(0.5 + 90 / 270, 9);
  });

  it('percent of travel when the profile has no range', () => {
    const heads = [makeFixture(bareMover, 1), makeFixture(bareMover, 2)];
    const pan = attributesFor(heads, [bareMover]).find((a) => a.id === 'Pan');
    const rows = fanRows(pan as never, { ...settings, from: 25, to: 75 });
    expect(rows.map((r) => r.value)).toEqual([
      { kind: 'raw', value: 0.25 },
      { kind: 'raw', value: 0.75 },
    ]);
  });
});

describe('fanDefaults and fanLimits', () => {
  it('start at 0 to 100 percent, or -90 to 90 degrees within the shortest travel', () => {
    const heads = [makeFixture(mover, 1), makeFixture(shortMover, 2)];
    const list = attributesFor(heads, [mover, shortMover]);
    const pan = list.find((a) => a.id === 'Pan');
    const tilt = list.find((a) => a.id === 'Tilt');
    expect(fanDefaults(pan as never)).toEqual({ from: -90, to: 90 });
    expect(fanDefaults(tilt as never)).toEqual({ from: -67, to: 67 });
    expect(fanLimits(pan as never)).toEqual({ min: -270, max: 270 });
    const pars = attributesFor([makeFixture(par, 1), makeFixture(par, 2)], [par]);
    expect(fanDefaults(pars[0] as never)).toEqual({ from: 0, to: 100 });
    expect(fanLimits(pars[0] as never)).toEqual({ min: 0, max: 100 });
  });
});
