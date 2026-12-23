import { describe, expect, it } from 'vitest';
import {
  applyEffect,
  applyEffectArgs,
  chaseValue,
  effectCycles,
  effectEntryValue,
  shapeValue,
  waveformValue,
} from '../src/index.js';
import type { ProgramEffect } from '../src/index.js';

function fx(partial: Partial<ProgramEffect> = {}): ProgramEffect {
  const slots = partial.slots ?? Int32Array.of(0);
  return {
    id: 'fx',
    kind: 'waveform',
    waveform: 0,
    shape: 0,
    rate: { mode: 'hz', hz: 1 },
    size: 1,
    offset: 0,
    mode: 'absolute',
    duty: 0.5,
    fadeInSec: 0,
    fadeOutSec: 0,
    slots,
    phases: new Float32Array(slots.length),
    roles: new Uint8Array(slots.length),
    steps: 0,
    stepValues: new Float32Array(0),
    stepFade: 0,
    ...partial,
  };
}

const near = (a: number, b: number, digits = 6): void => {
  expect(a).toBeCloseTo(b, digits);
};

describe('effectCycles', () => {
  it('hz mode is seconds times hz, ignoring beats', () => {
    expect(effectCycles({ rate: { mode: 'hz', hz: 2 } }, 1.5, 99)).toBe(3);
  });
  it('tempo mode is beats times the multiplier, ignoring seconds', () => {
    expect(effectCycles({ rate: { mode: 'tempo', multiplier: 0.5 } }, 99, 3)).toBe(1.5);
    expect(effectCycles({ rate: { mode: 'tempo', multiplier: 4 } }, 99, 0.25)).toBe(1);
  });
});

describe('waveformValue', () => {
  it('sine starts at 0, peaks at half a cycle and wraps', () => {
    near(waveformValue(0, 0, 0.5), 0);
    near(waveformValue(0, 0.25, 0.5), 0.5);
    near(waveformValue(0, 0.5, 0.5), 1);
    near(waveformValue(0, 0.75, 0.5), 0.5);
    near(waveformValue(0, 1, 0.5), 0);
    near(waveformValue(0, 3.5, 0.5), 1);
    near(waveformValue(0, -0.5, 0.5), 1); // negative x wraps
  });

  it('triangle rises to 1 at half a cycle and falls back', () => {
    near(waveformValue(1, 0, 0.5), 0);
    near(waveformValue(1, 0.125, 0.5), 0.25);
    near(waveformValue(1, 0.5, 0.5), 1);
    near(waveformValue(1, 0.75, 0.5), 0.5);
    near(waveformValue(1, 0.875, 0.5), 0.25);
  });

  it('square is on for duty of the cycle', () => {
    expect(waveformValue(2, 0, 0.5)).toBe(1);
    expect(waveformValue(2, 0.49, 0.5)).toBe(1);
    expect(waveformValue(2, 0.5, 0.5)).toBe(0);
    expect(waveformValue(2, 0.99, 0.5)).toBe(0);
    expect(waveformValue(2, 0.2, 0.25)).toBe(1);
    expect(waveformValue(2, 0.3, 0.25)).toBe(0);
    expect(waveformValue(2, 0.3, 0)).toBe(0);
    expect(waveformValue(2, 0.99, 1)).toBe(1);
  });

  it('sawUp and sawDown are linear', () => {
    near(waveformValue(3, 0.25, 0.5), 0.25);
    near(waveformValue(3, 1.75, 0.5), 0.75);
    near(waveformValue(4, 0.25, 0.5), 0.75);
    near(waveformValue(4, 0, 0.5), 1);
  });

  it('ramp is a smoothstep saw', () => {
    near(waveformValue(5, 0, 0.5), 0);
    near(waveformValue(5, 0.25, 0.5), 0.15625);
    near(waveformValue(5, 0.5, 0.5), 0.5);
    near(waveformValue(5, 0.75, 0.5), 0.84375);
  });

  it('random holds one value per cycle, is deterministic and depends on cycle and seed', () => {
    const a = waveformValue(6, 0.1, 0.5, 3);
    expect(waveformValue(6, 0.9, 0.5, 3)).toBe(a); // same cycle: held
    expect(waveformValue(6, 0.1, 0.5, 3)).toBe(a); // deterministic
    expect(waveformValue(6, 1.1, 0.5, 3)).not.toBe(a); // next cycle
    expect(waveformValue(6, 0.1, 0.5, 4)).not.toBe(a); // other entry
    let min = 1;
    let max = 0;
    let sum = 0;
    const n = 4000;
    for (let i = 0; i < n; i++) {
      const v = waveformValue(6, i + 0.5, 0.5, 7);
      min = Math.min(min, v);
      max = Math.max(max, v);
      sum += v;
    }
    expect(min).toBeGreaterThanOrEqual(0);
    expect(max).toBeLessThan(1);
    expect(min).toBeLessThan(0.01);
    expect(max).toBeGreaterThan(0.99);
    near(sum / n, 0.5, 1);
  });

  it('step is a staircase with round(1 / duty) levels', () => {
    // duty 0.5 -> 2 steps: 0 then 1
    expect(waveformValue(7, 0.1, 0.5)).toBe(0);
    expect(waveformValue(7, 0.6, 0.5)).toBe(1);
    // duty 0.25 -> 4 steps: 0, 1/3, 2/3, 1
    near(waveformValue(7, 0.1, 0.25), 0);
    near(waveformValue(7, 0.3, 0.25), 1 / 3);
    near(waveformValue(7, 0.6, 0.25), 2 / 3);
    near(waveformValue(7, 0.9, 0.25), 1);
    // degenerate duties clamp to 2..64 steps
    expect(waveformValue(7, 0.6, 1)).toBe(1);
    near(waveformValue(7, 0.5, 0), 32 / 63);
  });
});

