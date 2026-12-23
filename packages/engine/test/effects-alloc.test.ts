import { describe, expect, it } from 'vitest';
import { Pipeline } from '../src/index.js';
import { heapGrowth } from './helpers.js';
import { cue, cuelist, effect, program, slot } from './program-helper.js';

/**
 * Allocation discipline of effect playback. Kept in its own file so the JIT state is not
 * shaped by other tests (V8 boxes doubles in less optimized tiers).
 */
describe('effect allocation', () => {
  it('effects allocate nothing per entry per frame', () => {
    // 1500 entries on every generator kind: a per-entry allocation (16 B) would be 24 KB a frame.
    const N = 1500;
    const many = Array.from({ length: N }, (_, i) => i);
    const bigSlots = many.map((i) =>
      slot({
        key: `f${i}/Dimmer`,
        address: (i % 512) + 1,
        universe: 1 + Math.floor(i / 512),
      }),
    );
    const phases = Float32Array.from(many, (i) => i / N);
    const p = new Pipeline(3);
    const pb = p.state.playback;
    const waves = [0, 1, 2, 3, 4, 5, 6, 7].map((w) =>
      effect(`w${w}`, many, { waveform: w as 0, size: 0.3, phases }),
    );
    const shape = effect('shape', many, {
      kind: 'shape',
      shape: 1,
      roles: new Uint8Array(N).fill(1),
      phases,
    });
    const chase = effect('chase', many, {
      kind: 'chase',
      steps: 3,
      stepValues: new Float32Array(N * 3).fill(0.5),
      duty: 0.8,
      stepFade: 0.5,
      phases,
    });
    // The same with Overlap (the entries take turns).
    const turns = { window: 0.4, waitLow: new Uint8Array(N).fill(1) };
    const turnWave = effect('turnWave', many, { waveform: 1, phases, ...turns });
    const turnSine = effect('turnSine', many, { phases, ...turns });
    const turnRandom = effect('turnRandom', many, { waveform: 6, phases, ...turns });
    const eased = { ...turns, waitLow: new Uint8Array(N).fill(2) };
    const turnShape = { ...shape, id: 'turnShape', ...eased };
    const turnChase = { ...chase, id: 'turnChase', ...turns };
    const taking = [turnWave, turnSine, turnRandom, turnShape, turnChase];
    const tempo = effect('tempo', many, { rate: { mode: 'tempo', multiplier: 1 }, phases });
    pb.loadProgram(
      program(bigSlots, [
        cuelist('A', [
          cue('a1', { 0: 0.5 }, { effects: [...waves, shape, chase, ...taking, tempo] }),
        ]),
      ]),
    );
    pb.go('A');
    pb.setProgrammerEffects([effect('p', many, { size: 0.2, waveform: 6, phases })]);
    pb.setTempo(133);
    let t = 0;
    for (let i = 0; i < 1500; i++) p.run((t += 23));
    const frames = 3000;
    const grown = heapGrowth(() => {
      for (let i = 0; i < frames; i++) p.run((t += 23));
    });
    // 17 effects evaluated through the typed-array argument block (`applyEffectArgs`): nothing
    // per effect. About 23 B a frame remain, a fixed cost of the frame loop that does not grow
    // with the effect count (a per-effect boxed argument would add 16+ B each, 200+ in total).
    expect(grown / frames).toBeLessThan(64);
  });
});
