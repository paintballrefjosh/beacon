/**
 * Nudging a value with the mouse wheel and the arrow keys (SPEC §10.2, Fixture Controls). Pure,
 * so the rules are tested without a browser.
 *
 *  - The **step** is the control's normal nudge (1 % of a fader, 1 degree of a pan or tilt).
 *  - **Shift** is fine: a tenth of the step. **Ctrl** is coarse: ten steps.
 *  - Values are kept to a thousandth, which is the finest step (0.1 %) a fader offers.
 */

export interface NudgeModifiers {
  shiftKey?: boolean;
  ctrlKey?: boolean;
}

/** How many steps a fine nudge is of a normal one, and a coarse nudge. */
export const FINE_FACTOR = 0.1;
export const COARSE_FACTOR = 10;

/** The size of one nudge: `step`, a tenth of it with Shift, ten times it with Ctrl. */
export function nudgeSize(step: number, modifiers: NudgeModifiers = {}): number {
  if (modifiers.ctrlKey) return step * COARSE_FACTOR;
  if (modifiers.shiftKey) return step * FINE_FACTOR;
  return step;
}

const round3 = (n: number): number => Math.round(n * 1000) / 1000;

/**
 * `value` moved by `count` nudges (negative goes down), clamped to 0..1 and rounded to a
 * thousandth so repeated nudges do not drift (0.1 + 0.2 style).
 */
export function nudged(
  value: number,
  count: number,
  step: number,
  modifiers: NudgeModifiers = {},
): number {
  return Math.min(1, Math.max(0, round3(value + count * nudgeSize(step, modifiers))));
}

/** Wheel pixels that make one nudge: a notch of a mouse wheel is 100 pixels. */
export const WHEEL_PX_PER_STEP = 100;
/** A pause this long drops a leftover part-step (a trackpad flick that did not reach a step). */
export const WHEEL_IDLE_MS = 300;

/** A wheel event, reduced to what the accumulator needs. */
export interface WheelInput {
  deltaX: number;
  deltaY: number;
  /** `0` pixels, `1` lines, `2` pages (`WheelEvent.deltaMode`). */
  deltaMode: number;
  shiftKey?: boolean;
}

const PX_PER_LINE = 40;
const PX_PER_PAGE = 800;

/**
 * The pixels a wheel event scrolled, "up" being negative. Browsers turn Shift plus the wheel into
 * a horizontal scroll (the delta moves from `deltaY` to `deltaX`), so the larger of the two
 * counts: Shift must still mean "fine", not "sideways".
 */
export function wheelPixels(event: WheelInput): number {
  const raw = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
  const unit = event.deltaMode === 1 ? PX_PER_LINE : event.deltaMode === 2 ? PX_PER_PAGE : 1;
  return raw * unit;
}

export interface WheelAccumulator {
  /**
   * Add a wheel event; returns the whole number of nudges it completes, positive for "up" (more).
   * A mouse notch is one nudge; a trackpad adds up small movements until they make one.
   */
  push(event: WheelInput, now?: number): number;
  reset(): void;
}

export function createWheelAccumulator(): WheelAccumulator {
  let sum = 0;
  let last = Number.NEGATIVE_INFINITY;
  return {
    push(event, now = Date.now()) {
      if (now - last > WHEEL_IDLE_MS) sum = 0;
      last = now;
      const pixels = wheelPixels(event);
      // Turning the wheel the other way starts over rather than first undoing what is left.
      if (pixels !== 0 && Math.sign(pixels) !== Math.sign(sum)) sum = 0;
      sum += pixels;
      const count = Math.trunc(Math.abs(sum) / WHEEL_PX_PER_STEP);
      if (count === 0) return 0;
      const direction = sum < 0 ? 1 : -1;
      sum -= Math.sign(sum) * count * WHEEL_PX_PER_STEP;
      return direction * count;
    },
    reset() {
      sum = 0;
      last = Number.NEGATIVE_INFINITY;
    },
  };
}
