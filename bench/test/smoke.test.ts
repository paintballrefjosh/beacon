import { describe, expect, it } from 'vitest';
import { checkTargets, formatMarkdown, runBenchmark } from '../src/benchmark.js';

/**
 * Smoke test only: one 1-second, 16-universe pass through the whole path (engine worker,
 * synthetic workload, real sACN encoding and sending). The real runs (`pnpm bench`) are not
 * part of `pnpm test`.
 */
describe('benchmark harness', () => {
  it('measures one 16-universe pass with real sACN output and renders a report', async () => {
    const report = await runBenchmark({ universes: [16], seconds: 1, receiver: true });
    expect(report.rows).toHaveLength(1);
    const row = report.rows[0];
    expect(row).toBeDefined();
    if (!row) return;

    expect(row.universes).toBe(16);
    expect(row.channels).toBe(16 * 512);
    expect(row.frames).toBeGreaterThan(20);
    expect(row.fps).toBeGreaterThan(20);
    expect(row.frameMs.p99).toBeGreaterThan(0);
    expect(row.frameMs.max).toBeGreaterThanOrEqual(row.frameMs.p99);
    expect(row.jitterMs.max).toBeGreaterThanOrEqual(0);
    expect(row.restarts).toBe(0);
    expect(row.cpuPercent).toBeGreaterThan(0);
    // 16 universes x ~44 packets/s, all actually sent, and they reached the loopback receiver.
    expect(row.packetsPerSec).toBeGreaterThan(200);
    expect(row.sendErrors).toBe(0);
    expect(row.received).toBeGreaterThan(200);

    expect(report.meta.workload).toEqual({ fixturesPerUniverse: 32, channelsPerFixture: 16 });
    expect(['source', 'built']).toContain(report.meta.mode);

    const markdown = formatMarkdown(report);
    expect(markdown).toContain('| 16 |');
    expect(markdown).toContain('Jitter p99');
    expect(checkTargets(report).map((t) => t.name)).toEqual([
      expect.stringContaining('16 universes'),
    ]);
  });
});
