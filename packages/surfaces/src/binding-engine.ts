import type {
  Binding,
  BindingArgs,
  BindingDraft,
  BindingInput,
  LearnTarget,
  RelativeMode,
  Surface,
  SurfaceActor,
  SurfaceId,
} from '@beacon/core';
import type { SurfaceInputEvent } from './input-event.js';
import { oscPatternMatches } from './osc.js';

/**
 * The binding engine: turns normalized control events into command dispatches (SPEC §12.1).
 *
 * Pure logic. Time comes from an injectable {@link Scheduler}; the current value of a command's
 * target (for soft takeover) and the current on/off state (for toggles) come from callbacks.
 * Dispatches carry `cuelistNumber` as written in the binding: the server resolves it to a
 * `cuelistId` against the open show (see `resolveCuelistArgs`) before running the command.
 *
 * ## Behaviours
 *
 * - **trigger**: fires once per press. A press is a rising edge (value crosses above 0.5);
 *   releases never fire and the control must be released before it can fire again. Controls
 *   with no release (program change, OSC messages without a value) fire on every event.
 *
 * - **toggle**: every press alternates between two states, starting with "on". The "on"
 *   press runs `command` with `args`. The "off" press runs `options.offCommand ?? command`
 *   with `args` shallow-merged with `options.offArgs` (so `args: {cuelistNumber: 2, level: 1}`
 *   plus `offArgs: {level: 0}` toggles a master between 1 and 0). With neither option both
 *   presses run the same thing (right for commands that toggle by themselves, such as
 *   `master.blackout.toggle`). If `getToggleState` knows the real state, the press goes to the
 *   opposite of it, so a toggle stays right when something else changed the target.
 *
 * - **fader**: the 0..1 position is mapped to `min..max` (default 0..1; `invert` flips it) and
 *   written to `args[levelArg]` (default `level`; dotted paths reach nested values). With
 *   `pickup` the fader is ignored until it reaches the current value of the target (within
 *   `pickupTolerance`) or crosses it, so a stale fader position cannot make the level jump;
 *   it drops out of control again when the target is changed elsewhere (more than
 *   `pickupRearmMs` after our own last write). Dispatches are limited to one per
 *   `faderIntervalMs` (20 ms) per binding: the first goes out at once, those arriving inside
 *   the window collapse to the latest value, which is delivered through `onDeferred`.
 *
 * - **relative**: encoder ticks are decoded per `relativeMode` (`twos-complement`: 1..63 up,
 *   127..65 down; `sign-bit`: bit 6 is the sign, 1..63 up, 65..127 down; `binary-offset`:
 *   64 is zero, 65.. up, ..63 down; OSC/keys use the number as the tick count), multiplied by
 *   `sensitivity` (default 0.01) and written to `args[levelArg]` (default `delta`). Deltas that
 *   arrive inside the coalescing window are summed.
 *
 * ## Learn
 *
 * `arm(surfaceId, target)`: the next control event with a non-zero value on that surface
 * returns a `learned` output holding a new binding draft (and nothing is dispatched; events
 * from that surface are swallowed while armed).
 */

