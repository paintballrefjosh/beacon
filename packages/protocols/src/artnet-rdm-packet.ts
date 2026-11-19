/**
 * Art-Net 4 RDM packets: ArtTodRequest, ArtTodData, ArtTodControl, ArtRdm and ArtRdmSub. Pure
 * functions over Buffers; no I/O. (ArtDmx/ArtPoll live in `artnet-packet.ts`.)
 *
 * An ArtRdm packet carries the E1.20 message WITHOUT the 0xCC start code (it begins at the sub
 * start code 0x01), and the Net/Address fields select the node port by its port-address.
 */
import {
  ARTNET_ID,
  ARTNET_MAX_PORT_ADDRESS,
  ARTNET_OPCODE,
  ARTNET_PROTOCOL_VERSION,
  splitPortAddress,
} from './artnet-packet.js';
import { RDM_UID_LENGTH, readUid, writeUid, type RdmUid } from './rdm/uid.js';

/** ArtTodRequest.Command */
export const ARTNET_TOD_REQUEST_COMMAND = { todFull: 0x00 } as const;
/** ArtTodData.CommandResponse */
export const ARTNET_TOD_RESPONSE = { todFull: 0x00, todNak: 0xff } as const;
/** ArtTodControl.Command */
export const ARTNET_TOD_CONTROL_COMMAND = { none: 0x00, flush: 0x01 } as const;
/** ArtRdm.Command */
export const ARTNET_RDM_COMMAND = { process: 0x00 } as const;

export const ARTNET_RDM_VERSION = 1;
export const ARTNET_TOD_REQUEST_HEADER_LENGTH = 24;
export const ARTNET_TOD_REQUEST_MAX_ADDRESSES = 32;
export const ARTNET_TOD_DATA_HEADER_LENGTH = 28;
/** Most UIDs one ArtTodData packet holds. */
export const ARTNET_TOD_MAX_UIDS_PER_PACKET = 200;
export const ARTNET_TOD_CONTROL_LENGTH = 24;
export const ARTNET_RDM_HEADER_LENGTH = 24;
export const ARTNET_RDM_SUB_HEADER_LENGTH = 32;

export interface ArtTodRequestPacket {
  type: 'todRequest';
  protocolVersion: number;
  net: number;
  command: number;
  /** Full 15-bit port-addresses requested (Net combined with each Address byte). */
  portAddresses: number[];
}

export interface ArtTodDataPacket {
  type: 'todData';
  protocolVersion: number;
  rdmVersion: number;
  /** Physical port 1..4 on the node. */
  port: number;
  bindIndex: number;
  portAddress: number;
  /** {@link ARTNET_TOD_RESPONSE}: 0 = a block of the TOD, 0xFF = TOD not available (busy). */
  commandResponse: number;
  /** Total number of UIDs in the complete TOD. */
  uidTotal: number;
  /** 0-based index of this packet within the TOD. */
  blockCount: number;
  uids: RdmUid[];
}

export interface ArtTodControlPacket {
  type: 'todControl';
  protocolVersion: number;
  portAddress: number;
  /** {@link ARTNET_TOD_CONTROL_COMMAND} */
  command: number;
}

export interface ArtRdmPacket {
  type: 'rdm';
  protocolVersion: number;
  rdmVersion: number;
  portAddress: number;
  command: number;
  /** The RDM message without the 0xCC start code. */
  payload: Uint8Array;
}

export interface ArtRdmSubPacket {
  type: 'rdmSub';
  protocolVersion: number;
  rdmVersion: number;
  uid: RdmUid;
  /** RDM command class (GET 0x20, SET 0x30, ...). */
  commandClass: number;
  pid: number;
  subDevice: number;
  /** Number of consecutive sub-devices (for a range of sub-devices) or data words. */
  subCount: number;
  /** 16-bit data words. */
  values: number[];
}

export type ArtNetRdmPacket =
  ArtTodRequestPacket | ArtTodDataPacket | ArtTodControlPacket | ArtRdmPacket | ArtRdmSubPacket;

function header(length: number, opCode: number): Buffer {
  const buf = Buffer.alloc(length);
  buf.set(ARTNET_ID, 0);
  buf.writeUInt16LE(opCode, 8);
  buf.writeUInt16BE(ARTNET_PROTOCOL_VERSION, 10);
  return buf;
}

