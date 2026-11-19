/**
 * RDM (ANSI E1.20) message framing. Pure functions over byte arrays; no I/O.
 *
 * Wire layout of a message, `start code` (0xCC) included (offsets):
 *
 *     0      start code 0xCC (RDM)
 *     1      sub start code 0x01
 *     2      message length: bytes 0 .. end of parameter data (checksum excluded), 24 + PDL
 *     3..8   destination UID
 *     9..14  source UID
 *     15     transaction number
 *     16     port id (request) / response type (response)
 *     17     message count
 *     18..19 sub-device
 *     20     command class
 *     21..22 parameter id
 *     23     parameter data length (PDL, 0..231)
 *     24..   parameter data
 *     then   16-bit checksum: the sum of every byte before it, big-endian
 *
 * Art-Net's ArtRdm carries the same bytes without the start code ({@link stripStartCode}).
 */
import {
  RDM_UID_LENGTH,
  readUid,
  writeUid,
  type RdmUid,
  RDM_BROADCAST_UID,
  isBroadcastUid,
} from './uid.js';

export const RDM_START_CODE = 0xcc;
export const RDM_SUB_START_CODE = 0x01;
export const RDM_HEADER_LENGTH = 24;
export const RDM_CHECKSUM_LENGTH = 2;
export const RDM_MAX_PDL = 231;
/** Longest possible message including start code and checksum. */
export const RDM_MAX_FRAME_LENGTH = RDM_HEADER_LENGTH + RDM_MAX_PDL + RDM_CHECKSUM_LENGTH;

export const RDM_COMMAND_CLASS = {
  discovery: 0x10,
  discoveryResponse: 0x11,
  get: 0x20,
  getResponse: 0x21,
  set: 0x30,
  setResponse: 0x31,
} as const;

export const RDM_RESPONSE_TYPE = {
  ack: 0x00,
  ackTimer: 0x01,
  nackReason: 0x02,
  ackOverflow: 0x03,
} as const;

/** NACK reason codes (E1.20 table A-17). */
export const RDM_NACK_REASON = {
  unknownPid: 0x0000,
  formatError: 0x0001,
  hardwareFault: 0x0002,
  proxyReject: 0x0003,
  writeProtect: 0x0004,
  unsupportedCommandClass: 0x0005,
  dataOutOfRange: 0x0006,
  bufferFull: 0x0007,
  packetSizeUnsupported: 0x0008,
  subDeviceOutOfRange: 0x0009,
  proxyBufferFull: 0x000a,
} as const;

const NACK_TEXT: Record<number, string> = {
  [RDM_NACK_REASON.unknownPid]: 'unknown PID',
  [RDM_NACK_REASON.formatError]: 'format error',
  [RDM_NACK_REASON.hardwareFault]: 'hardware fault',
  [RDM_NACK_REASON.proxyReject]: 'proxy reject',
  [RDM_NACK_REASON.writeProtect]: 'write protect',
  [RDM_NACK_REASON.unsupportedCommandClass]: 'unsupported command class',
  [RDM_NACK_REASON.dataOutOfRange]: 'data out of range',
  [RDM_NACK_REASON.bufferFull]: 'buffer full',
  [RDM_NACK_REASON.packetSizeUnsupported]: 'packet size unsupported',
  [RDM_NACK_REASON.subDeviceOutOfRange]: 'sub-device out of range',
  [RDM_NACK_REASON.proxyBufferFull]: 'proxy buffer full',
};

export function nackReasonText(reason: number): string {
  return NACK_TEXT[reason] ?? `NACK reason 0x${reason.toString(16).padStart(4, '0')}`;
}

/** One RDM message in either direction. */
export interface RdmFrame {
  destination: RdmUid;
  source: RdmUid;
  /** 0..255 */
  transactionNumber: number;
  /** Port id (1..255) in requests; response type ({@link RDM_RESPONSE_TYPE}) in responses. */
  portIdOrResponseType: number;
  /** Number of queued messages the responder holds (responses only; 0 in requests). */
  messageCount: number;
  /** 0 = root device, 1..512 sub-device, 0xFFFF = all sub-devices (SET/GET only where allowed). */
  subDevice: number;
  /** One of {@link RDM_COMMAND_CLASS}. */
  commandClass: number;
  pid: number;
  data: Uint8Array;
}

export type RdmFrameInit = Pick<RdmFrame, 'destination' | 'source' | 'commandClass' | 'pid'> &
  Partial<Omit<RdmFrame, 'destination' | 'source' | 'commandClass' | 'pid'>>;

