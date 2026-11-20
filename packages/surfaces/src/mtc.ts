/**
 * MIDI Time Code (MTC) decoding and encoding. Pure and deterministic: the caller supplies
 * arrival times (milliseconds, any monotonic origin) where timing matters (dropout detection).
 *
 * **Quarter frames** (`F1 0nnn dddd`): eight messages carry one timecode, four per frame, so a
 * full timecode takes two frames. Piece 0 is sent on a (even) frame boundary and holds the low
 * nibble of the frames; the pieces are frames lo/hi, seconds lo/hi, minutes lo/hi, hours lo and
 * (hours hi bit + rate). Piece k is sent k/4 frames after the boundary.
 *
 * **Latency compensation.** The assembled value `X` is the time of the frame at piece 0, 7
 * quarter frames before piece 7 arrives. A forward reader therefore knows `X + 7/4` frames when
 * it completes the assembly (the familiar "add two frames" is the same thing one quarter frame
 * later, at the next piece 0). This reader keeps the position in **quarter frames** and steps it
 * by one quarter per message in the detected direction, so `frames` updates 4 times per frame
 * and a start/locate shows up within two frames. Running backwards the pieces come 7..0 and the
 * assembly completes at piece 0, where the time is exactly `X`. A new assembly re-synchronises
 * the position; a disagreement of more than one frame is reported as a locate.
 *
 * **Full frame** (`F0 7F <device> 01 01 hh mm ss ff F7`): a locate while stopped.
 *
 * **Dropout**: no quarter frame for `dropoutMs` (default 100 ms) means the transport stopped.
 * Jitter in arrival times is harmless: the position comes from the message counts, never from
 * their timing.
 */

import { framesToTimecode, rateInfo, timecodeToFrames } from '@beacon/core';
import type { Timecode, TimecodeRate } from '@beacon/core';
import type { MidiMessage } from './midi.js';

/** MTC rate code (2 bits) to frame rate. */
export const MTC_RATES: readonly TimecodeRate[] = [24, 25, 29.97, 30];

/** Frame rate to MTC rate code. */
export function mtcRateCode(rate: TimecodeRate): number {
  return MTC_RATES.indexOf(rate);
}

export interface MtcState {
  /** The position (label), null until the first assembled quarter-frame cycle or full frame. */
  timecode: Timecode | null;
  /** Absolute frames since 00:00:00:00 at `rate` (the frame being shown now). */
  frames: number | null;
  rate: TimecodeRate | null;
  running: boolean;
  /** `null` until a direction has been seen, and again once stopped. */
  direction: 'forward' | 'backward' | null;
}

export interface MtcUpdate {
  state: MtcState;
  /**
   * Why the state was reported: `position` (the frame changed while running), `start` /
   * `stop` (running changed), `locate` (a full frame message, or a quarter-frame assembly that
   * does not continue the previous position).
   */
  kind: 'position' | 'start' | 'stop' | 'locate';
}

export interface MtcReaderOptions {
  /** No quarter frame for this long = stopped. Default 100 ms. */
  dropoutMs?: number;
}

/** Whether `data` (the bytes between F0 and F7) is an MTC full frame message. */
export function isMtcFullFrame(data: Uint8Array): boolean {
  return data.length === 8 && data[0] === 0x7f && data[2] === 0x01 && data[3] === 0x01;
}

/** Decode an MTC full frame message; null if `data` is not one. */
export function parseMtcFullFrame(
  data: Uint8Array,
): { timecode: Timecode; rate: TimecodeRate; frames: number } | null {
  if (!isMtcFullFrame(data)) return null;
  const hh = data[4] ?? 0;
  const rate = MTC_RATES[(hh >> 5) & 0x03] as TimecodeRate;
  const timecode: Timecode = {
    hours: hh & 0x1f,
    minutes: (data[5] ?? 0) & 0x3f,
    seconds: (data[6] ?? 0) & 0x3f,
    frames: (data[7] ?? 0) & 0x1f,
    dropFrame: rateInfo(rate).dropFrame,
  };
  if (timecode.hours > 23 || timecode.minutes > 59 || timecode.seconds > 59) return null;
  return { timecode, rate, frames: timecodeToFrames(timecode, rate) };
}

/** Encode an MTC full frame message: the SysEx payload (without F0/F7). */
export function encodeMtcFullFrame(
  timecode: Timecode,
  rate: TimecodeRate,
  deviceId = 0x7f,
): Uint8Array {
  return Uint8Array.of(
    0x7f,
    deviceId & 0x7f,
    0x01,
    0x01,
    (mtcRateCode(rate) << 5) | (timecode.hours & 0x1f),
    timecode.minutes & 0x3f,
    timecode.seconds & 0x3f,
    timecode.frames & 0x1f,
  );
}

