import type { ProgramEffect, ProgramWaveformId } from './types.js';

/**
 * The shared effect evaluator (SPEC §6): pure functions that turn a compiled {@link ProgramEffect}
 * plus time/tempo into slot values. The engine runs them every frame and the web 2D-plan preview
 * runs the very same code, so what you see is what is output.
 *
 * Every function here is allocation-free and reads no clock and no `Math.random`: the result is a
 * pure function of its arguments (the `random` waveform hashes the cycle index and the entry), so
 * a preview and the output agree to the bit.
 *
 * ## Time
 *
 * `x` is **cycles**: `x = effectCycles(fx, timeSec, beats) + fx.phases[entry]`. Only the
 * fractional part of `x` shapes the wave; the integer part is the cycle index (the `random`
 * waveform draws a new value per cycle index). `hz` effects advance `hz` cycles per second;
 * `tempo` effects advance `multiplier` cycles per beat.
 *
 * ## Generators (`g`, 0..1, `p` = fractional part of x)
 *
 * | id | waveform | g |
 * |---|---|---|
 * | 0 | sine | `0.5 - 0.5 cos(2πp)` (starts at 0, peaks at p = 0.5) |
 * | 1 | triangle | `p < 0.5 ? 2p : 2 - 2p` |
 * | 2 | square | `p < duty ? 1 : 0` |
 * | 3 | sawUp | `p` |
 * | 4 | sawDown | `1 - p` |
 * | 5 | ramp | smoothstep saw: `p² (3 - 2p)` (a sawUp with eased ends) |
 * | 6 | random | sample-and-hold: a new hash(cycleIndex, entry) value in [0, 1) every cycle |
 * | 7 | step | staircase over the cycle with `n = clamp(round(1 / duty), 2, 64)` equal steps: `floor(p n) / (n - 1)` (duty 0.5: 0, 1; duty 0.25: 0, 1/3, 2/3, 1) |
 *
 * ## Position shapes (pan role 1 / tilt role 2, `θ = 2π p`)
 *
 * | id | shape | pan | tilt |
 * |---|---|---|---|
 * | 0 | circle | `0.5 + 0.5 cos θ` | `0.5 + 0.5 sin θ` |
 * | 1 | figure8 | `0.5 + 0.5 cos θ` | `0.5 + 0.5 sin 2θ` |
 * | 2 | panWave | `0.5 - 0.5 cos θ` | `0.5` |
 * | 3 | tiltWave | `0.5` | `0.5 - 0.5 cos θ` |
 * | 4 | square | along the perimeter of the unit square, 4 equal edges: (0,0) → (1,0) → (1,1) → (0,1) → (0,0) | |
 *
 * ## Values
 *
 * `relative`: `result = clamp01(base + offset + size (g - 0.5))`. `absolute`:
 * `result = clamp01(offset + size g)`. Chase effects ignore `size`/`offset` (their step values are
 * already absolute, resolved per fixture). The **fade level** `L` (0..1) blends from the
 * underlying value toward the result: `out = base + (result - base) L`, so `L = 0` is exactly the
 * underlying value and `L = 1` the full effect.
 */

const TAU = Math.PI * 2;

export const WAVEFORM_SINE = 0;
export const WAVEFORM_TRIANGLE = 1;
export const WAVEFORM_SQUARE = 2;
export const WAVEFORM_SAW_UP = 3;
export const WAVEFORM_SAW_DOWN = 4;
export const WAVEFORM_RAMP = 5;
export const WAVEFORM_RANDOM = 6;
export const WAVEFORM_STEP = 7;

export const SHAPE_CIRCLE = 0;
export const SHAPE_FIGURE8 = 1;
export const SHAPE_PAN_WAVE = 2;
export const SHAPE_TILT_WAVE = 3;
export const SHAPE_SQUARE = 4;

/** Entry roles of `shape` effects (`ProgramEffect.roles`). */
export const ROLE_PAN = 1;
export const ROLE_TILT = 2;

/** Most steps the `step` waveform uses (duty below 1/64 still gives 64). */
const MAX_STEPS = 64;

/**
 * Elapsed cycles of an effect (without the per-entry phase): `timeSec * hz` in hz mode,
 * `beats * multiplier` in tempo mode. `timeSec` is wall time since the effect started and
 * `beats` the beat count since the beat origin (the engine passes its running beat counter so
 * tempo effects stay on the beat grid; a preview may pass beats since its own start).
 */
