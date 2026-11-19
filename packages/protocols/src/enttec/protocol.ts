/**
 * Enttec DMX USB Pro serial protocol ("DMX USB PRO Widget API"). Pure functions and a streaming
 * parser; no I/O.
 *
 * Every message on the wire is
 *
 *   0x7E | label | length LSB | length MSB | data (length bytes) | 0xE7
 *
 * Link: 57600 baud 8N1 (the FTDI chip ignores the rate; it is the USB bulk speed that matters).
 * Data length is at most 600.
 *
 * Compatibility notes
 * - DMXking ultraDMX Micro / Pro (and eDMX) speak the same label set for port 1: labels 3, 4, 5, 6, 8,
 *   9 and 10 behave as on the Enttec. Their RDM support uses labels 7 and 11 as described below, but
 *   firmware differences exist; the driver does not rely on anything outside the Enttec API.
 * - Enttec DMX USB Pro Mk2 has two output ports and an "API key"/port assignment mechanism. Those
 *   labels are vendor specific and not verified against hardware: they are listed in
 *   {@link ENTTEC_LABEL_MK2} for reference and the driver only speaks to port 1.
 * - Everything marked "unverified" below was written from the published API description without a
 *   real widget on the bench.
 */

export const ENTTEC_START_BYTE = 0x7e;
export const ENTTEC_END_BYTE = 0xe7;
/** Largest data section a message may carry. */
export const ENTTEC_MAX_DATA = 600;
/** Frame overhead: start, label, 2 length bytes, end. */
export const ENTTEC_OVERHEAD = 5;
/** The widget wants at least this many slots in a DMX frame; the driver pads to it. */
export const ENTTEC_MIN_SLOTS = 24;
/** One unit of the break / MAB parameters, in microseconds. */
export const ENTTEC_TIME_UNIT_US = 10.67;
export const ENTTEC_BREAK_MIN_UNITS = 9;
export const ENTTEC_MAB_MIN_UNITS = 1;
export const ENTTEC_TIME_MAX_UNITS = 127;
/** RDM start code (E1.20). */
export const RDM_START_CODE = 0xcc;

export const ENTTEC_LABEL = {
  reprogramFirmware: 1,
  programFlashPage: 2,
  /** Request: 2 bytes (user config size LSB, MSB). Reply: firmware, break, MAB, rate, user data. */
  getWidgetParameters: 3,
  /** Request: user size (2), break, MAB, rate, user data. No reply. */
  setWidgetParameters: 4,
  /** Widget to host: status byte, start code, slots. */
  receivedDmx: 5,
  /** Host to widget: start code (0) + 24..512 slots. Output only; no reply. */
  sendDmx: 6,
  /** Host to widget: an RDM request. The reply arrives as label 5 with start code 0xCC. */
  sendRdm: 7,
  /** Host to widget: 1 byte, 0 = send every received packet (label 5), 1 = only changes (label 9). */
  receiveDmxOnChange: 8,
  /** Widget to host: change-of-state packet (only when mode 1 is set). */
  changeOfState: 9,
  /** Request: empty. Reply: 4 bytes. */
  getSerialNumber: 10,
  /** Host to widget: an RDM discovery request (DISC_UNIQUE_BRANCH). */
  sendRdmDiscovery: 11,
  /** Widget to host (unverified): the RDM request or discovery got no response. */
  rdmTimeout: 12,
} as const;

/**
 * Labels used by the Pro Mk2 / DMXking extensions. Unverified and not used by the driver apart
 * from the optional `getApiKey()`; kept so callers can use `sendRaw` if they know their device.
 */
export const ENTTEC_LABEL_MK2 = {
  getApiKey: 13,
  getHardwareVersion: 14,
  setPortAssignment: 141,
  sendDmxPort2: 169,
} as const;

/** Bits of the status byte of a Received DMX packet (label 5). */
export const ENTTEC_RX_STATUS = {
  /** The widget's receive queue overflowed (data was lost). */
  queueOverflow: 0x01,
  /** The widget's receive buffer overran. */
  overrun: 0x02,
} as const;

export type EnttecReceiveMode = 'always' | 'onChange';

const EMPTY = new Uint8Array(0);

/**
 * Write one message into `into` (at least `data.length + 5` bytes). Returns the bytes written.
 * Throws RangeError for an invalid label or data section.
 */
export function encodeEnttecMessage(
  into: Uint8Array,
  label: number,
  data: Uint8Array | ArrayLike<number> = EMPTY,
): number {
  if (!Number.isInteger(label) || label < 0 || label > 255) {
    throw new RangeError(`Invalid Enttec label ${label}`);
  }
  const length = data.length;
  if (length > ENTTEC_MAX_DATA) throw new RangeError(`Enttec data too long (${length} > 600)`);
  const total = length + ENTTEC_OVERHEAD;
  if (into.length < total) throw new RangeError(`Buffer must be at least ${total} bytes`);
  into[0] = ENTTEC_START_BYTE;
  into[1] = label;
  into[2] = length & 0xff;
  into[3] = (length >> 8) & 0xff;
  for (let i = 0; i < length; i++) into[4 + i] = data[i] as number;
  into[4 + length] = ENTTEC_END_BYTE;
  return total;
}

