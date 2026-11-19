import type { ProgramSlot } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { Pipeline, encodeStage, mastersStage, testLayerStage } from '../src/index.js';
import type { PipelineStage } from '../src/index.js';
import { heapGrowth } from './helpers.js';
import { cue, cuelist, program, slot, slotValues, timing } from './program-helper.js';

const at = (universe: number, channel: number): number => (universe - 1) * 512 + (channel - 1);

/** A pipeline with one dimmer slot (u1 ch1) and one raw-ish color slot (u1 ch2). */
function simple(universeCount = 1) {
  const p = new Pipeline(universeCount);
  p.state.playback.loadProgram(
    program(
      [slot({ key: 'f1/Dimmer', address: 1 }), slot({ key: 'f1/ColorAdd_R', address: 2 })],
      [],
    ),
  );
  return p;
}

describe('Pipeline: stages', () => {
  it('has the documented merge order (SPEC 5.1) with the test layer last', () => {
    const p = new Pipeline(1);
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
    ]);
  });

  it('outputs all zeros with no input', () => {
    const p = new Pipeline(2);
    p.run(0);
    expect(p.state.output.every((v) => v === 0)).toBe(true);
    expect(p.state.dirtyCount).toBe(0);
  });

  it('starts every frame from the slot defaults', () => {
    const p = new Pipeline(1);
    p.state.playback.loadProgram(
      program([slot({ key: 'f/Dimmer', address: 5, default: 0.4, intensity: false })], []),
    );
    p.run(0);
    expect(p.state.output[4]).toBe(102);
  });

  it('inserts custom stages before a named stage', () => {
    const p = new Pipeline(1);
    const calls: string[] = [];
    const probe: PipelineStage = { name: 'probe', run: () => void calls.push('probe') };
    p.insertBefore('masters', probe);
    expect(p.stages.map((s) => s.name).slice(3, 6)).toEqual(['parked', 'probe', 'masters']);
    p.run(0);
    expect(calls).toEqual(['probe']);
    expect(() => p.insertBefore('nope', probe)).toThrow();
  });

  it('exposes stages as standalone objects', () => {
    expect(mastersStage.name).toBe('masters');
    expect(encodeStage.name).toBe('encode');
    expect(testLayerStage.name).toBe('testLayer');
  });
});

describe('Pipeline: test layer', () => {
  it('sets and releases channels', () => {
    const p = new Pipeline(2);
    p.state.setTestChannel(2, 5, 200);
    p.run(0);
    expect(p.state.output[at(2, 5)]).toBe(200);
    expect(p.state.output[at(1, 5)]).toBe(0);
    expect(p.state.testActiveCount).toBe(1);

    p.state.setTestChannel(2, 5, null);
    p.run(20);
    expect(p.state.output[at(2, 5)]).toBe(0);
    expect(p.state.testActiveCount).toBe(0);
  });

  it('wins over slot output, masters and blackout, and releases back to the slot value', () => {
    const p = simple();
    p.state.playback.setParked(slotValues({ 0: 1, 1: 0.5 }));
    p.run(0);
    expect([p.state.output[0], p.state.output[1]]).toEqual([255, 128]);

    p.state.setTestChannel(1, 1, 7);
    p.state.setTestChannel(1, 2, 0);
    p.state.grandMaster = 0;
    p.state.blackout = true;
    p.run(20);
    expect([p.state.output[0], p.state.output[1]]).toEqual([7, 0]);

    p.state.setTestChannel(1, 1, null);
    p.state.setTestChannel(1, 2, null);
    p.state.blackout = false;
    p.state.grandMaster = 1;
    p.run(40);
    expect([p.state.output[0], p.state.output[1]]).toEqual([255, 128]);
  });

  it('can force a channel to 0 (0 is a value, null is a release)', () => {
    const p = simple();
    p.state.playback.setParked(slotValues({ 1: 1 }));
    p.state.setTestChannel(1, 2, 0);
    p.run(0);
    expect(p.state.output[1]).toBe(0);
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
  });
});

