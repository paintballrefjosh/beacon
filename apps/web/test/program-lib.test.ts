import { newId } from '@beacon/core';
import type { Fixture, FixtureId } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  formatPercent,
  formatSeconds,
  parseCueNumber,
  parseDmx,
  parsePercent,
  parsePoolNumber,
  parseSeconds,
  toDmx,
  triggerWait,
} from '../src/lib/cue-format.js';
import { buildCueLook } from '../src/lib/cue-look.js';
import { countPresetReferences } from '../src/lib/preset-refs.js';
import { colorIntentHex, presetSwatch } from '../src/lib/program-colors.js';
import { makeCue, makeCuelist, makePreset } from './program-helpers.js';
import { makeFixture, makeProfile } from './rig-helpers.js';

describe('cue sheet number and time parsing', () => {
  it('formats seconds without trailing zeros', () => {
    expect(formatSeconds(2)).toBe('2');
    expect(formatSeconds(0.5)).toBe('0.5');
    expect(formatSeconds(1.25)).toBe('1.25');
    expect(formatSeconds(1.2345)).toBe('1.23');
  });

  it('parses times: seconds, decimal comma and minutes:seconds', () => {
    expect(parseSeconds('2')).toBe(2);
    expect(parseSeconds(' 0,5 ')).toBe(0.5);
    expect(parseSeconds('1:30')).toBe(90);
    expect(parseSeconds('3600')).toBe(3600);
    for (const bad of ['', 'abc', '-1', '3601', '1:75', '1e3'])
      expect(parseSeconds(bad)).toBeNull();
  });

  it('normalises cue numbers and refuses invalid ones', () => {
    expect(parseCueNumber('5')).toBe('5');
    expect(parseCueNumber('5.50')).toBe('5.5');
    expect(parseCueNumber('5,25')).toBe('5.25');
    for (const bad of ['', '0', '1.234', '-1', 'x', '01']) expect(parseCueNumber(bad)).toBeNull();
  });

  it('parses pool numbers', () => {
    expect(parsePoolNumber('12')).toBe(12);
    for (const bad of ['0', '1.5', '', '1000000', 'a']) expect(parsePoolNumber(bad)).toBeNull();
  });

  it('converts percent and DMX both ways', () => {
    expect(formatPercent(0.5)).toBe('50');
    expect(formatPercent(0.625)).toBe('62.5');
    expect(parsePercent('75%')).toBe(0.75);
    expect(parsePercent('62.5')).toBe(0.625);
    expect(parsePercent('101')).toBeNull();
    expect(toDmx(0.5, 8)).toBe(128);
    expect(toDmx(1, 16)).toBe(65535);
    expect(parseDmx('255', 8)).toBe(1);
    expect(parseDmx('256', 8)).toBeNull();
    expect(parseDmx('1.5', 8)).toBeNull();
  });

  it('reads the wait of follow and wait triggers only', () => {
    expect(triggerWait({ kind: 'go' })).toBeNull();
    expect(triggerWait({ kind: 'follow', waitSec: 3 })).toBe(3);
    expect(triggerWait({ kind: 'wait', waitSec: 1 })).toBe(1);
  });
});

describe('swatches', () => {
  it('converts linear colour to an sRGB hex', () => {
    expect(colorIntentHex({ r: 0, g: 0, b: 0 })).toBe('#000000');
    expect(colorIntentHex({ r: 1, g: 1, b: 1 })).toBe('#ffffff');
    expect(colorIntentHex({ r: 0.5, g: 0, b: 0 })).toBe('#bc0000');
  });

  it('derives a preset swatch from a colour value, then from RGB raw values', () => {
    const f = newId<FixtureId>();
    const withColor = makePreset('Color', 1, 'Blue', {
      [f]: { Color: { kind: 'color', color: { r: 0, g: 0, b: 1, whiteBoost: false } } },
    });
    expect(presetSwatch(withColor)).toBe('#0000ff');
    const rgb = makePreset('Color', 2, 'Red', {
      [f]: { ColorAdd_R: { kind: 'raw', value: 1 } },
    });
    expect(presetSwatch(rgb)).toBe('#ff0000');
    expect(
      presetSwatch(
        makePreset('Intensity', 1, 'Full', { [f]: { Dimmer: { kind: 'raw', value: 1 } } }),
      ),
    ).toBeNull();
    expect(presetSwatch(makePreset('Color', 3, 'Empty'))).toBeNull();
  });
});