export function effectCycles(
  fx: Pick<ProgramEffect, 'rate'>,
  timeSec: number,
  beats: number,
): number {
  const rate = fx.rate;
  return rate.mode === 'hz' ? timeSec * rate.hz : beats * rate.multiplier;
}

/** Deterministic hash of two integers to [0, 1). */
function hash01(a: number, b: number): number {
  let h = Math.imul(a ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul((b + 0x7f4a7c15) | 0, 0xc2b2ae35);
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/**
 * Waveform generator output `g` in 0..1 at `x` cycles (see the table above). `duty` (0..1)
 * shapes `square` and `step`; `seed` (an integer, normally the entry index) decorrelates
 * `random` between entries.
 */
export function waveformValue(id: ProgramWaveformId, x: number, duty: number, seed = 0): number {
  const p = x - Math.floor(x);
  switch (id) {
    case WAVEFORM_SINE:
      return 0.5 - 0.5 * Math.cos(TAU * p);
    case WAVEFORM_TRIANGLE:
      return p < 0.5 ? 2 * p : 2 - 2 * p;
    case WAVEFORM_SQUARE:
      return p < duty ? 1 : 0;
    case WAVEFORM_SAW_UP:
      return p;
    case WAVEFORM_SAW_DOWN:
      return 1 - p;
    case WAVEFORM_RAMP:
      return p * p * (3 - 2 * p);
    case WAVEFORM_RANDOM:
      return hash01(Math.floor(x) | 0, seed | 0);
    case WAVEFORM_STEP: {
      const n = stepCount(duty);
      return Math.floor(p * n) / (n - 1);
    }
    default:
      return 0;
  }
}

/** Number of levels of the `step` waveform: `clamp(round(1 / duty), 2, 64)`. */
function stepCount(duty: number): number {
  const raw = duty > 0 ? Math.round(1 / duty) : MAX_STEPS;
  return raw < 2 ? 2 : raw > MAX_STEPS ? MAX_STEPS : raw;
}

/**
 * Position shape output in 0..1 at `x` cycles for one axis: `role` 1 = pan, 2 = tilt (any other
 * role gets the neutral 0.5).
 */
export function shapeValue(shape: ProgramEffect['shape'], role: number, x: number): number {
  const p = x - Math.floor(x);
  const pan = role === ROLE_PAN;
  if (!pan && role !== ROLE_TILT) return 0.5;
  switch (shape) {
    case SHAPE_CIRCLE:
      return pan ? 0.5 + 0.5 * Math.cos(TAU * p) : 0.5 + 0.5 * Math.sin(TAU * p);
    case SHAPE_FIGURE8:
      return pan ? 0.5 + 0.5 * Math.cos(TAU * p) : 0.5 + 0.5 * Math.sin(2 * TAU * p);
    case SHAPE_PAN_WAVE:
      return pan ? 0.5 - 0.5 * Math.cos(TAU * p) : 0.5;
    case SHAPE_TILT_WAVE:
      return pan ? 0.5 : 0.5 - 0.5 * Math.cos(TAU * p);
    case SHAPE_SQUARE: {
      const q = p * 4;
      const edge = Math.floor(q);
      const f = q - edge;
      if (pan) return edge === 0 ? f : edge === 1 ? 1 : edge === 2 ? 1 - f : 0;
      return edge === 0 ? 0 : edge === 1 ? f : edge === 2 ? 1 : 1 - f;
    }
    default:
      return 0.5;
  }
}

/**
 * Chase output for `entry` at `x` cycles: the absolute value (0..1) from
 * `fx.stepValues[entry * steps + step]`. The cycle is divided into `steps` equal intervals,
 * `f` is the position inside the current interval (0..1):
 *
 * - `duty` (< 1): the step is held while `f < duty`, then the entry is dark (0) for the rest of
 *   the interval. `duty >= 1` never goes dark.
 * - `stepFade` (> 0): over the last `stepFade` fraction of the interval (`f > 1 - stepFade`) the
 *   value crosses linearly to the next step's value (`stepFade` 1 = a continuous blend, 0 = snap).
 *   The dark gap of `duty` takes precedence over the blend.
 */
export function chaseValue(
  fx: Pick<ProgramEffect, 'steps' | 'stepValues' | 'duty' | 'stepFade'>,
  entry: number,
  x: number,
): number {
  const steps = fx.steps;
  if (steps <= 0) return 0;
  const p = x - Math.floor(x);
  const q = p * steps;
  let step = Math.floor(q);
  if (step >= steps) step = steps - 1;
  const f = q - step;
  if (fx.duty < 1 && f >= fx.duty) return 0;
  const row = entry * steps;
  const here = fx.stepValues[row + step] as number;
  const fade = fx.stepFade;
  if (fade > 0 && f > 1 - fade) {
    const next = fx.stepValues[row + (step + 1 === steps ? 0 : step + 1)] as number;
    return here + (next - here) * ((f - (1 - fade)) / fade);
  }
  return here;
}

/**
 * The full (fade level 1) effect result for one entry at `cycles` elapsed cycles (without the
 * entry's phase, which this adds), given the underlying value `base` of the entry's slot.
 * Clamped to 0..1. This is what {@link applyEffect} blends; the engine calls it directly because
 * it derives `base` per slot itself.
 */
export function effectEntryValue(
  fx: ProgramEffect,
  entry: number,
  cycles: number,
  base: number,
): number {
  const x = cycles + (fx.phases[entry] as number);
  let v: number;
  if (fx.kind === 'chase') {
    v = chaseValue(fx, entry, x);
  } else {
    const g =
      fx.kind === 'shape'
        ? shapeValue(fx.shape, fx.roles[entry] as number, x)
        : waveformValue(fx.waveform, x, fx.duty, entry);
    v = fx.mode === 'relative' ? base + fx.offset + fx.size * (g - 0.5) : fx.offset + fx.size * g;
  }
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

/** Generator scratch for {@link applyEffect}; grown on demand, fully overwritten by every call. */
let gen = new Float64Array(0);

/**
 * Fill `gen[k]` (k < n) with the generator output `g` of a waveform or shape effect. One tight
 * loop per generator with the maths inlined and the output stored straight into a typed array:
 * calling {@link waveformValue} per entry would make V8 box the fractional `x` and the result
 * (a heap object per entry per frame) whenever it does not inline the call. The formulas are
 * exactly those of `waveformValue` / `shapeValue`; the tests compare them bit for bit.
 */
function generate(fx: ProgramEffect, cycles: number, n: number): void {
  const phases = fx.phases;
  if (fx.kind === 'shape') {
    const roles = fx.roles;
    switch (fx.shape) {
      case SHAPE_CIRCLE:
        for (let k = 0; k < n; k++) {
          const x = cycles + (phases[k] as number);
          const th = TAU * (x - Math.floor(x));
          const role = roles[k] as number;
          gen[k] =
            role === ROLE_PAN
              ? 0.5 + 0.5 * Math.cos(th)
              : role === ROLE_TILT
                ? 0.5 + 0.5 * Math.sin(th)
                : 0.5;
        }
        return;
      case SHAPE_FIGURE8:
        for (let k = 0; k < n; k++) {
          const x = cycles + (phases[k] as number);
          const th = TAU * (x - Math.floor(x));
          const role = roles[k] as number;
          gen[k] =
            role === ROLE_PAN
              ? 0.5 + 0.5 * Math.cos(th)
              : role === ROLE_TILT
                ? 0.5 + 0.5 * Math.sin(2 * th)
                : 0.5;
        }
        return;
      case SHAPE_PAN_WAVE:
        for (let k = 0; k < n; k++) {
          const x = cycles + (phases[k] as number);
          gen[k] = roles[k] === ROLE_PAN ? 0.5 - 0.5 * Math.cos(TAU * (x - Math.floor(x))) : 0.5;
        }
        return;
      case SHAPE_TILT_WAVE:
        for (let k = 0; k < n; k++) {
          const x = cycles + (phases[k] as number);
          gen[k] = roles[k] === ROLE_TILT ? 0.5 - 0.5 * Math.cos(TAU * (x - Math.floor(x))) : 0.5;
        }
        return;
      case SHAPE_SQUARE:
        for (let k = 0; k < n; k++) {
          const x = cycles + (phases[k] as number);
          const q = (x - Math.floor(x)) * 4;
          const edge = Math.floor(q);
          const f = q - edge;
          const role = roles[k] as number;
          let g = 0.5;
          if (role === ROLE_PAN) g = edge === 0 ? f : edge === 1 ? 1 : edge === 2 ? 1 - f : 0;
          else if (role === ROLE_TILT) g = edge === 0 ? 0 : edge === 1 ? f : edge === 2 ? 1 : 1 - f;
          gen[k] = g;
        }
        return;
      default:
        gen.fill(0.5, 0, n);
        return;
    }
  }
  const duty = fx.duty;
  switch (fx.waveform) {
    case WAVEFORM_SINE:
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        gen[k] = 0.5 - 0.5 * Math.cos(TAU * (x - Math.floor(x)));
      }
      return;
    case WAVEFORM_TRIANGLE:
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        const p = x - Math.floor(x);
        gen[k] = p < 0.5 ? 2 * p : 2 - 2 * p;
      }
      return;
    case WAVEFORM_SQUARE:
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        gen[k] = x - Math.floor(x) < duty ? 1 : 0;
      }
      return;
    case WAVEFORM_SAW_UP:
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        gen[k] = x - Math.floor(x);
      }
      return;
    case WAVEFORM_SAW_DOWN:
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        gen[k] = 1 - (x - Math.floor(x));
      }
      return;
    case WAVEFORM_RAMP:
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        const p = x - Math.floor(x);
        gen[k] = p * p * (3 - 2 * p);
      }
      return;
    case WAVEFORM_RANDOM:
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        let h =
          Math.imul((Math.floor(x) | 0) ^ 0x9e3779b9, 0x85ebca6b) ^
          Math.imul((k + 0x7f4a7c15) | 0, 0xc2b2ae35);
        h ^= h >>> 16;
        h = Math.imul(h, 0x7feb352d);
        h ^= h >>> 15;
        h = Math.imul(h, 0x846ca68b);
        h ^= h >>> 16;
        gen[k] = (h >>> 0) / 4294967296;
      }
      return;
    case WAVEFORM_STEP: {
      const steps = stepCount(duty);
      const last = steps - 1;
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        gen[k] = Math.floor((x - Math.floor(x)) * steps) / last;
      }
      return;
    }
    default:
      gen.fill(0, 0, n);
  }
}