export function isRdmResponse(frame: Pick<RdmFrame, 'commandClass'>): boolean {
  return (
    frame.commandClass === RDM_COMMAND_CLASS.discoveryResponse ||
    frame.commandClass === RDM_COMMAND_CLASS.getResponse ||
    frame.commandClass === RDM_COMMAND_CLASS.setResponse
  );
}

/** Sum of all bytes modulo 65536, as used for the RDM and discovery-response checksums. */
export function rdmChecksum(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let sum = 0;
  for (let i = start; i < end; i++) sum = (sum + (bytes[i] ?? 0)) & 0xffff;
  return sum;
}

/** Serialise a message including the start code and checksum. */
export function encodeRdmFrame(init: RdmFrameInit): Uint8Array {
  const data = init.data ?? new Uint8Array(0);
  if (data.length > RDM_MAX_PDL) throw new RangeError(`RDM parameter data exceeds ${RDM_MAX_PDL}`);
  const length = RDM_HEADER_LENGTH + data.length;
  const out = new Uint8Array(length + RDM_CHECKSUM_LENGTH);
  out[0] = RDM_START_CODE;
  out[1] = RDM_SUB_START_CODE;
  out[2] = length;
  writeUid(out, 3, init.destination);
  writeUid(out, 9, init.source);
  out[15] = (init.transactionNumber ?? 0) & 0xff;
  out[16] = (init.portIdOrResponseType ?? 1) & 0xff;
  out[17] = (init.messageCount ?? 0) & 0xff;
  out[18] = ((init.subDevice ?? 0) >>> 8) & 0xff;
  out[19] = (init.subDevice ?? 0) & 0xff;
  out[20] = init.commandClass & 0xff;
  out[21] = (init.pid >>> 8) & 0xff;
  out[22] = init.pid & 0xff;
  out[23] = data.length;
  out.set(data, RDM_HEADER_LENGTH);
  const sum = rdmChecksum(out, 0, length);
  out[length] = sum >>> 8;
  out[length + 1] = sum & 0xff;
  return out;
}

export type RdmDecodeFailure =
  'too-short' | 'start-code' | 'sub-start-code' | 'length' | 'checksum' | 'truncated';

export type RdmDecodeResult =
  { ok: true; frame: RdmFrame } | { ok: false; reason: RdmDecodeFailure; detail?: string };

/** Drop the start code (for ArtRdm payloads). Throws if it is not 0xCC. */
export function stripStartCode(frame: Uint8Array): Uint8Array {
  if (frame[0] !== RDM_START_CODE) throw new RangeError('Frame does not start with 0xCC');
  return frame.subarray(1);
}

/** Prepend the 0xCC start code to a payload that lacks it (ArtRdm -> wire frame). */
export function withStartCode(payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(payload.length + 1);
  out[0] = RDM_START_CODE;
  out.set(payload, 1);
  return out;
}

/**
 * Parse and validate one message. `bytes` may carry trailing padding after the checksum (some USB
 * interfaces append bytes). With `startCode: false` the input is an ArtRdm payload that starts at
 * the sub start code.
 */
export function decodeRdmFrame(
  bytes: Uint8Array,
  options: { startCode?: boolean } = {},
): RdmDecodeResult {
  const buf = options.startCode === false ? withStartCode(bytes) : bytes;
  if (buf.length < RDM_HEADER_LENGTH + RDM_CHECKSUM_LENGTH)
    return { ok: false, reason: 'too-short' };
  if (buf[0] !== RDM_START_CODE) return { ok: false, reason: 'start-code' };
  if (buf[1] !== RDM_SUB_START_CODE) return { ok: false, reason: 'sub-start-code' };
  const length = buf[2] ?? 0;
  const pdl = buf[23] ?? 0;
  if (length < RDM_HEADER_LENGTH || length !== RDM_HEADER_LENGTH + pdl) {
    return { ok: false, reason: 'length', detail: `length ${length}, PDL ${pdl}` };
  }
  if (buf.length < length + RDM_CHECKSUM_LENGTH) return { ok: false, reason: 'truncated' };
  const expected = ((buf[length] ?? 0) << 8) | (buf[length + 1] ?? 0);
  if (rdmChecksum(buf, 0, length) !== expected) return { ok: false, reason: 'checksum' };
  return {
    ok: true,
    frame: {
      destination: readUid(buf, 3),
      source: readUid(buf, 9),
      transactionNumber: buf[15] ?? 0,
      portIdOrResponseType: buf[16] ?? 0,
      messageCount: buf[17] ?? 0,
      subDevice: ((buf[18] ?? 0) << 8) | (buf[19] ?? 0),
      commandClass: buf[20] ?? 0,
      pid: ((buf[21] ?? 0) << 8) | (buf[22] ?? 0),
      data: Uint8Array.from(buf.subarray(RDM_HEADER_LENGTH, RDM_HEADER_LENGTH + pdl)),
    },
  };
}

