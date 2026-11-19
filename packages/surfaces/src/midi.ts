/**
 * Raw MIDI 1.0 byte streams <-> structured messages. Pure; no I/O.
 *
 * Channels are 1..16 (as printed on hardware); the wire carries 0..15.
 */

export type MidiChannel = number;

export type MidiRealtimeType = 'clock' | 'start' | 'continue' | 'stop' | 'activeSensing' | 'reset';

export type MidiMessage =
  | { type: 'noteOn'; channel: MidiChannel; note: number; velocity: number }
  | { type: 'noteOff'; channel: MidiChannel; note: number; velocity: number }
  | { type: 'polyPressure'; channel: MidiChannel; note: number; pressure: number }
  | { type: 'cc'; channel: MidiChannel; controller: number; value: number }
  | { type: 'programChange'; channel: MidiChannel; program: number }
  | { type: 'channelPressure'; channel: MidiChannel; pressure: number }
  /** 14-bit value, 0..16383, centre 8192. */
  | { type: 'pitchBend'; channel: MidiChannel; value: number }
  /** The bytes between F0 and F7 (exclusive). */
  | { type: 'sysex'; data: Uint8Array }
  | { type: 'timeCode'; value: number }
  /** 14-bit song position in MIDI beats (sixteenth notes). */
  | { type: 'songPosition'; value: number }
  | { type: 'songSelect'; song: number }
  | { type: 'tuneRequest' }
  | { type: MidiRealtimeType };

export const PITCH_BEND_CENTER = 8192;
export const PITCH_BEND_MAX = 16383;

const REALTIME: Readonly<Record<number, MidiRealtimeType>> = {
  0xf8: 'clock',
  0xfa: 'start',
  0xfb: 'continue',
  0xfc: 'stop',
  0xfe: 'activeSensing',
  0xff: 'reset',
};

/** Data bytes a channel/system-common status expects. */
function dataLength(status: number): number {
  if (status >= 0xf0) {
    switch (status) {
      case 0xf1:
      case 0xf3:
        return 1;
      case 0xf2:
        return 2;
      default:
        return 0; // F6 tune request (F0 sysex and F7 are handled separately)
    }
  }
  const kind = status & 0xf0;
  return kind === 0xc0 || kind === 0xd0 ? 1 : 2;
}

function build(status: number, d: readonly number[]): MidiMessage | null {
  const d0 = d[0] ?? 0;
  const d1 = d[1] ?? 0;
  if (status >= 0xf0) {
    switch (status) {
      case 0xf1:
        return { type: 'timeCode', value: d0 };
      case 0xf2:
        return { type: 'songPosition', value: d0 | (d1 << 7) };
      case 0xf3:
        return { type: 'songSelect', song: d0 };
      case 0xf6:
        return { type: 'tuneRequest' };
      default:
        return null;
    }
  }
  const channel = (status & 0x0f) + 1;
  switch (status & 0xf0) {
    case 0x80:
      return { type: 'noteOff', channel, note: d0, velocity: d1 };
    case 0x90:
      // Note-on with velocity 0 is a note-off (running-status friendly encoders rely on it).
      return d1 === 0
        ? { type: 'noteOff', channel, note: d0, velocity: 0 }
        : { type: 'noteOn', channel, note: d0, velocity: d1 };
    case 0xa0:
      return { type: 'polyPressure', channel, note: d0, pressure: d1 };
    case 0xb0:
      return { type: 'cc', channel, controller: d0, value: d1 };
    case 0xc0:
      return { type: 'programChange', channel, program: d0 };
    case 0xd0:
      return { type: 'channelPressure', channel, pressure: d0 };
    case 0xe0:
      return { type: 'pitchBend', channel, value: d0 | (d1 << 7) };
    default:
      return null;
  }
}

/**
 * Incremental MIDI parser: feed it chunks of bytes as they arrive from a port.
 *
 * Handles running status (a data byte after a channel message repeats the last status; system
 * common messages cancel it, real-time bytes do not), real-time bytes interleaved with any other
 * message, and SysEx split over several chunks. A new status byte aborts an unfinished SysEx.
 * Stray data bytes with no status are dropped.
 */
export class MidiParser {
  private status = 0;
  private data: number[] = [];
  private sysex: number[] | null = null;

  /** Consume bytes and return every complete message, in order. */
  push(bytes: ArrayLike<number>): MidiMessage[] {
    const out: MidiMessage[] = [];
    for (let i = 0; i < bytes.length; i++) {
      const byte = (bytes[i] ?? 0) & 0xff;
      if (byte >= 0xf8) {
        const type = REALTIME[byte];
        if (type) out.push({ type });
        continue; // never disturbs running status or a message in progress
      }
      if (byte >= 0x80) {
        this.onStatus(byte, out);
        continue;
      }
      this.onData(byte, out);
    }
    return out;
  }

