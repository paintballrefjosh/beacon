/**
 * RTP-MIDI (RFC 6295) with the AppleMIDI session protocol: "Network MIDI" in macOS, rtpMIDI on
 * Windows, and what show software such as ProPresenter sends MIDI over. A session uses two UDP
 * ports: control (the listening port, 5004 by default) and data (control + 1).
 *
 * Pure encoding and decoding, no sockets. Not handled (not needed to receive cues and faders):
 * the recovery journal (skipped), and SysEx split across packets (dropped).
 */

/** Every AppleMIDI session packet starts with 0xFFFF. */
export const APPLE_MIDI_SIGNATURE = 0xffff;
export const APPLE_MIDI_VERSION = 2;
/** The RTP payload type AppleMIDI uses for MIDI. */
export const RTP_MIDI_PAYLOAD_TYPE = 0x61;

export type SessionCommand = 'IN' | 'OK' | 'NO' | 'BY';

/** An invitation, its answer, or the end of a session. */
export interface SessionPacket {
  type: 'session';
  command: SessionCommand;
  version: number;
  token: number;
  ssrc: number;
  /** The session name the peer shows (absent in BY). */
  name: string;
}

/** Clock synchronization: count 0 from the initiator, 1 from us, 2 from the initiator. */
export interface SyncPacket {
  type: 'sync';
  ssrc: number;
  count: number;
  /** Three timestamps in 100 µs units. */
  timestamps: [bigint, bigint, bigint];
}

/** Receiver feedback: what the peer has received (its journal can be trimmed). */
export interface FeedbackPacket {
  type: 'feedback';
  ssrc: number;
  sequence: number;
}

export type ControlPacket = SessionPacket | SyncPacket | FeedbackPacket;

/** MIDI messages from one RTP packet, each a complete message (running status expanded). */
export interface MidiPacket {
  type: 'midi';
  ssrc: number;
  sequence: number;
  messages: Uint8Array[];
}

/** UTF-8 without TextEncoder (this package builds with no DOM or Node types). */
function utf8Encode(text: string): Uint8Array {
  const out: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x80) out.push(code);
    else if (code < 0x800) out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

function utf8Decode(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length;) {
    const lead = bytes[i] ?? 0;
    const extra = lead >= 0xf0 ? 3 : lead >= 0xe0 ? 2 : lead >= 0xc0 ? 1 : 0;
    let code = extra === 0 ? lead : lead & (0x3f >> extra);
    for (let n = 1; n <= extra; n++) code = (code << 6) | ((bytes[i + n] ?? 0) & 0x3f);
    text += lead >= 0x80 && extra === 0 ? '\ufffd' : String.fromCodePoint(code);
    i += extra + 1;
  }
  return text;
}

const ascii = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(bytes[at] ?? 0, bytes[at + 1] ?? 0);

/** Decode an AppleMIDI session packet (`0xFFFF` + command), or `null` when it is none. */
export function decodeControl(bytes: Uint8Array): ControlPacket | null {
  if (bytes.length < 8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(0) !== APPLE_MIDI_SIGNATURE) return null;
  const command = ascii(bytes, 2);
  if (command === 'IN' || command === 'OK' || command === 'NO' || command === 'BY') {
    if (bytes.length < 16) return null;
    let end = 16;
    while (end < bytes.length && bytes[end] !== 0) end++;
    const name = utf8Decode(bytes.subarray(16, end));
    return {
      type: 'session',
      command,
      version: view.getUint32(4),
      token: view.getUint32(8),
      ssrc: view.getUint32(12),
      name,
    };
  }
  if (command === 'CK') {
    if (bytes.length < 36) return null;
    return {
      type: 'sync',
      ssrc: view.getUint32(4),
      count: view.getUint8(8),
      timestamps: [view.getBigUint64(12), view.getBigUint64(20), view.getBigUint64(28)],
    };
  }
  if (command === 'RS') {
    if (bytes.length < 12) return null;
    return { type: 'feedback', ssrc: view.getUint32(4), sequence: view.getUint32(8) >>> 16 };
  }
  return null;
}

/** Encode an IN / OK / NO / BY packet. */
export function encodeSession(packet: Omit<SessionPacket, 'type' | 'version'>): Uint8Array {
  const name = packet.command === 'BY' ? new Uint8Array() : utf8Encode(packet.name);
  const bytes = new Uint8Array(16 + (name.length > 0 ? name.length + 1 : 0));
  const view = new DataView(bytes.buffer);
  view.setUint16(0, APPLE_MIDI_SIGNATURE);
  bytes[2] = packet.command.charCodeAt(0);
  bytes[3] = packet.command.charCodeAt(1);
  view.setUint32(4, APPLE_MIDI_VERSION);
  view.setUint32(8, packet.token >>> 0);
  view.setUint32(12, packet.ssrc >>> 0);
  bytes.set(name, 16);
  return bytes;
}