/**
 * Apply an effect to slot values. For every entry `k` (slot `s = fx.slots[k]`):
 * `out[s] = base[s] + (effectEntryValue(fx, k, cycles, base[s]) - base[s]) * fadeLevel`.
 * `base` and `out` are slot-indexed (the program's slot space); they may be the same array
 * (each output reads only its own slot). Slots the effect does not drive are not touched.
 * `fadeLevel` is clamped to 0..1.
 *
 * This is the hot path (the engine calls it once per running effect per frame): it allocates
 * nothing and runs one specialised loop per generator, bit-identical to
 * {@link effectEntryValue}. It uses a module-level scratch buffer that every call fully
 * overwrites (grown on first use of a larger effect), so it is not re-entrant, which is fine on
 * one thread.
 */
export function applyEffect(
  fx: ProgramEffect,
  cycles: number,
  fadeLevel: number,
  base: Float32Array,
  out: Float32Array,
): void {
  const level = fadeLevel < 0 ? 0 : fadeLevel > 1 ? 1 : fadeLevel;
  const slots = fx.slots;
  const n = slots.length;
  if (fx.kind === 'chase') {
    for (let k = 0; k < n; k++) {
      const s = slots[k] as number;
      const b = base[s] as number;
      let r = chaseValue(fx, k, cycles + (fx.phases[k] as number));
      r = r < 0 ? 0 : r > 1 ? 1 : r;
      out[s] = level >= 1 ? r : b + (r - b) * level;
    }
    return;
  }
  if (gen.length < n) gen = new Float64Array(n);
  generate(fx, cycles, n);
  const size = fx.size;
  const offset = fx.offset;
  if (fx.mode === 'relative') {
    for (let k = 0; k < n; k++) {
      const s = slots[k] as number;
      const b = base[s] as number;
      let r = b + offset + size * ((gen[k] as number) - 0.5);
      r = r < 0 ? 0 : r > 1 ? 1 : r;
      out[s] = level >= 1 ? r : b + (r - b) * level;
    }
  } else {
    for (let k = 0; k < n; k++) {
      const s = slots[k] as number;
      let r = offset + size * (gen[k] as number);
      r = r < 0 ? 0 : r > 1 ? 1 : r;
      const b = base[s] as number;
      out[s] = level >= 1 ? r : b + (r - b) * level;
    }
  }
}
