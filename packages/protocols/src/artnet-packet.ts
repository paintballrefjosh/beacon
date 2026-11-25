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
  address: 0x6000,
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
/** Length of an ArtAddress packet. */
export const ARTNET_ADDRESS_PACKET_LENGTH = 107;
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

/** The kind of signal an ArtPollReply port carries (PortTypes bits 5-0). */
export type ArtNetPortProtocol =
  'dmx' | 'midi' | 'avab' | 'colortran' | 'adb' | 'artnet' | 'dali' | 'unknown';

/**
 * One direction of one physical port in an ArtPollReply. A port that both receives and sends
 * (PortTypes 0xC0) is listed twice, once as `output` and once as `input`, with the same `slot`.
 */
export interface ArtNetPortInfo {
  /** Position in the reply, 0..3. */
  slot: number;
  /**
   * `output`: the node outputs what it receives from the network (SwOut). `input`: the node reads
   * from its connector and sends onto the network (SwIn).
   */
  direction: 'output' | 'input';
  protocol: ArtNetPortProtocol;
  /** 15-bit Port-Address: net, sub-net and the port's own universe nibble. */
  portAddress: number;
  /** Output: data is being transmitted. Input: data is being received. */
  active: boolean;
  /** Output only: the node is merging two Art-Net sources on this port. */
  merging: boolean;
  /** Output only: a short circuit was detected. */
  shortCircuit: boolean;
  /** Output only: how merged sources combine. */
  mergeMode: 'htp' | 'ltp';
  /** Output only: the port is switched to sACN instead of Art-Net. */
  sacn: boolean;
  /** Input only: the input is disabled. */
  disabled: boolean;
  /** Input only: receive errors were detected. */
  receiveErrors: boolean;
}

/** Who may change a node's Port-Addresses (Status1 bits 5-4). */
export type ArtNetProgrammingAuthority = 'unknown' | 'panel' | 'network';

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
  /** Every port with its direction, signal type, address and status flags. */
  ports: ArtNetPortInfo[];
  /** Status1 (byte 23). */
  status1: number;
  /** Status2 (byte 212); 0 on replies shorter than that. */
  status2: number;
  /** Style code (byte 200): 0 node, 1 controller, 2 media, 3 route, 4 backup, 5 config, 6 visual. */
  style: number;
  /** Status1 bits 5-4: whether the Port-Addresses can be programmed over the network. */
  programmingAuthority: ArtNetProgrammingAuthority;
  /** Status1 bit 1: the node supports RDM. */
  rdmCapable: boolean;
  /** Status2 bit 3: the node uses 15-bit Port-Addresses (Art-Net 3 and 4). */
  supports15Bit: boolean;
  /** Status2 bit 0: the node has a web configuration page. */
  webConfig: boolean;
  /** Status2 bit 1: the node's IP address comes from DHCP. */
  dhcp: boolean;
}

/** A decoded ArtAddress: the raw switch bytes (0x80 | value programs, 0x00 resets, 0x7F keeps). */
export interface ArtAddressPacket {
  type: 'address';
  protocolVersion: number;
  netSwitch: number;
  bindIndex: number;
  shortName: string;
  longName: string;
  swIn: number[];
  swOut: number[];
  subSwitch: number;
  command: number;
}

export type ArtNetPacket =
  ArtDmxPacket | ArtSyncPacket | ArtPollPacket | ArtPollReplyPacket | ArtAddressPacket;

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
    case ARTNET_OPCODE.address:
      if (buf.length < ARTNET_ADDRESS_PACKET_LENGTH) return null;
      return {
        type: 'address',
        protocolVersion,
        netSwitch: buf[12] ?? 0,
        bindIndex: buf[13] ?? 0,
        shortName: cString(buf, 14, 18),
        longName: cString(buf, 32, 64),
        swIn: Array.from(buf.subarray(96, 100)),
        swOut: Array.from(buf.subarray(100, 104)),
        subSwitch: buf[104] ?? 0,
        command: buf[106] ?? 0,
      };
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

const PORT_PROTOCOLS: readonly ArtNetPortProtocol[] = [
  'dmx',
  'midi',
  'avab',
  'colortran',
  'adb',
  'artnet',
  'dali',
];

