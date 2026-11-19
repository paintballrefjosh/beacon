import type { PlaybackProgram, ProgramCue, ProgramCuelist, ProgramSlot } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { Pipeline } from '../src/index.js';
import { slot } from './program-helper.js';

/**
 * Cue transitions: the bulk rebase (a cue that sets every slot of its cuelist after the previous
 * transition finished) must give exactly the same output as the per-slot rebase, and a
 * transition frame of a ~34k slot rig must stay cheap.
 */

/** xorshift32 -> [0, 1), deterministic. */
function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    return x / 0x100000000;
  };
}

const CATEGORIES = ['Position', 'Color', 'Beam', 'Control'] as const;

function randomProgram(r: () => number): PlaybackProgram {
  const slots: ProgramSlot[] = [];
  const fixtures = 3 + Math.floor(r() * 6);
  for (let f = 0; f < fixtures; f++) {
    const virtual = r() < 0.3;
    const count = 3 + Math.floor(r() * 4);
    let address = f * 8 + 1;
    const first = slots.length;
    if (!virtual) {
      slots.push(
        slot({
          key: `f${f}/Dimmer`,
          address: address++,
          curve: (Math.floor(r() * 3) % 3) as 0 | 1 | 2,
        }),
      );
    }
    for (let i = 0; i < count; i++) {
      slots.push(
        slot({
          key: `f${f}/A${i}`,
          category: CATEGORIES[Math.floor(r() * CATEGORIES.length)]!,
          snap: r() < 0.2,
          address: address++,
          resolution: r() < 0.3 ? 16 : 8,
          invert: r() < 0.2,
          default: r() < 0.3 ? 0.25 : 0,
          scaledBy: virtual ? first + count : -1,
        }),
      );
    }
    if (virtual) slots.push(slot({ key: `f${f}/Dimmer`, universe: 0, address: 0 }));
  }
  const secs = (): number => (r() < 0.2 ? 0 : Math.floor(r() * 5) / 2);
  const cuelists: ProgramCuelist[] = [];
  for (let c = 0, lists = 1 + Math.floor(r() * 3); c < lists; c++) {
    const subset = r() < 0.4;
    const cues: ProgramCue[] = [];
    for (let k = 0, count = 1 + Math.floor(r() * 4); k < count; k++) {
      const indexes: number[] = [];
      const values: number[] = [];
      const full = !subset && r() < 0.8;
      for (let s = 0; s < slots.length; s++) {
        if (!full && r() < 0.4) continue;
        indexes.push(s);
        // Some slots keep the previous cue's value so "no change" paths are exercised.
        const prev = cues[k - 1];
        const at = prev ? prev.slots.indexOf(s) : -1;
        values.push(r() < 0.2 && at >= 0 ? prev!.values[at]! : r() < 0.2 ? Math.round(r()) : r());
      }
      const byCategory: ProgramCue['timing']['byCategory'] = {};
      if (r() < 0.5) byCategory.Position = { fadeSec: secs(), delaySec: secs() / 2 };
      if (r() < 0.3) byCategory.Beam = { fadeSec: secs(), delaySec: 0 };
      const trigger = r();
      cues.push({
        id: `c${c}_${k}`,
        number: `${k + 1}`,
        name: `c${k}`,
        slots: Int32Array.from(indexes),
        values: Float32Array.from(values),
        timing: {
          fadeInSec: secs(),
          delayInSec: secs() / 2,
          fadeOutSec: secs(),
          delayOutSec: secs() / 2,
          byCategory,
          curve: (['linear', 'ease', 'snap'] as const)[Math.floor(r() * 3)]!,
        },
        trigger:
          k === 0 || trigger < 0.4
            ? { kind: 'go' }
            : trigger < 0.7
              ? { kind: 'follow', waitSec: secs() / 2 }
              : { kind: 'wait', waitSec: secs() },
        link: r() < 0.1 ? { cueIndex: 0, loopCount: 1 + Math.floor(r() * 2) } : null,
        markEnabled: r() < 0.6,
        effects: [],
      });
    }
    cuelists.push({
      id: `L${c}`,
      number: c + 1,
      name: `L${c}`,
      priority: Math.floor(r() * 2),
      intensityMerge: r() < 0.5 ? 'HTP' : 'LTP',
      unrecordedFixtures: r() < 0.5 ? 'release' : 'hold',
      releaseTimeSec: Math.floor(r() * 3),
      wrap: r() < 0.5,
      masterLevel: r() < 0.8 ? 1 : 0.5,
      cues,
    });
  }
  return {
    version: 1,
    slots,
    cuelists,
    settings: { backTimeSec: r() < 0.3 ? 1 : null, snapAt: r() < 0.5 ? 0 : 0.5 },
  };
}

