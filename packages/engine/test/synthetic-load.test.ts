import { describe, expect, it } from 'vitest';
import {
  EngineHost,
  EngineRuntime,
  MEMORY_SINK_MODULE,
  Pipeline,
  SyntheticLoadStage,
  assertSyntheticLoadConfig,
  resolveEngineConfig,
} from '../src/index.js';
import type { WorkerToHost } from '../src/index.js';
import { heapGrowth, waitFor } from './helpers.js';

const FRAME_MS = 1000 / 44;

describe('SyntheticLoadStage', () => {
  it('is off by default and leaves the output untouched', () => {
    const p = new Pipeline(2);
    expect(p.stages.map((s) => s.name)).not.toContain('syntheticLoad');
    p.run();
    expect(p.state.output.every((v) => v === 0)).toBe(true);
    expect(resolveEngineConfig({}).syntheticLoad).toBeNull();
  });

  it('changes the output of the configured channels only, and keeps changing it', () => {
    const p = new Pipeline(2);
    p.append(new SyntheticLoadStage(2, 44, { fixturesPerUniverse: 4, channelsPerFixture: 8 }));
    expect(p.stages.map((s) => s.name)).toEqual([
      'defaults',
      'cuelists',
      'programmer',
      'parked',
      'masters',
      'virtualDimmer',
      'outputTransform',
      'encode',
      'input',
      'testLayer',
      'syntheticLoad',
    ]);
    p.run();
    const first = p.state.output.slice();
    // 4 fixtures x 8 channels = 32 channels per universe are driven; the rest stay zero.
    for (let u = 0; u < 2; u++) {
      const base = u * 512;
      expect(first.subarray(base, base + 32).some((v) => v !== 0)).toBe(true);
      expect(first.subarray(base + 32, base + 512).every((v) => v === 0)).toBe(true);
    }
    expect(p.state.dirtyCount).toBe(2);

    for (let i = 0; i < 20; i++) p.run();
    expect(Buffer.compare(first, p.state.output)).not.toBe(0);
    expect(p.state.dirtyCount).toBeGreaterThan(0);
  });

  it('is deterministic and gives fixtures different phases', () => {
    const run = (): Uint8Array => {
      const p = new Pipeline(1);
      p.append(new SyntheticLoadStage(1, 44, { fixturesPerUniverse: 16, channelsPerFixture: 4 }));
      for (let i = 0; i < 30; i++) p.run();
      return p.state.output.slice(0, 64);
    };
    const a = run();
    expect(Buffer.compare(a, run())).toBe(0);
    // Two fixtures do not produce identical channel values (per-fixture phase offsets).
    expect(Array.from(a.subarray(0, 4))).not.toEqual(Array.from(a.subarray(4, 8)));
  });

  it('does not allocate per frame', () => {
    const p = new Pipeline(16);
    p.append(new SyntheticLoadStage(16, 44, { fixturesPerUniverse: 32, channelsPerFixture: 16 }));
    for (let i = 0; i < 50; i++) p.run(); // warm up
    // 16 universes x 512 channels x 3000 frames: any per-channel garbage would be megabytes.
    expect(
      heapGrowth(() => {
        for (let i = 0; i < 3000; i++) p.run();
      }),
    ).toBeLessThan(256 * 1024);
  });

  it('validates its configuration', () => {
    const bad = (fixturesPerUniverse: number, channelsPerFixture: number) => () =>
      assertSyntheticLoadConfig({ fixturesPerUniverse, channelsPerFixture });
    expect(bad(0, 4)).toThrow(RangeError);
    expect(bad(4, 0)).toThrow(RangeError);
    expect(bad(1.5, 4)).toThrow(RangeError);
    expect(bad(33, 16)).toThrow(/limit is 512/);
    expect(bad(32, 16)).not.toThrow();
    expect(() =>
      resolveEngineConfig({ syntheticLoad: { fixturesPerUniverse: 99, channelsPerFixture: 9 } }),
    ).toThrow(RangeError);
  });

  it('runs inside EngineRuntime when configured and reports dirty universes', () => {
    const universes = new SharedArrayBuffer(2 * 512);
    const header = new SharedArrayBuffer(32);
    const posted: WorkerToHost[] = [];
    const runtime = new EngineRuntime({
      config: {
        universeCount: 2,
        frameRateHz: 44,
        heartbeatEveryFrames: 11,
        spinMs: 1.5,
        syntheticLoad: { fixturesPerUniverse: 8, channelsPerFixture: 4 },
      },
      universes,
      header,
      sinks: [],
      post: (m) => posted.push(m),
    });
    runtime.runFrame(0, 0);
    runtime.runFrame(FRAME_MS, FRAME_MS);
    expect(new Uint8Array(universes).some((v) => v !== 0)).toBe(true);
    expect(runtime.pipeline.stages.at(-1)?.name).toBe('syntheticLoad');
  });
});

describe('EngineHost with syntheticLoad', () => {
  it('generates changing output through the worker', async () => {
    const host = new EngineHost({
      universeCount: 2,
      sinkModule: MEMORY_SINK_MODULE,
      syntheticLoad: { fixturesPerUniverse: 8, channelsPerFixture: 8 },
    });
    await host.start();
    try {
      await waitFor(
        () =>
          host
            .getUniverse(1)
            .slice(0, 64)
            .some((v) => v !== 0),
        3000,
        'output',
      );
      const before = host.getUniverse(2).slice(0, 64);
      await host.waitForFrames(15);
      expect(Buffer.compare(before, host.getUniverse(2).slice(0, 64))).not.toBe(0);
    } finally {
      await host.stop();
    }
  });
});