/** Encode a CK (clock synchronization) packet. */
export function encodeSync(packet: Omit<SyncPacket, 'type'>): Uint8Array {
  const bytes = new Uint8Array(36);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, APPLE_MIDI_SIGNATURE);
  bytes[2] = 0x43; // C
  bytes[3] = 0x4b; // K
  view.setUint32(4, packet.ssrc >>> 0);
  view.setUint8(8, packet.count);
  packet.timestamps.forEach((stamp, i) => view.setBigUint64(12 + i * 8, BigInt.asUintN(64, stamp)));
  return bytes;
}

/** Encode an RS (receiver feedback) packet: everything up to `sequence` has arrived. */
export function encodeFeedback(packet: Omit<FeedbackPacket, 'type'>): Uint8Array {
  const bytes = new Uint8Array(12);
  const view = new DataView(bytes.buffer);
  view.setUint16(0, APPLE_MIDI_SIGNATURE);
  bytes[2] = 0x52; // R
  bytes[3] = 0x53; // S
  view.setUint32(4, packet.ssrc >>> 0);
  view.setUint32(8, ((packet.sequence & 0xffff) << 16) >>> 0);
  return bytes;
}

/** Bytes of data after a status byte; -1 for SysEx (up to F7). */
function dataLength(status: number): number {
  if (status < 0xf0) {
    const kind = status & 0xf0;
    return kind === 0xc0 || kind === 0xd0 ? 1 : 2;
  }
  switch (status) {
    case 0xf0:
      return -1;
    case 0xf1:
    case 0xf3:
      return 1;
    case 0xf2:
      return 2;
    default:
      return 0; // F6 tune request, F8-FF real time
  }
}

/** Skip a delta time (1-4 bytes, 7 bits each, high bit = more follows); returns the next index. */
function skipDelta(bytes: Uint8Array, at: number, end: number): number {
  let i = at;
  for (let n = 0; n < 4 && i < end; n++) {
    const byte = bytes[i++] ?? 0;
    if ((byte & 0x80) === 0) break;
  }
  return i;
}

/** Decode an RTP-MIDI data packet, or `null` when it is not one. The journal is skipped. */
export function decodeRtpMidi(bytes: Uint8Array): MidiPacket | null {
  if (bytes.length < 13) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if ((bytes[0] ?? 0) >> 6 !== 2) return null; // RTP version 2
  if (((bytes[1] ?? 0) & 0x7f) !== RTP_MIDI_PAYLOAD_TYPE) return null;
  const csrcCount = (bytes[0] ?? 0) & 0x0f;
  const sequence = view.getUint16(2);
  const ssrc = view.getUint32(8);
  let i = 12 + csrcCount * 4;
  const flags = bytes[i] ?? 0;
  const long = (flags & 0x80) !== 0;
  const firstHasDelta = (flags & 0x20) !== 0;
  let length = flags & 0x0f;
  i++;
  if (long) {
    length = (length << 8) | (bytes[i] ?? 0);
    i++;
  }
  const end = Math.min(bytes.length, i + length);
  const messages: Uint8Array[] = [];
  let running = 0;
  let first = true;
  while (i < end) {
    if (!first || firstHasDelta) i = skipDelta(bytes, i, end);
    first = false;
    if (i >= end) break;
    let status = bytes[i] ?? 0;
    if (status & 0x80) {
      i++;
      if (status < 0xf0) running = status;
      else if (status < 0xf8) running = 0; // system common cancels running status
    } else {
      if (!running) break; // data with no status: malformed
      status = running;
    }
    const need = dataLength(status);
    if (need < 0) {
      // SysEx: up to and including F7 (a packet-split SysEx ends with F0 or F4: dropped).
      let stop = i;
      while (stop < end && bytes[stop] !== 0xf7 && bytes[stop] !== 0xf0 && bytes[stop] !== 0xf4)
        stop++;
      if (bytes[stop] === 0xf7) {
        messages.push(Uint8Array.of(0xf0, ...bytes.subarray(i, stop + 1)));
      }
      i = stop + 1;
      continue;
    }
    if (i + need > end) break;
    messages.push(Uint8Array.of(status, ...bytes.subarray(i, i + need)));
    i += need;
  }
  return { type: 'midi', ssrc, sequence, messages };
}

/** Encode one MIDI message as an RTP-MIDI data packet (no journal). */
export function encodeRtpMidi(packet: {
  ssrc: number;
  sequence: number;
  /** RTP timestamp, 100 µs units like the session clock. */
  timestamp: number;
  message: Uint8Array;
}): Uint8Array {
  const length = packet.message.length;
  const header = length > 15 ? 2 : 1;
  const bytes = new Uint8Array(12 + header + length);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0x80;
  bytes[1] = RTP_MIDI_PAYLOAD_TYPE;
  view.setUint16(2, packet.sequence & 0xffff);
  view.setUint32(4, packet.timestamp >>> 0);
  view.setUint32(8, packet.ssrc >>> 0);
  if (header === 1) bytes[12] = length;
  else {
    bytes[12] = 0x80 | ((length >> 8) & 0x0f);
    bytes[13] = length & 0xff;
  }
  bytes.set(packet.message, 12 + header);
  return bytes;
}
