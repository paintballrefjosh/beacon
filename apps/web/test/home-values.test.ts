import { fixtureProfileSchema, newId } from '@beacon/core';
import type { FixtureModeId, FixtureProfile, FixtureProfileId } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { HOME_COLOR, heldKeys, homeValues } from '../src/lib/home-values.js';

/** Home: each family goes to the profile's defaults; color is an open white intent. */

function profile(
  channels: { attribute: string; default?: number; cell?: number }[],
  cells?: number,
): FixtureProfile {
  return fixtureProfileSchema.parse({
    id: newId<FixtureProfileId>(),
    manufacturer: 'Acme',
    model: 'Test',
    shortName: 'T',
    source: 'user',
    modes: [
      {
        id: newId<FixtureModeId>(),
        name: 'Std',
        footprint: channels.length,
        ...(cells
          ? {
              cells: Array.from({ length: cells }, (_, index) => ({
                index,
                name: `Cell ${index}`,
              })),
            }
          : {}),
        channels: channels.map((c, offset) => ({ offset, ...c })),
      },
    ],
  });
}

const mover = profile([
  { attribute: 'Dimmer' },
  { attribute: 'Pan', default: 0.5 },
  { attribute: 'Tilt', default: 0.25 },
  { attribute: 'ColorAdd_R' },
  { attribute: 'ColorAdd_G' },
  { attribute: 'ColorAdd_B' },
  { attribute: 'Zoom', default: 0.4 },
  { attribute: 'Shutter1', default: 1 },
  { attribute: 'Reset' },
  { attribute: 'LampControl' },
]);
const dimmerOnly = profile([{ attribute: 'Dimmer', default: 0 }]);
const cmy = profile([
  { attribute: 'ColorSub_C' },
  { attribute: 'ColorSub_M' },
  { attribute: 'ColorSub_Y' },
]);

const lookup = (...profiles: FixtureProfile[]) => {
  const byId = new Map(profiles.map((p) => [p.id as string, p]));
  return (fixtureId: string) => {
    const [profileId] = fixtureId.split('/');
    const found = byId.get(profileId ?? '');
    return found ? { profile: found, modeId: found.modes[0]?.id as string } : undefined;
  };
};
const idOf = (p: FixtureProfile, n: number) => `${p.id as string}/${n}`;
type Out = Record<string, Record<string, unknown>>;

describe('homeValues', () => {
  it('sets intensity, position and beam to the channels defaults, as raw values', () => {
    const id = idOf(mover, 1);
    const out = homeValues({
      fixtureIds: [id],
      fixtureOf: lookup(mover),
      families: ['intensity', 'position', 'beam'],
    }) as Out;
    expect(out[id]).toEqual({
      Dimmer: { kind: 'raw', value: 0 },
      Pan: { kind: 'raw', value: 0.5 },
      Tilt: { kind: 'raw', value: 0.25 },
      Zoom: { kind: 'raw', value: 0.4 },
      Shutter1: { kind: 'raw', value: 1 },
    });
  });

  it('sets color as one open-white intent, not the emitters raw defaults', () => {
    const id = idOf(mover, 1);
    const out = homeValues({
      fixtureIds: [id],
      fixtureOf: lookup(mover),
      families: ['color'],
    }) as Out;
    expect(out[id]).toEqual({ Color: { kind: 'color', color: HOME_COLOR } });
    expect(HOME_COLOR).toEqual({ r: 1, g: 1, b: 1, whiteBoost: true });
    // CMY fixtures take the same intent (the engine resolves it to open).
    const c = idOf(cmy, 1);
    const cmyOut = homeValues({
      fixtureIds: [c],
      fixtureOf: lookup(cmy),
      families: ['color'],
    }) as Out;
    expect(cmyOut[c]).toEqual({ Color: { kind: 'color', color: HOME_COLOR } });
  });

  it('never touches control channels, in any family', () => {
    const id = idOf(mover, 1);
    const out = homeValues({
      fixtureIds: [id],
      fixtureOf: lookup(mover),
      families: ['intensity', 'color', 'position', 'beam'],
    }) as Out;
    expect(Object.keys(out[id] ?? {}).sort()).toEqual(
      ['Color', 'Dimmer', 'Pan', 'Shutter1', 'Tilt', 'Zoom'].sort(),
    );
  });

  it('leaves out fixtures with nothing to set, and fixtures that are gone', () => {
    const a = idOf(dimmerOnly, 1);
    const b = idOf(mover, 2);
    const out = homeValues({
      fixtureIds: [a, b, 'missing'],
      fixtureOf: lookup(dimmerOnly, mover),
      families: ['color', 'position'],
    }) as Out;
    expect(Object.keys(out)).toEqual([b]);
  });

  it('gives a multi-cell fixture one bare key, or a key per cell when the defaults differ', () => {
    const same = profile(
      [
        { attribute: 'Dimmer', cell: 0 },
        { attribute: 'Dimmer', cell: 1 },
      ],
      2,
    );
    const differ = profile(
      [
        { attribute: 'Dimmer', cell: 0, default: 0 },
        { attribute: 'Dimmer', cell: 1, default: 0.5 },
      ],
      2,
    );
    const a = idOf(same, 1);
    const b = idOf(differ, 1);
    const out = homeValues({
      fixtureIds: [a, b],
      fixtureOf: lookup(same, differ),
      families: ['intensity'],
    }) as Out;
    expect(out[a]).toEqual({ Dimmer: { kind: 'raw', value: 0 } });
    expect(out[b]).toEqual({
      'Dimmer.0': { kind: 'raw', value: 0 },
      'Dimmer.1': { kind: 'raw', value: 0.5 },
    });
  });
});

describe('heldKeys', () => {
  it('lists the keys the fixtures hold, once', () => {
    const values = {
      a: { Dimmer: { kind: 'raw', value: 1 }, Color: { kind: 'raw', value: 0 } },
      b: { Dimmer: { kind: 'raw', value: 0.5 }, Pan: { kind: 'raw', value: 0 } },
      c: { Zoom: { kind: 'raw', value: 0 } },
    } as never;
    expect(heldKeys(values, ['a', 'b']).sort()).toEqual(['Color', 'Dimmer', 'Pan']);
    expect(heldKeys(undefined, ['a'])).toEqual([]);
  });
});
