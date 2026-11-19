/**
 * Art-Net 4 packet encoding and decoding. Pure functions over Buffers; no I/O.
 *
 * Art-Net is mixed-endian: the OpCode (and the ArtPollReply port) are little-endian, while
 * ProtVer and the ArtDmx Length are big-endian.
 */
import { DMX_SLOTS } from './transport.js';

export const ARTNET_PORT = 6454;
export const ARTNET_PROTOCOL_VERSION = 14;
/** "Art-Net\0" */
export const ARTNET_ID: Readonly<Uint8Array> = Uint8Array.from([
  0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00,
]);

export const ARTNET_OPCODE = {
  poll: 0x2000,
  pollReply: 0x2100,
  dmx: 0x5000,
  sync: 0x5200,
  todRequest: 0x8000,
  todData: 0x8100,
  todControl: 0x8200,
  rdm: 0x8300,
  rdmSub: 0x8400,
} as const;

export const ARTNET_DMX_HEADER_LENGTH = 18;
export const ARTNET_DMX_PACKET_LENGTH = ARTNET_DMX_HEADER_LENGTH + DMX_SLOTS;
export const ARTNET_SYNC_PACKET_LENGTH = 14;
export const ARTNET_POLL_PACKET_LENGTH = 14;
/** Length of an Art-Net 4 ArtPollReply (older nodes send 207 bytes). */
export const ARTNET_POLL_REPLY_LENGTH = 239;
const ARTNET_POLL_REPLY_MIN_LENGTH = 207;

/** Port-address is 15 bits: Net (7) | Sub-Net (4) | Universe (4). */
export const ARTNET_MAX_PORT_ADDRESS = 0x7fff;

export const ARTNET_DMX_OFFSET = {
  id: 0,
  opCode: 8,
  protVer: 10,
  sequence: 12,
  physical: 13,
  subUni: 14,
  net: 15,
  length: 16,
  data: 18,
} as const;

/** ArtPoll TalkToMe flag bits. */
export const ARTNET_TALK_TO_ME = {
  replyOnChange: 0x02,
  diagnostics: 0x04,
  diagUnicast: 0x08,
  disableVlc: 0x10,
} as const;

export interface ArtNetPortAddress {
  /** 0..127 */
  net: number;
  /** 0..15 */
  subNet: number;
  /** 0..15 */
  universe: number;
}

/**
 * Beacon universes are 1-based; Art-Net port-addresses are 0-based. By default Beacon universe N is
 * port-address N-1 (so Beacon universe 1 is Art-Net 0:0:0). Pass `offset` to change the mapping.
 */
export const DEFAULT_PORT_ADDRESS_OFFSET = -1;

export function universeToPortAddress(
  universe: number,
  offset: number = DEFAULT_PORT_ADDRESS_OFFSET,
): number {
  const portAddress = universe + offset;
  if (!Number.isInteger(universe) || !Number.isInteger(portAddress)) {
    throw new RangeError(`Invalid universe ${universe}`);
  }
  if (portAddress < 0 || portAddress > ARTNET_MAX_PORT_ADDRESS) {
    throw new RangeError(
      `Universe ${universe} maps to Art-Net port-address ${portAddress}, outside 0..${ARTNET_MAX_PORT_ADDRESS}`,
    );
  }
  return portAddress;
}

export function portAddressToUniverse(
  portAddress: number,
  offset: number = DEFAULT_PORT_ADDRESS_OFFSET,
): number {
  return portAddress - offset;
}

export function splitPortAddress(portAddress: number): ArtNetPortAddress {
  if (!Number.isInteger(portAddress) || portAddress < 0 || portAddress > ARTNET_MAX_PORT_ADDRESS) {
    throw new RangeError(`Port-address must be an integer 0..${ARTNET_MAX_PORT_ADDRESS}`);
  }
  return {
    net: (portAddress >> 8) & 0x7f,
    subNet: (portAddress >> 4) & 0x0f,
    universe: portAddress & 0x0f,
  };
}

export function joinPortAddress(parts: ArtNetPortAddress): number {
  if (parts.net < 0 || parts.net > 127 || parts.subNet < 0 || parts.subNet > 15) {
    throw new RangeError('Invalid Art-Net net/sub-net');
  }
  if (parts.universe < 0 || parts.universe > 15) throw new RangeError('Invalid Art-Net universe');
  return (parts.net << 8) | (parts.subNet << 4) | parts.universe;
}