describe('cue rebase', () => {
  it('bulk and per-slot rebase give identical output (randomised scenarios)', () => {
    let compared = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const r = rng(seed * 7919);
      const program = randomProgram(r);
      const fast = new Pipeline(1, undefined, { fastRebase: true });
      const slow = new Pipeline(1, undefined, { fastRebase: false });
      fast.state.playback.loadProgram(program);
      slow.state.playback.loadProgram(program);
      const ids = program.cuelists.map((l) => l.id);
      const both = (fn: (e: Pipeline['state']['playback']) => void): void => {
        fn(fast.state.playback);
        fn(slow.state.playback);
      };
      let t = 1000;
      for (let step = 0; step < 150; step++) {
        const x = r();
        const id = ids[Math.floor(r() * ids.length)]!;
        if (x < 0.12) both((e) => e.go(id));
        else if (x < 0.15) both((e) => e.back(id));
        else if (x < 0.18) {
          const cueIndex = Math.floor(r() * 4);
          both((e) => e.jump(id, cueIndex));
        } else if (x < 0.21) both((e) => e.release(id));
        else if (x < 0.235) {
          const level = r();
          both((e) => e.setCuelistMaster(id, level));
        } else if (x < 0.26) {
          const slots = Int32Array.of(Math.floor(r() * program.slots.length));
          const values = Float32Array.of(r());
          const fadeSec = r() < 0.5 ? 0 : 1;
          both((e) => e.setProgrammer({ slots, values }, fadeSec));
        }
        t += r() < 0.3 ? 0 : r() < 0.5 ? 23 : Math.floor(r() * 900);
        fast.run(t);
        slow.run(t);
        expect(fast.state.playback.computedLastFrame).toBe(slow.state.playback.computedLastFrame);
        // Exact equality: the same arithmetic runs on both paths.
        expect(Array.from(fast.state.playback.published)).toEqual(
          Array.from(slow.state.playback.published),
        );
        expect(Array.from(fast.state.base.subarray(0, 64))).toEqual(
          Array.from(slow.state.base.subarray(0, 64)),
        );
        compared++;
      }
    }
    expect(compared).toBe(150 * 150);
  });

  it('keeps a transition frame of a ~34k slot rig cheap', () => {
    const universes = 64;
    const slots: ProgramSlot[] = [];
    for (let u = 1; u <= universes; u++) {
      for (let f = 0; f < 68; f++) {
        const base = (f * 7) % 500;
        slots.push(
          slot({ key: `u${u}f${f}/Dimmer`, universe: u, address: base + 1 }),
          slot({ key: `u${u}f${f}/Pan`, category: 'Position', universe: u, address: base + 2 }),
          slot({ key: `u${u}f${f}/Tilt`, category: 'Position', universe: u, address: base + 3 }),
          slot({ key: `u${u}f${f}/ColorAdd_R`, universe: u, address: base + 4 }),
          slot({ key: `u${u}f${f}/ColorAdd_G`, universe: u, address: base + 5 }),
          slot({ key: `u${u}f${f}/ColorAdd_B`, universe: u, address: base + 6 }),
          slot({ key: `u${u}f${f}/Zoom`, category: 'Beam', universe: u, address: base + 7 }),
          slot({ key: `u${u}f${f}/Gobo1`, category: 'Beam', snap: true, address: base + 8 }),
        );
      }
    }
    const r = rng(42);
    const look = (id: string): ProgramCue => {
      const values = Float32Array.from(slots, (s) => (s.snap ? Math.floor(r() * 4) / 3 : r()));
      return {
        id,
        number: id,
        name: id,
        slots: Int32Array.from(slots, (_, i) => i),
        values,
        timing: {
          fadeInSec: 1,
          delayInSec: 0,
          fadeOutSec: 1,
          delayOutSec: 0,
          byCategory: { Position: { fadeSec: 2, delaySec: 0 } },
          curve: 'ease',
        },
        trigger: { kind: 'go' },
        link: null,
        markEnabled: true,
        effects: [],
      };
    };
    const pipeline = new Pipeline(universes);
    pipeline.state.playback.loadProgram({
      version: 1,
      slots,
      cuelists: [
        {
          id: 'L',
          number: 1,
          name: 'L',
          priority: 0,
          intensityMerge: 'HTP',
          unrecordedFixtures: 'release',
          releaseTimeSec: 1,
          wrap: true,
          masterLevel: 1,
          cues: [look('a'), look('b')],
        },
      ],
      settings: { backTimeSec: null, snapAt: 0 },
    });
    expect(slots.length).toBeGreaterThan(30_000);

    let t = 1000;
    pipeline.run(t);
    const times: number[] = [];
    for (let go = 0; go < 14; go++) {
      pipeline.state.playback.go('L');
      t += 23;
      const start = performance.now();
      pipeline.run(t);
      times.push(performance.now() - start);
      expect(pipeline.state.playback.computedLastFrame).toBe(true);
      for (let i = 0; i < 4; i++) pipeline.run((t += 1000)); // let the transition finish
    }
    // The first transitions run cold (JIT); judge the median of the rest. Generous bound: a
    // transition frame is ~1 ms on a developer machine, steady frames included.
    const settled = times.slice(4).sort((a, b) => a - b);
    const median = settled[settled.length >> 1]!;
    expect(median).toBeLessThan(10);
  });
});
