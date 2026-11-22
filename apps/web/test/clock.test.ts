import { describe, expect, it } from 'vitest';
import {
  bestOffset,
  formatClockDate,
  formatClockTime,
  isHourFormat,
  measureServerOffset,
  msToNextSecond,
} from '../src/lib/clock.js';

// Local time, so the expectations hold in any time zone.
const afternoon = new Date(2026, 10, 22, 14, 5, 9).getTime();
const midnight = new Date(2026, 10, 22, 0, 0, 3).getTime();

describe('clock formatting', () => {
  it('follows the language by default (English is a 12 hour clock)', () => {
    expect(formatClockTime(afternoon)).toMatch(/^2:05:09\s?PM$/);
  });

  it('forces a 12 or 24 hour clock when asked', () => {
    expect(formatClockTime(afternoon, '12')).toMatch(/^2:05:09\s?PM$/);
    expect(formatClockTime(afternoon, '24')).toBe('14:05:09');
    expect(formatClockTime(midnight, '24')).toBe('00:00:03');
    expect(formatClockTime(midnight, '12')).toMatch(/^12:00:03\s?AM$/);
  });

  it('writes the date in full', () => {
    expect(formatClockDate(afternoon)).toBe('Sunday, November 22, 2026');
  });

  it('knows the hour formats', () => {
    expect(['locale', '12', '24'].every(isHourFormat)).toBe(true);
    expect(isHourFormat('13')).toBe(false);
    expect(isHourFormat(undefined)).toBe(false);
  });
});

describe('msToNextSecond', () => {
  it('lands just after the next whole second', () => {
    expect(msToNextSecond(10_000)).toBe(1002);
    expect(msToNextSecond(10_250)).toBe(752);
    expect(msToNextSecond(10_999)).toBe(3);
  });

  it('never drifts: ticking on its own schedule stays on the second', () => {
    let t = 1_700_000_000_123;
    for (let i = 0; i < 1000; i++) {
      t += msToNextSecond(t) + (i % 7); // a timer that fires up to 6 ms late
      expect(t % 1000).toBeLessThan(10);
    }
  });
});

describe('server clock offset', () => {
  it('uses the reply with the shortest round trip, stamped in the middle of it', () => {
    const offset = bestOffset([
      { sentAt: 1000, receivedAt: 1400, serverMs: 6200 },
      { sentAt: 2000, receivedAt: 2020, serverMs: 7010 },
    ]);
    expect(offset).toBe(5000);
    expect(bestOffset([])).toBeNull();
  });

  it('measures the offset against the device clock', async () => {
    let device = 1_000_000;
    const now = () => device;
    const offset = await measureServerOffset(
      () => {
        device += 40; // the round trip
        return Promise.resolve(new Date(device - 20 + 90_000).toISOString());
      },
      now,
      3,
    );
    expect(offset).toBe(90_000);
  });

  it('rejects when the server never answers, so the panel can use the device clock', async () => {
    await expect(measureServerOffset(() => Promise.reject(new Error('offline')))).rejects.toThrow(
      'offline',
    );
  });

  it('survives a failed attempt when another succeeds', async () => {
    let calls = 0;
    const offset = await measureServerOffset(
      () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new Error('blip'))
          : Promise.resolve(new Date(5000).toISOString());
      },
      () => 5000,
    );
    expect(offset).toBe(0);
  });
});