export interface ArtDmxOptions {
  /** 15-bit port-address (already mapped from the Beacon universe). */
  portAddress: number;
  /** 1..255, or 0 to disable sequencing. Default 0. */
  sequence?: number;
  /** Physical input port, informational. Default 0. */
  physical?: number;
  /** Even length 2..512. */
  data: Uint8Array;
}

export interface ArtDmxPacket {
  type: 'dmx';
  protocolVersion: number;
  sequence: number;
  physical: number;
  portAddress: number;
  data: Uint8Array;
}

export interface ArtSyncPacket {
  type: 'sync';
  protocolVersion: number;
}

export interface ArtPollPacket {
  type: 'poll';
  protocolVersion: number;
  flags: number;
  diagPriority: number;
}

export interface ArtPollReplyPacket {
  type: 'pollReply';
  /** IP address advertised by the node (falls back to nothing: callers may use the datagram source). */
  ip: string;
  port: number;
  versionInfo: number;
  netSwitch: number;
  subSwitch: number;
  oem: number;
  estaManufacturer: number;
  shortName: string;
  longName: string;
  nodeReport: string;
  numPorts: number;
  /** Port-addresses this node outputs (receives from the network), one per output-capable port. */
  outputPortAddresses: number[];
  /** Port-addresses this node inputs (sends onto the network), one per input-capable port. */
  inputPortAddresses: number[];
  mac: string;
  /** 0 on nodes that predate binding. */
  bindIndex: number;
}

export type ArtNetPacket = ArtDmxPacket | ArtSyncPacket | ArtPollPacket | ArtPollReplyPacket;

function writeHeader(into: Buffer, opCode: number): void {
  into.set(ARTNET_ID, 0);
  into.writeUInt16LE(opCode, 8); // OpCode, low byte first
}

function writeProtVer(into: Buffer): void {
  into.writeUInt16BE(ARTNET_PROTOCOL_VERSION, 10); // ProtVerHi, ProtVerLo
}

/** Write an ArtDmx packet into `into` (at least 18 + data.length bytes). Returns bytes written. */
export function encodeArtDmx(into: Buffer, opts: ArtDmxOptions): number {
  const length = opts.data.length;
  if (length < 2 || length > DMX_SLOTS || length % 2 !== 0) {
    throw new RangeError('ArtDmx data length must be even, 2..512');
  }
  const total = ARTNET_DMX_HEADER_LENGTH + length;
  if (into.length < total) throw new RangeError(`Buffer must be at least ${total} bytes`);
  const sequence = opts.sequence ?? 0;
  if (!Number.isInteger(sequence) || sequence < 0 || sequence > 255) {
    throw new RangeError('ArtDmx sequence must be 0..255');
  }
  const { net, subNet, universe } = splitPortAddress(opts.portAddress);
  const o = ARTNET_DMX_OFFSET;
  writeHeader(into, ARTNET_OPCODE.dmx);
  writeProtVer(into);
  into[o.sequence] = sequence;
  into[o.physical] = (opts.physical ?? 0) & 0xff;
  into[o.subUni] = (subNet << 4) | universe; // SubUni: low byte of the port-address
  into[o.net] = net; // Net: high 7 bits
  into.writeUInt16BE(length, o.length); // LengthHi, Length (big-endian)
  into.set(opts.data, o.data);
  return total;
}

/** Write an ArtSync packet (14 bytes). Returns bytes written. */
export function encodeArtSync(into: Buffer): number {
  if (into.length < ARTNET_SYNC_PACKET_LENGTH) throw new RangeError('Buffer must be 14 bytes');
  writeHeader(into, ARTNET_OPCODE.sync);
  writeProtVer(into);
  into[12] = 0; // Aux1
  into[13] = 0; // Aux2
  return ARTNET_SYNC_PACKET_LENGTH;
}

export interface ArtPollOptions {
  /** TalkToMe bits, see {@link ARTNET_TALK_TO_ME}. Default 0 (reply once per poll). */
  flags?: number;
  /** Lowest diagnostics priority to send. Default 0x10 (DpLow). */
  diagPriority?: number;
}

/** Write an ArtPoll packet (14 bytes). Returns bytes written. */
export function encodeArtPoll(into: Buffer, opts: ArtPollOptions = {}): number {
  if (into.length < ARTNET_POLL_PACKET_LENGTH) throw new RangeError('Buffer must be 14 bytes');
  writeHeader(into, ARTNET_OPCODE.poll);
  writeProtVer(into);
  into[12] = (opts.flags ?? 0) & 0xff; // TalkToMe
  into[13] = (opts.diagPriority ?? 0x10) & 0xff; // DiagPriority
  return ARTNET_POLL_PACKET_LENGTH;
}