export function encodeArtTodRequest(opts: {
  /** All port-addresses must share the same Net (the packet has one Net field). */
  portAddresses: number[];
  command?: number;
}): Buffer {
  const { portAddresses } = opts;
  if (portAddresses.length === 0 || portAddresses.length > ARTNET_TOD_REQUEST_MAX_ADDRESSES) {
    throw new RangeError(
      `ArtTodRequest takes 1..${ARTNET_TOD_REQUEST_MAX_ADDRESSES} port-addresses`,
    );
  }
  const net = splitPortAddress(portAddresses[0] ?? 0).net;
  const buf = header(
    ARTNET_TOD_REQUEST_HEADER_LENGTH + portAddresses.length,
    ARTNET_OPCODE.todRequest,
  );
  buf[21] = net;
  buf[22] = opts.command ?? ARTNET_TOD_REQUEST_COMMAND.todFull;
  buf[23] = portAddresses.length;
  portAddresses.forEach((pa, i) => {
    if (splitPortAddress(pa).net !== net)
      throw new RangeError('All port-addresses must share a Net');
    buf[ARTNET_TOD_REQUEST_HEADER_LENGTH + i] = pa & 0xff;
  });
  return buf;
}

export function encodeArtTodData(opts: {
  portAddress: number;
  uids: readonly RdmUid[];
  uidTotal: number;
  blockCount?: number;
  port?: number;
  bindIndex?: number;
  commandResponse?: number;
}): Buffer {
  if (opts.uids.length > ARTNET_TOD_MAX_UIDS_PER_PACKET) {
    throw new RangeError(`ArtTodData holds at most ${ARTNET_TOD_MAX_UIDS_PER_PACKET} UIDs`);
  }
  const { net } = splitPortAddress(opts.portAddress);
  const buf = header(
    ARTNET_TOD_DATA_HEADER_LENGTH + opts.uids.length * RDM_UID_LENGTH,
    ARTNET_OPCODE.todData,
  );
  buf[12] = ARTNET_RDM_VERSION;
  buf[13] = opts.port ?? 1;
  buf[20] = opts.bindIndex ?? 1;
  buf[21] = net;
  buf[22] = opts.commandResponse ?? ARTNET_TOD_RESPONSE.todFull;
  buf[23] = opts.portAddress & 0xff;
  buf.writeUInt16BE(opts.uidTotal, 24);
  buf[26] = opts.blockCount ?? 0;
  buf[27] = opts.uids.length;
  opts.uids.forEach((uid, i) =>
    writeUid(buf, ARTNET_TOD_DATA_HEADER_LENGTH + i * RDM_UID_LENGTH, uid),
  );
  return buf;
}

/**
 * Split a TOD into ArtTodData packets (BlockCount 0, 1, ...). An empty TOD still yields one packet
 * so the controller learns that discovery finished.
 */
export function encodeTodDataBlocks(opts: {
  portAddress: number;
  uids: readonly RdmUid[];
  uidsPerPacket?: number;
  port?: number;
  bindIndex?: number;
}): Buffer[] {
  const per = Math.min(
    opts.uidsPerPacket ?? ARTNET_TOD_MAX_UIDS_PER_PACKET,
    ARTNET_TOD_MAX_UIDS_PER_PACKET,
  );
  const packets: Buffer[] = [];
  const blocks = Math.max(1, Math.ceil(opts.uids.length / per));
  for (let block = 0; block < blocks; block++) {
    packets.push(
      encodeArtTodData({
        portAddress: opts.portAddress,
        uids: opts.uids.slice(block * per, (block + 1) * per),
        uidTotal: opts.uids.length,
        blockCount: block,
        ...(opts.port !== undefined ? { port: opts.port } : {}),
        ...(opts.bindIndex !== undefined ? { bindIndex: opts.bindIndex } : {}),
      }),
    );
  }
  return packets;
}

export function encodeArtTodControl(opts: { portAddress: number; command?: number }): Buffer {
  const { net } = splitPortAddress(opts.portAddress);
  const buf = header(ARTNET_TOD_CONTROL_LENGTH, ARTNET_OPCODE.todControl);
  buf[21] = net;
  buf[22] = opts.command ?? ARTNET_TOD_CONTROL_COMMAND.flush;
  buf[23] = opts.portAddress & 0xff;
  return buf;
}

/** `payload` is the RDM message without the start code. */
export function encodeArtRdm(opts: {
  portAddress: number;
  payload: Uint8Array;
  command?: number;
}): Buffer {
  if (opts.payload.length < 1 || opts.payload.length > 256) {
    throw new RangeError('ArtRdm payload must be 1..256 bytes');
  }
  const { net } = splitPortAddress(opts.portAddress);
  const buf = header(ARTNET_RDM_HEADER_LENGTH + opts.payload.length, ARTNET_OPCODE.rdm);
  buf[12] = ARTNET_RDM_VERSION;
  buf[21] = net;
  buf[22] = opts.command ?? ARTNET_RDM_COMMAND.process;
  buf[23] = opts.portAddress & 0xff;
  buf.set(opts.payload, ARTNET_RDM_HEADER_LENGTH);
  return buf;
}

