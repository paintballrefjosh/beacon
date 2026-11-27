import { describe, expect, it } from 'vitest';
import { degreeStep } from '../src/panels/programmer/position.js';
import {
  WHEEL_IDLE_MS,
  createWheelAccumulator,
  nudgeSize,
  nudged,
  wheelPixels,
} from '../src/lib/nudge.js';

/** Nudging with the wheel and the arrow keys: step sizes, modifiers and wheel accumulation. */

describe('nudgeSize', () => {
  it('is the step, a tenth with Shift and ten times with Ctrl', () => {
    expect(nudgeSize(0.01)).toBe(0.01);
    expect(nudgeSize(0.01, { shiftKey: true })).toBeCloseTo(0.001, 12);
    expect(nudgeSize(0.01, { ctrlKey: true })).toBeCloseTo(0.1, 12);
    expect(nudgeSize(0.01, { shiftKey: true, ctrlKey: true })).toBeCloseTo(0.1, 12);
  });
});

describe('nudged', () => {
  it('moves by whole steps and clamps to 0..1', () => {
    expect(nudged(0.5, 1, 0.01)).toBe(0.51);
    expect(nudged(0.5, -3, 0.01)).toBe(0.47);
    expect(nudged(0.995, 1, 0.01)).toBe(1);
    expect(nudged(0.004, -1, 0.01)).toBe(0);
  });

  it('does not drift over many nudges', () => {
    let value = 0;
    for (let i = 0; i < 30; i++) value = nudged(value, 1, 0.01);
    expect(value).toBe(0.3);
    for (let i = 0; i < 7; i++) value = nudged(value, 1, 0.01, { shiftKey: true });
    expect(value).toBe(0.307);
  });

  it('fine is 0.1 % and coarse is 10 % of a fader', () => {
    expect(nudged(0.5, 1, 0.01, { shiftKey: true })).toBe(0.501);
    expect(nudged(0.5, 1, 0.01, { ctrlKey: true })).toBe(0.6);
    expect(nudged(0.5, -1, 0.01, { ctrlKey: true })).toBe(0.4);
  });
});

describe('degreeStep', () => {
  it('is one degree of the profiles travel when they all agree', () => {
    expect(degreeStep([540, 540])).toBeCloseTo(1 / 540, 12);
    expect(degreeStep([270])).toBeCloseTo(1 / 270, 12);
  });

  it('falls back to 1 % when a travel is unknown or the fixtures differ', () => {
    expect(degreeStep([])).toBe(0.01);
    expect(degreeStep([540, undefined])).toBe(0.01);
    expect(degreeStep([540, 270])).toBe(0.01);
  });
});

describe('wheelPixels', () => {
  it('reads pixels, lines and pages', () => {
    expect(wheelPixels({ deltaX: 0, deltaY: -100, deltaMode: 0 })).toBe(-100);
    expect(wheelPixels({ deltaX: 0, deltaY: 3, deltaMode: 1 })).toBe(120);
    expect(wheelPixels({ deltaX: 0, deltaY: 1, deltaMode: 2 })).toBe(800);
  });

  it('follows the horizontal delta browsers produce for Shift plus the wheel', () => {
    expect(wheelPixels({ deltaX: -100, deltaY: 0, deltaMode: 0, shiftKey: true })).toBe(-100);
  });
});

describe('wheel accumulator', () => {
  const tick = (deltaY: number, deltaMode = 0) => ({ deltaX: 0, deltaY, deltaMode });

  it('one mouse notch is one nudge, up is more', () => {
    const wheel = createWheelAccumulator();
    expect(wheel.push(tick(-100), 0)).toBe(1);
    expect(wheel.push(tick(100), 10)).toBe(-1);
    expect(wheel.push(tick(-100), 20)).toBe(1);
  });

  it('a fast spin makes several nudges at once', () => {
    expect(createWheelAccumulator().push(tick(-300), 0)).toBe(3);
  });

  it('a trackpad adds small movements up and keeps the remainder', () => {
    const wheel = createWheelAccumulator();
    const counts = [0, 10, 20, 30, 40, 50].map((at) => wheel.push(tick(-40), at));
    // 6 x 40 px = 240 px: two nudges, 40 px left over.
    expect(counts.reduce((a, b) => a + b, 0)).toBe(2);
    expect(wheel.push(tick(-60), 60)).toBe(1);
  });

  it('Firefox line mode: one notch of 3 lines is a nudge', () => {
    expect(createWheelAccumulator().push(tick(-3, 1), 0)).toBe(1);
  });

  it('a pause or a change of direction drops a leftover part-step', () => {
    const wheel = createWheelAccumulator();
    expect(wheel.push(tick(-60), 0)).toBe(0);
    expect(wheel.push(tick(-60), WHEEL_IDLE_MS + 50)).toBe(0);
    expect(wheel.push(tick(-40), WHEEL_IDLE_MS + 60)).toBe(1);
    const other = createWheelAccumulator();
    expect(other.push(tick(-60), 0)).toBe(0);
    expect(other.push(tick(60), 10)).toBe(0);
    expect(other.push(tick(30), 20)).toBe(0);
    expect(other.push(tick(20), 30)).toBe(-1);
  });
});
