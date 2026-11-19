import { describe, expect, it } from 'vitest';
import { MidiClockEstimator } from '../src/index.js';

/** Small deterministic PRNG (mulberry32) so jitter is reproducible. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Run {
  emitted: { at: number; bpm: number }[];
}

/** Feed `seconds` of clock at `bpm` with +/- `jitterMs` of timestamp jitter. */
function feed(
  estimator: MidiClockEstimator,
  bpm: number,
  seconds: number,
  startMs: number,
  jitterMs: number,
  random: () => number,
): Run & { endMs: number } {
  const interval = 60_000 / bpm / 24;
  const emitted: Run['emitted'] = [];
  const ticks = Math.floor((seconds * 1000) / interval);
  for (let i = 0; i < ticks; i++) {
    const t = startMs + i * interval + (random() * 2 - 1) * jitterMs;
    const out = estimator.tick(t);
    if (out) emitted.push({ at: t, bpm: out.bpm });
  }
  return { emitted, endMs: startMs + ticks * interval };
}

describe('MidiClockEstimator', () => {
  for (const bpm of [60, 120, 174]) {
    it(`locks to ${bpm} BPM within 0.5 on +/-2 ms jitter and does not chatter`, () => {
      const estimator = new MidiClockEstimator();
      const { emitted } = feed(estimator, bpm, 20, 1000, 2, rng(bpm));
      expect(emitted.length).toBeGreaterThanOrEqual(1);
      for (const e of emitted) expect(Math.abs(e.bpm - bpm), `${e.bpm}`).toBeLessThanOrEqual(0.5);
      expect(emitted.length).toBeLessThanOrEqual(2);
      expect(Math.abs((estimator.bpm ?? 0) - bpm)).toBeLessThanOrEqual(0.5);
    });
  }

  it('reports perfect clocks exactly', () => {
    const estimator = new MidiClockEstimator();
    const { emitted } = feed(estimator, 128, 5, 0, 0, rng(1));
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.bpm).toBe(128);
  });

  it('needs a full window before the first report', () => {
    const estimator = new MidiClockEstimator();
    const interval = 60_000 / 120 / 24;
    for (let i = 0; i < 47; i++) expect(estimator.tick(i * interval)).toBeNull();
    expect(estimator.tick(47 * interval)).toBeNull();
    expect(estimator.tick(48 * interval)).toEqual({ bpm: 120 });
  });

  it('follows a tempo change and reports it once, at most every 500 ms', () => {
    const estimator = new MidiClockEstimator();
    const random = rng(7);
    const a = feed(estimator, 120, 6, 0, 1, random);
    const b = feed(estimator, 140, 8, a.endMs, 1, random);
    const all = [...a.emitted, ...b.emitted];
    expect(Math.abs((all[0]?.bpm ?? 0) - 120)).toBeLessThanOrEqual(0.5);
    const last = all[all.length - 1];
    expect(Math.abs((last?.bpm ?? 0) - 140)).toBeLessThanOrEqual(0.5);
    for (let i = 1; i < all.length; i++) {
      const prev = all[i - 1];
      const cur = all[i];
      expect(Math.abs((cur?.bpm ?? 0) - (prev?.bpm ?? 0))).toBeGreaterThanOrEqual(0.5);
      expect((cur?.at ?? 0) - (prev?.at ?? 0)).toBeGreaterThanOrEqual(500);
    }
  });

  it('rate-limits reports to 2 Hz even for a sweeping tempo', () => {
    const estimator = new MidiClockEstimator({ windowTicks: 24 });
    const emitted: number[] = [];
    let t = 0;
    // sweep 100 -> 160 BPM over 10 s
    while (t < 10_000) {
      const bpm = 100 + (t / 10_000) * 60;
      t += 60_000 / bpm / 24;
      const out = estimator.tick(t);
      if (out) emitted.push(t);
    }
    expect(emitted.length).toBeGreaterThan(2);
    expect(emitted.length).toBeLessThanOrEqual(21);
    for (let i = 1; i < emitted.length; i++) {
      expect((emitted[i] ?? 0) - (emitted[i - 1] ?? 0)).toBeGreaterThanOrEqual(500);
    }
  });

  it('resets on stop and measures the next run afresh', () => {
    const estimator = new MidiClockEstimator();
    const random = rng(3);
    const a = feed(estimator, 120, 5, 0, 1, random);
    expect(estimator.bpm).not.toBeNull();
    estimator.handle({ type: 'stop' }, a.endMs);
    expect(estimator.bpm).toBeNull();
    expect(estimator.running).toBe(false);
    estimator.handle({ type: 'start' }, a.endMs + 10);
    expect(estimator.running).toBe(true);
    const b = feed(estimator, 90, 6, a.endMs + 1000, 1, random);
    expect(b.emitted.length).toBeGreaterThanOrEqual(1);
    for (const e of b.emitted) expect(Math.abs(e.bpm - 90)).toBeLessThanOrEqual(0.5);
  });

  it('a long gap restarts the window (no bogus tempo from the pause)', () => {
    const estimator = new MidiClockEstimator();
    const random = rng(5);
    const a = feed(estimator, 120, 4, 0, 1, random);
    const b = feed(estimator, 120, 4, a.endMs + 5000, 1, random);
    for (const e of b.emitted) expect(Math.abs(e.bpm - 120)).toBeLessThanOrEqual(0.5);
    expect(estimator.bpm).toBeCloseTo(120, 0);
  });

  it('ignores estimates outside the tempo range', () => {
    const estimator = new MidiClockEstimator();
    const { emitted } = feed(estimator, 400, 3, 0, 0, rng(2));
    expect(emitted).toEqual([]);
  });

  it('continue keeps the window, handle ignores unrelated messages', () => {
    const estimator = new MidiClockEstimator();
    feed(estimator, 100, 4, 0, 0, rng(9));
    estimator.handle({ type: 'continue' }, 4000);
    expect(estimator.bpm).toBe(100);
    expect(estimator.handle({ type: 'noteOn', channel: 1, note: 1, velocity: 1 }, 4001)).toBeNull();
  });
});