/** The 8 quarter-frame data bytes (`0nnn dddd`) of the cycle whose piece 0 is frame `frames`. */
export function mtcCycleBytes(frames: number, rate: TimecodeRate): number[] {
  const tc = framesToTimecode(frames, rate);
  const rateBits = mtcRateCode(rate) & 0x03;
  const nibbles = [
    tc.frames & 0x0f,
    (tc.frames >> 4) & 0x01,
    tc.seconds & 0x0f,
    (tc.seconds >> 4) & 0x03,
    tc.minutes & 0x0f,
    (tc.minutes >> 4) & 0x03,
    tc.hours & 0x0f,
    ((tc.hours >> 4) & 0x01) | (rateBits << 1),
  ];
  return nibbles.map((d, piece) => (piece << 4) | d);
}

export interface MtcStreamOptions {
  rate: TimecodeRate;
  /** Absolute frame at the start (the position at the first message). */
  startFrames: number;
  /** How many quarter-frame messages to generate. */
  quarterFrames: number;
  /** Time of the first message (ms). Default 0. */
  startMs?: number;
  direction?: 'forward' | 'backward';
}

export interface MtcTimedMessage {
  atMs: number;
  message: Extract<MidiMessage, { type: 'timeCode' }>;
}

/**
 * Generate the quarter-frame messages a sender emits while playing from `startFrames`, at the
 * real rate (29.97 = 30000/1001 fps). Cycles are aligned to even absolute frames, like real
 * senders; the first message is the piece that belongs to the quarter-frame position
 * `startFrames * 4` (so a start on an even frame begins with piece 0, an odd one with piece 4).
 * Backward streams emit the pieces in descending order. For tests and rehearsal tools.
 */
export function generateMtc(options: MtcStreamOptions): MtcTimedMessage[] {
  const { rate, startFrames, quarterFrames } = options;
  const dir = options.direction === 'backward' ? -1 : 1;
  const { num, den } = rateInfo(rate);
  const quarterMs = (1000 * den) / (num * 4);
  const out: MtcTimedMessage[] = [];
  for (let i = 0; i < quarterFrames; i++) {
    const q = startFrames * 4 + dir * i;
    const piece = ((q % 8) + 8) % 8;
    const cycleFrames = (q - piece) / 4;
    const byte = mtcCycleBytes(cycleFrames, rate)[piece] as number;
    out.push({
      atMs: (options.startMs ?? 0) + i * quarterMs,
      message: { type: 'timeCode', value: byte },
    });
  }
  return out;
}

const NO_STATE: MtcState = {
  timecode: null,
  frames: null,
  rate: null,
  running: false,
  direction: null,
};

/**
 * Turns MTC messages (quarter frames and full-frame SysEx) into a timecode position with
 * running/direction state. Feed it `timeCode` and `sysex` {@link MidiMessage}s with their
 * arrival time and call {@link tick} regularly (every ~20 ms) so dropouts are noticed.
 */
export class MtcReader {
  readonly #dropoutMs: number;
  #rate: TimecodeRate | null = null;
  /** Position in quarter frames (frames * 4 + quarter), null until known. */
  #qpos: number | null = null;
  #running = false;
  #direction: 'forward' | 'backward' | null = null;
  #prevPiece = -1;
  #lastQfAt = Number.NEGATIVE_INFINITY;
  /** Nibbles of the run being assembled, by piece; `#runLen` consecutive pieces so far. */
  #nibbles: number[] = [0, 0, 0, 0, 0, 0, 0, 0];
  #runLen = 0;
  #reportedFrame: number | null = null;

  constructor(options: MtcReaderOptions = {}) {
    this.#dropoutMs = options.dropoutMs ?? 100;
  }

