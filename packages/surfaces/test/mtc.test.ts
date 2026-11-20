import { framesToTimecode, parseTimecodeFrames, timecodeToFrames } from '@beacon/core';
import type { TimecodeRate } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import {
  MidiParser,
  MtcReader,
  encodeMtcFullFrame,
  generateMtc,
  isMtcFullFrame,
  mtcCycleBytes,
  parseMtcFullFrame,
} from '../src/index.js';
import type { MtcUpdate } from '../src/index.js';

function run(
  reader: MtcReader,
  options: Parameters<typeof generateMtc>[0],
): { updates: MtcUpdate[]; end: number } {
  const updates: MtcUpdate[] = [];
  const stream = generateMtc(options);
  let end = 0;
  for (const m of stream) {
    const u = reader.push(m.message, m.atMs);
    if (u) updates.push(u);
    end = m.atMs;
  }
  return { updates, end };
}

describe('MTC quarter frames', () => {
  it('encodes the nibbles of a cycle', () => {
    // 01:02:03:04 at 25 fps: frames 4 -> 4,0; seconds 3 -> 3,0; minutes 2 -> 2,0; hours 1, rate 1<<1.
    const f = parseTimecodeFrames('01:02:03:04', 25)!;
    expect(mtcCycleBytes(f, 25).map((b) => b.toString(16).padStart(2, '0'))).toEqual([
      '04',
      '10',
      '23',
      '30',
      '42',
      '50',
      '61',
      '72',
    ]);
  });

  it.each([24, 25, 29.97, 30] as TimecodeRate[])('decodes forward playback at %s fps', (rate) => {
    const start = parseTimecodeFrames(rate === 29.97 ? '00:00:59;20' : '00:00:59:20', rate)!;
    const reader = new MtcReader();
    const { updates } = run(reader, { rate, startFrames: start, quarterFrames: 8 * 12 });
    const last = updates.at(-1)!.state;
    expect(last.running).toBe(true);
    expect(last.direction).toBe('forward');
    expect(last.rate).toBe(rate);
    // the last message is the quarter frame start*4 + 95
    expect(last.frames).toBe(start + Math.floor(95 / 4));
    // positions step one frame at a time (also across the minute boundary)
    const frames = updates.map((u) => u.state.frames).filter((f): f is number => f !== null);
    for (let i = 1; i < frames.length; i++) {
      expect(frames[i]! - frames[i - 1]!).toBeLessThanOrEqual(1);
      expect(frames[i]! - frames[i - 1]!).toBeGreaterThanOrEqual(0);
    }
    expect(last.timecode).toEqual(framesToTimecode(last.frames!, rate));
  });

  it('reports the first position within two frames of the start', () => {
    const reader = new MtcReader();
    const start = 1000;
    const { updates } = run(reader, { rate: 30, startFrames: start, quarterFrames: 8 });
    // the first assembly completes at piece 7: position start + 7/4 frames -> frame start + 1
    expect(updates.at(-1)!.state.frames).toBe(start + 1);
  });

  it('keeps continuity across assemblies (no further locate after the first sync)', () => {
    const reader = new MtcReader();
    const { updates } = run(reader, { rate: 25, startFrames: 5000, quarterFrames: 8 * 20 });
    expect(updates.filter((u) => u.kind === 'locate').length).toBeLessThanOrEqual(1);
  });

  it('detects backward playback and tracks the position down', () => {
    const reader = new MtcReader();
    const start = 2001;
    const { updates } = run(reader, {
      rate: 30,
      startFrames: start,
      quarterFrames: 8 * 10,
      direction: 'backward',
    });
    const last = updates.at(-1)!.state;
    expect(last.direction).toBe('backward');
    expect(last.frames).toBe(start + Math.floor(-79 / 4));
  });

  it('flags a jump between cycles as a locate', () => {
    const reader = new MtcReader();
    run(reader, { rate: 30, startFrames: 1000, quarterFrames: 8 * 3 });
    const { updates } = run(reader, { rate: 30, startFrames: 9000, quarterFrames: 8 * 3 });
    const loc = updates.filter((u) => u.kind === 'locate');
    expect(loc.length).toBeGreaterThan(0);
    expect(loc.at(-1)!.state.frames).toBeGreaterThanOrEqual(9000);
    expect(loc.at(-1)!.state.frames).toBeLessThanOrEqual(9004);
  });

  it('is tolerant to arrival jitter', () => {
    const reader = new MtcReader();
    const stream = generateMtc({ rate: 30, startFrames: 3000, quarterFrames: 8 * 10 });
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
    let stopped: MtcUpdate | null = null;
    for (const m of stream) {
      reader.push(m.message, m.atMs + rnd() * 5);
      stopped = reader.tick(m.atMs + 5) ?? stopped;
    }
    expect(stopped).toBeNull();
    expect(reader.state.running).toBe(true);
    expect(reader.state.frames).toBe(3000 + Math.floor(79 / 4));
  });

  it('stops after a dropout and resumes', () => {
    const reader = new MtcReader();
    const { end } = run(reader, { rate: 30, startFrames: 4000, quarterFrames: 8 * 4 });
    expect(reader.tick(end + 50)).toBeNull();
    const stop = reader.tick(end + 120);
    expect(stop?.kind).toBe('stop');
    expect(stop?.state.running).toBe(false);
    expect(reader.tick(end + 500)).toBeNull();
    const stoppedAt = reader.state.frames!;
    const { updates } = run(reader, {
      rate: 30,
      startFrames: stoppedAt,
      quarterFrames: 8 * 3,
      startMs: end + 600,
    });
    expect(updates[0]!.state.running).toBe(true);
    expect(reader.state.frames!).toBeGreaterThanOrEqual(stoppedAt);
  });

  it('survives missed pieces by resynchronising at the next assembly', () => {
    const reader = new MtcReader();
    const stream = generateMtc({ rate: 25, startFrames: 600, quarterFrames: 8 * 6 });
    stream.splice(11, 1); // lose one piece
    for (const m of stream) reader.push(m.message, m.atMs);
    expect(reader.state.frames).toBe(600 + Math.floor((8 * 6 - 1) / 4));
  });
});

