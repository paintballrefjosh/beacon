import { describe, expect, it } from 'vitest';
import { holdGroupOf, liveHeldIds, liveHolds } from '../src/lib/live-holds.js';

const raw = (value: number) => ({ kind: 'raw' as const, value });

describe('what Live holds', () => {
  it('names the kind of value of an attribute', () => {
    expect(holdGroupOf('Dimmer')).toBe('intensity');
    expect(holdGroupOf('ColorAdd_R')).toBe('color');
    expect(holdGroupOf('Color1')).toBe('color');
    expect(holdGroupOf('Pan')).toBe('position');
    expect(holdGroupOf('Zoom')).toBe('beam');
    expect(holdGroupOf('Preset_Color')).toBe('color');
    expect(holdGroupOf('Preset_Position')).toBe('position');
    expect(holdGroupOf('Preset_Mystery')).toBe('control');
    expect(holdGroupOf('SomethingOdd')).toBe('control');
  });

  it('lists the fixtures that hold at least one value', () => {
    const values = { a: { Dimmer: raw(1) }, b: {}, c: { Pan: raw(0.5) } } as never;
    expect([...liveHeldIds(values)]).toEqual(['a', 'c']);
    expect(liveHeldIds(undefined).size).toBe(0);
  });

  it('works out what Live holds on a selection: fixtures, attributes (cells folded), kinds', () => {
    const values = {
      a: { Dimmer: raw(1), ColorAdd_R: raw(1), 'ColorAdd_G.2': raw(0.5) },
      b: { Pan: raw(0.5) },
      c: { Dimmer: raw(0.2) },
    } as never;
    const holds = liveHolds(values, ['c', 'a', 'z']);
    expect(holds.fixtureIds).toEqual(['c', 'a']);
    expect(holds.attributes.sort()).toEqual(['ColorAdd_G', 'ColorAdd_R', 'Dimmer']);
    // In a fixed order, whatever order the values came in.
    expect(holds.groups).toEqual(['intensity', 'color']);
    expect(liveHolds(values, ['z'])).toEqual({ fixtureIds: [], attributes: [], groups: [] });
    expect(liveHolds(undefined, ['a']).fixtureIds).toEqual([]);
  });
});