/** Convenience: a fresh Buffer holding one encoded message. */
export function buildEnttecMessage(label: number, data?: Uint8Array | ArrayLike<number>): Buffer {
  const length = data?.length ?? 0;
  const out = Buffer.allocUnsafe(length + ENTTEC_OVERHEAD);
  encodeEnttecMessage(out, label, data);
  return out;
}

/**
 * Write an Output Only Send DMX message (label 6) carrying start code 0 and `slots[0..length)`
 * (clamped to 512, zero padded up to {@link ENTTEC_MIN_SLOTS}). Returns the bytes written;
 * allocation free. `into` needs 5 + 1 + 512 bytes.
 */
export function encodeSendDmx(into: Uint8Array, slots: Uint8Array, length = slots.length): number {
  const n = Math.max(ENTTEC_MIN_SLOTS, Math.min(512, length));
  const dataLength = n + 1;
  if (into.length < dataLength + ENTTEC_OVERHEAD) {
    throw new RangeError(`Buffer must be at least ${dataLength + ENTTEC_OVERHEAD} bytes`);
  }
  into[0] = ENTTEC_START_BYTE;
  into[1] = ENTTEC_LABEL.sendDmx;
  into[2] = dataLength & 0xff;
  into[3] = (dataLength >> 8) & 0xff;
  into[4] = 0; // DMX start code
  const copy = Math.min(n, slots.length, length);
  for (let i = 0; i < copy; i++) into[5 + i] = slots[i] as number;
  for (let i = copy; i < n; i++) into[5 + i] = 0;
  into[5 + n] = ENTTEC_END_BYTE;
  return dataLength + ENTTEC_OVERHEAD;
}

export interface EnttecParserStats {
  /** Complete, valid messages delivered. */
  messages: number;
  /** Bytes skipped while looking for a start byte or resynchronising. */
  garbageBytes: number;
  /** Candidate frames dropped (bad length or missing end byte). */
  badFrames: number;
}

/** Called for every valid message. `data` is only valid during the call (a view of the parser's buffer). */
export type EnttecMessageHandler = (label: number, data: Uint8Array) => void;

/**
 * Streaming parser. Feed it chunks exactly as the serial port delivers them: messages may be
 * split across chunks, several may share one, and garbage between them is skipped. A candidate
 * frame with an impossible length or without the end byte is dropped by discarding only its
 * start byte and rescanning, so a real message inside the bad span is still found.
 */
export class EnttecParser {
  readonly stats: EnttecParserStats = { messages: 0, garbageBytes: 0, badFrames: 0 };

  private buf = new Uint8Array(4096);
  private len = 0;
  private readonly handler: EnttecMessageHandler;

  constructor(handler: EnttecMessageHandler) {
    this.handler = handler;
  }

  push(chunk: Uint8Array): void {
    if (this.len + chunk.length > this.buf.length) {
      const grown = new Uint8Array(Math.max(this.buf.length * 2, this.len + chunk.length));
      grown.set(this.buf.subarray(0, this.len));
      this.buf = grown;
    }
    this.buf.set(chunk, this.len);
    this.len += chunk.length;
    this.parse();
  }

  /** Forget a partial message (e.g. after reconnecting). */
  reset(): void {
    this.len = 0;
  }

  private parse(): void {
    const buf = this.buf;
    const end = this.len;
    let pos = 0;
    while (pos < end) {
      if (buf[pos] !== ENTTEC_START_BYTE) {
        const next = buf.indexOf(ENTTEC_START_BYTE, pos);
        const stop = next === -1 || next >= end ? end : next;
        this.stats.garbageBytes += stop - pos;
        pos = stop;
        continue;
      }
      if (end - pos < 4) break; // header incomplete
      const dataLength = (buf[pos + 2] as number) | ((buf[pos + 3] as number) << 8);
      if (dataLength > ENTTEC_MAX_DATA) {
        this.stats.badFrames++;
        this.stats.garbageBytes++;
        pos++;
        continue;
      }
      const total = dataLength + ENTTEC_OVERHEAD;
      if (end - pos < total) break; // body incomplete
      if (buf[pos + total - 1] !== ENTTEC_END_BYTE) {
        this.stats.badFrames++;
        this.stats.garbageBytes++;
        pos++;
        continue;
      }
      this.stats.messages++;
      const label = buf[pos + 1] as number;
      const data = buf.subarray(pos + 4, pos + 4 + dataLength);
      pos += total;
      this.handler(label, data);
    }
    // Keep the unparsed tail (at most one partial message, <= 604 bytes).
    if (pos > 0) {
      buf.copyWithin(0, pos, end);
      this.len = end - pos;
    }
  }
}