/** Time source and timers, injectable for tests. */
export interface Scheduler {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

interface GlobalTimers {
  setTimeout?: (callback: () => void, ms: number) => unknown;
  clearTimeout?: (handle: unknown) => void;
}

/** `Date.now` plus the global timers (Node and browsers). */
export function defaultScheduler(): Scheduler {
  const g = globalThis as unknown as GlobalTimers;
  return {
    now: () => Date.now(),
    setTimeout: (callback, ms) => g.setTimeout?.(callback, ms),
    clearTimeout: (handle) => g.clearTimeout?.(handle),
  };
}

export interface BindingDispatch {
  type: 'dispatch';
  surfaceId: SurfaceId;
  bindingId: Binding['id'];
  command: string;
  /** Plain JSON; `cuelistNumber` is still a number (not yet resolved to a cuelistId). */
  args: BindingArgs;
  behavior: Binding['behavior'];
  /** Who to run the command as. */
  actor: SurfaceActor;
}

export interface LearnedBinding {
  type: 'learned';
  surfaceId: SurfaceId;
  binding: BindingDraft;
}

export type BindingEngineOutput = BindingDispatch | LearnedBinding;

export interface BindingEngineOptions {
  scheduler?: Scheduler;
  /** Receives fader/relative dispatches that were held back by the coalescing window. */
  onDeferred?: (dispatch: BindingDispatch) => void;
  /** Minimum time between dispatches of one fader/encoder binding. Default 20 ms. */
  faderIntervalMs?: number;
  /**
   * The current value of a fader binding's target argument, in command units (e.g. the cuelist's
   * master for `cuelist.setMaster`); `undefined` when unknown. Needed for `options.pickup`.
   */
  getCurrentValue?: (binding: Binding) => number | undefined;
  /** The real on/off state of a toggle binding's target, if known. */
  getToggleState?: (binding: Binding) => boolean | undefined;
  /** Soft takeover: how close (0..1) counts as "reached". Default 0.03. */
  pickupTolerance?: number;
  /** Soft takeover: how long after our own write an external change drops control. Default 750 ms. */
  pickupRearmMs?: number;
}

interface BindingState {
  down: boolean;
  on: boolean;
  // fader / relative
  lastAt: number;
  pending: number | undefined;
  timer: unknown;
  // pickup
  pickedUp: boolean;
  lastInput: number | undefined;
  lastSentIn: number | undefined;
  lastSentAt: number;
}

function freshState(): BindingState {
  return {
    down: false,
    on: false,
    lastAt: Number.NEGATIVE_INFINITY,
    pending: undefined,
    timer: undefined,
    pickedUp: false,
    lastInput: undefined,
    lastSentIn: undefined,
    lastSentAt: Number.NEGATIVE_INFINITY,
  };
}

/** Decode a relative-encoder byte into signed ticks. */
export function decodeRelative(raw: number, mode: RelativeMode): number {
  const v = Math.round(raw) & 0x7f;
  switch (mode) {
    case 'twos-complement':
      return v < 64 ? v : v - 128;
    case 'sign-bit':
      return v & 0x40 ? -(v & 0x3f) : v;
    case 'binary-offset':
      return v - 64;
  }
}

function cloneJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v: unknown) => cloneJson(v)) as T;
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = cloneJson(v);
    return out as T;
  }
  return value;
}

/** Copy `args` with `value` written at the dotted `path`. */
export function setArgPath(args: BindingArgs, path: string, value: number): BindingArgs {
  const out = cloneJson(args) as Record<string, unknown>;
  const keys = path.split('.');
  let target = out;
  for (const key of keys.slice(0, -1)) {
    const next = target[key];
    if (next === null || typeof next !== 'object' || Array.isArray(next)) target[key] = {};
    target = target[key] as Record<string, unknown>;
  }
  target[keys[keys.length - 1] as string] = value;
  return out as BindingArgs;
}

function inputMatches(input: BindingInput, event: SurfaceInputEvent): boolean {
  if (input.kind === 'midi-note-off') {
    // A note-off (or note-on at velocity 0) of that note: the event is a note release.
    if (event.kind !== 'midi-note' || event.raw !== 0) return false;
    if (input.channel !== undefined && event.channel !== input.channel) return false;
    return input.number === event.number;
  }
  if (input.kind !== event.kind) return false;
  if (input.channel !== undefined && event.channel !== input.channel) return false;
  switch (input.kind) {
    case 'midi-note':
    case 'midi-cc':
    case 'midi-program':
      return input.number === event.number;
    case 'midi-pitchbend':
      return true;
    case 'osc': {
      const bound = input.address ?? '';
      const sent = event.address ?? '';
      // A sender may address several controls with a pattern; a binding may itself be a pattern.
      return bound === sent || oscPatternMatches(sent, bound) || oscPatternMatches(bound, sent);
    }
    case 'key':
      return input.address === event.address;
  }
}

