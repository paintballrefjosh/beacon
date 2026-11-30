import type { CueRecord, CuelistRecord, Group, PlaybackState } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { RealEngine } from '../src/engine/real-engine.js';
import { disposeAll } from './helpers.js';
import { addFixtures, harness, rgbwPar } from './rig-helpers.js';

afterEach(disposeAll);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

type Color = 'red' | 'blue' | 'white' | 'other';

/** Name the color an RGBW par shows (8ch mode: dimmer, R, G, B, W). */
function classify(dmx: (channel: number) => number, first: number): Color {
  const [r, g, b, w] = [dmx(first + 1), dmx(first + 2), dmx(first + 3), dmx(first + 4)];
  if (r > 200 && g < 40 && b < 40 && w < 40) return 'red';
  if (b > 200 && r < 40 && g < 40 && w < 40) return 'blue';
  // White is the white emitter, or all three colors (a white boost moves it to the emitter).
  if (w > 200 && r < 40 && g < 40 && b < 40) return 'white';
  if (r > 200 && g > 200 && b > 200) return 'white';
  return 'other';
}

const intervals = (changes: number[]): number[] =>
  changes.slice(1).map((t, i) => t - (changes[i] as number));
const median = (values: number[]): number =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] as number;

/**
 * M6 exit (SPEC §16): "Tempo-locked color chase across a group, recorded in a cue."
 *
 * Runs the real engine (worker thread, 44 Hz) and reads the DMX universe it outputs, which is
 * the buffer every sink (sACN, Art-Net, memory) sends.
 */
describe('M6 exit: a tempo-locked color chase across a group, recorded in a cue', () => {
  it('chases on the beat, and halving the tempo halves the step rate', async () => {
    const engine = new RealEngine();
    const h = await harness({
      server: { engine },
      prepare: (s) => {
        s.services.system.settings.set('outputs', {
          frameRateHz: 44,
          artnetDiscovery: true,
          universes: [],
        });
      },
    });
    const pars = await addFixtures(h, rgbwPar(), { count: 8, universe: 1, startAddress: 1 }, 1);
    const group = await h.ok<Group>('group.create', {
      name: 'Wash',
      fixtureIds: pars.map((f) => f.id),
    });
    const dmx = (channel: number): number => engine.getUniverse(1)[channel] as number;
    const colorOf = (fixture: number): Color => classify(dmx, fixture * 8);

    // 1. Select the group and build a red/blue/white chase over it, one cycle per beat, the 8
    //    pars spread evenly across the cycle, at full intensity.
    await h.ok('selection.set', { groupIds: [group.id] });
    await h.ok('programmer.setIntensity', { level: 1 });
    const RED = { r: 1, g: 0, b: 0, whiteBoost: false };
    const BLUE = { r: 0, g: 0, b: 1, whiteBoost: false };
    const WHITE = { r: 1, g: 1, b: 1, whiteBoost: true };
    const set = await h.ok<{ effect: { targets: { fixtureIds: string[] } } }>(
      'programmer.setEffect',
      {
        effect: {
          id: '01a1ec2e-9b93-74c4-a4e2-d5f683e26927',
          name: 'Color chase',
          targets: {},
          kind: 'color-chase',
          attributes: 'Color',
          colors: [RED, BLUE, WHITE],
          rate: { mode: 'tempo', multiplier: 1 },
          size: 1,
          // Solid colors: without `duty` a chase goes dark for half of every step.
          duty: 1,
          phase: { start: 0, spreadDeg: 360 },
        },
      },
    );
    expect(set.effect.targets.fixtureIds).toEqual(pars.map((f) => f.id));

    // 2. Tempo 120, then record cue 1: the chase is in the cue.
    expect(await h.ok('tempo.set', { bpm: 120 })).toEqual({ bpm: 120 });
    const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'Main' });
    const rec = await h.ok<{ cue: CueRecord }>('cue.record', { cuelistId: list.id });
    expect(rec.cue.effects).toHaveLength(1);
    expect(rec.cue.effects[0]?.kind).toBe('color-chase');
    expect(rec.cue.effects[0]?.targets.fixtureIds).toHaveLength(8);

    // The programmer was cleared, so nothing is on stage yet.
    await waitUntil(
      () => engine.getUniverse(1).every((v) => v === 0),
      'a dark stage before GO',
      4000,
    );

    // 3. GO: the chase runs. Sample the first par and watch its color change.
    await h.ok('cuelist.go', { cuelistId: list.id });
    await waitUntil(() => colorOf(0) !== 'other', 'the chase to start');
    expect((await h.get<PlaybackState>('/playback')).body.tempo.bpm).toBe(120);

    /** Sample par `fixture` for `ms`; returns the times (ms) its color changed. */
    const sample = async (
      ms: number,
      fixture = 0,
    ): Promise<{ changes: number[]; seen: Color[] }> => {
      const t0 = performance.now();
      const changes: number[] = [];
      const seen: Color[] = [];
      let last = colorOf(fixture);
      while (performance.now() - t0 < ms) {
        await sleep(2);
        const now = colorOf(fixture);
        if (now !== last) {
          changes.push(performance.now() - t0);
          seen.push(now);
          last = now;
        }
      }
      return { changes, seen };
    };

    // At 120 BPM a cycle (= one beat, 500 ms) of 3 colors steps every 500 / 3 ms.
    const fast = await sample(2500);
    expect(fast.changes.length).toBeGreaterThanOrEqual(10);
    const stepMs = 500 / 3;
    expect(median(intervals(fast.changes))).toBeGreaterThan(stepMs - 35);
    expect(median(intervals(fast.changes))).toBeLessThan(stepMs + 35);
    // Steps sit on a regular beat grid (tolerating scheduling jitter).
    const first = fast.changes[0] as number;
    for (let k = 0; k < fast.changes.length; k++) {
      const grid = first + k * stepMs;
      expect(Math.abs((fast.changes[k] as number) - grid)).toBeLessThan(50);
    }
    // The colors cycle red -> blue -> white from wherever it started.
    const order: Color[] = ['red', 'blue', 'white'];
    for (let k = 1; k < fast.seen.length; k++) {
      const prev = order.indexOf(fast.seen[k - 1] as Color);
      expect(fast.seen[k]).toBe(order[(prev + 1) % 3]);
    }

    // The 8 pars are spread across the cycle: they do not all show the same color.
    const now = Array.from({ length: 8 }, (_, i) => colorOf(i));
    expect(new Set(now).size).toBeGreaterThan(1);

    // 4. Half the tempo: half the step rate.
    expect(await h.ok('tempo.set', { bpm: 60 })).toEqual({ bpm: 60 });
    await sleep(100);
    const slow = await sample(3000);
    expect(slow.changes.length).toBeGreaterThanOrEqual(6);
    const slowStep = median(intervals(slow.changes));
    expect(slowStep).toBeGreaterThan(2 * stepMs - 50);
    expect(slowStep).toBeLessThan(2 * stepMs + 50);
    expect((await h.get<PlaybackState>('/playback')).body.tempo.bpm).toBe(60);

    // The tempo is saved with the show.
    const shows = (await h.get<{ id: string; settings: { tempoBpm: number } }[]>('/shows')).body;
    expect(shows.find((s) => s.id === h.show.id)?.settings.tempoBpm).toBe(60);
  }, 30_000);
});
