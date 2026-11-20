import type { CuelistTimecode, ProgramTimecodeCuelist, TimecodeRate } from '@beacon/core';
import { describe, expect, it } from 'vitest';
import { CueTriggerEngine } from '../src/timecode/cue-trigger.js';
import type { TimecodeAction, TimecodeUpdate } from '../src/timecode/cue-trigger.js';

const LIST = 'cuelist-1';

function list(
  frames: string[],
  timecode: Partial<CuelistTimecode> = {},
  id = LIST,
): ProgramTimecodeCuelist {
  return {
    cuelistId: id,
    cuelistNumber: 1,
    name: 'Show',
    timecode: { enabled: true, source: 'src', followMode: 'chase', ...timecode },
    cues: frames.map((frame, i) => ({
      cueId: `${id}-cue${i + 1}`,
      cueNumber: String(i + 1),
      frame,
    })),
  };
}

function setup(
  frames: string[],
  timecode: Partial<CuelistTimecode> = {},
  active: Record<string, string | null> = {},
) {
  const engine = new CueTriggerEngine({
    isActive: (cuelistId, cueId) => active[cuelistId] === cueId,
  });
  engine.setCuelists([list(frames, timecode)]);
  let now = 0;
  const feed = (
    frame: number,
    options: Partial<TimecodeUpdate> = {},
    rate: TimecodeRate = 30,
  ): TimecodeAction[] => {
    now += 10;
    return engine.update(
      {
        sourceId: 'src',
        frames: frame,
        rate,
        running: true,
        direction: 'forward',
        locate: false,
        ...options,
      },
      now,
    );
  };
  /** Run frames `from..to` (inclusive) one at a time and collect the fired cue numbers. */
  const play = (from: number, to: number, rate: TimecodeRate = 30): string[] => {
    const fired: string[] = [];
    for (let f = from; f <= to; f++) {
      for (const a of feed(f, {}, rate)) if (a.kind === 'jump') fired.push(a.cueNumber);
    }
    return fired;
  };
  return { engine, feed, play };
}

const jumps = (actions: TimecodeAction[]): string[] =>
  actions.flatMap((a) => (a.kind === 'jump' ? [a.cueNumber] : []));

