import { effectCycles, effectEntryValue, parseAttributeKey } from '@beacon/core';
import type { ProgramEffect } from '@beacon/core';
import { toProgramEffect } from '../../api/effects-contract.js';
import type { SerializedProgramEffect } from '../../api/effects-contract.js';
import type { FrameClock } from '../frame-clock.js';
import type { FixtureLookStore } from './look-store.js';
import type { VisualInput } from './visual.js';

/**
 * Client-side effect animation for the 2D plan's Preview (SPEC §10.2 "FX animation").
 *
 * A preview (a cue's resolved state, or the programmer's) is a still image: the server's
 * visual summary of every fixture. Its compiled effects (`programEffects`) are what the output
 * would add on top while the cue runs. This animator evaluates them with the shared evaluator
 * (`effectEntryValue`, the same code the engine runs) every animation frame and writes the
 * changed fixtures into the look store, which redraws the canvas on its own. Nothing here
 * touches React state, so a preview at 60 fps re-renders no component.
 *
 * Tempo effects follow the tempo clock (the same beat the output runs on); `hz` effects run
 * from the moment the preview was loaded.
 *
 * Mapping to what the plan draws (a fixture's visual summary):
 *  - `Dimmer` replaces the intensity;
 *  - `ColorAdd_R/G/B` replace the colour component (emitter values are linear, the summary's
 *    colour is sRGB-encoded, so they are converted); a white emitter lifts all three,
 *    `ColorSub_C/M/Y` set `1 - value`;
 *  - `Pan` / `Tilt` replace the beam direction;
 *  - cells of one attribute are averaged; everything else is ignored.
 * The base of a relative effect is the previewed slot value, or what the summary shows.
 */

/** A compiled effect for animation: the evaluator input and the slot of every entry. */
export interface AnimatedEffect {
  fx: ProgramEffect;
  /** `${fixtureId}/${attrKey}` per entry, parallel to `fx.slots`. */
  slotKeys: readonly string[];
}

/** From the wire (`programEffects` of a preview) to {@link AnimatedEffect}s. */
export function animatedEffects(wire: readonly SerializedProgramEffect[]): AnimatedEffect[] {
  return wire.map((effect) => ({ fx: toProgramEffect(effect), slotKeys: effect.slotKeys }));
}

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** sRGB-encoded 0..1 to linear light, and back. */
export function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}
export function linearToSrgb(l: number): number {
  const v = clamp01(l);
  return v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055;
}

const WHITE = new Set(['ColorAdd_W', 'ColorAdd_WW', 'ColorAdd_CW']);

function splitKey(slotKey: string): { fixtureId: string; attribute: string } {
  const at = slotKey.indexOf('/');
  const fixtureId = at < 0 ? slotKey : slotKey.slice(0, at);
  const key = at < 0 ? '' : slotKey.slice(at + 1);
  return { fixtureId, attribute: parseAttributeKey(key).attribute };
}

/**
 * The value an attribute has before any effect: the previewed slot value, else what the
 * fixture's summary shows (linear for emitters).
 */
function baseOf(
  slotKey: string,
  attribute: string,
  slotValues: Readonly<Record<string, number>>,
  visual: VisualInput | undefined,
): number {
  const known = slotValues[slotKey];
  if (known !== undefined) return known;
  if (!visual) return 0;
  switch (attribute) {
    case 'Dimmer':
      return visual.intensity;
    case 'ColorAdd_R':
      return srgbToLinear(visual.color.r);
    case 'ColorAdd_G':
      return srgbToLinear(visual.color.g);
    case 'ColorAdd_B':
      return srgbToLinear(visual.color.b);
    case 'ColorSub_C':
      return 1 - srgbToLinear(visual.color.r);
    case 'ColorSub_M':
      return 1 - srgbToLinear(visual.color.g);
    case 'ColorSub_Y':
      return 1 - srgbToLinear(visual.color.b);
    case 'Pan':
      return visual.pan ?? 0.5;
    case 'Tilt':
      return visual.tilt ?? 0.5;
    default:
      return 0;
  }
}

export interface FxFrameInput {
  /** The static look of every fixture of the preview. */
  visuals: readonly VisualInput[];
  slotValues: Readonly<Record<string, number>>;
  effects: readonly AnimatedEffect[];
  /** Seconds since the preview was loaded (`hz` effects). */
  timeSec: number;
  /** Beats of the tempo clock (`tempo` effects). */
  beats: number;
}

/**
 * The visuals of the fixtures the effects drive, at one moment: every effect is applied in
 * order over the previewed values (a later effect on the same slot sees the earlier result),
 * at full fade level. Pure.
 */
