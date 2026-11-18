import { describe, expect, it } from 'vitest';
import { makeProfile } from './rig-fixtures.js';
import {
  DARK_BELOW,
  DEFAULT_PAN_RANGE_DEG,
  DEFAULT_TILT_RANGE_DEG,
  beamOf,
  beamRanges,
  colorToCss,
  colorToHex,
  intensityToAlpha,
  intensityToGlow,
  isDark,
  lookOf,
} from '../src/lib/plan/visual.js';
import type { VisualInput } from '../src/lib/plan/visual.js';

const visual = (fields: Record<string, unknown> = {}) =>
  ({
    fixtureId: 'f1',
    intensity: 1,
    color: { r: 1, g: 0.5, b: 0 },
    ...fields,
  }) as VisualInput;

describe('intensity mapping', () => {
  it('is dark at zero and below one DMX step, and fully opaque at full', () => {
    expect(intensityToAlpha(0)).toBe(0);
    expect(intensityToAlpha(DARK_BELOW / 2)).toBe(0);
    expect(intensityToGlow(0)).toBe(0);
    expect(intensityToAlpha(1)).toBe(1);
    expect(intensityToGlow(1)).toBe(1);
  });

  it('is monotonic and brightens low values (gamma 2)', () => {
    let last = 0;
    for (let i = 1; i <= 100; i++) {
      const alpha = intensityToAlpha(i / 100);
      expect(alpha).toBeGreaterThanOrEqual(last);
      last = alpha;
    }
    expect(intensityToAlpha(0.25)).toBeCloseTo(0.5, 5);
    // The glow grows slower than the body fill: only bright fixtures bloom.
    expect(intensityToGlow(0.25)).toBeLessThan(intensityToAlpha(0.25));
  });

  it('clamps out-of-range input', () => {
    expect(intensityToAlpha(2)).toBe(1);
    expect(intensityToAlpha(-1)).toBe(0);
  });
});

describe('colour mapping', () => {
  it('formats sRGB 0..1 as css and hex', () => {
    expect(colorToCss({ r: 1, g: 0.5, b: 0 })).toBe('rgb(255, 128, 0)');
    expect(colorToHex({ r: 1, g: 0.5, b: 0 })).toBe('#ff8000');
    expect(colorToHex({ r: 0, g: 0, b: 0.02 })).toBe('#000005');
    expect(colorToCss({ r: 3, g: -1, b: 0 })).toBe('rgb(255, 0, 0)');
  });
});

describe('lookOf', () => {
  it('derives alpha, glow, css and hex from a visual summary', () => {
    const look = lookOf(visual({ intensity: 0.64 }));
    expect(look.intensity).toBe(0.64);
    expect(look.alpha).toBeCloseTo(0.8, 5);
    expect(look.glow).toBeCloseTo(0.512, 3);
    expect(look.css).toBe('rgb(255, 128, 0)');
    expect(look.hex).toBe('#ff8000');
    expect(look.pan).toBeNull();
    expect(look.tilt).toBeNull();
    expect(isDark(look)).toBe(false);
  });

  it('treats a fixture at zero intensity as dark but keeps its colour', () => {
    const look = lookOf(visual({ intensity: 0 }));
    expect(isDark(look)).toBe(true);
    expect(look.alpha).toBe(0);
    expect(look.glow).toBe(0);
    expect(look.hex).toBe('#ff8000');
  });

  it('treats a black colour as dark even at full intensity', () => {
    const look = lookOf(visual({ intensity: 1, color: { r: 0, g: 0, b: 0 } }));
    expect(isDark(look)).toBe(true);
    expect(look.intensity).toBe(1);
  });

  it('carries pan and tilt', () => {
    const look = lookOf(visual({ pan: 0.25, tilt: 0.75 }));
    expect(look.pan).toBe(0.25);
    expect(look.tilt).toBe(0.75);
  });
});