  get state(): MtcState {
    if (this.#qpos === null || this.#rate === null) {
      return { ...NO_STATE, running: this.#running, direction: this.#direction };
    }
    const frames = Math.floor(this.#qpos / 4);
    return {
      timecode: framesToTimecode(frames, this.#rate),
      frames,
      rate: this.#rate,
      running: this.#running,
      direction: this.#running ? this.#direction : null,
    };
  }

  /** Forget everything (the port was reopened). */
  reset(): void {
    this.#rate = null;
    this.#qpos = null;
    this.#running = false;
    this.#direction = null;
    this.#prevPiece = -1;
    this.#lastQfAt = Number.NEGATIVE_INFINITY;
    this.#runLen = 0;
    this.#reportedFrame = null;
  }

  /** Feed a parsed MIDI message; returns an update when the reported state changed. */
  push(message: MidiMessage, atMs: number): MtcUpdate | null {
    if (message.type === 'timeCode') return this.#quarterFrame(message.value, atMs);
    if (message.type === 'sysex') {
      const full = parseMtcFullFrame(message.data);
      if (full) return this.#fullFrame(full.frames, full.rate);
    }
    return null;
  }

  /** Dropout detection: call regularly with the current time. */
  tick(atMs: number): MtcUpdate | null {
    if (this.#running && atMs - this.#lastQfAt > this.#dropoutMs) {
      this.#running = false;
      this.#direction = null;
      this.#prevPiece = -1;
      this.#runLen = 0;
      return { state: this.state, kind: 'stop' };
    }
    return null;
  }

  #fullFrame(frames: number, rate: TimecodeRate): MtcUpdate {
    this.#rate = rate;
    this.#qpos = frames * 4;
    this.#reportedFrame = frames;
    // A locate: the transport is not running (a following quarter-frame stream restarts it).
    this.#running = false;
    this.#direction = null;
    this.#prevPiece = -1;
    this.#runLen = 0;
    return { state: this.state, kind: 'locate' };
  }

  #quarterFrame(value: number, atMs: number): MtcUpdate | null {
    const piece = (value >> 4) & 0x07;
    const nibble = value & 0x0f;
    const wasRunning = this.#running;
    const prev = this.#prevPiece;
    this.#lastQfAt = atMs;
    this.#running = true;

    // Direction and continuity from the sequence of piece numbers.
    let step = 0;
    let contiguous = false; // exactly the next piece in the detected direction
    if (prev >= 0) {
      const delta = (piece - prev + 8) % 8;
      if (delta === 1) {
        step = 1;
        contiguous = true;
        this.#direction = 'forward';
      } else if (delta === 7) {
        step = -1;
        contiguous = true;
        this.#direction = 'backward';
      } else if (delta !== 0) {
        // Missed pieces: keep counting in the known direction (small gaps only).
        if (this.#direction === 'backward' && delta >= 5) step = delta - 8;
        else if (this.#direction !== 'backward' && delta <= 3) step = delta;
      }
    }
    this.#direction ??= 'forward';
    this.#prevPiece = piece;
    if (this.#qpos !== null) this.#qpos += step;

    // Assembly: forward runs 0..7, backward runs 7..0, from consecutive pieces only.
    this.#nibbles[piece] = nibble;
    const backward = this.#direction === 'backward';
    if (piece === (backward ? 7 : 0)) this.#runLen = 1;
    else if (contiguous && this.#runLen > 0) this.#runLen++;
    else if (!contiguous && step !== 0) this.#runLen = 0;
    else if (prev >= 0 && step === 0 && (piece - prev + 8) % 8 !== 0) this.#runLen = 0;
    let locate = false;
    if (piece === (backward ? 0 : 7) && this.#runLen === 8) {
      locate = this.#assemble(backward);
      this.#runLen = 0;
    }

    const frame = this.#qpos === null ? null : Math.floor(this.#qpos / 4);
    if (locate || !wasRunning) {
      this.#reportedFrame = frame;
      return { state: this.state, kind: locate ? 'locate' : 'start' };
    }
    if (frame !== null && frame !== this.#reportedFrame) {
      this.#reportedFrame = frame;
      return { state: this.state, kind: 'position' };
    }
    return null;
  }

  /** Decode the nibbles into the position; returns whether it jumped (did not continue). */
  #assemble(backward: boolean): boolean {
    const n = this.#nibbles;
    const rate = MTC_RATES[((n[7] as number) >> 1) & 0x03] as TimecodeRate;
    const tc: Timecode = {
      hours: (n[6] as number) | (((n[7] as number) & 0x01) << 4),
      minutes: (n[4] as number) | ((n[5] as number) << 4),
      seconds: (n[2] as number) | ((n[3] as number) << 4),
      frames: (n[0] as number) | ((n[1] as number) << 4),
      dropFrame: rateInfo(rate).dropFrame,
    };
    const info = rateInfo(rate);
    if (tc.hours > 23 || tc.minutes > 59 || tc.seconds > 59 || tc.frames >= info.nominalFps) {
      return false; // a corrupted cycle: keep counting
    }
    if (info.dropFrame && tc.seconds === 0 && tc.frames < 2 && tc.minutes % 10 !== 0) return false;
    const frames = timecodeToFrames(tc, rate);
    // Forward: the cycle began 7 quarters ago (piece 0 .. piece 7); backward: exact (piece 0).
    const assembled = frames * 4 + (backward ? 0 : 7);
    const jumped =
      this.#qpos !== null && (this.#rate !== rate || Math.abs(assembled - this.#qpos) > 4);
    this.#rate = rate;
    this.#qpos = assembled;
    return jumped;
  }
}