function decodePollReply(buf: Buffer): ArtPollReplyPacket | null {
  if (buf.length < ARTNET_POLL_REPLY_MIN_LENGTH) return null;
  // Field offsets from the Art-Net 4 ArtPollReply table.
  const netSwitch = (buf[18] ?? 0) & 0x7f;
  const subSwitch = (buf[19] ?? 0) & 0x0f;
  const numPorts = Math.min(buf.readUInt16BE(172), 4);
  const outputPortAddresses: number[] = [];
  const inputPortAddresses: number[] = [];
  const ports: ArtNetPortInfo[] = [];
  const base = (netSwitch << 8) | (subSwitch << 4);
  for (let i = 0; i < numPorts; i++) {
    const portType = buf[174 + i] ?? 0;
    const protocol = PORT_PROTOCOLS[portType & 0x3f] ?? 'unknown';
    if (portType & 0x80) {
      const portAddress = base | ((buf[190 + i] ?? 0) & 0x0f); // SwOut
      const good = buf[182 + i] ?? 0; // GoodOutputA
      outputPortAddresses.push(portAddress);
      ports.push({
        slot: i,
        direction: 'output',
        protocol,
        portAddress,
        active: (good & 0x80) !== 0,
        merging: (good & 0x08) !== 0,
        shortCircuit: (good & 0x04) !== 0,
        mergeMode: (good & 0x02) !== 0 ? 'ltp' : 'htp',
        sacn: (good & 0x01) !== 0,
        disabled: false,
        receiveErrors: false,
      });
    }
    if (portType & 0x40) {
      const portAddress = base | ((buf[186 + i] ?? 0) & 0x0f); // SwIn
      const good = buf[178 + i] ?? 0; // GoodInput
      inputPortAddresses.push(portAddress);
      ports.push({
        slot: i,
        direction: 'input',
        protocol,
        portAddress,
        active: (good & 0x80) !== 0,
        merging: false,
        shortCircuit: false,
        mergeMode: 'htp',
        sacn: false,
        disabled: (good & 0x08) !== 0,
        receiveErrors: (good & 0x04) !== 0,
      });
    }
  }
  const mac = Array.from(buf.subarray(201, 207), (b) => b.toString(16).padStart(2, '0')).join(':');
  const status1 = buf[23] ?? 0;
  const status2 = buf.length >= 213 ? (buf[212] ?? 0) : 0;
  const authority = (status1 >> 4) & 0x03;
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
    ports,
    status1,
    status2,
    style: buf[200] ?? 0,
    programmingAuthority: authority === 1 ? 'panel' : authority === 2 ? 'network' : 'unknown',
    rdmCapable: (status1 & 0x02) !== 0,
    supports15Bit: (status2 & 0x08) !== 0,
    webConfig: (status2 & 0x01) !== 0,
    dhcp: (status2 & 0x02) !== 0,
  };
}

/** What an ArtPollReply says about one bind of a node (to build test nodes and simulators). */
export interface ArtPollReplyOptions {
  ip: string;
  /** Default 6454. */
  port?: number;
  /** Firmware revision, high byte then low byte. Default 0x0102. */
  versionInfo?: number;
  oem?: number;
  estaManufacturer?: number;
  shortName: string;
  longName?: string;
  nodeReport?: string;
  mac: string;
  /** Default 1. */
  bindIndex?: number;
  style?: number;
  status1?: number;
  /** Default 0x08 (15-bit Port-Addresses). */
  status2?: number;
  /** Up to four ports. */
  ports?: readonly {
    direction: 'output' | 'input' | 'both';
    /** Port-Address of the output (or the only direction). */
    portAddress: number;
    /** Port-Address of the input half when `direction` is `both`; default = `portAddress`. */
    inputPortAddress?: number;
    /** GoodOutputA / GoodInput value. Default 0x80 (data flowing). */
    good?: number;
  }[];
}

