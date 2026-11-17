import { describe, expect, it } from 'vitest';
import { Pipeline, encodeStage, mastersStage } from '../src/index.js';
import type { PipelineStage } from '../src/index.js';
import { heapGrowth } from './helpers.js';

const at = (universe: number, channel: number): number => (universe - 1) * 512 + (channel - 1);

function intensityMask(...channels: number[]): Uint8Array {
  const mask = new Uint8Array(512);
  for (const c of channels) mask[c - 1] = 1;
  return mask;
}

describe('Pipeline: stages', () => {
  it('has the documented merge order', () => {
    const p = new Pipeline(1);
    expect(p.stages.map((s) => s.name)).toEqual(['defaults', 'testLayer', 'masters', 'encode']);
  });

  it('outputs all zeros with no input', () => {
    const p = new Pipeline(2);
    p.run();
    expect(p.state.output.every((v) => v === 0)).toBe(true);
    expect(p.state.dirtyCount).toBe(0);
  });

  it('starts every frame from the defaults', () => {
    const p = new Pipeline(1);
    p.state.defaults[4] = 77;
    p.run();
    expect(p.state.output[4]).toBe(77);
  });

  it('inserts custom stages before a named stage', () => {
    const p = new Pipeline(1);
    const calls: string[] = [];
    const probe: PipelineStage = { name: 'probe', run: () => void calls.push('probe') };
    p.insertBefore('masters', probe);
    expect(p.stages.map((s) => s.name)).toEqual([
      'defaults',
      'testLayer',
      'probe',
      'masters',
      'encode',
    ]);
    p.run();
    expect(calls).toEqual(['probe']);
    expect(() => p.insertBefore('nope', probe)).toThrow();
  });
});

describe('Pipeline: test layer', () => {
  it('sets and releases channels', () => {
    const p = new Pipeline(2);
    p.state.setTestChannel(2, 5, 200);
    p.run();
    expect(p.state.output[at(2, 5)]).toBe(200);
    expect(p.state.output[at(1, 5)]).toBe(0);
    expect(p.state.testActiveCount).toBe(1);

    p.state.setTestChannel(2, 5, null);
    p.run();
    expect(p.state.output[at(2, 5)]).toBe(0);
    expect(p.state.testActiveCount).toBe(0);
  });

  it('overrides the defaults while active and falls back to them on release', () => {
    const p = new Pipeline(1);
    p.state.defaults[0] = 50;
    p.state.setTestChannel(1, 1, 255);
    p.run();
    expect(p.state.output[0]).toBe(255);
    p.state.setTestChannel(1, 1, null);
    p.run();
    expect(p.state.output[0]).toBe(50);
  });

  it('can force a channel to 0 (0 is a value, null is a release)', () => {
    const p = new Pipeline(1);
    p.state.defaults[0] = 50;
    p.state.setTestChannel(1, 1, 0);
    p.run();
    expect(p.state.output[0]).toBe(0);
  });

  it('counts each active channel once and ignores releasing an inactive one', () => {
    const p = new Pipeline(1);
    p.state.setTestChannel(1, 1, 10);
    p.state.setTestChannel(1, 1, 20);
    expect(p.state.testActiveCount).toBe(1);
    p.state.setTestChannel(1, 2, null);
    expect(p.state.testActiveCount).toBe(1);
  });

  it('rejects out-of-range addresses', () => {
    const p = new Pipeline(2);
    expect(() => p.state.setTestChannel(0, 1, 1)).toThrow(RangeError);
    expect(() => p.state.setTestChannel(3, 1, 1)).toThrow(RangeError);
    expect(() => p.state.setTestChannel(1, 0, 1)).toThrow(RangeError);
    expect(() => p.state.setTestChannel(1, 513, 1)).toThrow(RangeError);
    expect(() => p.state.setIntensityMask(1, new Uint8Array(5))).toThrow(RangeError);
  });
});