// ------------------------------------------------------------------ parameters

export interface EnttecWidgetParameters {
  /** Firmware version, e.g. `{ major: 1, minor: 44 }`. */
  firmware: { major: number; minor: number };
  /** Break time in units of 10.67 us (9..127). */
  breakUnits: number;
  /** Mark-after-break time in units of 10.67 us (1..127). */
  mabUnits: number;
  /** Output refresh rate in packets per second; 0 = as fast as possible. */
  refreshRate: number;
  /** User configuration bytes stored in the widget. */
  userConfig: Uint8Array;
}

export function unitsToMicroseconds(units: number): number {
  return units * ENTTEC_TIME_UNIT_US;
}

/** Parse the reply to Get Widget Parameters (label 3). Returns null when it is too short. */
export function parseWidgetParameters(data: Uint8Array): EnttecWidgetParameters | null {
  if (data.length < 5) return null;
  return {
    firmware: { major: data[1] as number, minor: data[0] as number },
    breakUnits: data[2] as number,
    mabUnits: data[3] as number,
    refreshRate: data[4] as number,
    userConfig: Uint8Array.from(data.subarray(5)),
  };
}

export interface EnttecParametersUpdate {
  breakUnits: number;
  mabUnits: number;
  refreshRate: number;
  userConfig: Uint8Array;
}

/**
 * Data section for Set Widget Parameters (label 4). Break and MAB are clamped to the widget's
 * limits (break 9..127, MAB 1..127 units of 10.67 us) and the refresh rate to 0..40.
 */
export function buildSetParametersData(update: EnttecParametersUpdate): Uint8Array {
  const user = update.userConfig;
  const out = new Uint8Array(5 + user.length);
  out[0] = user.length & 0xff;
  out[1] = (user.length >> 8) & 0xff;
  out[2] = clampInt(update.breakUnits, ENTTEC_BREAK_MIN_UNITS, ENTTEC_TIME_MAX_UNITS);
  out[3] = clampInt(update.mabUnits, ENTTEC_MAB_MIN_UNITS, ENTTEC_TIME_MAX_UNITS);
  out[4] = clampInt(update.refreshRate, 0, 40);
  out.set(user, 5);
  return out;
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** DMX frame duration in microseconds for `slots` slots with the given break and MAB (44 us per byte). */
export function dmxFrameMicroseconds(breakUnits: number, mabUnits: number, slots: number): number {
  return unitsToMicroseconds(breakUnits) + unitsToMicroseconds(mabUnits) + 44 * (1 + slots);
}

// ------------------------------------------------------------------ serial number

export interface EnttecSerialNumber {
  /** The 4 raw bytes as sent (LSB first). */
  bytes: Uint8Array;
  /** Printable form: the bytes in reverse order as hex, e.g. bytes 56 34 12 00 give "00123456". */
  text: string;
}

export function parseSerialNumber(data: Uint8Array): EnttecSerialNumber | null {
  if (data.length < 4) return null;
  const bytes = Uint8Array.from(data.subarray(0, 4));
  let text = '';
  for (let i = 3; i >= 0; i--) text += (bytes[i] as number).toString(16).padStart(2, '0');
  return { bytes, text };
}

// ------------------------------------------------------------------ received DMX

export interface EnttecReceivedDmx {
  /** See {@link ENTTEC_RX_STATUS}. */
  status: number;
  startCode: number;
  /** Slots after the start code (a view of `data`: copy before keeping). */
  slots: Uint8Array;
}

/** Parse a Received DMX packet (label 5): status byte, start code, slots. */
export function parseReceivedDmx(data: Uint8Array): EnttecReceivedDmx | null {
  if (data.length < 2) return null;
  return { status: data[0] as number, startCode: data[1] as number, slots: data.subarray(2) };
}

/**
 * Apply a Change Of State packet (label 9) to a 512-slot buffer.
 *
 * Layout: byte 0 = start changed byte (the first channel covered is `byte0 * 8`, 0-based slot
 * index), bytes 1..5 = 40-bit changed mask (byte j, bit b, LSB first, is channel
 * `byte0 * 8 + j * 8 + b`), followed by one data byte per set bit, in channel order.
 * Returns the number of slots updated, or -1 if the packet is malformed. (Unverified against a
 * real widget: matches the published API and OLA's decoder.)
 */
export function applyChangeOfState(into: Uint8Array, data: Uint8Array): number {
  if (data.length < 6) return -1;
  const first = (data[0] as number) * 8;
  let next = 6;
  let changed = 0;
  for (let j = 0; j < 5; j++) {
    const mask = data[1 + j] as number;
    if (mask === 0) continue;
    for (let b = 0; b < 8; b++) {
      if ((mask & (1 << b)) === 0) continue;
      if (next >= data.length) return -1;
      const channel = first + j * 8 + b;
      if (channel < 512) into[channel] = data[next] as number;
      next++;
      changed++;
    }
  }
  return changed;
}
