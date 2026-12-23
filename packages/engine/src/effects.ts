import { effectCycles } from '@beacon/core/fx-eval';
import type { ProgramEffect } from '@beacon/core';

/**
 * Runtime state of running effects (SPEC §6) and helpers to validate and remap compiled
 * {@link ProgramEffect}s. The value maths lives in `@beacon/core` (`fx-eval`), shared with the
 * web preview; this file only tracks *when* an effect runs and how far it has faded in or out.
 *
 * ## Lifecycle of one effect (an {@link FxState}, identified by `ProgramEffect.id`)
 *
 * - **start**: the effect was not running; `startMs` = now, the fade level goes 0 -> 1 over its
 *   fade-in time. `hz` effects begin at cycle 0 (tempo effects are locked to the global beat
 *   counter instead, see `TempoClock`).
 * - **anchor**: a caller may give the time and beat an effect counts from (a cuelist synced to
 *   its start, or a cue that restarts its effects). It then replaces the two rules above and the
 *   next one: the effect counts from the anchor, running or not.
 * - **continue**: the effect is already running (or still fading out) when a new cue/set also
 *   contains its id. It keeps running: no phase reset. When its definition changes (a different
 *   rate in the new cue) the start time is re-anchored so the elapsed cycles are unchanged, so
 *   even a rate change does not make the phase jump. A fade-out in progress turns around and
 *   fades back in from the current level.
 * - **stop**: the id is no longer wanted; the level fades 1 -> 0 over the fade-out time and the
 *   effect then dies (stops costing anything).
 *
 * Fades are linear in the level (`out = underlying + (effect - underlying) * level`).
 * All timestamps are frame-clock milliseconds.
 */

export class FxState {
  readonly id: string;
  /** Definition currently run; null before the first start. */
  def: ProgramEffect | null = null;
  /** Running (including fading out). A dead state costs nothing. */
  alive = false;
  /** Fade level at the last `advance` (0..1). */
  level = 0;
  /** Fade: `level` goes from `from` to `target` between `t0` and `t1`. */
  from = 0;
  target = 0;
  t0 = 0;
  t1 = 0;
  /** `hz` effects: elapsed seconds = (now - startMs) / 1000. */
  startMs = 0;
  /** `tempo` effects: elapsed beats = beat counter - beat0 (0 = locked to the shared beat). */
  beat0 = 0;
  /** Marks the states a set of effects asked for (see `FxSet.beginSync`). */
  wanted = 0;
  /**
   * Cuelist effects: the slots of `def` that the cuelist does not hold in any of its cues (the
   * engine merges those separately); resolved when the effect starts or continues.
   */
  outside: Int32Array | null = null;

  constructor(id: string) {
    this.id = id;
  }

  /** Fade level at time `t` (does not store it). */
  levelAt(t: number): number {
    if (t >= this.t1) return this.target;
    if (t <= this.t0) return this.from;
    return this.from + (this.target - this.from) * ((t - this.t0) / (this.t1 - this.t0));
  }
}

/** A set of effect states: one cuelist's pool (fixed ids) or the programmer's (grows on demand). */
export class FxSet {
  readonly states: FxState[] = [];
  /** Number of alive states. */
  aliveCount = 0;
  private epoch = 0;
  private readonly dynamic: boolean;

  /** `ids` preallocates one state per id (a cuelist); omit for a dynamic set (the programmer). */
  constructor(ids?: readonly string[]) {
    this.dynamic = ids === undefined;
    if (ids) for (const id of ids) this.states.push(new FxState(id));
  }

  /** State for `id`, created when the set is dynamic. */
  get(id: string): FxState | null {
    for (let i = 0; i < this.states.length; i++) {
      if ((this.states[i] as FxState).id === id) return this.states[i] as FxState;
    }
    if (!this.dynamic) return null;
    const state = new FxState(id);
    this.states.push(state);
    return state;
  }

  /** Start a sync: states passed to `begin` afterwards count as wanted until `endSync`. */
  beginSync(): void {
    this.epoch++;
  }

