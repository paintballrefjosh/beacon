import { cueNumberSchema, normalizeCueNumber } from '@beacon/core';

/**
 * MIDI Show Control (MSC 1.0): `F0 7F <deviceId> 02 <format> <command> <data...> F7`.
 *
 * Mapping to Beacon commands ({@link mscToDispatches}):
 *
 * | MSC           | Beacon                                                                 |
 * |---------------|------------------------------------------------------------------------|
 * | GO, no cue    | `cuelist.go { cuelistNumber }`                                         |
 * | GO, Q_number  | `cuelist.jump { cuelistNumber, cueNumber }` (fires that cue)           |
 * | GO_OFF        | `cuelist.release { cuelistNumber }`                                    |
 * | ALL_OFF       | `cuelist.releaseAll {}`                                                |
 * | STOP, RESUME, | NO EQUIVALENT: Beacon has no pause/standby for cuelists (a gap in the  |
 * | LOAD, others  | command set, SPEC §9.3). They are parsed but produce no dispatch.      |
 *
 * `cuelistNumber` is the MSC Q_list (a cuelist NUMBER, resolved against the open show by the
 * dispatcher); without a Q_list the configured default cuelist is used.
 */

export const MSC_COMMANDS = {
  0x01: 'GO',
  0x02: 'STOP',
  0x03: 'RESUME',
  0x04: 'TIMED_GO',
  0x05: 'LOAD',
  0x06: 'SET',
  0x07: 'FIRE',
  0x08: 'ALL_OFF',
  0x09: 'RESTORE',
  0x0a: 'RESET',
  0x0b: 'GO_OFF',
  0x10: 'GO_JAM_CLOCK',
  0x11: 'STANDBY_PLUS',
  0x12: 'STANDBY_MINUS',
  0x13: 'SEQUENCE_PLUS',
  0x14: 'SEQUENCE_MINUS',
  0x15: 'START_CLOCK',
  0x16: 'STOP_CLOCK',
  0x17: 'ZERO_CLOCK',
  0x18: 'SET_CLOCK',
  0x19: 'MTC_CHASE_ON',
  0x1a: 'MTC_CHASE_OFF',
  0x1b: 'OPEN_CUE_LIST',
  0x1c: 'CLOSE_CUE_LIST',
  0x1d: 'OPEN_CUE_PATH',
  0x1e: 'CLOSE_CUE_PATH',
} as const;
export type MscCommandName = (typeof MSC_COMMANDS)[keyof typeof MSC_COMMANDS];

const MSC_CODE: Readonly<Record<MscCommandName, number>> = Object.fromEntries(
  Object.entries(MSC_COMMANDS).map(([code, name]) => [name, Number(code)]),
) as Record<MscCommandName, number>;

/** Commands whose data starts with Q_number [0 Q_list [0 Q_path]]. */
const CUE_COMMANDS: ReadonlySet<MscCommandName> = new Set([
  'GO',
  'STOP',
  'RESUME',
  'LOAD',
  'GO_OFF',
  'TIMED_GO',
]);

/** Command formats (what kind of equipment is addressed) a lighting app answers to. */
export const MSC_LIGHTING_FORMATS: readonly number[] = [0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x7f];

export interface MscMessage {
  /** 0x00..0x6F device, 0x70..0x7E group 0..14, 0x7F all-call. */
  deviceId: number;
  commandFormat: number;
  command: MscCommandName;
  /** Q_number as sent: ASCII digits with `.`. */
  cue?: string;
  /** Q_list. */
  cueList?: string;
  /** Q_path. */
  cuePath?: string;
  /** Raw data bytes after the command byte (for commands this module does not decode). */
  data: Uint8Array;
}

const DOT = 0x2e;

function asciiQ(bytes: readonly number[]): string | null {
  if (bytes.length === 0) return null;
  let text = '';
  for (const b of bytes) {
    if ((b < 0x30 || b > 0x39) && b !== DOT) return null;
    text += String.fromCharCode(b);
  }
  return text;
}

function splitQ(
  data: readonly number[],
): { cue?: string; cueList?: string; cuePath?: string } | null {
  const parts: number[][] = [[]];
  for (const b of data) {
    if (b === 0) parts.push([]);
    else (parts[parts.length - 1] as number[]).push(b);
  }
  const out: { cue?: string; cueList?: string; cuePath?: string } = {};
  const names = ['cue', 'cueList', 'cuePath'] as const;
  for (let i = 0; i < Math.min(parts.length, 3); i++) {
    const part = parts[i] as number[];
    if (part.length === 0) {
      if (i === 0 && parts.length === 1) return out; // no data at all
      continue; // an empty field (e.g. list given without a number)
    }
    const text = asciiQ(part);
    if (text === null) return null;
    out[names[i] as (typeof names)[number]] = text;
  }
  return out;
}

/**
 * Parse an MSC SysEx. Accepts the payload between F0 and F7 (what {@link MidiParser} yields)
 * or the full framed message. Returns `null` for anything that is not a well-formed MSC
 * message (other SysEx, truncated data, non-ASCII Q fields, unknown command byte).
 */