describe('preset reference counting', () => {
  it('counts entries, cues and cuelists', () => {
    const f = newId<FixtureId>();
    const ref = (presetId: string) => ({ kind: 'preset', presetId });
    const lists = [
      {
        id: 'l1',
        cues: [
          { id: 'c1', values: { [f]: { ColorAdd_R: ref('p1'), ColorAdd_G: ref('p1') } } },
          { id: 'c2', values: { [f]: { Dimmer: { kind: 'raw' } } } },
        ],
      },
      { id: 'l2', cues: [{ id: 'c3', values: { [f]: { ColorAdd_R: ref('p1') } } }] },
    ];
    expect(countPresetReferences(lists, 'p1')).toEqual({ cues: 2, cuelists: 2, entries: 3 });
    expect(countPresetReferences(lists, 'nope')).toEqual({ cues: 0, cuelists: 0, entries: 0 });
  });
});

describe('cue look (recorded / tracked / released colouring)', () => {
  const profile = makeProfile();
  const mk = (number: number, name: string): Fixture =>
    makeFixture(profile, { number, name, universe: 1, address: number * 10, modeIndex: 1 });
  const a = mk(1, 'A');
  const b = mk(2, 'B');
  const c = mk(3, 'C');
  const raw = (value: number) => ({ kind: 'raw' as const, value });

  const list = makeCuelist(1, 'Set', (id) => [
    makeCue(id, '1', {
      values: { [a.id]: { Dimmer: raw(1), ColorAdd_R: raw(1) }, [b.id]: { Dimmer: raw(0.5) } },
    }),
    makeCue(id, '2', { mode: 'tracking', values: { [a.id]: { Dimmer: raw(0.2) } } }),
    makeCue(id, '3', { mode: 'blocked', values: { [c.id]: { Dimmer: raw(1) } } }),
  ]);

  it('colours what the cue records, what it tracks and what it releases', () => {
    const cue2 = list.cues[1]?.id ?? '';
    const look = buildCueLook(list, cue2, [a, b, c], [profile]);
    expect(look).not.toBeNull();
    const byNumber = new Map((look ?? []).map((g) => [g.fixture?.number, g]));

    const fixtureA = byNumber.get(1);
    expect(fixtureA?.rows.map((r) => [r.key, r.state, r.from?.cueNumber ?? null])).toEqual([
      ['Dimmer', 'recorded', null],
      ['ColorAdd_R', 'tracked', '1'],
    ]);
    expect(fixtureA?.state).toBe('recorded');
    // B is tracked entirely from cue 1.
    expect(byNumber.get(2)?.state).toBe('tracked');
    expect(byNumber.get(2)?.rows[0]?.from?.cueNumber).toBe('1');
    // C is used by cue 3 but not here: released.
    expect(byNumber.get(3)?.state).toBe('released');
    expect(byNumber.get(3)?.rows).toEqual([]);
  });

  it('shows a blocked cue as exactly what it records', () => {
    const cue3 = list.cues[2]?.id ?? '';
    const look = buildCueLook(list, cue3, [a, b, c], [profile]) ?? [];
    expect(look.find((g) => g.fixture?.number === 3)?.rows[0]?.state).toBe('recorded');
    expect(look.find((g) => g.fixture?.number === 1)?.state).toBe('released');
  });

  it('holds unrecorded fixtures when the cuelist says so', () => {
    const held = { ...list, unrecordedFixtures: 'hold' as const };
    const look = buildCueLook(held, list.cues[2]?.id ?? '', [a, b, c], [profile]) ?? [];
    const fixtureA = look.find((g) => g.fixture?.number === 1);
    expect(fixtureA?.state).toBe('held');
    expect(fixtureA?.rows.every((r) => r.state === 'held')).toBe(true);
  });

  it('finds the profile channel behind an attribute and orders rows by category', () => {
    const look = buildCueLook(list, list.cues[0]?.id ?? '', [a, b, c], [profile]) ?? [];
    const row = look[0]?.rows.find((r) => r.key === 'ColorAdd_R');
    expect(row?.channel?.attribute).toBe('ColorAdd_R');
    expect(look[0]?.rows.map((r) => r.category)).toEqual(['Intensity', 'Color']);
  });

  it('returns null for a cue that is not in the cuelist and keeps unknown fixtures', () => {
    expect(buildCueLook(list, 'nope', [a], [profile])).toBeNull();
    const look = buildCueLook(list, list.cues[0]?.id ?? '', [], []) ?? [];
    expect(look[0]?.fixture).toBeNull();
    expect(look[0]?.rows.length).toBeGreaterThan(0);
  });
});