  /**
   * Make `state` run `def`: start it, or continue it (see the file comment). `fadeInMs` 0 =
   * full level at once. `beats` is the global beat counter (to preserve the phase of a
   * continuing effect whose rate changes).
   */
  begin(
    state: FxState,
    def: ProgramEffect,
    t: number,
    fadeInMs: number,
    snap: boolean,
    beats: number,
    anchorMs = Number.NaN,
    anchorBeat = 0,
  ): void {
    state.wanted = this.epoch;
    const anchored = !Number.isNaN(anchorMs);
    if (state.alive) {
      const old = state.def;
      if (!anchored && old !== null && def.rate.mode === 'hz') {
        // Keep the elapsed cycles: cycles = hz * (now - start) / 1000 stays the same.
        const cycles = effectCycles(old, (t - state.startMs) / 1000, beats - state.beat0);
        state.startMs = t - (cycles / def.rate.hz) * 1000;
      }
      state.def = def;
      if (anchored) {
        state.startMs = anchorMs;
        state.beat0 = anchorBeat;
      }
      if (state.target !== 1) this.retarget(state, 1, t, snap ? 0 : fadeInMs);
      return;
    }
    state.def = def;
    state.alive = true;
    this.aliveCount++;
    state.startMs = anchored ? anchorMs : t;
    state.beat0 = anchored ? anchorBeat : 0;
    state.level = 0;
    state.from = 0;
    state.target = 0;
    state.t0 = state.t1 = t;
    this.retarget(state, 1, t, snap ? 0 : fadeInMs);
  }

  /** Stop every alive state that was not `begin`-ed since `beginSync`. `fadeOutMs` per state. */
  endSync(t: number, fadeOutMsOf: (state: FxState) => number): void {
    for (let i = 0; i < this.states.length; i++) {
      const state = this.states[i] as FxState;
      if (state.alive && state.wanted !== this.epoch && state.target === 1) {
        this.stop(state, t, fadeOutMsOf(state));
      }
    }
  }

  /** Fade a state out over `fadeOutMs` (0 = stop at once). */
  stop(state: FxState, t: number, fadeOutMs: number): void {
    if (!state.alive) return;
    if (fadeOutMs <= 0) {
      this.kill(state);
      return;
    }
    this.retarget(state, 0, t, fadeOutMs);
  }

  /** Fade every running state out over `fadeOutMs`. */
  stopAll(t: number, fadeOutMs: number): void {
    for (let i = 0; i < this.states.length; i++) {
      const state = this.states[i] as FxState;
      if (state.alive && state.target === 1) this.stop(state, t, fadeOutMs);
    }
  }

  /** Stop everything immediately. */
  killAll(): void {
    for (let i = 0; i < this.states.length; i++) this.kill(this.states[i] as FxState);
  }

  kill(state: FxState): void {
    if (!state.alive) return;
    state.alive = false;
    state.level = 0;
    state.target = 0;
    this.aliveCount--;
  }

  private retarget(state: FxState, target: number, t: number, ms: number): void {
    const now = state.levelAt(t);
    state.from = now;
    state.target = target;
    state.t0 = t;
    state.t1 = t + ms;
    if (ms <= 0) state.level = target;
    else state.level = now;
  }

  /**
   * Update every alive state's `level` for frame time `t`; states that finished fading out die
   * (and, for a dynamic set, are removed). Returns the number of states that died.
   */
  advance(t: number): number {
    let died = 0;
    const states = this.states;
    for (let i = 0; i < states.length; i++) {
      const state = states[i] as FxState;
      if (!state.alive) continue;
      const level = state.levelAt(t);
      state.level = level;
      if (state.target === 0 && level <= 0) {
        this.kill(state);
        died++;
      }
    }
    if (died > 0 && this.dynamic) {
      let w = 0;
      for (let i = 0; i < states.length; i++) {
        const state = states[i] as FxState;
        if (state.alive) states[w++] = state;
      }
      states.length = w;
    }
    return died;
  }

  /** Copy running state of the same ids from another set (program reload). */
  carryFrom(other: FxSet): void {
    for (const from of other.states) {
      if (!from.alive) continue;
      const to = this.get(from.id);
      if (!to) continue;
      if (!to.alive) {
        to.alive = true;
        this.aliveCount++;
      }
      to.def = from.def;
      to.level = from.level;
      to.from = from.from;
      to.target = from.target;
      to.t0 = from.t0;
      to.t1 = from.t1;
      to.startMs = from.startMs;
      to.beat0 = from.beat0;
    }
  }
}

