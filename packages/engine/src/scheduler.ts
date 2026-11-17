/**
 * Drift-corrected frame scheduler.
 *
 * Frame `n` is due at `start + n * periodMs`, computed from the start time rather than from the
 * previous frame, so a late frame never shifts the later ones (no cumulative drift).
 *
 * Waiting is two-phase:
 *   1. a coarse `setTimeout` that wakes `spinMs` early (timers are only ms-accurate and Linux
 *      may add up to ~1 ms of lateness);
 *   2. a short `setImmediate` tail that polls the clock until the deadline. `setImmediate`
 *      yields to the event loop on each hop, so `postMessage` traffic from the host is still
 *      handled while we wait.
 *
 * If a frame overruns and the next deadline(s) already passed, the missed slots are skipped
 * instead of fired back-to-back (a burst of frames would be worse for fixtures than a gap).
 */

export interface SchedulerClock {
  /** Monotonic milliseconds. */
  now: () => number;
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  setImmediate: (callback: () => void) => unknown;
  clearImmediate: (handle: unknown) => void;
}

export const systemClock: SchedulerClock = {
  now: () => performance.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle as NodeJS.Timeout);
  },
  setImmediate: (callback) => setImmediate(callback),
  clearImmediate: (handle) => {
    clearImmediate(handle as NodeJS.Immediate);
  },
};

export interface FrameSchedulerOptions {
  periodMs: number;
  /**
   * Called once per frame, synchronously. `scheduledMs` is the ideal due time, `actualMs` the
   * clock reading when the frame actually started (`actualMs - scheduledMs` is the jitter).
   */
  onTick: (frameIndex: number, scheduledMs: number, actualMs: number) => void;
  /** Length of the busy-ish tail (default 1.5 ms). 0 disables the tail (pure `setTimeout`). */
  spinMs?: number;
  clock?: SchedulerClock;
}

export const DEFAULT_SPIN_MS = 1.5;

export class FrameScheduler {
  private readonly periodMs: number;
  private readonly onTick: FrameSchedulerOptions['onTick'];
  private readonly spinMs: number;
  private readonly clock: SchedulerClock;

  private running = false;
  private startMs = 0;
  private frameIndex = 0;
  private timer: unknown = null;
  private immediate: unknown = null;
  /** Deadlines that were skipped because the loop fell more than a period behind. */
  skippedSlots = 0;

  // Bound once so scheduling does not create a closure per frame.
  private readonly onTimer = (): void => {
    this.timer = null;
    this.wait();
  };
  private readonly onImmediate = (): void => {
    this.immediate = null;
    this.wait();
  };

  constructor(options: FrameSchedulerOptions) {
    if (!(options.periodMs > 0)) throw new RangeError('periodMs must be > 0');
    this.periodMs = options.periodMs;
    this.onTick = options.onTick;
    this.spinMs = options.spinMs ?? DEFAULT_SPIN_MS;
    this.clock = options.clock ?? systemClock;
  }

  get isRunning(): boolean {
    return this.running;
  }

  /** Start ticking; the first frame is due immediately. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.startMs = this.clock.now();
    this.frameIndex = 0;
    this.skippedSlots = 0;
    this.wait();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    if (this.immediate !== null) this.clock.clearImmediate(this.immediate);
    this.timer = null;
    this.immediate = null;
  }

  private wait(): void {
    if (!this.running) return;
    const due = this.startMs + this.frameIndex * this.periodMs;
    const remaining = due - this.clock.now();
    if (remaining <= 0) {
      this.fire(due);
    } else if (remaining > this.spinMs) {
      this.timer = this.clock.setTimeout(this.onTimer, remaining - this.spinMs);
    } else {
      this.immediate = this.clock.setImmediate(this.onImmediate);
    }
  }

  private fire(due: number): void {
    const actual = this.clock.now();
    const index = this.frameIndex;
    // Advance first so a throwing callback cannot make us re-fire the same slot forever.
    this.frameIndex = index + 1;
    try {
      this.onTick(index, due, actual);
    } finally {
      if (this.running) {
        // Skip slots that already passed while we were busy.
        const behind = Math.floor((this.clock.now() - this.startMs) / this.periodMs) + 1;
        if (behind > this.frameIndex) {
          this.skippedSlots += behind - this.frameIndex;
          this.frameIndex = behind;
        }
        this.wait();
      }
    }
  }
}
