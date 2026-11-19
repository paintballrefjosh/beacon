/**
 * The global tempo master (SPEC §6): a BPM value, a running beat counter and tap tempo.
 *
 * Nothing here reads a clock; the engine feeds it frame times (ms), so tests drive it with a
 * virtual clock.
 *
 * ## Beat counter
 *
 * `beats` integrates `bpm / 60` per second from the frame times passed to {@link advance}; a
 * BPM change therefore never makes it jump. `beatPhase` is its fractional part (0 on the
 * beat). Tempo-mode effects use `beats * multiplier` as their elapsed cycles, so they stay on
 * the beat grid no matter when they started.
 *
 * ## Tap tempo
 *
 * {@link tap} keeps the last {@link TAP_WINDOW} tap times. A tap more than {@link MAX_TAP_GAP_MS}
 * after the previous one starts a new sequence (the old taps are forgotten). With two or more
 * taps in the sequence the BPM becomes `60000 * (taps - 1) / (last - first)` (the mean interval
 * over the window), clamped to {@link MIN_BPM}..{@link MAX_BPM}; the first tap of a sequence
 * leaves the BPM alone. **Every** tap re-anchors the beat phase: the tap instant becomes a
 * downbeat, i.e. the beat counter is set to the nearest whole beat at the tap time (it moves by
 * at most half a beat) and continues from there at the (new) BPM.
 */

export const MIN_BPM = 1;
export const MAX_BPM = 999;
/** Taps further apart than this start a new tap sequence (20 BPM). */
export const MAX_TAP_GAP_MS = 3000;
/** Taps used for the average. */
export const TAP_WINDOW = 8;

export class TempoClock {
  bpm = 120;
  /** Running beat count (monotonic except for tap re-anchoring). */
  beats = 0;
  private lastT = Number.NaN;
  private readonly taps = new Float64Array(TAP_WINDOW);
  private tapCount = 0;
  private tapNext = 0;
  private lastTap = -Infinity;
  /** Set whenever the BPM or the beat anchor changed since the last `takeChanged()`. */
  changed = false;

  /** Integrate the beat counter up to frame time `t` (ms). Call once per frame, first. */
  advance(t: number): void {
    if (!Number.isNaN(this.lastT)) this.beats += ((t - this.lastT) * this.bpm) / 60000;
    this.lastT = t;
  }

  /** Fractional part of the beat counter, 0..1. */
  get beatPhase(): number {
    return this.beats - Math.floor(this.beats);
  }

  setBpm(bpm: number): void {
    if (!Number.isFinite(bpm)) return;
    this.bpm = bpm < MIN_BPM ? MIN_BPM : bpm > MAX_BPM ? MAX_BPM : bpm;
    this.changed = true;
  }

  /** Put the counter on `phase` (0..1) of the current beat, keeping the whole-beat count. */
  setPhase(phase: number): void {
    if (!Number.isFinite(phase)) return;
    this.beats = Math.floor(this.beats) + (phase - Math.floor(phase));
    this.changed = true;
  }

  /**
   * Register a tap at time `tapT` (ms, frame clock; already advanced to `now`). Taps that are
   * not later than the previous one are ignored.
   */
  tap(tapT: number, now: number): void {
    if (!Number.isFinite(tapT)) return;
    if (tapT > now) tapT = now;
    if (this.tapCount > 0 && tapT - this.lastTap > MAX_TAP_GAP_MS) this.tapCount = 0;
    if (this.tapCount > 0 && tapT <= this.lastTap) return;
    const beatsAtTap = this.beats - ((now - tapT) * this.bpm) / 60000;
    this.taps[this.tapNext] = tapT;
    this.tapNext = (this.tapNext + 1) % TAP_WINDOW;
    if (this.tapCount < TAP_WINDOW) this.tapCount++;
    this.lastTap = tapT;
    if (this.tapCount >= 2) {
      const first = this.taps[(this.tapNext - this.tapCount + TAP_WINDOW) % TAP_WINDOW] as number;
      const span = tapT - first;
      if (span > 0) this.setBpm((60000 * (this.tapCount - 1)) / span);
    }
    const downbeat = Math.max(0, Math.round(beatsAtTap));
    this.beats = downbeat + ((now - tapT) * this.bpm) / 60000;
    this.changed = true;
  }
}
