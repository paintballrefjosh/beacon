/**
 * Frame timing statistics.
 *
 * `record` is called every frame and only writes into preallocated ring buffers. `snapshot`
 * runs about once per second and may allocate (it sorts a scratch copy for percentiles).
 */

/** Statistics produced by the worker for its current run (the host adds its own fields). */
export interface WorkerStats {
  /** Frames completed by this worker run. */
  frames: number;
  lastFrameMs: number;
  /** Mean frame compute time over the rolling window. */
  avgFrameMs: number;
  p50FrameMs: number;
  p99FrameMs: number;
  /** Worst frame compute time since the worker started. */
  maxFrameMs: number;
  /** p99 of |actual start - scheduled start| over the rolling window. */
  p99JitterMs: number;
  /** Worst jitter since the worker started. */
  maxJitterMs: number;
  /** Frames whose compute time or start lateness reached a full frame period. */
  overruns: number;
  /** Deadlines skipped because the loop fell behind. */
  skippedSlots: number;
  /** Sink calls that threw. */
  sinkErrors: number;
}

export const EMPTY_WORKER_STATS: Readonly<WorkerStats> = {
  frames: 0,
  lastFrameMs: 0,
  avgFrameMs: 0,
  p50FrameMs: 0,
  p99FrameMs: 0,
  maxFrameMs: 0,
  p99JitterMs: 0,
  maxJitterMs: 0,
  overruns: 0,
  skippedSlots: 0,
  sinkErrors: 0,
};

/** Number of recent frames used for avg/percentiles (about 12 s at 44 Hz). */
export const STATS_WINDOW = 512;

export class FrameStats {
  private readonly frameMs = new Float64Array(STATS_WINDOW);
  private readonly jitterMs = new Float64Array(STATS_WINDOW);
  private readonly scratch = new Float64Array(STATS_WINDOW);
  private count = 0;
  private cursor = 0;

  frames = 0;
  lastFrameMs = 0;
  maxFrameMs = 0;
  maxJitterMs = 0;
  overruns = 0;

  /** Hot path: no allocation. */
  record(computeMs: number, jitterMs: number, periodMs: number): void {
    this.frameMs[this.cursor] = computeMs;
    this.jitterMs[this.cursor] = jitterMs;
    this.cursor = (this.cursor + 1) % STATS_WINDOW;
    if (this.count < STATS_WINDOW) this.count++;
    this.frames++;
    this.lastFrameMs = computeMs;
    if (computeMs > this.maxFrameMs) this.maxFrameMs = computeMs;
    if (jitterMs > this.maxJitterMs) this.maxJitterMs = jitterMs;
    if (computeMs >= periodMs || jitterMs >= periodMs) this.overruns++;
  }

  snapshot(skippedSlots: number, sinkErrors: number): WorkerStats {
    const n = this.count;
    if (n === 0) return { ...EMPTY_WORKER_STATS, skippedSlots, sinkErrors };
    let sum = 0;
    for (let i = 0; i < n; i++) sum += this.frameMs[i] as number;
    return {
      frames: this.frames,
      lastFrameMs: this.lastFrameMs,
      avgFrameMs: sum / n,
      p50FrameMs: this.percentile(this.frameMs, n, 0.5),
      p99FrameMs: this.percentile(this.frameMs, n, 0.99),
      maxFrameMs: this.maxFrameMs,
      p99JitterMs: this.percentile(this.jitterMs, n, 0.99),
      maxJitterMs: this.maxJitterMs,
      overruns: this.overruns,
      skippedSlots,
      sinkErrors,
    };
  }

  /** Nearest-rank percentile of the first `n` entries of `source`. */
  private percentile(source: Float64Array, n: number, p: number): number {
    const sorted = this.scratch.subarray(0, n);
    sorted.set(source.subarray(0, n));
    sorted.sort();
    const rank = Math.min(n - 1, Math.max(0, Math.ceil(p * n) - 1));
    return sorted[rank] as number;
  }
}