describe('cue firing: crossing', () => {
  it('fires each cue once as its frame is crossed', () => {
    const { play, feed } = setup(['00:00:01:00', '00:00:02:00', '00:00:04:00'], {
      followMode: 'trigger',
    });
    feed(0, { running: false }); // armed at the start
    expect(play(1, 29)).toEqual([]);
    expect(play(30, 59)).toEqual(['1']);
    expect(play(60, 130)).toEqual(['2', '3']);
    expect(play(131, 200)).toEqual([]);
  });

  it('fires on the exact frame, not before', () => {
    const { feed } = setup(['00:00:01:00'], { followMode: 'trigger' });
    feed(0, { running: false });
    expect(jumps(feed(29))).toEqual([]);
    expect(jumps(feed(30))).toEqual(['1']);
    expect(jumps(feed(30))).toEqual([]);
    expect(jumps(feed(31))).toEqual([]);
  });

  it('applies the offset (negative offset for a 01:00:00:00 start)', () => {
    const { feed } = setup(['00:00:01:00'], { followMode: 'trigger', offsetFrames: -108000 });
    feed(108000 - 1, { running: false });
    expect(jumps(feed(108000 + 29))).toEqual([]);
    expect(jumps(feed(108000 + 30))).toEqual(['1']);
  });

  it('positive offset shifts the other way', () => {
    const { feed } = setup(['00:00:01:00'], { followMode: 'trigger', offsetFrames: 30 });
    feed(-30, { running: false });
    expect(jumps(feed(-1))).toEqual([]);
    expect(jumps(feed(0))).toEqual(['1']); // source frame 0 + 30 = the cue's frame
  });

  it('shared frames: the later cue in order wins, fired once', () => {
    const { feed } = setup(['00:00:01:00', '00:00:01:00', '00:00:01:00'], {
      followMode: 'trigger',
    });
    feed(0, { running: false });
    expect(jumps(feed(29))).toEqual([]);
    expect(jumps(feed(30))).toEqual(['3']);
  });

  it('a gap of several frames fires only the last crossed cue', () => {
    const { feed } = setup(['00:00:01:00', '00:00:01:05', '00:00:01:10'], {
      followMode: 'trigger',
    });
    feed(29, { running: false });
    expect(jumps(feed(40))).toEqual(['3']);
  });

  it('converts between source and cuelist rate by real time', () => {
    // cues written at 25 fps, source runs 30 fps: 00:00:02:00 (25 fps) = 2 s = frame 60 at 30
    const { feed } = setup(['00:00:02:00'], { followMode: 'trigger', rate: 25 });
    feed(0, { running: false });
    expect(jumps(feed(59))).toEqual([]);
    expect(jumps(feed(60))).toEqual(['1']);
  });

  it('drop-frame cues are crossed at the right absolute frame', () => {
    const { feed } = setup(['00:01:00;02'], { followMode: 'trigger', rate: 29.97 });
    feed(1790, { running: false }, 29.97);
    expect(jumps(feed(1799, {}, 29.97))).toEqual([]);
    expect(jumps(feed(1800, {}, 29.97))).toEqual(['1']);
  });

  it('ignores updates of other sources and disabled cuelists', () => {
    const engine = new CueTriggerEngine();
    engine.setCuelists([
      list(['00:00:00:05'], { followMode: 'trigger' }),
      list(['00:00:00:05'], { enabled: false }, 'b'),
    ]);
    const u = (frames: number, sourceId = 'src'): TimecodeUpdate => ({
      sourceId,
      frames,
      rate: 30,
      running: true,
      direction: 'forward',
      locate: false,
    });
    engine.update({ ...u(0), running: false }, 0);
    expect(engine.update(u(10, 'other'), 1)).toEqual([]);
    expect(jumps(engine.update(u(10), 2))).toEqual(['1']);
  });
});

describe('cue firing: stop and backward', () => {
  it('fires nothing while stopped, and resumes without refiring the stop frame', () => {
    const { feed } = setup(['00:00:01:00'], { followMode: 'trigger' });
    feed(0, { running: false });
    expect(jumps(feed(30))).toEqual(['1']);
    expect(feed(30, { running: false, direction: null })).toEqual([]);
    expect(feed(30)).toEqual([]);
    expect(feed(31)).toEqual([]);
  });

  it('fires nothing running backward, even across cue frames', () => {
    const { feed } = setup(['00:00:01:00', '00:00:02:00'], { followMode: 'chase' });
    feed(100, { running: false });
    for (let frame = 99; frame > 20; frame--) {
      expect(feed(frame, { direction: 'backward' })).toEqual([]);
    }
  });

  it('chase mode resolves the position when a rewind stops', () => {
    const { feed } = setup(['00:00:01:00', '00:00:02:00', '00:00:03:00']);
    feed(100, { running: false }); // chase to cue 3 at 90? 100 >= 90 -> cue 3
    for (let frame = 99; frame > 70; frame--) feed(frame, { direction: 'backward' });
    expect(jumps(feed(70, { running: false, direction: null }))).toEqual(['2']);
  });

  it('trigger mode after a rewind fires cues crossed from the new position', () => {
    const { feed } = setup(['00:00:01:00', '00:00:02:00'], { followMode: 'trigger' });
    feed(100, { running: false });
    for (let frame = 99; frame > 10; frame--) feed(frame, { direction: 'backward' });
    expect(feed(10, { running: false, direction: null })).toEqual([]);
    expect(jumps(feed(11))).toEqual([]);
    expect(jumps(feed(30))).toEqual(['1']);
  });
});

