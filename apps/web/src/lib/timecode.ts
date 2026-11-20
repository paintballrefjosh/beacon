import {
  MAX_TIMECODE_OFFSET_FRAMES,
  TIMECODE_PATTERN,
  TIMECODE_RATES,
  checkTimecode,
  convertFrames,
  formatFrames,
  parseTimecodeFrames,
  rateInfo,
} from '@beacon/core';
import type { TimecodeRate } from '@beacon/core';

// Timecode helpers for the web UI: input masking, localisable validation and the arithmetic
// behind the readouts. The SMPTE maths itself lives in `@beacon/core` (the server uses the same).

export const RATES: readonly TimecodeRate[] = TIMECODE_RATES;

/** How a rate is written in the UI: "29.97 DF" for drop-frame. */
export function rateLabel(rate: TimecodeRate): string {
  return rate === 29.97 ? '29.97 DF' : String(rate);
}

/**
 * Format what the user typed as `HH:MM:SS:FF`: only digits count (up to eight), the colons are
 * added for them. A `;` before the frames means drop-frame; at 29.97 fps it is always `;`, at
 * the other fixed rates always `:`. With no rate chosen yet a typed `;` is kept.
 */
export function maskTimecode(raw: string, rate?: TimecodeRate): string {
  const digits = raw.replace(/\D/g, '').slice(0, 8);
  const dropFrame = rate === undefined ? raw.includes(';') : rateInfo(rate).dropFrame;
  const groups = digits.match(/.{1,2}/g) ?? [];
  let out = '';
  groups.forEach((group, index) => {
    if (index > 0) out += index === 3 && dropFrame ? ';' : ':';
    out += group;
  });
  // A separator typed right after a finished pair is kept, so `;` can be typed before the frames.
  if (digits.length > 0 && digits.length < 8 && digits.length % 2 === 0 && /[:;]$/.test(raw)) {
    out += digits.length === 6 && dropFrame ? ';' : ':';
  }
  return out;
}

/** Why a timecode is not valid; the part after `timecode.error.` in the translations. */
export type TimecodeProblemKey =
  'format' | 'dropFrameRate' | 'hours' | 'minutes' | 'seconds' | 'frames' | 'dropped';

export interface TimecodeProblem {
  key: TimecodeProblemKey;
  params: Record<string, string | number>;
}

/**
 * `null` when `text` is a valid timecode for `rate` (any rate when omitted), else the reason as
 * a translation key with its parameters. Agrees with the server's validation (`checkTimecode`).
 */
export function timecodeProblem(text: string, rate?: TimecodeRate): TimecodeProblem | null {
  if (checkTimecode(text, rate).timecode) return null;
  const match = TIMECODE_PATTERN.exec(text.trim());
  if (!match) return { key: 'format', params: {} };
  const info = rate === undefined ? undefined : rateInfo(rate);
  const semi = match[4] === ';';
  if (info && semi && !info.dropFrame) {
    return { key: 'dropFrameRate', params: { rate: rateLabel(rate as TimecodeRate) } };
  }
  const maxFrames = info ? info.nominalFps : 30;
  if (Number(match[1]) > 23) return { key: 'hours', params: {} };
  if (Number(match[2]) > 59) return { key: 'minutes', params: {} };
  if (Number(match[3]) > 59) return { key: 'seconds', params: {} };
  if (Number(match[5]) >= maxFrames) {
    return { key: 'frames', params: { max: maxFrames - 1 } };
  }
  return { key: 'dropped', params: { label: text.trim() } };
}

/** The status fields a readout needs from a timecode source. */
export interface SourcePosition {
  frames: number | null;
  rate: TimecodeRate | null;
}

/**
 * The timecode a cuelist compares its cues against: the source's position converted to the
 * cuelist's rate (the source's own when the cuelist sets none) plus the cuelist's offset. This
 * is what a cue's `frame` is written in. `null` while the source has no position yet.
 */
export function cuelistTime(
  source: SourcePosition,
  settings: { rate?: TimecodeRate | undefined; offsetFrames?: number | undefined },
): { label: string; rate: TimecodeRate } | null {
  if (source.frames === null || source.rate === null) return null;
  const rate = settings.rate ?? source.rate;
  const frames = convertFrames(source.frames, source.rate, rate) + (settings.offsetFrames ?? 0);
  return { label: formatFrames(frames, rate), rate };
}

/** An offset as typed: whole frames (`-108000`) or a timecode (`-01:00:00:00`). Empty = 0. */
export function parseOffset(text: string, rate: TimecodeRate): number | null {
  const value = text.trim();
  if (value === '') return 0;
  let frames: number | null;
  if (/^[+-]?\d+$/.test(value)) {
    frames = Number(value);
  } else {
    const match = /^([+-])?(.+)$/.exec(value);
    const parsed = match ? parseTimecodeFrames(match[2] ?? '', rate) : null;
    frames = parsed === null ? null : match?.[1] === '-' ? -parsed : parsed;
  }
  if (frames === null || !Number.isInteger(frames)) return null;
  return Math.abs(frames) <= MAX_TIMECODE_OFFSET_FRAMES ? frames : null;
}

/** An offset in frames as a timecode, e.g. `-01:00:00:00`; plain frames when it is a day or more. */
export function formatOffset(frames: number, rate: TimecodeRate): string {
  if (frames === 0) return '0';
  if (Math.abs(frames) >= rateInfo(rate).framesPerDay) return String(frames);
  return `${frames < 0 ? '-' : ''}${formatFrames(Math.abs(frames), rate)}`;
}
