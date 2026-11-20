import { TIMECODE_PATTERN } from '../schemas/timecode.js';
import type { TimecodeRate } from '../schemas/timecode.js';

// SMPTE timecode math (SPEC §4.7, §5; M8-A1). Pure, no I/O.
//
// A timecode LABEL is `HH:MM:SS:FF` (`;` before the frames for drop-frame). The LABEL and the
// absolute FRAME COUNT (frames since 00:00:00:00) are different things at 29.97 drop-frame,
// where labels `;00` and `;01` do not exist at the start of every minute that is not a multiple
// of ten. All comparisons and arithmetic are done on frame counts; labels are for people.

export interface TimecodeRateInfo {
  rate: TimecodeRate;
  /** Frames per label second (24, 25, 30, 30). */
  nominalFps: number;
  dropFrame: boolean;
  /** Exact frames per second as a fraction: `num / den`. */
  num: number;
  den: number;
  /** Frames in 24 hours (the timecode wraps there). */
  framesPerDay: number;
}

const INFOS: Readonly<Record<string, TimecodeRateInfo>> = {
  '24': { rate: 24, nominalFps: 24, dropFrame: false, num: 24, den: 1, framesPerDay: 24 * 86400 },
  '25': { rate: 25, nominalFps: 25, dropFrame: false, num: 25, den: 1, framesPerDay: 25 * 86400 },
  '29.97': {
    rate: 29.97,
    nominalFps: 30,
    dropFrame: true,
    num: 30000,
    den: 1001,
    // 30 fps * 86400 s minus 2 frames * (1440 minutes - 144 ten-minute marks).
    framesPerDay: 2_589_408,
  },
  '30': { rate: 30, nominalFps: 30, dropFrame: false, num: 30, den: 1, framesPerDay: 30 * 86400 },
};

export function rateInfo(rate: TimecodeRate): TimecodeRateInfo {
  return INFOS[String(rate)] as TimecodeRateInfo;
}

/** Whether `rate` (any number) is one of {@link TIMECODE_RATES}. */
export function isTimecodeRate(rate: unknown): rate is TimecodeRate {
  return typeof rate === 'number' && String(rate) in INFOS;
}

/** The exact frame rate in frames per second (29.97 -> 29.97002997...). */
export function rateFps(rate: TimecodeRate): number {
  const { num, den } = rateInfo(rate);
  return num / den;
}