describe('shapeValue', () => {
  it('circle: pan cos, tilt sin', () => {
    near(shapeValue(0, 1, 0), 1);
    near(shapeValue(0, 2, 0), 0.5);
    near(shapeValue(0, 1, 0.25), 0.5);
    near(shapeValue(0, 2, 0.25), 1);
    near(shapeValue(0, 1, 0.5), 0);
    near(shapeValue(0, 2, 0.75), 0);
  });

  it('figure8: tilt runs at twice the pan frequency', () => {
    near(shapeValue(1, 1, 0.5), 0);
    near(shapeValue(1, 2, 0.125), 1);
    near(shapeValue(1, 2, 0.25), 0.5);
    near(shapeValue(1, 2, 0.375), 0);
  });

  it('panWave moves pan only, tiltWave tilt only', () => {
    near(shapeValue(2, 1, 0), 0);
    near(shapeValue(2, 1, 0.5), 1);
    near(shapeValue(2, 2, 0.3), 0.5);
    near(shapeValue(3, 2, 0), 0);
    near(shapeValue(3, 2, 0.5), 1);
    near(shapeValue(3, 1, 0.3), 0.5);
  });

  it('square walks the perimeter of the unit square', () => {
    const pan = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875].map((x) => shapeValue(4, 1, x));
    const tilt = [0, 0.125, 0.25, 0.375, 0.5, 0.625, 0.75, 0.875].map((x) => shapeValue(4, 2, x));
    pan.forEach((v, i) => {
      near(v, [0, 0.5, 1, 1, 1, 0.5, 0, 0][i] as number);
    });
    tilt.forEach((v, i) => {
      near(v, [0, 0, 0, 0.5, 1, 1, 1, 0.5][i] as number);
    });
  });

  it('a role that is not pan or tilt stays neutral', () => {
    expect(shapeValue(0, 0, 0.1)).toBe(0.5);
  });
});

describe('chaseValue', () => {
  // two entries, three steps
  const base = {
    steps: 3,
    stepValues: Float32Array.of(0.1, 0.2, 0.3, 0.6, 0.7, 0.8),
    duty: 1,
    stepFade: 0,
  };

  it('selects the step by position in the cycle, per entry', () => {
    near(chaseValue(base, 0, 0), 0.1);
    near(chaseValue(base, 0, 0.34), 0.2);
    near(chaseValue(base, 0, 0.99), 0.3);
    near(chaseValue(base, 1, 0.2), 0.6);
    near(chaseValue(base, 1, 0.5), 0.7);
    near(chaseValue(base, 1, 1.9), 0.8);
  });

  it('duty < 1 darkens the tail of every step', () => {
    const f = { ...base, duty: 0.5 };
    near(chaseValue(f, 0, 0.1), 0.1); // f = 0.3
    expect(chaseValue(f, 0, 0.2)).toBe(0); // f = 0.6
    near(chaseValue(f, 0, 0.34), 0.2); // new step, f = 0.02
  });

  it('stepFade crosses to the next step over the last fraction of each step', () => {
    const f = { ...base, stepFade: 0.5 };
    near(chaseValue(f, 0, 0.1), 0.1); // f = 0.3 < 0.5: held
    near(chaseValue(f, 0, 0.25), 0.15, 3); // f = 0.75: halfway through the fade 0.1 -> 0.2
    // the last step fades back to the first one
    near(chaseValue(f, 0, 0.9), 0.3 + (0.1 - 0.3) * 0.4, 3); // f = 0.7: 40% of the way
    // full fade is a continuous linear blend
    const full = { ...base, stepFade: 1 };
    near(chaseValue(full, 0, 0.5 / 3), 0.15);
  });

  it('no steps -> 0', () => {
    expect(chaseValue({ ...base, steps: 0 }, 0, 0.3)).toBe(0);
  });
});