  /** Forget any partial message and running status. */
  reset(): void {
    this.status = 0;
    this.data = [];
    this.sysex = null;
  }

  private onStatus(byte: number, out: MidiMessage[]): void {
    if (this.sysex) {
      if (byte === 0xf7) {
        out.push({ type: 'sysex', data: Uint8Array.from(this.sysex) });
      }
      // Any status byte ends the sysex (F7 normally; anything else aborts it).
      this.sysex = null;
      if (byte === 0xf7) {
        this.status = 0;
        this.data = [];
        return;
      }
    }
    this.data = [];
    if (byte === 0xf0) {
      this.sysex = [];
      this.status = 0;
      return;
    }
    if (byte === 0xf7) {
      this.status = 0; // stray end-of-sysex
      return;
    }
    this.status = byte;
    if (dataLength(byte) === 0) {
      const message = build(byte, []);
      if (message) out.push(message);
      // System common cancels running status; a zero-data message is complete.
      this.status = byte >= 0xf0 ? 0 : byte;
    }
  }

  private onData(byte: number, out: MidiMessage[]): void {
    if (this.sysex) {
      this.sysex.push(byte);
      return;
    }
    if (this.status === 0) return;
    this.data.push(byte);
    if (this.data.length < dataLength(this.status)) return;
    const message = build(this.status, this.data);
    if (message) out.push(message);
    this.data = [];
    if (this.status >= 0xf0) this.status = 0; // system common: no running status
  }
}

/** Parse a buffer holding complete messages (running status allowed). */
export function parseMidi(bytes: ArrayLike<number>): MidiMessage[] {
  return new MidiParser().push(bytes);
}

function clamp7(value: number): number {
  return Math.max(0, Math.min(127, Math.round(value)));
}

function clamp14(value: number): number {
  return Math.max(0, Math.min(PITCH_BEND_MAX, Math.round(value)));
}

function statusFor(kind: number, channel: number): number {
  return kind | ((Math.max(1, Math.min(16, channel)) - 1) & 0x0f);
}

/** Encode one message to wire bytes (always with an explicit status byte). */
export function encodeMidi(message: MidiMessage): Uint8Array {
  switch (message.type) {
    case 'noteOn':
      return Uint8Array.of(
        statusFor(0x90, message.channel),
        clamp7(message.note),
        clamp7(message.velocity),
      );
    case 'noteOff':
      return Uint8Array.of(
        statusFor(0x80, message.channel),
        clamp7(message.note),
        clamp7(message.velocity),
      );
    case 'polyPressure':
      return Uint8Array.of(
        statusFor(0xa0, message.channel),
        clamp7(message.note),
        clamp7(message.pressure),
      );
    case 'cc':
      return Uint8Array.of(
        statusFor(0xb0, message.channel),
        clamp7(message.controller),
        clamp7(message.value),
      );
    case 'programChange':
      return Uint8Array.of(statusFor(0xc0, message.channel), clamp7(message.program));
    case 'channelPressure':
      return Uint8Array.of(statusFor(0xd0, message.channel), clamp7(message.pressure));
    case 'pitchBend': {
      const v = clamp14(message.value);
      return Uint8Array.of(statusFor(0xe0, message.channel), v & 0x7f, v >> 7);
    }
    case 'sysex': {
      const out = new Uint8Array(message.data.length + 2);
      out[0] = 0xf0;
      out.set(message.data, 1);
      out[out.length - 1] = 0xf7;
      return out;
    }
    case 'timeCode':
      return Uint8Array.of(0xf1, clamp7(message.value));
    case 'songPosition': {
      const v = clamp14(message.value);
      return Uint8Array.of(0xf2, v & 0x7f, v >> 7);
    }
    case 'songSelect':
      return Uint8Array.of(0xf3, clamp7(message.song));
    case 'tuneRequest':
      return Uint8Array.of(0xf6);
    case 'clock':
      return Uint8Array.of(0xf8);
    case 'start':
      return Uint8Array.of(0xfa);
    case 'continue':
      return Uint8Array.of(0xfb);
    case 'stop':
      return Uint8Array.of(0xfc);
    case 'activeSensing':
      return Uint8Array.of(0xfe);
    case 'reset':
      return Uint8Array.of(0xff);
  }
}

/** `90 3C 7F` style hex, for logs and tests. */
export function bytesToHex(bytes: ArrayLike<number>): string {
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i++) {
    parts.push(((bytes[i] ?? 0) & 0xff).toString(16).padStart(2, '0'));
  }
  return parts.join(' ');
}

/** Inverse of {@link bytesToHex}; whitespace-separated or contiguous hex. */
export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, '');
  if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) {
    throw new Error('invalid hex string');
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}