describe('Pipeline: masters', () => {
  it('Grand Master scales only intensity slots', () => {
    const p = simple();
    p.state.playback.setParked(slotValues({ 0: 0.8, 1: 0.8 }));
    p.state.grandMaster = 0.5;
    p.run(0);
    expect([p.state.output[0], p.state.output[1]]).toEqual([102, 204]);
  });

  it('Blackout zeroes intensity and wins over Grand Master; raw test channels stay', () => {
    const p = simple();
    p.state.playback.setParked(slotValues({ 0: 1, 1: 1 }));
    p.state.setTestChannel(1, 3, 255);
    p.state.blackout = true;
    p.run(0);
    expect([...p.state.output.subarray(0, 3)]).toEqual([0, 255, 255]);
    p.state.blackout = false;
    p.run(20);
    expect([...p.state.output.subarray(0, 3)]).toEqual([255, 255, 255]);
  });

  it('is a no-op for raw test channels when no program is loaded', () => {
    const p = new Pipeline(1);
    p.state.setTestChannel(1, 1, 180);
    p.state.grandMaster = 0;
    p.state.blackout = true;
    p.run(0);
    expect(p.state.output[0]).toBe(180);
  });
});

describe('Pipeline: encode', () => {
  it('rounds to nearest and clamps to 0..255 (8-bit)', () => {
    const p = new Pipeline(1);
    p.state.playback.loadProgram(
      program(
        [0.001, 0.002, 0.4999, 0.5, 0.998, 1.5, -2].map((_d, i) =>
          slot({ key: `f/Color_${i}`, address: i + 1, intensity: false }),
        ),
        [],
      ),
    );
    p.state.playback.setParked(
      slotValues({ 0: 0.001, 1: 0.002, 2: 0.4999, 3: 0.5, 4: 0.998, 5: 1.5, 6: -2 }),
    );
    p.run(0);
    expect([...p.state.output.subarray(0, 7)]).toEqual([0, 1, 127, 128, 254, 255, 0]);
  });

  it('writes 16-bit values big-endian across two channels', () => {
    const p = new Pipeline(1);
    p.state.playback.loadProgram(
      program([slot({ key: 'f/Pan', address: 10, resolution: 16, intensity: false })], []),
    );
    p.state.playback.setParked(slotValues({ 0: 0.5 }));
    p.run(0);
    const v = Math.round(0.5 * 65535);
    expect([p.state.output[9], p.state.output[10]]).toEqual([v >> 8, v & 255]);
    p.state.playback.setParked(slotValues({ 0: 1 }));
    p.run(20);
    expect([p.state.output[9], p.state.output[10]]).toEqual([255, 255]);
  });

  it('writes 24-bit values big-endian across three channels', () => {
    const p = new Pipeline(1);
    p.state.playback.loadProgram(
      program([slot({ key: 'f/Pan', address: 1, resolution: 24, intensity: false })], []),
    );
    p.state.playback.setParked(slotValues({ 0: 0.25 }));
    p.run(0);
    const v = Math.round(0.25 * 16777215);
    expect([...p.state.output.subarray(0, 3)]).toEqual([v >> 16, (v >> 8) & 255, v & 255]);
  });

  it('skips virtual slots (universe 0) and slots addressing outside the engine', () => {
    const notices: string[] = [];
    const q = new Pipeline(1, undefined, { onNotice: (m) => notices.push(m) });
    q.state.playback.loadProgram(
      program(
        [
          slot({ key: 'f/Dimmer', universe: 0, address: 0 }),
          slot({ key: 'g/Pan', universe: 2, address: 1, intensity: false }),
          slot({ key: 'h/Pan', universe: 1, address: 512, resolution: 16, intensity: false }),
        ],
        [],
      ),
    );
    q.state.playback.setParked(slotValues({ 0: 1, 1: 1, 2: 1 }));
    q.run(0);
    expect(q.state.output.every((b) => b === 0)).toBe(true);
    expect(notices.some((n) => /outside/.test(n))).toBe(true);
  });

  it('writes into a caller-provided buffer (SharedArrayBuffer in the engine)', () => {
    const shared = new Uint8Array(new SharedArrayBuffer(2 * 512));
    const p = new Pipeline(2, shared);
    p.state.setTestChannel(2, 512, 42);
    p.run(0);
    expect(shared[1023]).toBe(42);
    expect(() => new Pipeline(2, new Uint8Array(10))).toThrow(RangeError);
  });
});