describe('beamRanges', () => {
  it('defaults to 540 / 270 degrees', () => {
    expect(beamRanges(undefined)).toEqual({
      panRangeDeg: DEFAULT_PAN_RANGE_DEG,
      tiltRangeDeg: DEFAULT_TILT_RANGE_DEG,
    });
    expect(DEFAULT_PAN_RANGE_DEG).toBe(540);
    expect(DEFAULT_TILT_RANGE_DEG).toBe(270);
    expect(beamRanges(makeProfile(['Pan', 'Tilt']))).toEqual({
      panRangeDeg: 540,
      tiltRangeDeg: 270,
    });
  });

  it('reads the profile physical data when present', () => {
    const profile = {
      ...makeProfile(['Pan', 'Tilt']),
      physical: { panRangeDeg: 360, tiltRangeDeg: 180 },
    };
    expect(beamRanges(profile)).toEqual({ panRangeDeg: 360, tiltRangeDeg: 180 });
  });

  it('ignores a range that is only partly stated', () => {
    const profile = { ...makeProfile(['Pan', 'Tilt']), physical: { panRangeDeg: 360 } };
    expect(beamRanges(profile)).toEqual({ panRangeDeg: 360, tiltRangeDeg: 270 });
  });
});

describe('beamOf', () => {
  const ranges = { panRangeDeg: 540, tiltRangeDeg: 270 };

  it('is null for a fixture without pan and tilt', () => {
    expect(beamOf({ pan: null, tilt: null }, 0, ranges)).toBeNull();
  });

  it('points along the fixture rotation at pan 0.5', () => {
    const beam = beamOf({ pan: 0.5, tilt: 0.75 }, 30, ranges);
    expect(beam?.angleDeg).toBeCloseTo(30, 6);
  });

  it('adds the pan offset scaled by the range', () => {
    // 0.75 on a 540 degree range is +135 degrees.
    expect(beamOf({ pan: 0.75, tilt: 1 }, 0, ranges)?.angleDeg).toBeCloseTo(135, 6);
    // A smaller range turns less.
    expect(
      beamOf({ pan: 0.75, tilt: 1 }, 0, { ...ranges, panRangeDeg: 360 })?.angleDeg,
    ).toBeCloseTo(90, 6);
  });

  it('wraps the angle into [0, 360)', () => {
    expect(beamOf({ pan: 0, tilt: 1 }, 0, ranges)?.angleDeg).toBeCloseTo(90, 6); // -270
    expect(beamOf({ pan: 1, tilt: 1 }, 350, ranges)?.angleDeg).toBeCloseTo(260, 6);
  });

  it('has no reach straight down and reaches out as tilt leans away', () => {
    expect(beamOf({ pan: 0.5, tilt: 0.5 }, 0, ranges)?.reach).toBeCloseTo(0, 6);
    const half = beamOf({ pan: 0.5, tilt: 0.5 + 45 / 270 }, 0, ranges);
    expect(half?.reach).toBeCloseTo(Math.sin(Math.PI / 4), 6);
    // Past the horizontal (90 degrees) the projection stops growing.
    expect(beamOf({ pan: 0.5, tilt: 1 }, 0, ranges)?.reach).toBeCloseTo(Math.sin(Math.PI / 2), 6);
  });

  it('flips to the opposite side for a tilt below the centre', () => {
    const front = beamOf({ pan: 0.5, tilt: 0.7 }, 0, ranges);
    const back = beamOf({ pan: 0.5, tilt: 0.3 }, 0, ranges);
    expect(front?.reach).toBeCloseTo(back?.reach ?? -1, 6);
    expect(back?.angleDeg).toBeCloseTo(((front?.angleDeg ?? 0) + 180) % 360, 6);
  });

  it('fills in a missing tilt or pan', () => {
    expect(beamOf({ pan: 0.5, tilt: null }, 10, ranges)).toEqual({ angleDeg: 10, reach: 0.5 });
    expect(beamOf({ pan: null, tilt: 0.5 }, 10, ranges)?.angleDeg).toBeCloseTo(10, 6);
  });
});
