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
 * ## Trigonometry
 *
 * `cos`/`sin` of a fraction of a cycle (`sine`, `circle`, `figure8`, the wave shapes) come from a
 * 1024-point table with linear interpolation, not `Math.cos`: `Math.cos` costs about 20 ns per
 * call and the engine evaluates tens of thousands of entries per frame. The interpolation error
 * is at most `(2π/1024)² / 8 ≈ 4.7e-6` (before the 0.5 factor), far below one 16-bit DMX step
 * (1.5e-5) and far below anything visible, and the result is as deterministic as the table, so a
 * preview and the engine still agree to the bit. See {@link cosTurn} / {@link sinTurn}.
 *
 * ## Values
 *
 * See {@link applyEffect} for the engine's hot path.
 *
 * `relative`: `result = clamp01(base + offset + size (g - 0.5))`. `absolute`:
 * `result = clamp01(offset + size g)`. Chase effects ignore `size`/`offset` (their step values are
 * already absolute, resolved per fixture). The **fade level** `L` (0..1) blends from the
 * underlying value toward the result: `out = base + (result - base) L`, so `L = 0` is exactly the
 * underlying value and `L = 1` the full effect.
 *
 * ## Turns (Overlap)
 *
 * With `fx.window` and `fx.waitLow` an entry runs only while `p < window`, and goes through the whole wave
 * in that time (the generator gets `p / window` as its `p`). For the rest of the cycle it waits:
 * at the underlying value, or, for an entry flagged in `fx.waitLow`, at the low end of its swing
 * (`g = 0`). The `random` waveform draws one value per turn. An entry flagged 2 (pan and tilt)
 * waits at the underlying value and eases: over the first and the last {@link TURN_EASE} of its
 * turn the effect grows from nothing and shrinks back (smoothstep), so a mover does not jump.
 */

const TAU = Math.PI * 2;

/** Points per cycle of the sine table (a power of two so `p * N` is exact). */
const LUT_N = 1024;
const LUT_QUARTER = LUT_N / 4;
/**
 * `sin(2π i / LUT_N)` for `i` in `0..LUT_N + LUT_QUARTER + 1`: the extra quarter cycle (plus a
 * guard point for the interpolation) lets `cos` read the same table at `i + LUT_QUARTER`.
 */
const SIN_LUT = Float64Array.from({ length: LUT_N + LUT_QUARTER + 2 }, (_, i) =>
  Math.sin((TAU * i) / LUT_N),
);

/** `cos(2π p)` for `p` in `[0, 1)` by table interpolation (error < 5e-6). */
function cosTurn(p: number): number {
  const u = p * LUT_N;
  const i = u | 0;
  const a = SIN_LUT[i + LUT_QUARTER] as number;
  return a + ((SIN_LUT[i + LUT_QUARTER + 1] as number) - a) * (u - i);
}

/** `sin(2π p)` for `p` in `[0, 1)` by table interpolation (error < 5e-6). */
function sinTurn(p: number): number {
  const u = p * LUT_N;
  const i = u | 0;
  const a = SIN_LUT[i] as number;
  return a + ((SIN_LUT[i + 1] as number) - a) * (u - i);
}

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
      return 0.5 - 0.5 * cosTurn(p);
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
export function stepCount(duty: number): number {
  const raw = duty > 0 ? Math.round(1 / duty) : MAX_STEPS;
  return raw < 2 ? 2 : raw > MAX_STEPS ? MAX_STEPS : raw;
}

