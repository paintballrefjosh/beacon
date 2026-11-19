import { describe, expect, it } from 'vitest';
import { Pipeline } from '../src/index.js';
import { heapGrowth } from './helpers.js';
import { program, slot, slotValues } from './program-helper.js';

/**
 * Allocation discipline of the input layer. Kept in its own file so the JIT state is not shaped
 * by other tests (V8 boxes doubles in less optimized tiers).
 */
describe('InputLayer: allocation', () => {
  it('allocates nothing per frame with sources of every mode, fading and being refreshed', () => {
    const p = new Pipeline(2, undefined, undefined, { config: { applyMasters: 'intensity' } });
    p.state.playback.loadProgram(
      program(
        [
          slot({ key: 'f1/Dimmer', address: 1 }),
          slot({ key: 'f1/ColorAdd_R', address: 2 }),
          slot({ key: 'f2/Dimmer', address: 3 }),
        ],
        [],
      ),
    );
    p.state.playback.setParked(slotValues({ 0: 0.3, 1: 0.4 }));
    p.state.grandMaster = 0.5;
    const layer = p.state.input;
    const data = new Uint8Array(512);
    const optsHtp = { mode: 'htp' } as const;
    const optsLtp = { mode: 'ltp' } as const;
    const optsPri = { mode: 'priority', priority: 120 } as const;
    const optsFade = { mode: 'htp', timeoutMs: 40, release: 'fade', fadeMs: 80 } as const;
    let t = 0;
    const step = (i: number): void => {
      data.fill(i & 255);
      layer.set('a', 1, data, optsHtp);
      layer.set('b', 1, data, optsLtp);
      layer.set('c', 2, data, optsPri);
      if (i % 50 === 0) layer.set('d', 2, data, optsFade); // lapses and fades between refreshes
      p.run((t += 23));
    };
    for (let i = 0; i < 3000; i++) step(i); // warm up (also allocates the lazy buffers)
    let i = 3000;
    const grown = heapGrowth(() => {
      for (; i < 23_000; i++) step(i);
    });
    expect(grown).toBeLessThan(256 * 1024);
  });
});
