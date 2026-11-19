/**
 * MIDI clock (24 pulses per quarter note) to BPM.
 *
 * Feed it the arrival time of each `F8` tick (milliseconds, any monotonic origin) plus the
 * transport messages. Pure and deterministic: no timers, the caller supplies the timestamps.
 *
 * The estimate is the least-squares slope of tick time against tick index over a sliding window
 * (default 48 ticks = two beats). Unlike averaging adjacent intervals, a regression barely
 * notices the jitter of individual ticks: with +/-2 ms uniform jitter the estimate stays within
 * about 0.15 BPM at 174 BPM. It needs a full window before it reports, so a tempo is
 * announced about two beats after the clock starts.
 *
 * A change is reported (once) only when the rounded estimate differs from the last reported
 * value by at least `minChangeBpm` (0.5), and no more often than every `minEmitIntervalMs`
 * (500 ms, i.e. at most 2 Hz), so `tempo.set` is never spammed. A tempo change that is held
 * back by the rate limit is reported on the first tick that is allowed to.
 */

import type { MidiMessage } from './midi.js';

export interface MidiClockOptions {
  /** Ticks (intervals) in the sliding window. Default 48. */
  windowTicks?: number;
  /** Intervals needed before the first estimate. Default = `windowTicks`. */
  minTicks?: number;
  /** A gap longer than this between ticks restarts the estimate. Default 600 ms. */
  gapResetMs?: number;
  /** Minimum change from the last reported BPM to report again. Default 0.5. */
  minChangeBpm?: number;
  /** Minimum time between reports. Default 500 ms. */
  minEmitIntervalMs?: number;
  /** Reported BPM range (estimates outside are ignored). Default 20..300 (what `tempo.set` takes). */
  minBpm?: number;
  maxBpm?: number;
}

export interface MidiClockChange {
  bpm: number;
}

export const MIDI_CLOCK_PPQN = 24;

export class MidiClockEstimator {
  private readonly windowTicks: number;
  private readonly minTicks: number;
  private readonly gapResetMs: number;
  private readonly minChangeBpm: number;
  private readonly minEmitIntervalMs: number;
  private readonly minBpm: number;
  private readonly maxBpm: number;

  private times: number[] = [];
  private lastTick = Number.NEGATIVE_INFINITY;
  private estimate: number | null = null;
  private reported: number | null = null;
  private lastEmitAt = Number.NEGATIVE_INFINITY;
  private isRunning = false;

  constructor(options: MidiClockOptions = {}) {
    this.windowTicks = Math.max(2, Math.floor(options.windowTicks ?? 48));
    this.minTicks = Math.max(
      2,
      Math.min(this.windowTicks, Math.floor(options.minTicks ?? this.windowTicks)),
    );
    this.gapResetMs = options.gapResetMs ?? 600;
    this.minChangeBpm = options.minChangeBpm ?? 0.5;
    this.minEmitIntervalMs = options.minEmitIntervalMs ?? 500;
    this.minBpm = options.minBpm ?? 20;
    this.maxBpm = options.maxBpm ?? 300;
  }

  /** The current smoothed estimate (0.1 BPM resolution), or null before a full window. */
  get bpm(): number | null {
    return this.estimate;
  }

  /** The last value {@link tick} reported, or null. */
  get lastReportedBpm(): number | null {
    return this.reported;
  }

  /** True between `start`/`continue` and `stop` (informational; ticks are always processed). */
  get running(): boolean {
    return this.isRunning;
  }

  /** MIDI `FA`: a new song; the estimate starts over. */
  start(): void {
    this.resetWindow();
    this.reported = null;
    this.isRunning = true;
  }

  /** MIDI `FB`: resume. The window is kept (a long pause is caught by the gap rule). */
  continue(): void {
    this.isRunning = true;
  }

  /** MIDI `FC`: stop. The estimate starts over, so the next run is measured afresh. */
  stop(): void {
    this.resetWindow();
    this.reported = null;
    this.isRunning = false;
  }

  /** Forget everything. */
  reset(): void {
    this.stop();
    this.lastEmitAt = Number.NEGATIVE_INFINITY;
  }

  /** Feed any parsed MIDI message (anything but clock/start/continue/stop is ignored). */
  handle(message: MidiMessage, timestampMs: number): MidiClockChange | null {
    switch (message.type) {
      case 'clock':
        return this.tick(timestampMs);
      case 'start':
        this.start();
        return null;
      case 'continue':
        this.continue();
        return null;
      case 'stop':
        this.stop();
        return null;
      default:
        return null;
    }
  }

  /**
   * One `F8` tick arrived at `timestampMs`. Returns `{ bpm }` when the tempo should be
   * (re)reported, otherwise `null`.
   */
  tick(timestampMs: number): MidiClockChange | null {
    if (timestampMs - this.lastTick > this.gapResetMs) this.resetWindow();
    if (timestampMs < this.lastTick) this.resetWindow(); // clock went backwards
    this.lastTick = timestampMs;
    this.times.push(timestampMs);
    if (this.times.length > this.windowTicks + 1) this.times.shift();
    const intervals = this.times.length - 1;
    if (intervals < this.minTicks) return null;

    const slope = this.slopeMs();
    if (!(slope > 0)) return null;
    const bpm = Math.round((60_000 / (slope * MIDI_CLOCK_PPQN)) * 10) / 10;
    if (bpm < this.minBpm || bpm > this.maxBpm) return null;
    this.estimate = bpm;

    const changed = this.reported === null || Math.abs(bpm - this.reported) >= this.minChangeBpm;
    if (!changed) return null;
    if (timestampMs - this.lastEmitAt < this.minEmitIntervalMs) return null;
    this.reported = bpm;
    this.lastEmitAt = timestampMs;
    return { bpm };
  }

  private resetWindow(): void {
    this.times = [];
    this.estimate = null;
    this.lastTick = Number.NEGATIVE_INFINITY;
  }

  /** Least-squares slope (ms per tick) of time against tick index. */
  private slopeMs(): number {
    const n = this.times.length;
    const t0 = this.times[0] ?? 0;
    const meanX = (n - 1) / 2;
    let meanY = 0;
    for (const t of this.times) meanY += t - t0;
    meanY /= n;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      const dx = i - meanX;
      num += dx * ((this.times[i] ?? 0) - t0 - meanY);
      den += dx * dx;
    }
    return den === 0 ? 0 : num / den;
  }
}