describe('cue firing: chase', () => {
  it('a locate jumps to the last cue at or before the position', () => {
    const { feed } = setup(['00:00:01:00', '00:00:02:00', '00:00:03:00']);
    const first = feed(75, { running: false, locate: true });
    expect(first).toEqual([
      { kind: 'jump', cuelistId: LIST, cueId: `${LIST}-cue2`, cueNumber: '2', reason: 'chase' },
    ]);
    // locate again to before the first cue: release (it was driven by timecode)
    expect(feed(5, { running: false, locate: true })).toEqual([
      { kind: 'release', cuelistId: LIST },
    ]);
    // and no repeated release
    expect(feed(6, { running: false })).toEqual([]);
  });

  it('starting mid-show chases, then crossing continues normally', () => {
    const { feed } = setup(['00:00:01:00', '00:00:02:00', '00:00:03:00']);
    expect(jumps(feed(70))).toEqual(['2']); // first update while running
    expect(jumps(feed(71))).toEqual([]);
    expect(jumps(feed(90))).toEqual(['3']);
  });

  it('chasing skips a cue that is already active', () => {
    const { feed } = setup(['00:00:01:00', '00:00:02:00'], {}, { [LIST]: `${LIST}-cue2` });
    expect(feed(75, { running: false, locate: true })).toEqual([]);
  });

  it('a jump of more than a second while running chases', () => {
    const { feed } = setup(['00:00:01:00', '00:00:10:00']);
    feed(0, { running: false });
    expect(jumps(feed(300))).toEqual(['2']);
  });

  it('a forward jump within a second is a crossing, a locate hint forces a chase', () => {
    const { feed } = setup(['00:00:01:00', '00:00:02:00'], { followMode: 'trigger' });
    feed(0, { running: false });
    expect(jumps(feed(25))).toEqual([]);
    // 20 frames forward with a locate hint: trigger mode fires nothing for the jump
    expect(jumps(feed(45, { locate: true }))).toEqual([]);
    expect(jumps(feed(60))).toEqual(['2']);
  });

  it('trigger mode: a locate fires nothing, the cue at the landing frame fires on run', () => {
    const { feed } = setup(['00:00:01:00', '00:00:05:00'], { followMode: 'trigger' });
    expect(feed(150, { running: false, locate: true })).toEqual([]);
    expect(feed(30, { running: false, locate: true })).toEqual([]);
    expect(jumps(feed(31))).toEqual(['1']); // starting at 30 crosses frame 30
    expect(jumps(feed(32))).toEqual([]);
  });

  it('a stream that starts without a full frame still fires a cue at the start frame', () => {
    const { feed } = setup(['00:00:00:00', '00:00:01:00'], { followMode: 'trigger' });
    // first quarter-frame assembly reports frame 2
    expect(jumps(feed(2))).toEqual(['1']);
  });

  it('changed settings reset the position memory', () => {
    const { engine, feed } = setup(['00:00:01:00', '00:00:02:00']);
    feed(100, { running: false });
    engine.setCuelists([
      list(['00:00:01:00', '00:00:02:00'], { followMode: 'chase', offsetFrames: 1 }),
    ]);
    expect(jumps(feed(100, { running: false }))).toEqual(['2']);
  });

  it('an unchanged program reload keeps the position memory', () => {
    const { engine, feed } = setup(['00:00:01:00', '00:00:02:00']);
    feed(70, { running: false });
    engine.setCuelists([list(['00:00:01:00', '00:00:02:00', '00:00:09:00'])]);
    expect(feed(71)).toEqual([]);
  });

  it('resetSource makes the next update a first one', () => {
    const { engine, feed } = setup(['00:00:01:00', '00:00:02:00']);
    feed(70, { running: false });
    engine.resetSource('src');
    expect(feed(70, { running: false })).toEqual([]); // recent fire of the same cue: skipped
  });
});