/** Fractional part of `2p` (the figure-8 tilt runs at twice the pan frequency). */
function twice(p: number): number {
  const q = p + p;
  return q - Math.floor(q);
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
      return pan ? 0.5 + 0.5 * cosTurn(p) : 0.5 + 0.5 * sinTurn(p);
    case SHAPE_FIGURE8:
      return pan ? 0.5 + 0.5 * cosTurn(p) : 0.5 + 0.5 * sinTurn(twice(p));
    case SHAPE_PAN_WAVE:
      return pan ? 0.5 - 0.5 * cosTurn(p) : 0.5;
    case SHAPE_TILT_WAVE:
      return pan ? 0.5 : 0.5 - 0.5 * cosTurn(p);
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

/** The largest float32 below 1: a turn never reaches the start of the next one. */
const BELOW_ONE = 1 - 2 ** -24;

/** The part of a turn that eases in, and the part that eases out. */
export const TURN_EASE = 0.25;

/** How much of the effect an easing entry shows at `turn` (0..1) of its turn. */
function turnWeight(turn: number): number {
  const u = turn < TURN_EASE ? turn / TURN_EASE : (1 - turn) / TURN_EASE;
  return u >= 1 ? 1 : u * u * (3 - 2 * u);
}

/**
 * Where in its turn an entry is (0..1, float32) at `x` cycles when a turn lasts `window` of the
 * cycle, or -1 while it waits.
 */
export function turnPosition(x: number, window: number): number {
  const p = x - Math.floor(x);
  if (p >= window) return -1;
  const q = Math.fround(p / window);
  return q >= 1 ? BELOW_ONE : q;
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
  let x = cycles + (fx.phases[entry] as number);
  let v: number;
  let weight = 1;
  if (fx.waitLow !== undefined) {
    const turn = turnPosition(x, fx.window as number);
    if (turn < 0) {
      if (fx.waitLow[entry] !== 1) return base < 0 ? 0 : base > 1 ? 1 : base;
      v = fx.mode === 'relative' ? base + fx.offset - fx.size * 0.5 : fx.offset;
      return v < 0 ? 0 : v > 1 ? 1 : v;
    }
    if (fx.kind !== 'waveform' || fx.waveform !== WAVEFORM_RANDOM) x = turn;
    if (fx.waitLow[entry] === 2) weight = turnWeight(turn);
  }
  if (fx.kind === 'chase') {
    v = chaseValue(fx, entry, x);
  } else {
    const g =
      fx.kind === 'shape'
        ? shapeValue(fx.shape, fx.roles[entry] as number, x)
        : waveformValue(fx.waveform, x, fx.duty, entry);
    v = fx.mode === 'relative' ? base + fx.offset + fx.size * (g - 0.5) : fx.offset + fx.size * g;
  }
  if (weight < 1) v = base + (v - base) * weight;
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
function generate(
  fx: ProgramEffect,
  args: Float64Array,
  phases: Float32Array,
  n: number,
  out: Float64Array,
): void {
  const cycles = args[0] as number;
  if (fx.kind === 'shape') {
    const roles = fx.roles;
    switch (fx.shape) {
      case SHAPE_CIRCLE:
        for (let k = 0; k < n; k++) {
          const x = cycles + (phases[k] as number);
          const u = (x - Math.floor(x)) * LUT_N;
          const i = u | 0;
          const role = roles[k] as number;
          if (role === ROLE_PAN) {
            const c = SIN_LUT[i + LUT_QUARTER] as number;
            out[k] = 0.5 + 0.5 * (c + ((SIN_LUT[i + LUT_QUARTER + 1] as number) - c) * (u - i));
          } else if (role === ROLE_TILT) {
            const c = SIN_LUT[i] as number;
            out[k] = 0.5 + 0.5 * (c + ((SIN_LUT[i + 1] as number) - c) * (u - i));
          } else {
            out[k] = 0.5;
          }
        }
        return;
      case SHAPE_FIGURE8:
        for (let k = 0; k < n; k++) {
          const x = cycles + (phases[k] as number);
          const p = x - Math.floor(x);
          const role = roles[k] as number;
          if (role === ROLE_PAN) {
            out[k] = 0.5 + 0.5 * cosTurn(p);
          } else if (role === ROLE_TILT) {
            out[k] = 0.5 + 0.5 * sinTurn(twice(p));
          } else {
            out[k] = 0.5;
          }
        }
        return;
      case SHAPE_PAN_WAVE:
        for (let k = 0; k < n; k++) {
          const x = cycles + (phases[k] as number);
          out[k] = roles[k] === ROLE_PAN ? 0.5 - 0.5 * cosTurn(x - Math.floor(x)) : 0.5;
        }
        return;
      case SHAPE_TILT_WAVE:
        for (let k = 0; k < n; k++) {
          const x = cycles + (phases[k] as number);
          out[k] = roles[k] === ROLE_TILT ? 0.5 - 0.5 * cosTurn(x - Math.floor(x)) : 0.5;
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
          out[k] = g;
        }
        return;
      default:
        out.fill(0.5, 0, n);
        return;
    }
  }
  const duty = fx.duty;
  switch (fx.waveform) {
    case WAVEFORM_SINE:
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        const u = (x - Math.floor(x)) * LUT_N;
        const i = u | 0;
        const c = SIN_LUT[i + LUT_QUARTER] as number;
        out[k] = 0.5 - 0.5 * (c + ((SIN_LUT[i + LUT_QUARTER + 1] as number) - c) * (u - i));
      }
      return;
    case WAVEFORM_TRIANGLE:
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        const p = x - Math.floor(x);
        out[k] = p < 0.5 ? 2 * p : 2 - 2 * p;
      }
      return;
    case WAVEFORM_SQUARE:
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        out[k] = x - Math.floor(x) < duty ? 1 : 0;
      }
      return;
    case WAVEFORM_SAW_UP:
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        out[k] = x - Math.floor(x);
      }
      return;
    case WAVEFORM_SAW_DOWN:
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        out[k] = 1 - (x - Math.floor(x));
      }
      return;
    case WAVEFORM_RAMP:
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        const p = x - Math.floor(x);
        out[k] = p * p * (3 - 2 * p);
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
        out[k] = (h >>> 0) / 4294967296;
      }
      return;
    case WAVEFORM_STEP: {
      const steps = stepCount(duty);
      const last = steps - 1;
      for (let k = 0; k < n; k++) {
        const x = cycles + (phases[k] as number);
        out[k] = Math.floor((x - Math.floor(x)) * steps) / last;
      }
      return;
    }
    default:
      out.fill(0, 0, n);
  }
}