/** Throws a `RangeError` when `fx` cannot be evaluated safely against `slotCount` slots. */
export function validateEffect(fx: ProgramEffect, slotCount: number, where: string): void {
  const bad = (message: string): never => {
    throw new RangeError(`${where}: effect ${fx.id}: ${message}`);
  };
  if (fx.kind !== 'waveform' && fx.kind !== 'shape' && fx.kind !== 'chase') {
    bad(`unknown kind ${String(fx.kind)}`);
  }
  if (!(fx.waveform >= 0 && fx.waveform <= 7)) bad(`waveform ${fx.waveform} out of range`);
  if (!(fx.shape >= 0 && fx.shape <= 4)) bad(`shape ${fx.shape} out of range`);
  const rate = fx.rate as ProgramEffect['rate'] | undefined;
  if (rate?.mode === 'hz') {
    if (!(rate.hz > 0 && Number.isFinite(rate.hz))) bad('hz must be positive');
  } else if (rate?.mode === 'tempo') {
    if (!(rate.multiplier > 0 && Number.isFinite(rate.multiplier)))
      bad('multiplier must be positive');
  } else {
    bad('rate must be hz or tempo');
  }
  for (const [name, value] of [
    ['size', fx.size],
    ['offset', fx.offset],
    ['duty', fx.duty],
    ['stepFade', fx.stepFade],
  ] as const) {
    if (!Number.isFinite(value)) bad(`${name} must be finite`);
  }
  if (!(fx.fadeInSec >= 0) || !(fx.fadeOutSec >= 0)) bad('fade times must be >= 0');
  const n = fx.slots.length;
  if (fx.phases.length < n) bad('phases is shorter than slots');
  if (fx.roles.length < n) bad('roles is shorter than slots');
  if (fx.window !== undefined && !(fx.window > 0 && fx.window <= 1))
    bad('window must be in (0, 1]');
  if ((fx.window === undefined) !== (fx.waitLow === undefined)) bad('window needs waitLow');
  if (fx.waitLow !== undefined && fx.waitLow.length < n) bad('waitLow is shorter than slots');
  if (fx.kind === 'chase') {
    if (!Number.isInteger(fx.steps) || fx.steps < 1) bad('chase needs steps >= 1');
    if (fx.stepValues.length < n * fx.steps) bad('stepValues is shorter than slots * steps');
  }
  for (let k = 0; k < n; k++) {
    const s = fx.slots[k] as number;
    if (s < 0 || s >= slotCount) bad(`slot index ${s} out of range`);
  }
}

/**
 * Re-target an effect to another program's slot indexes. `mapSlot(oldIndex)` returns the new
 * index or -1 (the slot is gone: that entry is dropped together with its phase, role and chase
 * step values). Returns `fx` itself when nothing changes.
 */
export function remapEffect(fx: ProgramEffect, mapSlot: (slot: number) => number): ProgramEffect {
  const n = fx.slots.length;
  const mapped = new Int32Array(n);
  let same = true;
  let kept = 0;
  for (let k = 0; k < n; k++) {
    const s = mapSlot(fx.slots[k] as number);
    mapped[k] = s;
    if (s !== fx.slots[k]) same = false;
    if (s >= 0) kept++;
  }
  if (same) return fx;
  const slots = new Int32Array(kept);
  const phases = new Float32Array(kept);
  const roles = new Uint8Array(kept);
  const waitLow = fx.waitLow ? new Uint8Array(kept) : undefined;
  const steps = fx.steps;
  const stepValues = new Float32Array(fx.kind === 'chase' ? kept * steps : 0);
  let w = 0;
  for (let k = 0; k < n; k++) {
    const s = mapped[k] as number;
    if (s < 0) continue;
    slots[w] = s;
    phases[w] = fx.phases[k] as number;
    roles[w] = fx.roles[k] as number;
    if (waitLow) waitLow[w] = fx.waitLow?.[k] as number;
    if (fx.kind === 'chase') {
      for (let j = 0; j < steps; j++)
        stepValues[w * steps + j] = fx.stepValues[k * steps + j] as number;
    }
    w++;
  }
  return { ...fx, slots, phases, roles, stepValues, ...(waitLow ? { waitLow } : {}) };
}
