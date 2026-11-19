import { describe, expect, it } from 'vitest';
import { BEAT_FLASH_FRACTION, TempoClock, beatFlashLevel, parseBpm } from '../src/api/tempo.js';

describe('TempoClock', () => {
  it('is not ready before a reading', () => {
    const clock = new TempoClock();
    expect(clock.ready).toBe(false);
    expect(clock.bpm).toBeNull();
    expect(clock.beats(1000)).toBe(0);
  });

  it('interpolates the beat phase between readings', () => {
    const clock = new TempoClock();
    clock.update({ bpm: 120, beatPhase: 0.25, at: 10_000 });
    expect(clock.bpm).toBe(120);
    expect(clock.phase(10_000)).toBeCloseTo(0.25);
    // 120 BPM: a beat is 500 ms.
    expect(clock.phase(10_250)).toBeCloseTo(0.75);
    expect(clock.phase(10_500)).toBeCloseTo(0.25);
    expect(clock.beats(11_000)).toBeCloseTo(2.25);
  });

  it('ignores a reading that agrees with the prediction, and re-anchors on drift', () => {
    const clock = new TempoClock();
    clock.update({ bpm: 120, beatPhase: 0, at: 0 });
    clock.update({ bpm: 120, beatPhase: 0.01, at: 1000 });
    expect(clock.beats(1000)).toBeCloseTo(2);
    clock.update({ bpm: 120, beatPhase: 0.5, at: 1000 });
    expect(clock.beats(1000)).toBeCloseTo(2.5);
  });

  it('stays monotonic when the tempo changes', () => {
    const clock = new TempoClock();
    clock.update({ bpm: 120, beatPhase: 0, at: 0 });
    const before = clock.beats(2000);
    clock.update({ bpm: 90, beatPhase: 0.1, at: 2000 });
    expect(clock.bpm).toBe(90);
    expect(clock.beats(2000)).toBeGreaterThanOrEqual(before - 0.5);
    expect(clock.phase(2000)).toBeCloseTo(0.1);
    expect(clock.beats(2000 + 666.67)).toBeCloseTo(clock.beats(2000) + 1, 1);
  });

  it('changes the BPM now without moving the beat', () => {
    const clock = new TempoClock();
    clock.update({ bpm: 60, beatPhase: 0, at: 0 });
    clock.setBpm(120, 1500);
    expect(clock.beats(1500)).toBeCloseTo(1.5);
    expect(clock.beats(2000)).toBeCloseTo(2.5);
  });
});

describe('beat flash', () => {
  it('is lit on the beat and dark for the rest', () => {
    expect(beatFlashLevel(0)).toBe(1);
    expect(beatFlashLevel(BEAT_FLASH_FRACTION / 2)).toBeCloseTo(0.5);
    expect(beatFlashLevel(BEAT_FLASH_FRACTION)).toBe(0);
    expect(beatFlashLevel(0.6)).toBe(0);
    expect(beatFlashLevel(3.05)).toBeGreaterThan(0.5);
  });
});

describe('parseBpm', () => {
  it('accepts tempos in range, comma or dot', () => {
    expect(parseBpm('128')).toBe(128);
    expect(parseBpm(' 127,5 ')).toBe(127.5);
    expect(parseBpm('20')).toBe(20);
    expect(parseBpm('300')).toBe(300);
  });
  it('refuses the rest', () => {
    for (const text of ['', 'fast', '19', '301', '0', '-120', 'NaN']) {
      expect(parseBpm(text)).toBeNull();
    }
  });
});
