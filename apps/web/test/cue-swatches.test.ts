import type { FixtureValues, Id } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { cueSwatches } from '../src/lib/cue-swatches.js';

const color = (r: number, g: number, b: number) =>
  ({ ColorRGB: { kind: 'color', color: { r, g, b, whiteBoost: false } } }) as const;
const red = color(1, 0, 0);
const blue = color(0, 0, 1);

/** Values keyed by plain names (the real keys are fixture ids). */
const values = (byFixture: Record<string, FixtureValues[Id<'Fixture'>]>): FixtureValues =>
  byFixture;

describe('cueSwatches', () => {
  it('lists each distinct color once, in fixture order', () => {
    expect(cueSwatches(values({ a: red, b: blue, c: red }))).toEqual(['#ff0000', '#0000ff']);
  });

  it('has none for a cue without color, or without values', () => {
    expect(cueSwatches(values({ a: { Dimmer: { kind: 'raw', value: 1 } } }))).toEqual([]);
    expect(cueSwatches(undefined)).toEqual([]);
  });

  it('reads raw RGB channels and stops at the limit', () => {
    const raw = {
      ColorAdd_R: { kind: 'raw', value: 0 },
      ColorAdd_G: { kind: 'raw', value: 1 },
    } as const;
    expect(cueSwatches(values({ a: raw }))).toEqual(['#00ff00']);
    expect(cueSwatches(values({ a: red, b: blue, c: raw }), 2)).toEqual(['#ff0000', '#0000ff']);
  });
});