export class BindingEngine {
  private readonly scheduler: Scheduler;
  private readonly intervalMs: number;
  private readonly tolerance: number;
  private readonly rearmMs: number;
  private bySurface = new Map<string, Binding[]>();
  private states = new Map<string, BindingState>();
  private surfaces = new Map<string, Pick<Surface, 'name' | 'enabled'>>();
  private armed = new Map<string, LearnTarget>();

  private readonly options: BindingEngineOptions;

  constructor(options: BindingEngineOptions = {}) {
    this.options = options;
    this.scheduler = options.scheduler ?? defaultScheduler();
    this.intervalMs = options.faderIntervalMs ?? 20;
    this.tolerance = options.pickupTolerance ?? 0.03;
    this.rearmMs = options.pickupRearmMs ?? 750;
  }

  /** Replace the bindings. State (toggles, pickup) of bindings that still exist is kept. */
  setBindings(bindings: readonly Binding[]): void {
    this.bySurface = new Map();
    const live = new Set<string>();
    for (const binding of bindings) {
      live.add(binding.id);
      const list = this.bySurface.get(binding.surfaceId) ?? [];
      list.push(binding);
      this.bySurface.set(binding.surfaceId, list);
    }
    for (const [id, state] of this.states) {
      if (!live.has(id)) {
        if (state.timer !== undefined) this.scheduler.clearTimeout(state.timer);
        this.states.delete(id);
      }
    }
  }

  /**
   * Surface names (for the actor's display name) and `enabled` flags. Events from a surface
   * that is listed as disabled are ignored.
   */
  setSurfaces(surfaces: readonly Pick<Surface, 'id' | 'name' | 'enabled'>[]): void {
    this.surfaces = new Map(surfaces.map((s) => [s.id, { name: s.name, enabled: s.enabled }]));
  }

  /** Make every fader with `pickup` wait for the physical fader again (e.g. after a show change). */
  resetPickup(bindingId?: string): void {
    for (const [id, state] of this.states) {
      if (bindingId === undefined || id === bindingId) {
        state.pickedUp = false;
        state.lastInput = undefined;
      }
    }
  }

  /** Arm MIDI/OSC learn: the next control event on `surfaceId` becomes a binding for `target`. */
  arm(surfaceId: SurfaceId, target: LearnTarget): void {
    this.armed.set(surfaceId, target);
  }

  /** Disarm; returns whether it was armed. */
  cancelLearn(surfaceId: string): boolean {
    return this.armed.delete(surfaceId);
  }

  isArmed(surfaceId: string): boolean {
    return this.armed.has(surfaceId);
  }

  /** Deliver every held-back fader/encoder dispatch now. */
  flush(): void {
    for (const [id, state] of this.states) this.flushBinding(id, state);
  }

  /** Cancel timers and forget everything. */
  dispose(): void {
    for (const state of this.states.values()) {
      if (state.timer !== undefined) this.scheduler.clearTimeout(state.timer);
    }
    this.states.clear();
    this.bySurface.clear();
    this.armed.clear();
  }

  /** Process one control event. Returns what can be dispatched right now. */
  handle(event: SurfaceInputEvent): BindingEngineOutput[] {
    if (this.surfaces.get(event.surfaceId)?.enabled === false) return [];

    const target = this.armed.get(event.surfaceId);
    if (target) {
      // Releases and zero positions do not count, except a note-off: a press would have been
      // learned from its note-on, so a note-off on its own is what the sender sends (show
      // software such as ProPresenter can send just a note-off).
      const button = target.behavior === 'trigger' || target.behavior === 'toggle';
      if (event.raw === 0 && !(button && event.kind === 'midi-note')) return [];
      this.armed.delete(event.surfaceId);
      return [
        {
          type: 'learned',
          surfaceId: event.surfaceId as SurfaceId,
          binding: this.learn(event, target),
        },
      ];
    }

    const out: BindingEngineOutput[] = [];
    for (const binding of this.bySurface.get(event.surfaceId) ?? []) {
      if (!inputMatches(binding.input, event)) continue;
      // A note-off control is pressed each time the note-off arrives.
      const input: SurfaceInputEvent =
        binding.input.kind === 'midi-note-off'
          ? { ...event, value: 1, raw: 127, momentary: true }
          : event;
      const state = this.stateOf(binding.id);
      switch (binding.behavior) {
        case 'trigger':
          this.onTrigger(binding, state, input, out);
          break;
        case 'toggle':
          this.onToggle(binding, state, input, out);
          break;
        case 'fader':
          this.onFader(binding, state, input, out);
          break;
        case 'relative':
          this.onRelative(binding, state, input, out);
          break;
      }
    }
    return out;
  }