describe('Pipeline: dirty tracking', () => {
  it('marks only universes whose bytes changed', () => {
    const p = new Pipeline(3);
    p.state.setTestChannel(2, 1, 10);
    p.run(0);
    expect([...p.state.dirty]).toEqual([0, 1, 0]);
    expect(p.state.dirtyCount).toBe(1);

    // Nothing changed: clean frame.
    p.run(20);
    expect([...p.state.dirty]).toEqual([0, 0, 0]);
    expect(p.state.dirtyCount).toBe(0);

    p.state.setTestChannel(3, 7, 1);
    p.state.setTestChannel(1, 7, 1);
    p.run(40);
    expect([...p.state.dirty]).toEqual([1, 0, 1]);
    expect(p.state.dirtyCount).toBe(2);

    // Release marks the universe dirty once more.
    p.state.setTestChannel(2, 1, null);
    p.run(60);
    expect([...p.state.dirty]).toEqual([0, 1, 0]);
  });

  it('a master change that alters output marks the universe dirty', () => {
    const p = simple(2);
    p.state.playback.setParked(slotValues({ 0: 1 }));
    p.run(0);
    p.state.grandMaster = 0.5;
    p.run(20);
    expect([...p.state.dirty]).toEqual([1, 0]);
  });

  it('a cue fade dirties the universe on every frame while it moves, then goes quiet', () => {
    const p = new Pipeline(2);
    p.state.playback.loadProgram(
      program(
        [slot({ key: 'f/Dimmer' })],
        [cuelist('L', [cue('c1', { 0: 1 }, { timing: timing({ fadeInSec: 1 }) })])],
      ),
    );
    p.state.playback.go('L');
    const dirty: number[] = [];
    for (let t = 0; t <= 1400; t += 20) {
      p.run(t);
      dirty.push(p.state.dirtyCount);
    }
    expect(dirty.slice(1, 50).every((d) => d === 1)).toBe(true);
    expect(dirty.slice(55).every((d) => d === 0)).toBe(true);
    expect(p.state.output[0]).toBe(255);
    expect(p.state.playback.computedLastFrame).toBe(false);
  });
});

describe('Pipeline: allocation discipline', () => {
  it('allocates nothing per frame (heap does not grow over many frames)', () => {
    const p = new Pipeline(4);
    const slots: ProgramSlot[] = [];
    for (let i = 0; i < 64; i++) {
      slots.push(slot({ key: `f${i}/Dimmer`, address: i + 1 }));
      slots.push(
        slot({ key: `f${i}/Pan`, address: 100 + i * 2, resolution: 16, intensity: false }),
      );
    }
    const long = { timing: timing({ fadeInSec: 600, fadeOutSec: 600 }) };
    const vals = (v: number): Record<number, number> =>
      Object.fromEntries(slots.map((_, i) => [i, v]));
    p.state.playback.loadProgram(
      program(slots, [
        cuelist('A', [cue('a1', vals(1), long), cue('a2', vals(0), long)]),
        cuelist('B', [cue('b1', vals(0.5), long)], { intensityMerge: 'LTP', priority: 1 }),
      ]),
    );
    p.state.playback.go('A');
    p.state.playback.go('B');
    p.state.playback.setProgrammer(slotValues({ 0: 0.3 }), 600);
    p.state.setTestChannel(1, 1, 5);
    let t = 0;
    for (let i = 0; i < 2000; i++) p.run((t += 23)); // warm up / JIT
    const grown = heapGrowth(() => {
      for (let i = 0; i < 20_000; i++) {
        p.state.setTestChannel(1, 2, i & 255);
        p.state.grandMaster = (i % 100) / 100;
        p.run((t += 23));
      }
    });
    // A single 64-byte allocation per frame would be ~1.3 MB.
    expect(grown).toBeLessThan(256 * 1024);
  });
});