describe('effectEntryValue / applyEffect', () => {
  it('relative adds offset + size * (g - 0.5) to the underlying value', () => {
    const e = fx({ mode: 'relative', size: 0.4, offset: 0.1 });
    // sine g = 0.5 at x = 0.25 -> delta = 0.1
    near(effectEntryValue(e, 0, 0.25, 0.5), 0.6);
    // g = 1 at x = 0.5 -> delta = 0.1 + 0.4 * 0.5 = 0.3
    near(effectEntryValue(e, 0, 0.5, 0.5), 0.8);
    // g = 0 at x = 0 -> delta = 0.1 - 0.2
    near(effectEntryValue(e, 0, 0, 0.5), 0.4);
  });

  it('absolute replaces the underlying value with offset + size * g', () => {
    const e = fx({ mode: 'absolute', size: 0.5, offset: 0.25, waveform: 3 });
    near(effectEntryValue(e, 0, 0.5, 0.9), 0.5);
    near(effectEntryValue(e, 0, 0, 0.9), 0.25);
  });

  it('clamps to 0..1', () => {
    const rel = fx({ mode: 'relative', size: 2, waveform: 3 });
    expect(effectEntryValue(rel, 0, 0.99, 0.9)).toBe(1);
    expect(effectEntryValue(rel, 0, 0.01, 0.1)).toBe(0);
    const abs = fx({ mode: 'absolute', size: 1, offset: 0.5, waveform: 3 });
    expect(effectEntryValue(abs, 0, 0.9, 0)).toBe(1);
  });

  it('adds the per-entry phase (cycles)', () => {
    const e = fx({
      slots: Int32Array.of(0, 1),
      phases: Float32Array.of(0, 0.5),
      waveform: 3,
      size: 1,
    });
    near(effectEntryValue(e, 0, 0.25, 0), 0.25);
    near(effectEntryValue(e, 1, 0.25, 0), 0.75);
  });

  it('shape effects use the entry role', () => {
    const e = fx({
      kind: 'shape',
      shape: 0,
      slots: Int32Array.of(0, 1),
      roles: Uint8Array.of(1, 2),
      mode: 'relative',
      size: 0.5,
    });
    // pan: g = 1 at x = 0 -> +size * 0.5
    near(effectEntryValue(e, 0, 0, 0.5), 0.75);
    near(effectEntryValue(e, 1, 0, 0.5), 0.5);
    near(effectEntryValue(e, 1, 0.25, 0.5), 0.75);
  });

  it('chase effects ignore size, offset and the underlying value', () => {
    const e = fx({
      kind: 'chase',
      size: 0.1,
      offset: 0.9,
      steps: 2,
      stepValues: Float32Array.of(0.2, 0.8),
      duty: 1,
    });
    near(effectEntryValue(e, 0, 0.1, 0.55), 0.2);
    near(effectEntryValue(e, 0, 0.6, 0.55), 0.8);
  });

  it('applyEffect blends toward the result by the fade level and leaves other slots alone', () => {
    const e = fx({
      slots: Int32Array.of(1, 3),
      phases: Float32Array.of(0, 0),
      mode: 'absolute',
      waveform: 3,
      size: 1,
    });
    const base = Float32Array.of(0.1, 0.2, 0.3, 0.4);
    const out = Float32Array.of(9, 9, 9, 9);
    applyEffect(e, 0.5, 1, base, out);
    expect(Array.from(out)).toEqual([9, 0.5, 9, 0.5]);
    applyEffect(e, 0.5, 0.5, base, out);
    near(out[1] as number, 0.2 + (0.5 - 0.2) * 0.5);
    near(out[3] as number, 0.4 + (0.5 - 0.4) * 0.5);
    applyEffect(e, 0.5, 0, base, out);
    near(out[1] as number, 0.2);
    near(out[3] as number, 0.4);
    applyEffect(e, 0.5, 7, base, out); // clamped to 1
    near(out[1] as number, 0.5);
  });

  it('applyEffect is bit-identical to effectEntryValue for every generator, shape and chase', () => {
    const n = 37;
    const slotIdx = Int32Array.from({ length: n }, (_, i) => i);
    const phases = Float32Array.from({ length: n }, (_, i) => (i * 0.173) % 1);
    const roles = Uint8Array.from({ length: n }, (_, i) => i % 3);
    const variants: Partial<ProgramEffect>[] = [];
    for (let w = 0; w < 8; w++) {
      for (const duty of [0.2, 0.5, 1]) variants.push({ kind: 'waveform', waveform: w as 0, duty });
    }
    for (let sh = 0; sh < 5; sh++) variants.push({ kind: 'shape', shape: sh as 0 });
    variants.push({
      kind: 'chase',
      steps: 3,
      stepValues: Float32Array.from({ length: n * 3 }, (_, i) => ((i * 7) % 10) / 10),
      duty: 0.8,
      stepFade: 0.4,
    });
    const base = Float32Array.from({ length: n }, (_, i) => (i % 11) / 10);
    for (const variant of variants) {
      for (const [mode, turns] of [
        ['relative', {}],
        ['absolute', {}],
        ['relative', { window: 0.31, waitLow: roles.map((x) => (x === 1 ? 1 : 0)) }],
        ['absolute', { window: 0.77, waitLow: roles.map((x) => (x === 1 ? 1 : 0)) }],
      ] as const) {
        const e = fx({
          slots: slotIdx,
          phases,
          roles,
          mode,
          size: 0.7,
          offset: 0.1,
          ...variant,
          ...turns,
        });
        for (const cycles of [0, 0.37, 2.9, 51.25]) {
          for (const level of [1, 0.4, 0]) {
            const out = new Float32Array(n);
            applyEffect(e, cycles, level, base, out);
            for (let k = 0; k < n; k++) {
              const b = base[k] as number;
              const r = effectEntryValue(e, k, cycles, b);
              expect(out[k]).toBe(Math.fround(level >= 1 ? r : b + (r - b) * level));
            }
          }
        }
      }
    }
  });

  it('applyEffect works in place', () => {
    const e = fx({ mode: 'relative', size: 0.2, waveform: 3 });
    const v = Float32Array.of(0.5);
    applyEffect(e, 0.75, 1, v, v);
    near(v[0] as number, 0.5 + 0.2 * 0.25, 5);
  });

  it('applyEffectArgs matches applyEffect and clamps the fade level', () => {
    const n = 20;
    const slotIdx = Int32Array.from({ length: n }, (_, i) => i);
    const phases = Float32Array.from({ length: n }, (_, i) => (i * 0.31) % 1);
    const e = fx({ slots: slotIdx, phases, mode: 'relative', size: 0.5, waveform: 0 });
    const base = Float32Array.from({ length: n }, (_, i) => (i % 5) / 5);
    const args = new Float64Array(2);
    for (const level of [-1, 0, 0.3, 1, 2]) {
      const a = new Float32Array(n);
      const b = new Float32Array(n);
      args[0] = 1.37;
      args[1] = level;
      applyEffect(e, 1.37, level, base, a);
      applyEffectArgs(e, args, base, b);
      expect(Array.from(b)).toEqual(Array.from(a));
    }
  });

  it('chase entries sharing a phase (RGB triples) are bit-identical to chaseValue', () => {
    const n = 30;
    const steps = 4;
    const slotIdx = Int32Array.from({ length: n }, (_, i) => i);
    const phases = Float32Array.from({ length: n }, (_, i) => (Math.floor(i / 3) * 0.137) % 1);
    const stepValues = Float32Array.from({ length: n * steps }, (_, i) => ((i * 5) % 7) / 6);
    for (const [duty, stepFade] of [
      [1, 0],
      [1, 0.5],
      [0.6, 0.3],
    ] as const) {
      const e = fx({ kind: 'chase', slots: slotIdx, phases, steps, stepValues, duty, stepFade });
      for (const cycles of [0, 0.41, 7.93]) {
        const out = new Float32Array(n);
        applyEffect(e, cycles, 1, new Float32Array(n), out);
        for (let k = 0; k < n; k++) {
          expect(out[k]).toBe(Math.fround(effectEntryValue(e, k, cycles, 0)));
        }
      }
    }
  });

  it('sine and circle use a table within 5e-6 of the true trigonometry', () => {
    let worst = 0;
    for (let i = 0; i < 20000; i++) {
      const x = i / 20000 + 3; // exercises the cycle index wrap too
      const p = x - Math.floor(x);
      worst = Math.max(
        worst,
        Math.abs(waveformValue(0, x, 0.5) - (0.5 - 0.5 * Math.cos(2 * Math.PI * p))),
        Math.abs(shapeValue(0, 1, x) - (0.5 + 0.5 * Math.cos(2 * Math.PI * p))),
        Math.abs(shapeValue(0, 2, x) - (0.5 + 0.5 * Math.sin(2 * Math.PI * p))),
        Math.abs(shapeValue(1, 2, x) - (0.5 + 0.5 * Math.sin(4 * Math.PI * p))),
      );
    }
    expect(worst).toBeLessThan(5e-6);
  });
});