  // ---- behaviours -----------------------------------------------------------------------

  /** True when this event is a new press (and records the control's up/down state). */
  private pressed(state: BindingState, event: SurfaceInputEvent): boolean {
    if (event.momentary) return true;
    const down = event.value > 0.5;
    const edge = down && !state.down;
    state.down = down;
    return edge;
  }

  private onTrigger(
    binding: Binding,
    state: BindingState,
    event: SurfaceInputEvent,
    out: BindingEngineOutput[],
  ): void {
    if (this.pressed(state, event)) out.push(this.dispatch(binding, binding.command, binding.args));
  }

  private onToggle(
    binding: Binding,
    state: BindingState,
    event: SurfaceInputEvent,
    out: BindingEngineOutput[],
  ): void {
    if (!this.pressed(state, event)) return;
    const known = this.options.getToggleState?.(binding);
    const next = !(known ?? state.on);
    state.on = next;
    const opts = binding.options;
    if (next) {
      out.push(this.dispatch(binding, binding.command, binding.args));
    } else {
      out.push(
        this.dispatch(binding, opts?.offCommand ?? binding.command, {
          ...binding.args,
          ...opts?.offArgs,
        }),
      );
    }
  }

  private onFader(
    binding: Binding,
    state: BindingState,
    event: SurfaceInputEvent,
    out: BindingEngineOutput[],
  ): void {
    const v = Math.max(0, Math.min(1, event.value));
    if (binding.options?.pickup && !this.pickupAllows(binding, state, v)) return;
    state.lastInput = v;
    state.lastSentIn = v;
    state.lastSentAt = this.scheduler.now();
    this.queue(binding, state, v, false, out);
  }

  private onRelative(
    binding: Binding,
    state: BindingState,
    event: SurfaceInputEvent,
    out: BindingEngineOutput[],
  ): void {
    const midi =
      event.kind === 'midi-cc' || event.kind === 'midi-note' || event.kind === 'midi-program';
    const ticks = midi
      ? decodeRelative(event.raw, binding.options?.relativeMode ?? 'twos-complement')
      : event.raw;
    if (ticks === 0 || !Number.isFinite(ticks)) return;
    const sign = binding.options?.invert ? -1 : 1;
    this.queue(binding, state, ticks * (binding.options?.sensitivity ?? 0.01) * sign, true, out);
  }

  // ---- soft takeover --------------------------------------------------------------------

  /** The target's current value as a 0..1 fader position, or undefined if unknown. */
  private currentPosition(binding: Binding): number | undefined {
    const current = this.options.getCurrentValue?.(binding);
    if (current === undefined || !Number.isFinite(current)) return undefined;
    const { min, max } = this.range(binding);
    if (max === min) return undefined;
    const position = (current - min) / (max - min);
    return binding.options?.invert ? 1 - position : position;
  }

  private pickupAllows(binding: Binding, state: BindingState, v: number): boolean {
    const current = this.currentPosition(binding);
    const now = this.scheduler.now();
    if (
      state.pickedUp &&
      current !== undefined &&
      state.lastSentIn !== undefined &&
      now - state.lastSentAt > this.rearmMs &&
      Math.abs(current - state.lastSentIn) > this.tolerance
    ) {
      state.pickedUp = false; // somebody else moved the target: wait for the fader again
    }
    if (!state.pickedUp) {
      const reached = current === undefined || Math.abs(v - current) <= this.tolerance;
      const crossed =
        current !== undefined &&
        state.lastInput !== undefined &&
        (state.lastInput - current) * (v - current) <= 0;
      if (reached || crossed) state.pickedUp = true;
    }
    state.lastInput = v;
    return state.pickedUp;
  }

