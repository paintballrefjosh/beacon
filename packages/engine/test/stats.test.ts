import { afterEach, describe, expect, it } from 'vitest';
import { FrameStats, STATS_WINDOW } from '../src/index.js';
import type { EngineHost, EngineStats } from '../src/index.js';
import { createMemoryHost } from './helpers.js';

describe('FrameStats', () => {
  it('computes avg / percentiles / max over recorded frames', () => {
    const stats = new FrameStats();
    for (let i = 1; i <= 100; i++) stats.record(i / 10, i / 100, 22);
    const s = stats.snapshot(0, 0);
    expect(s.frames).toBe(100);
    expect(s.lastFrameMs).toBeCloseTo(10);
    expect(s.avgFrameMs).toBeCloseTo(5.05);
    expect(s.p50FrameMs).toBeCloseTo(5.0);
    expect(s.p99FrameMs).toBeCloseTo(9.9);
    expect(s.maxFrameMs).toBeCloseTo(10);
    expect(s.p99JitterMs).toBeCloseTo(0.99);
    expect(s.maxJitterMs).toBeCloseTo(1);
    expect(s.overruns).toBe(0);
  });

  it('counts overruns from slow frames and late starts', () => {
    const stats = new FrameStats();
    stats.record(30, 0, 22);
    stats.record(1, 25, 22);
    stats.record(1, 1, 22);
    expect(stats.snapshot(0, 0).overruns).toBe(2);
  });

  it('uses a rolling window for percentiles but keeps all-time max', () => {
    const stats = new FrameStats();
    stats.record(50, 0, 1000);
    for (let i = 0; i < STATS_WINDOW; i++) stats.record(1, 0, 1000);
    const s = stats.snapshot(0, 0);
    expect(s.p99FrameMs).toBe(1);
    expect(s.maxFrameMs).toBe(50);
    expect(s.frames).toBe(STATS_WINDOW + 1);
  });

  it('snapshots an empty recorder as zeros', () => {
    expect(new FrameStats().snapshot(2, 3)).toMatchObject({
      frames: 0,
      skippedSlots: 2,
      sinkErrors: 3,
    });
  });
});

const hosts: EngineHost[] = [];
afterEach(async () => {
  await Promise.all(hosts.splice(0).map((h) => h.stop()));
});

describe('EngineHost stats', () => {
  it('produces ~44 frames per second with timing stats and a 1 Hz stats event', async () => {
    const { host } = createMemoryHost({ universeCount: 16, frameRateHz: 44 });
    hosts.push(host);
    const events: EngineStats[] = [];
    host.on('stats', (s) => events.push(s));
    const frameEvents: number[] = [];
    host.on('frame', (e) => frameEvents.push(e.frame));

    await host.start();
    const startFrames = host.frameCount;
    const t0 = performance.now();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const elapsedS = (performance.now() - t0) / 1000;
    const produced = host.frameCount - startFrames;

    // Generous tolerance for a loaded CI box: rate within 20 % of 44 Hz.
    expect(produced / elapsedS).toBeGreaterThan(44 * 0.8);
    expect(produced / elapsedS).toBeLessThan(44 * 1.2);

    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events.length).toBeLessThanOrEqual(3);
    // Heartbeats are throttled: a few Hz, not 44.
    expect(frameEvents.length).toBeGreaterThan(0);
    expect(frameEvents.length).toBeLessThan(produced / 3);

    const stats = host.stats();
    expect(stats.running).toBe(true);
    expect(stats.frameRateHz).toBe(44);
    expect(stats.frames).toBeGreaterThanOrEqual(produced);
    expect(stats.restarts).toBe(0);
    expect(stats.uptimeMs).toBeGreaterThan(1000);
    expect(stats.avgFrameMs).toBeGreaterThan(0);
    expect(stats.avgFrameMs).toBeLessThan(22);
    expect(stats.p50FrameMs).toBeLessThanOrEqual(stats.p99FrameMs);
    expect(stats.p99FrameMs).toBeLessThanOrEqual(stats.maxFrameMs);
    expect(stats.p99JitterMs).toBeGreaterThanOrEqual(0);
    expect(stats.p99JitterMs).toBeLessThanOrEqual(stats.maxJitterMs);
    // Reported, and sane even on a busy machine (a hard 2 ms target is tracked by the jitter script).
    expect(stats.p99JitterMs).toBeLessThan(22);
  });

  it('reports zeros before the first start', () => {
    const { host } = createMemoryHost({ universeCount: 1 });
    hosts.push(host);
    expect(host.stats()).toMatchObject({ running: false, frames: 0, restarts: 0, uptimeMs: 0 });
  });
});