/** A timecode label. `dropFrame` says which separator (`;`) formats it. */
export interface Timecode {
  hours: number;
  minutes: number;
  seconds: number;
  frames: number;
  dropFrame: boolean;
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** `HH:MM:SS:FF`, or `HH:MM:SS;FF` for drop-frame. */
export function formatTimecode(tc: Timecode): string {
  return `${pad2(tc.hours)}:${pad2(tc.minutes)}:${pad2(tc.seconds)}${tc.dropFrame ? ';' : ':'}${pad2(tc.frames)}`;
}

export interface TimecodeCheck {
  ok: boolean;
  /** Why it is invalid (when `ok` is false). */
  message?: string;
}

/**
 * Parse a timecode label. Without `rate` only the syntax and the ranges common to every rate
 * are checked (hours < 24, minutes/seconds < 60, frames < 30; drop-frame when the separator is
 * `;`). With `rate` the frame number must fit the rate and, at 29.97, must not be one of the
 * dropped labels (`;00`/`;01` at minutes not divisible by ten). A `;` is rejected for the
 * non-drop rates; `:` is accepted at 29.97 (many tools print drop-frame with colons) and read
 * as drop-frame.
 */
export function parseTimecode(text: string, rate?: TimecodeRate): Timecode | null {
  return checkTimecode(text, rate).timecode;
}

export function checkTimecode(
  text: string,
  rate?: TimecodeRate,
): { timecode: Timecode | null; message?: string } {
  const match = TIMECODE_PATTERN.exec(text.trim());
  if (!match) {
    return { timecode: null, message: 'expected HH:MM:SS:FF (use ; before FF for drop-frame)' };
  }
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  const sep = match[4] as string;
  const frames = Number(match[5]);
  const semi = sep === ';';
  const info = rate === undefined ? undefined : rateInfo(rate);
  if (info && semi && !info.dropFrame) {
    return { timecode: null, message: `drop-frame (;) timecode does not apply at ${rate} fps` };
  }
  const dropFrame = info ? info.dropFrame : semi;
  const maxFrames = info ? info.nominalFps : 30;
  if (hours > 23) return { timecode: null, message: 'hours must be 0..23' };
  if (minutes > 59) return { timecode: null, message: 'minutes must be 0..59' };
  if (seconds > 59) return { timecode: null, message: 'seconds must be 0..59' };
  if (frames >= maxFrames) {
    return {
      timecode: null,
      message: `frames must be 0..${maxFrames - 1}${rate ? ` at ${rate} fps` : ''}`,
    };
  }
  if (dropFrame && seconds === 0 && frames < 2 && minutes % 10 !== 0) {
    return {
      timecode: null,
      message: `${pad2(hours)}:${pad2(minutes)}:00;${pad2(frames)} does not exist in drop-frame (frames 00 and 01 are skipped)`,
    };
  }
  return { timecode: { hours, minutes, seconds, frames, dropFrame } };
}

/**
 * Validate a cue's `frame` string for a cuelist's rate (`rate` omitted: syntax and ranges
 * common to all rates). Returns `null` when valid, else the reason.
 */
export function validateCueTimecode(frame: string, rate?: TimecodeRate): string | null {
  return checkTimecode(frame, rate).message ?? null;
}

/**
 * The absolute frame count of a label at `rate` (frames since 00:00:00:00). Drop-frame labels
 * are mapped exactly: 00:01:00;02 is frame 1800, 00:10:00;00 is frame 17982.
 */
export function timecodeToFrames(tc: Timecode, rate: TimecodeRate): number {
  const { nominalFps, dropFrame } = rateInfo(rate);
  const totalMinutes = tc.hours * 60 + tc.minutes;
  let frames = (totalMinutes * 60 + tc.seconds) * nominalFps + tc.frames;
  if (dropFrame) frames -= 2 * (totalMinutes - Math.floor(totalMinutes / 10));
  return frames;
}

/**
 * The label of an absolute frame count. Counts wrap at 24 hours (negative counts wrap back
 * from the end of the day).
 */
export function framesToTimecode(frames: number, rate: TimecodeRate): Timecode {
  const info = rateInfo(rate);
  let n = Math.floor(frames) % info.framesPerDay;
  if (n < 0) n += info.framesPerDay;
  if (info.dropFrame) {
    // 17982 frames per ten minutes (10 * 1800 - 9 * 2); each minute but the tenth drops 2.
    const tenMinutes = Math.floor(n / 17982);
    const rest = n % 17982;
    n += 18 * tenMinutes + (rest < 2 ? 0 : 2 * Math.floor((rest - 2) / 1798));
  }
  const fps = info.nominalFps;
  return {
    hours: Math.floor(n / (fps * 3600)) % 24,
    minutes: Math.floor(n / (fps * 60)) % 60,
    seconds: Math.floor(n / fps) % 60,
    frames: n % fps,
    dropFrame: info.dropFrame,
  };
}

/** Parse a label to an absolute frame count; `null` when invalid for `rate`. */
export function parseTimecodeFrames(text: string, rate: TimecodeRate): number | null {
  const tc = parseTimecode(text, rate);
  return tc ? timecodeToFrames(tc, rate) : null;
}

/** Format an absolute frame count as a label. */
export function formatFrames(frames: number, rate: TimecodeRate): string {
  return formatTimecode(framesToTimecode(frames, rate));
}

/** Real seconds at an absolute frame count (29.97 runs at 30000/1001 fps). */
export function framesToSeconds(frames: number, rate: TimecodeRate): number {
  const { num, den } = rateInfo(rate);
  return (frames * den) / num;
}

/** The frame being displayed at `seconds` (floor), for a non-negative time. */
export function secondsToFrames(seconds: number, rate: TimecodeRate): number {
  const { num, den } = rateInfo(rate);
  // Small epsilon so 1.0 s at 25 fps is exactly frame 25 despite float error.
  return Math.floor((seconds * num) / den + 1e-9);
}

/**
 * Convert a frame count between rates by real time, exactly (integer arithmetic): the frame
 * of `to` being displayed at the moment frame `frames` of `from` starts.
 */
export function convertFrames(frames: number, from: TimecodeRate, to: TimecodeRate): number {
  if (from === to) return frames;
  const a = rateInfo(from);
  const b = rateInfo(to);
  // frames / (a.num/a.den) seconds * (b.num/b.den) frames per second
  return Math.floor((frames * a.den * b.num) / (a.num * b.den));
}