/** Like {@link decodeRdmFrame} but returns null for anything invalid. */
export function tryDecodeRdmFrame(
  bytes: Uint8Array,
  options?: { startCode?: boolean },
): RdmFrame | null {
  const result = decodeRdmFrame(bytes, options);
  return result.ok ? result.frame : null;
}

/** Interpreted response of a responder. */
export type RdmReply =
  | { kind: 'ack'; data: Uint8Array; messageCount: number }
  | { kind: 'ackTimer'; delayMs: number; messageCount: number }
  | { kind: 'nack'; reason: number; reasonText: string; messageCount: number }
  | { kind: 'overflow'; data: Uint8Array; messageCount: number };

/** Interpret the response type of a (GET/SET/DISC) response frame. Throws RangeError if malformed. */
export function interpretResponse(frame: RdmFrame): RdmReply {
  const messageCount = frame.messageCount;
  switch (frame.portIdOrResponseType) {
    case RDM_RESPONSE_TYPE.ack:
      return { kind: 'ack', data: frame.data, messageCount };
    case RDM_RESPONSE_TYPE.ackOverflow:
      return { kind: 'overflow', data: frame.data, messageCount };
    case RDM_RESPONSE_TYPE.ackTimer: {
      if (frame.data.length < 2) throw new RangeError('ACK_TIMER without a delay');
      const units = ((frame.data[0] ?? 0) << 8) | (frame.data[1] ?? 0);
      return { kind: 'ackTimer', delayMs: units * 100, messageCount };
    }
    case RDM_RESPONSE_TYPE.nackReason: {
      if (frame.data.length < 2) throw new RangeError('NACK_REASON without a reason');
      const reason = ((frame.data[0] ?? 0) << 8) | (frame.data[1] ?? 0);
      return { kind: 'nack', reason, reasonText: nackReasonText(reason), messageCount };
    }
    default:
      throw new RangeError(`Unknown RDM response type ${frame.portIdOrResponseType}`);
  }
}

/** Build the response frame for a request (swaps UIDs, echoes TN, PID and sub-device). */
export function buildResponse(
  request: RdmFrame,
  responder: RdmUid,
  reply:
    | { type: 'ack'; data?: Uint8Array }
    | { type: 'overflow'; data: Uint8Array }
    | { type: 'ackTimer'; delayMs: number }
    | { type: 'nack'; reason: number },
  messageCount = 0,
): Uint8Array {
  let responseType: number;
  let data: Uint8Array;
  switch (reply.type) {
    case 'ack':
      responseType = RDM_RESPONSE_TYPE.ack;
      data = reply.data ?? new Uint8Array(0);
      break;
    case 'overflow':
      responseType = RDM_RESPONSE_TYPE.ackOverflow;
      data = reply.data;
      break;
    case 'ackTimer': {
      responseType = RDM_RESPONSE_TYPE.ackTimer;
      const units = Math.min(0xffff, Math.ceil(reply.delayMs / 100));
      data = Uint8Array.of(units >>> 8, units & 0xff);
      break;
    }
    case 'nack':
      responseType = RDM_RESPONSE_TYPE.nackReason;
      data = Uint8Array.of(reply.reason >>> 8, reply.reason & 0xff);
      break;
  }
  return encodeRdmFrame({
    destination: request.source,
    source: responder,
    transactionNumber: request.transactionNumber,
    portIdOrResponseType: responseType,
    messageCount,
    subDevice: request.subDevice,
    commandClass: request.commandClass + 1,
    pid: request.pid,
    data,
  });
}

// ---------------------------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------------------------

export const RDM_DISCOVERY_PREAMBLE_BYTE = 0xfe;
export const RDM_DISCOVERY_DELIMITER = 0xaa;
/** Encoded UID (12) + encoded checksum (4). */
export const RDM_DISCOVERY_BODY_LENGTH = 16;