/**
 * The chase loop of {@link applyEffect}: {@link chaseValue} with the per-effect constants
 * hoisted out of the entry loop (bit-identical results).
 */
function applyChase(
  fx: ProgramEffect,
  args: Float64Array,
  level: number,
  base: Float32Array,
  out: Float32Array,
): void {
  const cycles = args[0] as number;
  const slots = fx.slots;
  const phases = fx.phases;
  const n = slots.length;
  const steps = fx.steps;
  if (steps <= 0) {
    // Nothing to play: every entry is dark.
    for (let k = 0; k < n; k++) {
      const s = slots[k] as number;
      const b = base[s] as number;
      out[s] = level >= 1 ? 0 : b + (0 - b) * level;
    }
    return;
  }
  const values = fx.stepValues;
  const duty = fx.duty;
  const fade = fx.stepFade;
  const dark = duty < 1;
  const blend = fade > 0;
  const edge = 1 - fade;
  const last = steps - 1;
  // The entries of one fixture (an RGB triple) share their phase, so the position in the cycle
  // is worked out once per run of equal phases and reused (same arithmetic, same results).
  let prev = NaN;
  let step = 0;
  let lit = true;
  let mix = false;
  let weight = 0;
  let nextStep = 0;
  for (let k = 0; k < n; k++) {
    const phase = phases[k] as number;
    if (phase !== prev) {
      prev = phase;
      const x = cycles + phase;
      const q = (x - Math.floor(x)) * steps;
      step = Math.floor(q);
      if (step >= steps) step = last;
      const f = q - step;
      lit = !dark || f < duty;
      mix = blend && f > edge;
      weight = mix ? (f - edge) / fade : 0;
      nextStep = step === last ? 0 : step + 1;
    }
    let r = 0;
    if (lit) {
      const row = k * steps;
      r = values[row + step] as number;
      if (mix) {
        const next = values[row + nextStep] as number;
        r = r + (next - r) * weight;
      }
      r = r < 0 ? 0 : r > 1 ? 1 : r;
    }
    const s = slots[k] as number;
    out[s] = level >= 1 ? r : (base[s] as number) + (r - (base[s] as number)) * level;
  }
}