export function parseMsc(bytes: ArrayLike<number>): MscMessage | null {
  const raw: number[] = [];
  for (let i = 0; i < bytes.length; i++) raw.push((bytes[i] ?? 0) & 0xff);
  if (raw[0] === 0xf0) raw.shift();
  if (raw[raw.length - 1] === 0xf7) raw.pop();
  if (raw.length < 5 || raw[0] !== 0x7f || raw[2] !== 0x02) return null;
  const deviceId = raw[1] as number;
  const commandFormat = raw[3] as number;
  const name = (MSC_COMMANDS as Readonly<Record<number, MscCommandName>>)[raw[4] as number];
  if (!name || deviceId > 0x7f || commandFormat === 0 || commandFormat > 0x7f) return null;
  if (raw.slice(1).some((b) => b > 0x7f)) return null;
  const data = raw.slice(5);
  const message: MscMessage = {
    deviceId,
    commandFormat,
    command: name,
    data: Uint8Array.from(data),
  };
  if (CUE_COMMANDS.has(name)) {
    // TIMED_GO carries a 5-byte time (type, h, m, s, f) before the cue fields.
    const q = splitQ(name === 'TIMED_GO' ? data.slice(5) : data);
    if (q === null) return null;
    Object.assign(message, q);
  }
  return message;
}

/** Encode an MSC message with F0/F7 framing (for tests, MSC output and MIDI loopback). */
export function encodeMsc(
  message: Pick<MscMessage, 'deviceId' | 'command'> &
    Partial<Pick<MscMessage, 'commandFormat' | 'cue' | 'cueList' | 'cuePath' | 'data'>>,
): Uint8Array {
  const out: number[] = [
    0xf0,
    0x7f,
    message.deviceId & 0x7f,
    0x02,
    (message.commandFormat ?? 0x01) & 0x7f,
    MSC_CODE[message.command],
  ];
  if (message.cue !== undefined) {
    const fields = [message.cue, message.cueList, message.cuePath];
    let last = fields.length - 1;
    while (last > 0 && fields[last] === undefined) last--;
    for (let i = 0; i <= last; i++) {
      if (i > 0) out.push(0x00);
      for (const ch of fields[i] ?? '') out.push(ch.charCodeAt(0) & 0x7f);
    }
  } else if (message.data) {
    out.push(...message.data);
  }
  out.push(0xf7);
  return Uint8Array.from(out);
}

export interface MscOptions {
  /** This device's id (0x00..0x6F). Default 0. 0x7F all-call always matches. */
  deviceId?: number;
  /** Group numbers 0..14 this device belongs to (wire id 0x70 + group). Default none. */
  groups?: readonly number[];
  /** Accepted command formats. Default {@link MSC_LIGHTING_FORMATS}. */
  formats?: readonly number[];
  /** Cuelist number when the message has no Q_list. Default 1. */
  defaultCuelistNumber?: number;
}

/** Does a message addressed to `messageDeviceId` concern us (all-call, our id, our group)? */
export function mscDeviceMatches(
  messageDeviceId: number,
  options: Pick<MscOptions, 'deviceId' | 'groups'> = {},
): boolean {
  if (messageDeviceId === 0x7f) return true;
  if (messageDeviceId >= 0x70) return (options.groups ?? []).includes(messageDeviceId - 0x70);
  return messageDeviceId === (options.deviceId ?? 0);
}

export interface MscDispatch {
  command: 'cuelist.go' | 'cuelist.jump' | 'cuelist.release' | 'cuelist.releaseAll';
  args: Record<string, string | number>;
}

function cueNumberOf(text: string): string | null {
  const match = /^(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match) return null;
  const whole = String(Number(match[1] || '0'));
  const frac = (match[2] ?? '').replace(/0+$/, '');
  const candidate = frac ? `${whole}.${frac}` : whole;
  const parsed = cueNumberSchema.safeParse(candidate);
  return parsed.success ? normalizeCueNumber(parsed.data) : null;
}

function listNumberOf(text: string): number | null {
  if (!/^\d{1,6}$/.test(text)) return null;
  const n = Number(text);
  return n >= 1 ? n : null;
}

/**
 * Turn a parsed MSC message into zero or more Beacon dispatches (see the table at the top of
 * this file). Messages for another device or an unsupported command format give `[]`.
 */
export function mscToDispatches(message: MscMessage, options: MscOptions = {}): MscDispatch[] {
  if (!mscDeviceMatches(message.deviceId, options)) return [];
  if (!(options.formats ?? MSC_LIGHTING_FORMATS).includes(message.commandFormat)) return [];
  const cuelistNumber =
    message.cueList !== undefined
      ? listNumberOf(message.cueList)
      : (options.defaultCuelistNumber ?? 1);
  switch (message.command) {
    case 'ALL_OFF':
      return [{ command: 'cuelist.releaseAll', args: {} }];
    case 'GO': {
      if (cuelistNumber === null) return [];
      if (message.cue === undefined) return [{ command: 'cuelist.go', args: { cuelistNumber } }];
      const cueNumber = cueNumberOf(message.cue);
      return cueNumber === null
        ? []
        : [{ command: 'cuelist.jump', args: { cuelistNumber, cueNumber } }];
    }
    case 'GO_OFF':
      return cuelistNumber === null
        ? []
        : [{ command: 'cuelist.release', args: { cuelistNumber } }];
    default:
      return []; // STOP, RESUME, LOAD, ...: no Beacon equivalent (see the module comment)
  }
}