  // ---- dispatch & coalescing ------------------------------------------------------------

  private range(binding: Binding): { min: number; max: number } {
    return { min: binding.options?.min ?? 0, max: binding.options?.max ?? 1 };
  }

  private levelArgs(binding: Binding, value: number): BindingArgs {
    const relative = binding.behavior === 'relative';
    const path = binding.options?.levelArg ?? (relative ? 'delta' : 'level');
    let level = value;
    if (!relative) {
      const { min, max } = this.range(binding);
      level = min + (binding.options?.invert ? 1 - value : value) * (max - min);
    }
    return setArgPath(binding.args, path, level);
  }

  private dispatch(binding: Binding, command: string, args: BindingArgs): BindingDispatch {
    return {
      type: 'dispatch',
      surfaceId: binding.surfaceId,
      bindingId: binding.id,
      command,
      args: cloneJson(args),
      behavior: binding.behavior,
      actor: {
        kind: 'surface',
        id: binding.surfaceId,
        displayName: this.surfaces.get(binding.surfaceId)?.name ?? 'Control surface',
        via: 'surface',
      },
    };
  }

  /**
   * Fader/encoder rate limit. The first value after a quiet period goes out at once; values
   * inside the window wait for a timer and only the newest (faders) or the sum (encoders)
   * is sent, through `onDeferred`.
   */
  private queue(
    binding: Binding,
    state: BindingState,
    value: number,
    accumulate: boolean,
    out: BindingEngineOutput[],
  ): void {
    const now = this.scheduler.now();
    if (state.timer === undefined && now - state.lastAt >= this.intervalMs) {
      state.lastAt = now;
      out.push(this.dispatch(binding, binding.command, this.levelArgs(binding, value)));
      return;
    }
    state.pending = accumulate ? (state.pending ?? 0) + value : value;
    if (state.timer === undefined) {
      const wait = Math.max(0, state.lastAt + this.intervalMs - now);
      state.timer = this.scheduler.setTimeout(() => {
        this.flushBinding(binding.id, state);
      }, wait);
    }
  }

  private flushBinding(bindingId: string, state: BindingState): void {
    if (state.timer !== undefined) {
      this.scheduler.clearTimeout(state.timer);
      state.timer = undefined;
    }
    if (state.pending === undefined) return;
    const binding = this.findBinding(bindingId);
    const value = state.pending;
    state.pending = undefined;
    state.lastAt = this.scheduler.now();
    if (!binding) return;
    this.options.onDeferred?.(
      this.dispatch(binding, binding.command, this.levelArgs(binding, value)),
    );
  }

  private findBinding(id: string): Binding | undefined {
    for (const list of this.bySurface.values()) {
      const found = list.find((b) => b.id === id);
      if (found) return found;
    }
    return undefined;
  }

  private stateOf(id: string): BindingState {
    let state = this.states.get(id);
    if (!state) {
      state = freshState();
      this.states.set(id, state);
    }
    return state;
  }

  // ---- learn ----------------------------------------------------------------------------

  private learn(event: SurfaceInputEvent, target: LearnTarget): BindingDraft {
    const release = event.kind === 'midi-note' && event.raw === 0;
    const input: BindingInput = { kind: release ? 'midi-note-off' : event.kind };
    if (event.channel !== undefined) input.channel = event.channel;
    if (event.kind === 'midi-pitchbend') {
      // the controller is identified by its channel alone
    } else if (event.kind === 'osc' || event.kind === 'key') {
      if (event.address !== undefined) input.address = event.address;
    } else if (event.number !== undefined) {
      input.number = event.number;
    }
    const draft: BindingDraft = {
      surfaceId: event.surfaceId as SurfaceId,
      input,
      command: target.command,
      args: cloneJson(target.args),
      behavior: target.behavior,
    };
    if (target.options) draft.options = cloneJson(target.options);
    return draft;
  }
}
