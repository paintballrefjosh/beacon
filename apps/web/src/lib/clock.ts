import { intlLocale } from '../i18n/format.js';

/** How the Clock panel shows the hours: the language's own habit, or forced to 12 or 24. */
export type HourFormat = 'locale' | '12' | '24';

export const HOUR_FORMATS: readonly HourFormat[] = ['locale', '12', '24'];

export const isHourFormat = (value: unknown): value is HourFormat =>
  value === 'locale' || value === '12' || value === '24';

/**
 * The time of day with seconds in the user's locale and time zone ("9:30:05 AM" or "09:30:05").
 * `12` and `24` override the locale's clock style; 24 uses `h23`, so midnight is 00:00:00.
 */
export function formatClockTime(ms: number, hours: HourFormat = 'locale'): string {
  const options: Intl.DateTimeFormatOptions = {
    hour: hours === '24' ? '2-digit' : 'numeric',
    minute: '2-digit',
    second: '2-digit',
    ...(hours === '12' ? { hourCycle: 'h12' as const } : {}),
    ...(hours === '24' ? { hourCycle: 'h23' as const } : {}),
  };
  return new Intl.DateTimeFormat(intlLocale(), options).format(new Date(ms));
}

/** The date for the small line under the clock ("Sunday, November 22, 2026"). */
export function formatClockDate(ms: number): string {
  return new Intl.DateTimeFormat(intlLocale(), { dateStyle: 'full' }).format(new Date(ms));
}

/**
 * Milliseconds until the next whole second of `now`, plus a hair (2 ms) so a timer that fires a
 * touch early still lands on the new second. Each tick re-derives its delay from the clock, so
 * a late timer never accumulates drift the way a fixed 1000 ms interval does.
 */
export function msToNextSecond(now: number): number {
  return 1000 - (((now % 1000) + 1000) % 1000) + 2;
}

/** One clock reading: when it was taken (device clock) and the server's reply. */
export interface OffsetSample {
  sentAt: number;
  receivedAt: number;
  serverMs: number;
}

/**
 * The server clock minus the device clock, from the reply with the shortest round trip (the
 * server stamped it somewhere inside that trip, assumed to be the middle). `null` for no sample.
 */
export function bestOffset(samples: readonly OffsetSample[]): number | null {
  let best: OffsetSample | null = null;
  for (const sample of samples) {
    if (!best || sample.receivedAt - sample.sentAt < best.receivedAt - best.sentAt) best = sample;
  }
  return best ? best.serverMs - (best.sentAt + best.receivedAt) / 2 : null;
}

/**
 * Ask the server for its time a few times and work out how far the device clock is off.
 * Rejects when no request succeeds (the panel then falls back to the device clock).
 */
export async function measureServerOffset(
  fetchServerTime: () => Promise<string>,
  now: () => number = Date.now,
  attempts = 3,
): Promise<number> {
  const samples: OffsetSample[] = [];
  let failure: unknown = null;
  for (let i = 0; i < attempts; i++) {
    const sentAt = now();
    try {
      const serverMs = Date.parse(await fetchServerTime());
      const receivedAt = now();
      if (Number.isFinite(serverMs)) samples.push({ sentAt, receivedAt, serverMs });
    } catch (error) {
      failure = error;
    }
  }
  const offset = bestOffset(samples);
  if (offset === null) {
    throw failure instanceof Error ? failure : new Error('the server sent no usable time');
  }
  return offset;
}