/**
 * `applyEffect` for the `sine` waveform and the `circle` shape, the two trigonometric effects
 * the engine runs on most rigs: generator and blend fused into one loop (no scratch buffer, one
 * pass over the entries) with the table lookup inlined. Same arithmetic as the generic path, so
 * the results are bit-identical.
 */
function applyTrig(
  fx: ProgramEffect,
  args: Float64Array,
  level: number,
  base: Float32Array,
  out: Float32Array,
): void {
  const cycles = args[0] as number;
  const slots = fx.slots;
  const phases = fx.phases;
  const n = slots.length;
  const size = fx.size;
  const offset = fx.offset;
  const relative = fx.mode === 'relative';
  const lut = SIN_LUT;
  if (fx.kind === 'waveform') {
    for (let k = 0; k < n; k++) {
      const x = cycles + (phases[k] as number);
      const u = (x - Math.floor(x)) * LUT_N;
      const i = u | 0;
      const c = lut[i + LUT_QUARTER] as number;
      const g = 0.5 - 0.5 * (c + ((lut[i + LUT_QUARTER + 1] as number) - c) * (u - i));
      const s = slots[k] as number;
      const b = base[s] as number;
      let r = relative ? b + offset + size * (g - 0.5) : offset + size * g;
      r = r < 0 ? 0 : r > 1 ? 1 : r;
      out[s] = level >= 1 ? r : b + (r - b) * level;
    }
    return;
  }
  const roles = fx.roles;
  for (let k = 0; k < n; k++) {
    const x = cycles + (phases[k] as number);
    const u = (x - Math.floor(x)) * LUT_N;
    const i = u | 0;
    const role = roles[k] as number;
    let g = 0.5;
    if (role === ROLE_PAN) {
      const c = lut[i + LUT_QUARTER] as number;
      g = 0.5 + 0.5 * (c + ((lut[i + LUT_QUARTER + 1] as number) - c) * (u - i));
    } else if (role === ROLE_TILT) {
      const c = lut[i] as number;
      g = 0.5 + 0.5 * (c + ((lut[i + 1] as number) - c) * (u - i));
    }
    const s = slots[k] as number;
    const b = base[s] as number;
    let r = relative ? b + offset + size * (g - 0.5) : offset + size * g;
    r = r < 0 ? 0 : r > 1 ? 1 : r;
    out[s] = level >= 1 ? r : b + (r - b) * level;
  }
}

/** Where in its turn every entry is, -1 while it waits (scratch of {@link applyTurns}). */
let turnAt = new Float32Array(0);
/** Zero elapsed cycles: the turn positions already hold the time. */
const NO_CYCLES = new Float64Array(2);

/**
 * `applyEffect` for effects whose fixtures take turns (`window` < 1): works out where in its turn
 * each entry is, runs the normal generator on that, and leaves waiting entries at the underlying
 * value (or the low end of their swing). Bit-identical to {@link effectEntryValue}.
 */
