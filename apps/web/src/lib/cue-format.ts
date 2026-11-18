import { CUE_NUMBER_PATTERN, cueNumberSchema, normalizeCueNumber } from '@beacon/core';
import type { CueTrigger } from '@beacon/core';

/** Seconds as the cue sheet shows them: "2", "0.5", "1.25" (at most two decimals). */
export function formatSeconds(seconds: number): string {
  const rounded = Math.round(seconds * 100) / 100;
  return String(rounded);
}

export const MAX_SECONDS = 3600;

/**
 * Parse a time typed into a timing cell: "2", "0.5", "2,5" or "1:30" (minutes:seconds).
 * Returns `null` for anything that is not a time between 0 and one hour.
 */
export function parseSeconds(text: string): number | null {
  const value = text.trim().replace(',', '.');
  if (value === '') return null;
  let seconds: number;
  const clock = /^(\d{1,3}):([0-5]?\d(?:\.\d+)?)$/.exec(value);
  if (clock) {
    seconds = Number(clock[1]) * 60 + Number(clock[2]);
  } else if (/^\d+(\.\d+)?$/.test(value) || /^\.\d+$/.test(value)) {
    seconds = Number(value);
  } else {
    return null;
  }
  if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_SECONDS) return null;
  return Math.round(seconds * 100) / 100;
}

/**
 * Normalise a typed cue number ("2.50" -> "2.5"), or `null` when it is not a valid cue number
 * (positive, at most two decimals).
 */
export function parseCueNumber(text: string): string | null {
  const value = text.trim().replace(',', '.');
  if (!CUE_NUMBER_PATTERN.test(value)) return null;
  const parsed = cueNumberSchema.safeParse(value);
  return parsed.success ? normalizeCueNumber(parsed.data) : null;
}

/** The wait time of a follow/wait trigger, `null` for the others. */
export function triggerWait(trigger: CueTrigger): number | null {
  return trigger.kind === 'follow' || trigger.kind === 'wait' ? trigger.waitSec : null;
}

/** Percent (0..100, up to one decimal) shown for a 0..1 value. */
export function formatPercent(value: number): string {
  const percent = Math.round(value * 1000) / 10;
  return `${percent}`;
}

/** Parse a typed percent ("75", "75%", "62.5") into 0..1, or `null`. */
export function parsePercent(text: string): number | null {
  const value = text.trim().replace('%', '').replace(',', '.').trim();
  if (!/^\d+(\.\d+)?$/.test(value) && !/^\.\d+$/.test(value)) return null;
  const percent = Number(value);
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  return Math.round(percent * 10) / 1000;
}

/** DMX value (0..max) of a 0..1 value. */
export function toDmx(value: number, resolution: 8 | 16 | 24): number {
  return Math.round(value * (2 ** resolution - 1));
}

/** Parse a typed DMX value into 0..1 for a channel of `resolution` bits, or `null`. */
export function parseDmx(text: string, resolution: 8 | 16 | 24): number | null {
  const value = text.trim();
  if (!/^\d+$/.test(value)) return null;
  const max = 2 ** resolution - 1;
  const dmx = Number(value);
  if (dmx > max) return null;
  return dmx / max;
}

/** A group, preset or cuelist number: a whole number from 1 to 999999, or `null`. */
export function parsePoolNumber(text: string): number | null {
  const value = text.trim();
  if (!/^\d{1,6}$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 && n <= 999_999 ? n : null;
}