function cString(buf: Buffer, start: number, length: number): string {
  const bytes = buf.subarray(start, start + length);
  const nul = bytes.indexOf(0);
  return bytes.toString('latin1', 0, nul === -1 ? length : nul);
}

function hasArtNetHeader(buf: Buffer): boolean {
  if (buf.length < 10) return false;
  for (let i = 0; i < ARTNET_ID.length; i++) {
    if (buf[i] !== ARTNET_ID[i]) return false;
  }
  return true;
}

/**
 * Decode ArtDmx, ArtSync, ArtPoll or ArtPollReply. Returns null for other opcodes and for invalid
 * packets (bad identifier, protocol version < 14 where it is carried, bad or odd ArtDmx length,
 * truncation).
 */
export function decodeArtNetPacket(buf: Buffer): ArtNetPacket | null {
  if (!hasArtNetHeader(buf)) return null;
  const opCode = buf.readUInt16LE(8);

  if (opCode === ARTNET_OPCODE.pollReply) return decodePollReply(buf);

  if (buf.length < 12) return null;
  const protocolVersion = buf.readUInt16BE(10);
  if (protocolVersion < ARTNET_PROTOCOL_VERSION) return null;

  switch (opCode) {
    case ARTNET_OPCODE.dmx: {
      if (buf.length < ARTNET_DMX_HEADER_LENGTH) return null;
      const length = buf.readUInt16BE(ARTNET_DMX_OFFSET.length);
      if (length < 2 || length > DMX_SLOTS || length % 2 !== 0) return null;
      if (buf.length < ARTNET_DMX_HEADER_LENGTH + length) return null;
      const subUni = buf[ARTNET_DMX_OFFSET.subUni] ?? 0;
      const net = (buf[ARTNET_DMX_OFFSET.net] ?? 0) & 0x7f;
      return {
        type: 'dmx',
        protocolVersion,
        sequence: buf[ARTNET_DMX_OFFSET.sequence] ?? 0,
        physical: buf[ARTNET_DMX_OFFSET.physical] ?? 0,
        portAddress: (net << 8) | subUni,
        data: Uint8Array.from(
          buf.subarray(ARTNET_DMX_HEADER_LENGTH, ARTNET_DMX_HEADER_LENGTH + length),
        ),
      };
    }
    case ARTNET_OPCODE.sync:
      if (buf.length < ARTNET_SYNC_PACKET_LENGTH) return null;
      return { type: 'sync', protocolVersion };
    case ARTNET_OPCODE.poll:
      if (buf.length < 13) return null; // DiagPriority (byte 13) is optional in older revisions
      return {
        type: 'poll',
        protocolVersion,
        flags: buf[12] ?? 0,
        diagPriority: buf[13] ?? 0,
      };
    default:
      return null;
  }
}

function decodePollReply(buf: Buffer): ArtPollReplyPacket | null {
  if (buf.length < ARTNET_POLL_REPLY_MIN_LENGTH) return null;
  // Field offsets from the Art-Net 4 ArtPollReply table.
  const netSwitch = (buf[18] ?? 0) & 0x7f;
  const subSwitch = (buf[19] ?? 0) & 0x0f;
  const numPorts = Math.min(buf.readUInt16BE(172), 4);
  const outputPortAddresses: number[] = [];
  const inputPortAddresses: number[] = [];
  for (let i = 0; i < numPorts; i++) {
    const portType = buf[174 + i] ?? 0;
    const base = (netSwitch << 8) | (subSwitch << 4);
    if (portType & 0x80) outputPortAddresses.push(base | ((buf[190 + i] ?? 0) & 0x0f)); // SwOut
    if (portType & 0x40) inputPortAddresses.push(base | ((buf[186 + i] ?? 0) & 0x0f)); // SwIn
  }
  const mac = Array.from(buf.subarray(201, 207), (b) => b.toString(16).padStart(2, '0')).join(':');
  return {
    type: 'pollReply',
    ip: `${buf[10]}.${buf[11]}.${buf[12]}.${buf[13]}`,
    port: buf.readUInt16LE(14), // port is little-endian too
    versionInfo: buf.readUInt16BE(16),
    netSwitch,
    subSwitch,
    oem: buf.readUInt16BE(20),
    estaManufacturer: buf.readUInt16LE(24), // EstaManLo, EstaManHi
    shortName: cString(buf, 26, 18),
    longName: cString(buf, 44, 64),
    nodeReport: cString(buf, 108, 64),
    numPorts,
    outputPortAddresses,
    inputPortAddresses,
    mac,
    bindIndex: buf.length >= 212 ? (buf[211] ?? 0) : 0,
  };
}