/** Build a DISC_UNIQUE_BRANCH request frame for the inclusive UID range `lower`..`upper`. */
export function encodeDiscUniqueBranch(
  source: RdmUid,
  lower: RdmUid,
  upper: RdmUid,
  transactionNumber = 0,
): Uint8Array {
  const data = new Uint8Array(RDM_UID_LENGTH * 2);
  writeUid(data, 0, lower);
  writeUid(data, RDM_UID_LENGTH, upper);
  return encodeRdmFrame({
    destination: RDM_BROADCAST_UID,
    source,
    transactionNumber,
    portIdOrResponseType: 1,
    commandClass: RDM_COMMAND_CLASS.discovery,
    pid: 0x0001,
    data,
  });
}

/**
 * The (unframed) response a device sends to DISC_UNIQUE_BRANCH: 0-7 preamble bytes 0xFE, the
 * delimiter 0xAA, then every byte of the UID and of the checksum as two bytes (`b | 0xAA`,
 * `b | 0x55`). The checksum is the sum of the 12 encoded UID bytes.
 */
export function encodeDiscoveryResponse(uid: RdmUid, preambleLength = 7): Uint8Array {
  const out = new Uint8Array(preambleLength + 1 + RDM_DISCOVERY_BODY_LENGTH);
  out.fill(RDM_DISCOVERY_PREAMBLE_BYTE, 0, preambleLength);
  out[preambleLength] = RDM_DISCOVERY_DELIMITER;
  const body = preambleLength + 1;
  const raw = new Uint8Array(RDM_UID_LENGTH);
  writeUid(raw, 0, uid);
  for (let i = 0; i < RDM_UID_LENGTH; i++) {
    out[body + i * 2] = (raw[i] ?? 0) | 0xaa;
    out[body + i * 2 + 1] = (raw[i] ?? 0) | 0x55;
  }
  const sum = rdmChecksum(out, body, body + 12);
  out[body + 12] = (sum >>> 8) | 0xaa;
  out[body + 13] = (sum >>> 8) | 0x55;
  out[body + 14] = (sum & 0xff) | 0xaa;
  out[body + 15] = (sum & 0xff) | 0x55;
  return out;
}

export type DiscoveryResponseDecoding =
  /** Nothing was received. */
  | { kind: 'none' }
  /** A well-formed response from exactly one device. */
  | { kind: 'uid'; uid: RdmUid }
  /** Something was received but it is not a valid response: two or more devices collided. */
  | { kind: 'collision'; reason: 'delimiter' | 'length' | 'encoding' | 'checksum' };

/**
 * Decode the raw bytes captured after a DISC_UNIQUE_BRANCH. Leading 0xFE preamble bytes (and stray
 * 0x00 break artefacts) are skipped; a missing delimiter, short body, impossible byte pattern or
 * checksum mismatch is reported as a collision.
 */
export function decodeDiscoveryResponse(
  bytes: Uint8Array | null | undefined,
): DiscoveryResponseDecoding {
  if (!bytes || bytes.length === 0) return { kind: 'none' };
  let i = 0;
  while (i < bytes.length && (bytes[i] === RDM_DISCOVERY_PREAMBLE_BYTE || bytes[i] === 0x00)) i++;
  if (bytes[i] !== RDM_DISCOVERY_DELIMITER) return { kind: 'collision', reason: 'delimiter' };
  const body = i + 1;
  if (bytes.length < body + RDM_DISCOVERY_BODY_LENGTH)
    return { kind: 'collision', reason: 'length' };
  for (let k = 0; k < RDM_DISCOVERY_BODY_LENGTH; k += 2) {
    if (((bytes[body + k] ?? 0) & 0xaa) !== 0xaa || ((bytes[body + k + 1] ?? 0) & 0x55) !== 0x55) {
      return { kind: 'collision', reason: 'encoding' };
    }
  }
  const raw = new Uint8Array(RDM_UID_LENGTH);
  for (let k = 0; k < RDM_UID_LENGTH; k++) {
    raw[k] = (bytes[body + k * 2] ?? 0) & (bytes[body + k * 2 + 1] ?? 0);
  }
  const received =
    (((bytes[body + 12] ?? 0) & (bytes[body + 13] ?? 0)) << 8) |
    ((bytes[body + 14] ?? 0) & (bytes[body + 15] ?? 0));
  if (rdmChecksum(bytes, body, body + 12) !== received)
    return { kind: 'collision', reason: 'checksum' };
  const uid = readUid(raw, 0);
  // A device id of all ones is a (manufacturer) broadcast address and can never be a device.
  if (isBroadcastUid(uid)) return { kind: 'collision', reason: 'encoding' };
  return { kind: 'uid', uid };
}