describe('MTC full frame', () => {
  it('encodes and decodes', () => {
    const tc = framesToTimecode(parseTimecodeFrames('10:20:30;12', 29.97)!, 29.97);
    const data = encodeMtcFullFrame(tc, 29.97);
    expect(isMtcFullFrame(data)).toBe(true);
    expect(data[4]).toBe((2 << 5) | 10);
    const back = parseMtcFullFrame(data)!;
    expect(back.rate).toBe(29.97);
    expect(back.timecode).toEqual(tc);
    expect(back.frames).toBe(timecodeToFrames(tc, 29.97));
  });

  it('is a locate for the reader and parses from raw bytes', () => {
    const reader = new MtcReader();
    const tc = framesToTimecode(90000, 30);
    const bytes = Uint8Array.of(0xf0, ...encodeMtcFullFrame(tc, 30, 0x7f), 0xf7);
    const [msg] = new MidiParser().push(bytes);
    const update = reader.push(msg!, 0)!;
    expect(update.kind).toBe('locate');
    expect(update.state).toMatchObject({ frames: 90000, rate: 30, running: false });
    // MSC-looking sysex is ignored
    expect(
      reader.push({ type: 'sysex', data: Uint8Array.of(0x7f, 0x7f, 0x02, 0x01, 0x01) }, 1),
    ).toBeNull();
  });

  it('a quarter-frame stream from the located frame continues without a jump', () => {
    const reader = new MtcReader();
    reader.push({ type: 'sysex', data: encodeMtcFullFrame(framesToTimecode(3000, 25), 25) }, 0);
    const { updates } = run(reader, { rate: 25, startFrames: 3000, quarterFrames: 8 * 5 });
    expect(updates.filter((u) => u.kind === 'locate')).toHaveLength(0);
    expect(reader.state.frames).toBe(3000 + Math.floor(39 / 4));
  });
});
