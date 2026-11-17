import { compareCueNumbers, cueNumberToHundredths } from '../schemas/cuelist.js';

/** Largest cue number the schema allows, in hundredths (999999.99). */
const MAX_HUNDREDTHS = 99_999_999;

/** A count of hundredths as a cue number string: 150 -> "1.5", 1025 -> "10.25", 200 -> "2". */
export function hundredthsToCueNumber(h: number): string {
  const whole = Math.floor(h / 100);
  const frac = h % 100;
  if (frac === 0) return String(whole);
  return `${whole}.${String(frac).padStart(2, '0').replace(/0$/, '')}`;
}

/** Cue numbers in ascending order, as hundredths (invalid strings are dropped). */
function sortedHundredths(numbers: readonly string[]): number[] {
  return numbers
    .slice()
    .sort(compareCueNumbers)
    .map(cueNumberToHundredths)
    .filter((n) => !Number.isNaN(n));
}

/**
 * Pick the number for a new cue (SPEC §4.7), or `null` when there is no room.
 *
 * - `after: undefined` (append): the next whole number after the highest one (5.5 -> 6; an
 *   empty list -> 1).
 * - `after: null` (insert before the first cue) / `after: "<number>"` (insert after that cue):
 *   a number strictly between it and its next neighbour (0 stands in for "before the first").
 *   A one-decimal number is preferred, the closest to the middle ("5" and "6" give 5.5; "5"
 *   and "5.5" give 5.2); with none free, two decimals (5.1 and 5.2 give 5.15). After the last
 *   cue it is the next whole number. `null` means the neighbours are adjacent ("5.1" and
 *   "5.11"): renumber first.
 */
export function suggestCueNumber(
  existing: readonly string[],
  after?: string | null,
): string | null {
  const all = sortedHundredths(existing);
  if (after === undefined) {
    const last = all.at(-1);
    if (last === undefined) return '1';
    const next = (Math.floor(last / 100) + 1) * 100;
    return next > MAX_HUNDREDTHS ? null : hundredthsToCueNumber(next);
  }
  const lower = after === null ? 0 : cueNumberToHundredths(after);
  if (Number.isNaN(lower)) return null;
  const upper = all.find((n) => n > lower);
  if (upper === undefined) {
    const next = (Math.floor(lower / 100) + 1) * 100;
    return next > MAX_HUNDREDTHS ? null : hundredthsToCueNumber(next);
  }
  if (upper - lower < 2) return null;
  const mid = (lower + upper) / 2;
  // One decimal: multiples of 10 hundredths strictly between, closest to the middle.
  let best: number | null = null;
  for (let c = Math.floor(lower / 10) * 10 + 10; c < upper; c += 10) {
    if (best === null || Math.abs(c - mid) < Math.abs(best - mid)) best = c;
  }
  if (best !== null) return hundredthsToCueNumber(best);
  return hundredthsToCueNumber(Math.floor(mid));
}

/** The numbers `start`, `start + step`, ... for `count` cues, or null when they overflow. */
export function sequenceCueNumbers(count: number, start: string, step: string): string[] | null {
  const s = cueNumberToHundredths(start);
  const d = cueNumberToHundredths(step);
  if (Number.isNaN(s) || Number.isNaN(d) || d <= 0) return null;
  const result: string[] = [];
  for (let i = 0; i < count; i++) {
    const h = s + i * d;
    if (h > MAX_HUNDREDTHS) return null;
    result.push(hundredthsToCueNumber(h));
  }
  return result;
}

/** The lowest unused positive integer. */
export function lowestFreeNumber(used: Iterable<number>, from = 1): number {
  const taken = new Set(used);
  let n = from;
  while (taken.has(n)) n++;
  return n;
}