/** Write an ArtPollReply (239 bytes) into `into`. Returns bytes written. */
export function encodeArtPollReply(into: Buffer, opts: ArtPollReplyOptions): number {
  if (into.length < ARTNET_POLL_REPLY_LENGTH) throw new RangeError('Buffer must be 239 bytes');
  into.fill(0, 0, ARTNET_POLL_REPLY_LENGTH);
  writeHeader(into, ARTNET_OPCODE.pollReply);
  const ip = opts.ip.split('.').map(Number);
  if (ip.length !== 4 || ip.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new RangeError(`Invalid IPv4 address ${opts.ip}`);
  }
  const mac = opts.mac.split(':').map((part) => Number.parseInt(part, 16));
  if (mac.length !== 6 || mac.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new RangeError(`Invalid MAC address ${opts.mac}`);
  }
  const ports = opts.ports ?? [];
  if (ports.length > 4) throw new RangeError('An ArtPollReply carries at most 4 ports');
  into.set(ip, 10);
  into.writeUInt16LE(opts.port ?? ARTNET_PORT, 14);
  into.writeUInt16BE(opts.versionInfo ?? 0x0102, 16);
  // Net and Sub-Net are shared by the ports of one reply: they come from the first port.
  const first = ports[0] ? splitPortAddress(ports[0].portAddress) : null;
  into[18] = first?.net ?? 0;
  into[19] = first?.subNet ?? 0;
  into.writeUInt16BE(opts.oem ?? 0x00ff, 20);
  into[23] = (opts.status1 ?? 0) & 0xff;
  into.writeUInt16LE(opts.estaManufacturer ?? 0, 24);
  into.write(opts.shortName.slice(0, 17), 26, 'latin1');
  into.write((opts.longName ?? opts.shortName).slice(0, 63), 44, 'latin1');
  into.write((opts.nodeReport ?? '#0001 [0000] OK').slice(0, 63), 108, 'latin1');
  into.writeUInt16BE(ports.length, 172);
  ports.forEach((port, i) => {
    const output = port.direction !== 'input';
    const input = port.direction !== 'output';
    into[174 + i] = (output ? 0x80 : 0) | (input ? 0x40 : 0); // DMX512
    if (output) {
      into[182 + i] = (port.good ?? 0x80) & 0xff;
      into[190 + i] = port.portAddress & 0x0f;
    }
    if (input) {
      const address =
        port.direction === 'both' ? (port.inputPortAddress ?? port.portAddress) : port.portAddress;
      into[178 + i] = (port.good ?? 0x80) & 0xff;
      into[186 + i] = address & 0x0f;
    }
  });
  into[200] = (opts.style ?? 0) & 0xff;
  into.set(mac, 201);
  into.set(ip, 207); // BindIp
  into[211] = (opts.bindIndex ?? 1) & 0xff;
  into[212] = (opts.status2 ?? 0x08) & 0xff;
  return ARTNET_POLL_REPLY_LENGTH;
}

/** A Net / Sub-Net / SwIn / SwOut field: a value to program, `'reset'` to the panel, or untouched. */
export type ArtAddressSwitch = number | 'reset' | undefined;

export interface ArtAddressOptions {
  /** The bind index of the ArtPollReply to change; nodes without binding use 1. Default 1. */
  bindIndex?: number;
  /** Net 0..127. */
  net?: ArtAddressSwitch;
  /** Sub-Net 0..15. */
  subNet?: ArtAddressSwitch;
  /** The universe nibble (0..15) of each of the four output ports (SwOut). */
  swOut?: readonly ArtAddressSwitch[];
  /** The universe nibble (0..15) of each of the four input ports (SwIn). */
  swIn?: readonly ArtAddressSwitch[];
  /** Up to 17 characters; undefined leaves the node's name as it is. */
  shortName?: string;
  /** Up to 63 characters; undefined leaves the node's name as it is. */
  longName?: string;
}

function switchByte(value: ArtAddressSwitch, max: number, what: string): number {
  if (value === undefined) return 0x7f; // no change
  if (value === 'reset') return 0x00; // back to the physical switches
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`${what} must be an integer 0..${max}`);
  }
  return 0x80 | value; // bit 7 set: program this value
}

/**
 * Write an ArtAddress packet (107 bytes): a remote-programming request that changes a node's
 * Port-Addresses (and names). Fields left undefined are marked "no change" (0x7F; empty name).
 * Send it unicast to the node's IP. Nodes may ignore it, notably when the address is set on the
 * device itself (see `ArtPollReplyPacket.programmingAuthority`).
 */
export function encodeArtAddress(into: Buffer, opts: ArtAddressOptions = {}): number {
  if (into.length < ARTNET_ADDRESS_PACKET_LENGTH) throw new RangeError('Buffer must be 107 bytes');
  into.fill(0, 0, ARTNET_ADDRESS_PACKET_LENGTH);
  writeHeader(into, ARTNET_OPCODE.address);
  writeProtVer(into);
  into[12] = switchByte(opts.net, 127, 'Net'); // NetSwitch
  into[13] = (opts.bindIndex ?? 1) & 0xff; // BindIndex
  if (opts.shortName !== undefined) into.write(opts.shortName.slice(0, 17), 14, 'latin1'); // PortName
  if (opts.longName !== undefined) into.write(opts.longName.slice(0, 63), 32, 'latin1'); // LongName
  for (let i = 0; i < 4; i++) {
    into[96 + i] = switchByte(opts.swIn?.[i], 15, 'SwIn');
    into[100 + i] = switchByte(opts.swOut?.[i], 15, 'SwOut');
  }
  into[104] = switchByte(opts.subNet, 15, 'Sub-Net'); // SubSwitch
  into[105] = 0; // SwVideo
  into[106] = 0; // Command: AcNone
  return ARTNET_ADDRESS_PACKET_LENGTH;
}
