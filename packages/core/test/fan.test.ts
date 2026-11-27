import { describe, expect, it } from 'vitest';
import {
  degreesFromRaw,
  fanAngles,
  fanColors,
  fanValues,
  fanWeights,
  rawFromDegrees,
} from '../src/index.js';

const close = (actual: number[], expected: number[]) => {
  expect(actual).toHaveLength(expected.length);
  actual.forEach((value, index) => expect(value).toBeCloseTo(expected[index] as number, 9));
};

describe('fanWeights', () => {
  it('has nothing for no fixtures', () => {
    expect(fanWeights(0, 'linear')).toEqual([]);
  });

  it('a single fixture gets From, or To when the center is To', () => {
    expect(fanWeights(1, 'linear')).toEqual([0]);
    expect(fanWeights(1, 'fromCenter')).toEqual([0]);
    expect(fanWeights(1, 'toCenter')).toEqual([1]);
  });

  it('linear goes first to last in even steps', () => {
    close(fanWeights(2, 'linear'), [0, 1]);
    close(fanWeights(5, 'linear'), [0, 0.25, 0.5, 0.75, 1]);
  });

  it('from center: an odd count has From exactly in the middle and To at both ends', () => {
    close(fanWeights(3, 'fromCenter'), [1, 0, 1]);
    close(fanWeights(5, 'fromCenter'), [1, 0.5, 0, 0.5, 1]);
  });

  it('from center: an even count is mirrored and the two middle fixtures share a weight', () => {
    close(fanWeights(2, 'fromCenter'), [1, 1]);
    close(fanWeights(4, 'fromCenter'), [1, 1 / 3, 1 / 3, 1]);
    const six = fanWeights(6, 'fromCenter');
    for (let i = 0; i < 3; i++) expect(six[i]).toBeCloseTo(six[5 - i] as number, 9);
    expect(six[0]).toBe(1);
  });

  it('to center is the reverse of from center', () => {
    for (const count of [2, 3, 4, 5, 8]) {
      const from = fanWeights(count, 'fromCenter');
      close(
        fanWeights(count, 'toCenter'),
        from.map((w) => 1 - w),
      );
    }
    close(fanWeights(3, 'toCenter'), [0, 1, 0]);
  });
});

describe('fanValues', () => {
  it('interpolates any unit, also downward', () => {
    close(fanValues(0, 100, 5, 'linear'), [0, 25, 50, 75, 100]);
    close(fanValues(100, 0, 3, 'linear'), [100, 50, 0]);
    close(fanValues(20, 80, 3, 'fromCenter'), [80, 20, 80]);
    close(fanValues(20, 80, 3, 'toCenter'), [20, 80, 20]);
  });

  it('one fixture gets From (To for to center)', () => {
    expect(fanValues(10, 90, 1, 'linear')).toEqual([10]);
    expect(fanValues(10, 90, 1, 'toCenter')).toEqual([90]);
  });
});

describe('degrees and DMX', () => {
  it('0 degrees is the middle of the travel', () => {
    expect(rawFromDegrees(0, 540)).toBe(0.5);
    expect(rawFromDegrees(-270, 540)).toBe(0);
    expect(rawFromDegrees(270, 540)).toBe(1);
    expect(rawFromDegrees(135, 540)).toBeCloseTo(0.75, 9);
  });

  it('clamps to the travel and converts back', () => {
    expect(rawFromDegrees(400, 540)).toBe(1);
    expect(rawFromDegrees(-400, 540)).toBe(0);
    expect(degreesFromRaw(0.75, 540)).toBeCloseTo(135, 9);
    expect(degreesFromRaw(rawFromDegrees(-60, 270), 270)).toBeCloseTo(-60, 9);
  });

  it('fans the same angle to heads with different travel', () => {
    // A 540 degree and a 270 degree head, -90 to +90 degrees.
    const [a, b] = fanAngles(-90, 90, [540, 270], 'linear');
    expect(a?.degrees).toBeCloseTo(-90, 9);
    expect(a?.raw).toBeCloseTo(0.5 - 90 / 540, 9);
    expect(b?.degrees).toBeCloseTo(90, 9);
    expect(b?.raw).toBeCloseTo(0.5 + 90 / 270, 9);
  });

  it('stops at the end of a short travel', () => {
    const angles = fanAngles(-200, 200, [540, 270, 270], 'linear');
    expect(angles.map((a) => a.raw)).toEqual([rawFromDegrees(-200, 540), 0.5, 1]);
    const last = angles[2];
    expect(last?.degrees).toBe(200);
    expect(last?.raw).toBe(1);
  });
});

describe('fanColors', () => {
  const red = { r: 1, g: 0, b: 0, whiteBoost: false };
  const blue = { r: 0, g: 0, b: 1, whiteBoost: false };

  it('blends in linear light between the two colors', () => {
    const colors = fanColors(red, blue, 3, 'linear');
    expect(colors[0]).toEqual(red);
    expect(colors[2]).toEqual(blue);
    expect(colors[1]).toEqual({ r: 0.5, g: 0, b: 0.5, whiteBoost: false });
  });

  it('follows the shapes', () => {
    const fromCenter = fanColors(red, blue, 3, 'fromCenter');
    expect(fromCenter[0]).toEqual(blue);
    expect(fromCenter[1]).toEqual(red);
    expect(fromCenter[2]).toEqual(blue);
    const toCenter = fanColors(red, blue, 3, 'toCenter');
    expect(toCenter.map((c) => c.r)).toEqual([1, 0, 1]);
  });

  it('a pair is just the two colors; one fixture gets From', () => {
    expect(fanColors(red, blue, 2, 'linear')).toEqual([red, blue]);
    expect(fanColors(red, blue, 1, 'linear')).toEqual([red]);
  });

  it('white boost goes with the nearer end', () => {
    const boosted = { ...blue, whiteBoost: true };
    const colors = fanColors(red, boosted, 5, 'linear');
    expect(colors.map((c) => c.whiteBoost)).toEqual([false, false, true, true, true]);
  });

  it('keeps components inside 0..1', () => {
    for (const color of fanColors({ r: 0, g: 0, b: 0, whiteBoost: false }, red, 7, 'linear')) {
      expect(color.r).toBeGreaterThanOrEqual(0);
      expect(color.r).toBeLessThanOrEqual(1);
    }
  });
});
