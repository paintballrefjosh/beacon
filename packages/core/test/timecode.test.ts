import { describe, expect, it } from 'vitest';
import {
  TIMECODE_RATES,
  checkTimecode,
  convertFrames,
  cuelistTimecodeSchema,
  formatFrames,
  formatTimecode,
  framesToSeconds,
  framesToTimecode,
  parseTimecode,
  parseTimecodeFrames,
  rateInfo,
  secondsToFrames,
  timecodeToFrames,
  validateCueTimecode,
} from '../src/index.js';

describe('timecode labels', () => {
  it('parses and formats HH:MM:SS:FF and drop-frame', () => {
    expect(formatTimecode(parseTimecode('01:02:03:04', 30)!)).toBe('01:02:03:04');
    expect(formatTimecode(parseTimecode('01:02:03;04', 29.97)!)).toBe('01:02:03;04');
    // colons at 29.97 are read as drop-frame
    expect(parseTimecode('00:00:10:00', 29.97)?.dropFrame).toBe(true);
    expect(parseTimecode('1:00:00:00', 25)).toMatchObject({ hours: 1 });
  });

  it('validates against the rate', () => {
    expect(validateCueTimecode('00:00:00:24', 24)).toMatch(/frames must be 0\.\.23/);
    expect(validateCueTimecode('00:00:00:24', 25)).toBeNull();
    expect(validateCueTimecode('00:00:00;00', 30)).toMatch(/drop-frame/);
    expect(validateCueTimecode('24:00:00:00')).toMatch(/hours/);
    expect(validateCueTimecode('00:60:00:00')).toMatch(/minutes/);
    expect(validateCueTimecode('nope')).toMatch(/expected/);
    // dropped labels
    expect(validateCueTimecode('00:01:00;00', 29.97)).toMatch(/does not exist/);
    expect(validateCueTimecode('00:01:00;01', 29.97)).toMatch(/does not exist/);
    expect(validateCueTimecode('00:01:00;02', 29.97)).toBeNull();
    expect(validateCueTimecode('00:10:00;00', 29.97)).toBeNull();
    expect(checkTimecode('00:00:00:30', 30).timecode).toBeNull();
  });
});

describe('timecode frame math', () => {
  it('non-drop rates count label seconds', () => {
    expect(parseTimecodeFrames('00:00:01:00', 24)).toBe(24);
    expect(parseTimecodeFrames('00:00:01:00', 25)).toBe(25);
    expect(parseTimecodeFrames('01:00:00:00', 30)).toBe(108000);
    expect(framesToSeconds(108000, 30)).toBe(3600);
  });

  it('drop-frame anchors', () => {
    expect(parseTimecodeFrames('00:00:59;29', 29.97)).toBe(1799);
    expect(parseTimecodeFrames('00:01:00;02', 29.97)).toBe(1800);
    expect(parseTimecodeFrames('00:09:59;29', 29.97)).toBe(17981);
    expect(parseTimecodeFrames('00:10:00;00', 29.97)).toBe(17982);
    // one hour of drop-frame is 107892 frames, i.e. 3600 s of real time (to 0.1 s)
    expect(parseTimecodeFrames('01:00:00;00', 29.97)).toBe(107892);
    expect(framesToSeconds(107892, 29.97)).toBeCloseTo(3600, 1);
  });

  it('round-trips every frame across minute boundaries, all rates', () => {
    for (const rate of TIMECODE_RATES) {
      const per = rateInfo(rate).nominalFps;
      for (let n = 0; n < per * 60 * 25; n++) {
        const tc = framesToTimecode(n, rate);
        expect(timecodeToFrames(tc, rate)).toBe(n);
        expect(parseTimecodeFrames(formatTimecode(tc), rate)).toBe(n);
      }
    }
  });

  it('round-trips the whole drop-frame day at sampled frames and wraps at 24 h', () => {
    const per = rateInfo(29.97).framesPerDay;
    expect(per).toBe(2_589_408);
    for (let n = 0; n < per; n += 997) {
      expect(timecodeToFrames(framesToTimecode(n, 29.97), 29.97)).toBe(n);
    }
    expect(formatFrames(per - 1, 29.97)).toBe('23:59:59;29');
    expect(formatFrames(per, 29.97)).toBe('00:00:00;00');
    expect(formatFrames(-1, 30)).toBe('23:59:59:29');
  });

  it('formats drop-frame labels at minute boundaries', () => {
    expect(formatFrames(1799, 29.97)).toBe('00:00:59;29');
    expect(formatFrames(1800, 29.97)).toBe('00:01:00;02');
    expect(formatFrames(17982, 29.97)).toBe('00:10:00;00');
    expect(formatFrames(17981, 29.97)).toBe('00:09:59;29');
  });

  it('seconds and rate conversion', () => {
    expect(secondsToFrames(1, 25)).toBe(25);
    expect(secondsToFrames(1.0, 29.97)).toBe(29);
    expect(convertFrames(50, 25, 30)).toBe(60);
    expect(convertFrames(30, 30, 24)).toBe(24);
    expect(convertFrames(100, 24, 24)).toBe(100);
  });
});

describe('cuelist timecode settings', () => {
  it('defaults followMode to chase and rejects bad rates', () => {
    expect(cuelistTimecodeSchema.parse({ enabled: true, source: 'internal' })).toEqual({
      enabled: true,
      source: 'internal',
      followMode: 'chase',
    });
    expect(
      cuelistTimecodeSchema.safeParse({ enabled: true, source: 'x', rate: 23.976 }).success,
    ).toBe(false);
  });
});