export function animateVisuals(input: FxFrameInput): VisualInput[] {
  const { visuals, slotValues, effects } = input;
  const byId = new Map<string, VisualInput>();
  for (const visual of visuals) byId.set(visual.fixtureId, visual);

  // Working values per slot key, in slot space.
  const values = new Map<string, number>();
  for (const { fx, slotKeys } of effects) {
    const cycles = effectCycles(fx, input.timeSec, input.beats);
    for (let k = 0; k < slotKeys.length; k++) {
      const key = slotKeys[k] as string;
      const { fixtureId, attribute } = splitKey(key);
      const before = values.get(key) ?? baseOf(key, attribute, slotValues, byId.get(fixtureId));
      values.set(key, effectEntryValue(fx, k, cycles, before));
    }
  }

  // Fold the slots into per-fixture, per-attribute averages (cells).
  const perFixture = new Map<string, Map<string, { sum: number; n: number; base: number }>>();
  for (const [key, value] of values) {
    const { fixtureId, attribute } = splitKey(key);
    let attrs = perFixture.get(fixtureId);
    if (!attrs) {
      attrs = new Map();
      perFixture.set(fixtureId, attrs);
    }
    const entry = attrs.get(attribute) ?? { sum: 0, n: 0, base: 0 };
    entry.sum += value;
    entry.n++;
    entry.base += baseOf(key, attribute, slotValues, byId.get(fixtureId));
    attrs.set(attribute, entry);
  }

  const out: VisualInput[] = [];
  for (const [fixtureId, attrs] of perFixture) {
    const visual = byId.get(fixtureId);
    if (!visual) continue;
    let { intensity } = visual;
    let r = srgbToLinear(visual.color.r);
    let g = srgbToLinear(visual.color.g);
    let b = srgbToLinear(visual.color.b);
    let pan = visual.pan;
    let tilt = visual.tilt;
    let lift = 0;
    for (const [attribute, { sum, n, base }] of attrs) {
      const value = sum / n;
      if (attribute === 'Dimmer') intensity = value;
      else if (attribute === 'ColorAdd_R') r = value;
      else if (attribute === 'ColorAdd_G') g = value;
      else if (attribute === 'ColorAdd_B') b = value;
      else if (attribute === 'ColorSub_C') r = 1 - value;
      else if (attribute === 'ColorSub_M') g = 1 - value;
      else if (attribute === 'ColorSub_Y') b = 1 - value;
      else if (WHITE.has(attribute)) lift += value - base / n;
      else if (attribute === 'Pan') pan = value;
      else if (attribute === 'Tilt') tilt = value;
    }
    const color = {
      r: linearToSrgb(r + lift),
      g: linearToSrgb(g + lift),
      b: linearToSrgb(b + lift),
    };
    out.push({
      fixtureId: visual.fixtureId,
      intensity: clamp01(intensity),
      color,
      ...(pan !== undefined ? { pan } : {}),
      ...(tilt !== undefined ? { tilt } : {}),
    });
  }
  return out;
}

/** What the animator reads the beat from (a `TempoClock`). */
export interface BeatSource {
  ready: boolean;
  beats(now: number): number;
}

/** Without a tempo reading the preview runs at this tempo, so it still moves. */
export const FALLBACK_BPM = 120;

/**
 * Runs {@link animateVisuals} on every animation frame and feeds the result into a look
 * store. Create one per plan; `load` hands it a preview, `stop` ends the animation.
 */
export class FxPreviewAnimator {
  readonly #store: FixtureLookStore;
  readonly #beat: BeatSource;
  readonly #clock: FrameClock;
  #input: Omit<FxFrameInput, 'timeSec' | 'beats'> | null = null;
  #startedAt = 0;
  #handle: number | null = null;
  /** Frames rendered since the last `load` (tests and diagnostics). */
  frames = 0;

  constructor(store: FixtureLookStore, beat: BeatSource, clock: FrameClock) {
    this.#store = store;
    this.#beat = beat;
    this.#clock = clock;
  }

  get running(): boolean {
    return this.#handle !== null;
  }

  /**
   * Show a preview. With effects the animation starts (the still look is already in the store;
   * the first frame replaces the fixtures the effects drive); without, it stops.
   */
  load(
    visuals: readonly VisualInput[],
    slotValues: Readonly<Record<string, number>>,
    effects: readonly AnimatedEffect[],
  ): void {
    this.stop();
    this.frames = 0;
    if (effects.length === 0) return;
    this.#input = { visuals, slotValues, effects };
    this.#startedAt = this.#clock.now();
    this.#handle = this.#clock.request(this.#tick);
    this.render(this.#startedAt);
  }

  stop(): void {
    if (this.#handle !== null) this.#clock.cancel(this.#handle);
    this.#handle = null;
    this.#input = null;
  }

  readonly #tick = (now: number): void => {
    this.#handle = this.#clock.request(this.#tick);
    this.render(now);
  };

  /** Evaluate and publish one frame at `now` (ms, the clock's time). */
  render(now: number): void {
    const input = this.#input;
    if (!input) return;
    const timeSec = (now - this.#startedAt) / 1000;
    const beats = this.#beat.ready ? this.#beat.beats(now) : (timeSec * FALLBACK_BPM) / 60;
    this.#store.merge(animateVisuals({ ...input, timeSec, beats }));
    this.frames++;
  }
}