export function encodeArtRdmSub(opts: {
  uid: RdmUid;
  commandClass: number;
  pid: number;
  subDevice: number;
  subCount: number;
  values: readonly number[];
}): Buffer {
  const buf = header(ARTNET_RDM_SUB_HEADER_LENGTH + opts.values.length * 2, ARTNET_OPCODE.rdmSub);
  buf[12] = ARTNET_RDM_VERSION;
  writeUid(buf, 14, opts.uid);
  buf[21] = opts.commandClass;
  buf.writeUInt16BE(opts.pid, 22);
  buf.writeUInt16BE(opts.subDevice, 24);
  buf.writeUInt16BE(opts.subCount, 26);
  opts.values.forEach((v, i) =>
    buf.writeUInt16BE(v & 0xffff, ARTNET_RDM_SUB_HEADER_LENGTH + i * 2),
  );
  return buf;
}

function hasArtNetHeader(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  for (let i = 0; i < ARTNET_ID.length; i++) if (buf[i] !== ARTNET_ID[i]) return false;
  return true;
}

/** Decode the RDM-related Art-Net packets; null for anything else or for malformed packets. */
export function decodeArtNetRdmPacket(buf: Buffer): ArtNetRdmPacket | null {
  if (!hasArtNetHeader(buf)) return null;
  const opCode = buf.readUInt16LE(8);
  const protocolVersion = buf.readUInt16BE(10);
  if (protocolVersion < ARTNET_PROTOCOL_VERSION) return null;

  switch (opCode) {
    case ARTNET_OPCODE.todRequest: {
      if (buf.length < ARTNET_TOD_REQUEST_HEADER_LENGTH) return null;
      const net = (buf[21] ?? 0) & 0x7f;
      const count = Math.min(buf[23] ?? 0, ARTNET_TOD_REQUEST_MAX_ADDRESSES);
      if (buf.length < ARTNET_TOD_REQUEST_HEADER_LENGTH + count) return null;
      const portAddresses: number[] = [];
      for (let i = 0; i < count; i++) {
        portAddresses.push((net << 8) | (buf[ARTNET_TOD_REQUEST_HEADER_LENGTH + i] ?? 0));
      }
      return { type: 'todRequest', protocolVersion, net, command: buf[22] ?? 0, portAddresses };
    }
    case ARTNET_OPCODE.todData: {
      if (buf.length < ARTNET_TOD_DATA_HEADER_LENGTH) return null;
      const uidCount = buf[27] ?? 0;
      if (buf.length < ARTNET_TOD_DATA_HEADER_LENGTH + uidCount * RDM_UID_LENGTH) return null;
      const uids: RdmUid[] = [];
      for (let i = 0; i < uidCount; i++) {
        uids.push(readUid(buf, ARTNET_TOD_DATA_HEADER_LENGTH + i * RDM_UID_LENGTH));
      }
      const portAddress = (((buf[21] ?? 0) & 0x7f) << 8) | (buf[23] ?? 0);
      if (portAddress > ARTNET_MAX_PORT_ADDRESS) return null;
      return {
        type: 'todData',
        protocolVersion,
        rdmVersion: buf[12] ?? 0,
        port: buf[13] ?? 0,
        bindIndex: buf[20] ?? 0,
        portAddress,
        commandResponse: buf[22] ?? 0,
        uidTotal: buf.readUInt16BE(24),
        blockCount: buf[26] ?? 0,
        uids,
      };
    }
    case ARTNET_OPCODE.todControl: {
      if (buf.length < ARTNET_TOD_CONTROL_LENGTH) return null;
      return {
        type: 'todControl',
        protocolVersion,
        portAddress: (((buf[21] ?? 0) & 0x7f) << 8) | (buf[23] ?? 0),
        command: buf[22] ?? 0,
      };
    }
    case ARTNET_OPCODE.rdm: {
      if (buf.length <= ARTNET_RDM_HEADER_LENGTH) return null;
      return {
        type: 'rdm',
        protocolVersion,
        rdmVersion: buf[12] ?? 0,
        portAddress: (((buf[21] ?? 0) & 0x7f) << 8) | (buf[23] ?? 0),
        command: buf[22] ?? 0,
        payload: Uint8Array.from(buf.subarray(ARTNET_RDM_HEADER_LENGTH)),
      };
    }
    case ARTNET_OPCODE.rdmSub: {
      if (buf.length < ARTNET_RDM_SUB_HEADER_LENGTH) return null;
      const values: number[] = [];
      for (let o = ARTNET_RDM_SUB_HEADER_LENGTH; o + 1 < buf.length; o += 2) {
        values.push(buf.readUInt16BE(o));
      }
      return {
        type: 'rdmSub',
        protocolVersion,
        rdmVersion: buf[12] ?? 0,
        uid: readUid(buf, 14),
        commandClass: buf[21] ?? 0,
        pid: buf.readUInt16BE(22),
        subDevice: buf.readUInt16BE(24),
        subCount: buf.readUInt16BE(26),
        values,
      };
    }
    default:
      return null;
  }
}