function applyTurns(
  fx: ProgramEffect,
  args: Float64Array,
  level: number,
  base: Float32Array,
  out: Float32Array,
): void {
  const cycles = args[0] as number;
  // Read here, not passed in: a fractional argument would be boxed on every call.
  const window = fx.window as number;
  const { slots, phases, size, offset, waitLow } = fx;
  const n = slots.length;
  if (turnAt.length < n) turnAt = new Float32Array(n);
  const at = turnAt;
  for (let k = 0; k < n; k++) {
    // `turnPosition`, written out so that no fractional number is boxed.
    const x = cycles + (phases[k] as number);
    const p = x - Math.floor(x);
    if (p >= window) at[k] = -1;
    else {
      const q = Math.fround(p / window);
      at[k] = q >= 1 ? BELOW_ONE : q;
    }
  }
  const chase = fx.kind === 'chase';
  if (gen.length < n) gen = new Float64Array(n);
  const g = gen;
  if (!chase) {
    if (fx.kind === 'waveform' && fx.waveform === WAVEFORM_RANDOM) generate(fx, args, phases, n, g);
    else generate(fx, NO_CYCLES, at, n, g);
  }
  const relative = fx.mode === 'relative';
  const { steps, stepValues, duty, stepFade } = fx;
  const edge = 1 - stepFade;
  for (let k = 0; k < n; k++) {
    const s = slots[k] as number;
    const b = base[s] as number;
    const turn = at[k] as number;
    let r: number;
    if (turn < 0) {
      if (waitLow === undefined || waitLow[k] !== 1) r = b;
      else r = relative ? b + offset - size * 0.5 : offset;
    } else if (chase) {
      // `chaseValue`, written out for the same reason.
      r = 0;
      if (steps > 0) {
        const q = turn * steps;
        let step = Math.floor(q);
        if (step >= steps) step = steps - 1;
        const f = q - step;
        if (duty >= 1 || f < duty) {
          const row = k * steps;
          r = stepValues[row + step] as number;
          if (stepFade > 0 && f > edge) {
            const next = stepValues[row + (step + 1 === steps ? 0 : step + 1)] as number;
            r = r + (next - r) * ((f - edge) / stepFade);
          }
        }
      }
    } else {
      r = relative
        ? b + offset + size * ((g[k] as number) - 0.5)
        : offset + size * (g[k] as number);
    }
    if (turn >= 0 && waitLow !== undefined && waitLow[k] === 2) {
      // `turnWeight`, written out for the same reason.
      const u = turn < TURN_EASE ? turn / TURN_EASE : (1 - turn) / TURN_EASE;
      if (u < 1) r = b + (r - b) * (u * u * (3 - 2 * u));
    }
    r = r < 0 ? 0 : r > 1 ? 1 : r;
    out[s] = level >= 1 ? r : b + (r - b) * level;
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
  scratchArgs[0] = cycles;
  scratchArgs[1] = fadeLevel;
  applyEffectArgs(fx, scratchArgs, base, out);
}

/** Argument block of {@link applyEffect}'s forwarding call. */
const scratchArgs = new Float64Array(2);

/**
 * {@link applyEffect} for callers on a per-frame hot path: `args[0]` is the elapsed cycles and
 * `args[1]` the fade level, passed in a caller-owned `Float64Array` instead of as arguments.
 * V8 boxes a fractional `number` passed to a call it does not inline (a 16-byte heap number per
 * argument), so evaluating a few hundred effects per second through `applyEffect` allocates
 * garbage; this entry point keeps the frame loop at exactly zero allocation. Same results.
 */
export function applyEffectArgs(
  fx: ProgramEffect,
  args: Float64Array,
  base: Float32Array,
  out: Float32Array,
): void {
  const fadeLevel = args[1] as number;
  const level = fadeLevel < 0 ? 0 : fadeLevel > 1 ? 1 : fadeLevel;
  const slots = fx.slots;
  const n = slots.length;
  // Not a test of `fx.window`: reading a number that may be missing boxes it on every call.
  if (fx.waitLow !== undefined) {
    applyTurns(fx, args, level, base, out);
    return;
  }
  if (fx.kind === 'chase') {
    applyChase(fx, args, level, base, out);
    return;
  }
  if (
    (fx.kind === 'waveform' && fx.waveform === WAVEFORM_SINE) ||
    (fx.kind === 'shape' && fx.shape === SHAPE_CIRCLE)
  ) {
    applyTrig(fx, args, level, base, out);
    return;
  }
  if (gen.length < n) gen = new Float64Array(n);
  const g = gen;
  generate(fx, args, fx.phases, n, g);
  const size = fx.size;
  const offset = fx.offset;
  if (fx.mode === 'relative') {
    for (let k = 0; k < n; k++) {
      const s = slots[k] as number;
      const b = base[s] as number;
      let r = b + offset + size * ((g[k] as number) - 0.5);
      r = r < 0 ? 0 : r > 1 ? 1 : r;
      out[s] = level >= 1 ? r : b + (r - b) * level;
    }
  } else {
    for (let k = 0; k < n; k++) {
      const s = slots[k] as number;
      let r = offset + size * (g[k] as number);
      r = r < 0 ? 0 : r > 1 ? 1 : r;
      const b = base[s] as number;
      out[s] = level >= 1 ? r : b + (r - b) * level;
    }
  }
}