describe('Pipeline: masters (intensity mask)', () => {
  it('Grand Master scales only intensity channels', () => {
    const p = new Pipeline(1);
    p.state.setIntensityMask(1, intensityMask(1, 3));
    for (const c of [1, 2, 3]) p.state.setTestChannel(1, c, 200);
    p.state.grandMaster = 0.5;
    p.run();
    expect([...p.state.output.subarray(0, 3)]).toEqual([100, 200, 100]);
  });

  it('Blackout zeroes intensity channels and wins over Grand Master', () => {
    const p = new Pipeline(1);
    p.state.setIntensityMask(1, intensityMask(1));
    p.state.setTestChannel(1, 1, 255);
    p.state.setTestChannel(1, 2, 255);
    p.state.grandMaster = 1;
    p.state.blackout = true;
    p.run();
    expect([...p.state.output.subarray(0, 2)]).toEqual([0, 255]);
    p.state.blackout = false;
    p.run();
    expect([...p.state.output.subarray(0, 2)]).toEqual([255, 255]);
  });

  it('is a documented no-op for raw test channels when no mask is set (M1)', () => {
    const p = new Pipeline(1);
    p.state.setTestChannel(1, 1, 180);
    p.state.grandMaster = 0;
    p.state.blackout = true;
    p.run();
    expect(p.state.output[0]).toBe(180);
  });

  it('only affects the universe whose mask is set', () => {
    const p = new Pipeline(2);
    p.state.setIntensityMask(2, intensityMask(1));
    p.state.setTestChannel(1, 1, 100);
    p.state.setTestChannel(2, 1, 100);
    p.state.grandMaster = 0.25;
    p.run();
    expect(p.state.output[at(1, 1)]).toBe(100);
    expect(p.state.output[at(2, 1)]).toBe(25);
  });

  it('exposes masters as a standalone stage', () => {
    expect(mastersStage.name).toBe('masters');
  });
});

describe('Pipeline: encode', () => {
  it('rounds to nearest and clamps to 0..255', () => {
    const p = new Pipeline(1);
    // Replace the first stages with a stage that writes arbitrary floats.
    p.stages.splice(0, 3, {
      name: 'raw',
      run(state) {
        state.work[0] = 0.4;
        state.work[1] = 0.5;
        state.work[2] = 127.49;
        state.work[3] = 254.6;
        state.work[4] = 300;
        state.work[5] = -20;
      },
    });
    p.run();
    expect([...p.state.output.subarray(0, 6)]).toEqual([0, 1, 127, 255, 255, 0]);
    expect(p.stages.at(-1)).toBe(encodeStage);
  });

  it('writes into a caller-provided buffer (SharedArrayBuffer in the engine)', () => {
    const shared = new Uint8Array(new SharedArrayBuffer(2 * 512));
    const p = new Pipeline(2, shared);
    p.state.setTestChannel(2, 512, 42);
    p.run();
    expect(shared[1023]).toBe(42);
    expect(() => new Pipeline(2, new Uint8Array(10))).toThrow(RangeError);
  });
});

describe('Pipeline: dirty tracking', () => {
  it('marks only universes whose bytes changed', () => {
    const p = new Pipeline(3);
    p.state.setTestChannel(2, 1, 10);
    p.run();
    expect([...p.state.dirty]).toEqual([0, 1, 0]);
    expect(p.state.dirtyCount).toBe(1);

    // Nothing changed: clean frame.
    p.run();
    expect([...p.state.dirty]).toEqual([0, 0, 0]);
    expect(p.state.dirtyCount).toBe(0);

    p.state.setTestChannel(3, 7, 1);
    p.state.setTestChannel(1, 7, 1);
    p.run();
    expect([...p.state.dirty]).toEqual([1, 0, 1]);
    expect(p.state.dirtyCount).toBe(2);

    // Release marks the universe dirty once more.
    p.state.setTestChannel(2, 1, null);
    p.run();
    expect([...p.state.dirty]).toEqual([0, 1, 0]);
  });

  it('a master change that alters output marks the universe dirty', () => {
    const p = new Pipeline(2);
    p.state.setIntensityMask(1, intensityMask(1));
    p.state.setTestChannel(1, 1, 200);
    p.run();
    p.state.grandMaster = 0.5;
    p.run();
    expect([...p.state.dirty]).toEqual([1, 0]);
  });
});

describe('Pipeline: allocation discipline', () => {
  it('allocates nothing per frame (heap does not grow over many frames)', () => {
    const p = new Pipeline(4);
    p.state.setIntensityMask(1, intensityMask(1, 2, 3));
    p.state.setTestChannel(1, 1, 5);
    p.state.grandMaster = 0.7;
    p.run(); // warm up / JIT
    const grown = heapGrowth(() => {
      for (let i = 0; i < 20_000; i++) {
        p.state.setTestChannel(1, 2, i & 255);
        p.state.grandMaster = (i % 100) / 100;
        p.run();
      }
    });
    // A single 64-byte allocation per frame would be ~1.3 MB.
    expect(grown).toBeLessThan(256 * 1024);
  });
});
