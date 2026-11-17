import { describe, expect, it } from 'vitest';
import { FrameScheduler } from '../src/index.js';
import type { SchedulerClock } from '../src/index.js';

/**
 * Deterministic virtual clock. Timers fire in time order; `setTimeout` can be made late to
 * mimic real timer slop, and every `setImmediate` hop costs `immediateCostMs`.
 */
class FakeClock implements SchedulerClock {
  time = 0;
  timerSlopMs = 0;
  immediateCostMs = 0.05;
  private seq = 0;
  private queue: { at: number; seq: number; run: () => void }[] = [];

  now(): number {
    return this.time;
  }
  setTimeout(callback: () => void, ms: number): unknown {
    return this.add(this.time + ms + this.timerSlopMs, callback);
  }
  clearTimeout(handle: unknown): void {
    this.remove(handle as number);
  }
  setImmediate(callback: () => void): unknown {
    return this.add(this.time + this.immediateCostMs, callback);
  }
  clearImmediate(handle: unknown): void {
    this.remove(handle as number);
  }

  /** Run until virtual time `until`. */
  runUntil(until: number): void {
    for (;;) {
      this.queue.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = this.queue[0];
      if (!next || next.at > until) break;
      this.queue.shift();
      this.time = Math.max(this.time, next.at);
      next.run();
    }
    this.time = Math.max(this.time, until);
  }

  private add(at: number, run: () => void): number {
    const seq = ++this.seq;
    this.queue.push({ at, seq, run });
    return seq;
  }
  private remove(seq: number): void {
    this.queue = this.queue.filter((e) => e.seq !== seq);
  }
}

describe('FrameScheduler (virtual clock)', () => {
  it('fires frame n at start + n * period with sub-millisecond jitter', () => {
    const clock = new FakeClock();
    clock.timerSlopMs = 0.8; // timers fire up to ~1 ms late
    const ticks: { index: number; scheduled: number; actual: number }[] = [];
    const scheduler = new FrameScheduler({
      periodMs: 1000 / 44,
      clock,
      onTick: (index, scheduled, actual) => ticks.push({ index, scheduled, actual }),
    });
    scheduler.start();
    clock.runUntil(1000);
    scheduler.stop();

    expect(ticks.length).toBeGreaterThanOrEqual(44);
    ticks.forEach((t, i) => {
      expect(t.index).toBe(i);
      expect(t.scheduled).toBeCloseTo(i * (1000 / 44), 9);
      expect(t.actual).toBeGreaterThanOrEqual(t.scheduled);
      expect(t.actual - t.scheduled).toBeLessThan(0.2); // spin tail, not timer slop
    });
  });

  it('does not drift: the 440th frame is still due at exactly 10 s', () => {
    const clock = new FakeClock();
    const scheduled: number[] = [];
    const scheduler = new FrameScheduler({
      periodMs: 1000 / 44,
      clock,
      onTick: (_i, due) => scheduled.push(due),
    });
    scheduler.start();
    clock.runUntil(10_001);
    scheduler.stop();
    expect(scheduled[440]).toBeCloseTo(10_000, 6);
  });

  it('skips missed slots after an overrun instead of bursting', () => {
    const clock = new FakeClock();
    const dues: number[] = [];
    const scheduler = new FrameScheduler({
      periodMs: 20,
      clock,
      onTick: (index, due) => {
        dues.push(due);
        if (index === 2) clock.time += 75; // frame 2 takes 75 ms (3.75 periods)
      },
    });
    scheduler.start();
    clock.runUntil(200);
    scheduler.stop();
    // Frame 2 is due at 40 and finishes at 115; slots at 60, 80, 100 are skipped.
    expect(dues.slice(0, 5)).toEqual([0, 20, 40, 120, 140]);
    expect(scheduler.skippedSlots).toBe(3);
  });

  it('stop() prevents further ticks, start() can resume', () => {
    const clock = new FakeClock();
    let ticks = 0;
    const scheduler = new FrameScheduler({ periodMs: 10, clock, onTick: () => ticks++ });
    scheduler.start();
    clock.runUntil(35);
    scheduler.stop();
    const stopped = ticks;
    clock.runUntil(200);
    expect(ticks).toBe(stopped);
    expect(scheduler.isRunning).toBe(false);
    scheduler.start();
    clock.runUntil(clock.time + 35);
    expect(ticks).toBeGreaterThan(stopped);
    scheduler.stop();
  });

  it('keeps ticking after a callback throws', () => {
    const clock = new FakeClock();
    let ticks = 0;
    const scheduler = new FrameScheduler({
      periodMs: 10,
      clock,
      onTick: () => {
        ticks++;
        if (ticks === 1) throw new Error('boom');
      },
    });
    expect(() => {
      scheduler.start();
    }).toThrow('boom');
    clock.runUntil(55);
    scheduler.stop();
    expect(ticks).toBeGreaterThanOrEqual(5);
  });

  it('rejects a non-positive period', () => {
    expect(() => new FrameScheduler({ periodMs: 0, onTick: () => {} })).toThrow(RangeError);
  });
});

describe('FrameScheduler (real clock)', () => {
  it('holds the average period over ~0.5 s with bounded jitter', async () => {
    const periodMs = 1000 / 44;
    const jitter: number[] = [];
    let first = 0;
    let last = 0;
    let count = 0;
    await new Promise<void>((resolve) => {
      const scheduler = new FrameScheduler({
        periodMs,
        onTick: (_i, scheduled, actual) => {
          if (count === 0) first = actual;
          last = actual;
          count++;
          jitter.push(actual - scheduled);
          if (count === 23) {
            scheduler.stop();
            resolve();
          }
        },
      });
      scheduler.start();
    });
    // 22 intervals: drift-corrected, so the mean period must be tight even on a busy box.
    const meanPeriod = (last - first) / 22;
    expect(Math.abs(meanPeriod - periodMs)).toBeLessThan(2);
    jitter.sort((a, b) => a - b);
    // Median lateness is a robust (CI-friendly) bound; p99 is reported by the jitter script.
    expect(jitter[Math.floor(jitter.length / 2)] as number).toBeLessThan(5);
  });
});
