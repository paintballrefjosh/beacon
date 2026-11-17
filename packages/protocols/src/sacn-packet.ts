/**
 * sACN (ANSI E1.31-2018) packet encoding and decoding. Pure functions over Buffers; no I/O.
 *
 * All multi-byte fields are big-endian (network order). Offsets below are zero-based byte offsets
 * from the start of the UDP payload.
 */
import { randomUUID } from 'node:crypto';
import { DMX_SLOTS } from './transport.js';

export const SACN_PORT = 5568;
export const SACN_MIN_UNIVERSE = 1;
export const SACN_MAX_UNIVERSE = 63999;
export const SACN_DEFAULT_PRIORITY = 100;
export const SACN_MAX_PRIORITY = 200;
/** E1.31 section 9.3.2 recommends a multicast TTL of 20 (it must not be 1). */
export const SACN_MULTICAST_TTL = 20;

/** Total size of a data packet carrying a start code and 512 slots. */
export const SACN_DATA_PACKET_LENGTH = 638;
export const SACN_SYNC_PACKET_LENGTH = 49;

export const SACN_VECTOR_ROOT_E131_DATA = 0x00000004;
export const SACN_VECTOR_ROOT_E131_EXTENDED = 0x00000008;
export const SACN_VECTOR_E131_DATA_PACKET = 0x00000002;
export const SACN_VECTOR_E131_EXTENDED_SYNCHRONIZATION = 0x00000001;
export const SACN_VECTOR_DMP_SET_PROPERTY = 0x02;

export const SACN_OPTION_PREVIEW = 0x80;
export const SACN_OPTION_STREAM_TERMINATED = 0x40;
export const SACN_OPTION_FORCE_SYNC = 0x20;

/** "ASC-E1.17\0\0\0" (ACN packet identifier, E1.31 section 5.3). */
export const ACN_PACKET_IDENTIFIER: Readonly<Uint8Array> = Uint8Array.from([
  0x41, 0x53, 0x43, 0x2d, 0x45, 0x31, 0x2e, 0x31, 0x37, 0x00, 0x00, 0x00,
]);

/** Byte offsets of the fields of a data packet that are modified after construction. */
export const SACN_DATA_OFFSET = {
  preamble: 0,
  postamble: 2,
  identifier: 4,
  rootFlagsLength: 16,
  rootVector: 18,
  cid: 22,
  framingFlagsLength: 38,
  framingVector: 40,
  sourceName: 44,
  priority: 108,
  syncAddress: 109,
  sequence: 111,
  options: 112,
  universe: 113,
  dmpFlagsLength: 115,
  dmpVector: 117,
  addressDataType: 118,
  firstPropertyAddress: 119,
  addressIncrement: 121,
  propertyValueCount: 123,
  startCode: 125,
  slots: 126,
} as const;

export const SACN_SYNC_OFFSET = {
  rootFlagsLength: 16,
  rootVector: 18,
  cid: 22,
  framingFlagsLength: 38,
  framingVector: 40,
  sequence: 44,
  syncAddress: 45,
  reserved: 47,
} as const;

const SOURCE_NAME_BYTES = 64;
const FLAGS = 0x7000;

export interface SacnDataPacketOptions {
  /** 16-byte component identifier. */
  cid: Uint8Array;
  /** UTF-8, truncated to 63 bytes so it stays null-terminated. */
  sourceName: string;
  /** 0..200. Default 100. */
  priority?: number;
  /** Universe of the sync packet that releases this data; 0 (default) = not synchronised. */
  syncAddress?: number;
  /** 0..255. Default 0. */
  sequence?: number;
  preview?: boolean;
  terminated?: boolean;
  forceSync?: boolean;
  /** 1..63999. */
  universe: number;
  /** Slot data, at most 512 bytes; shorter input is zero padded. */
  data: Uint8Array;
  /** DMX start code. Default 0 (dimmer data). */
  startCode?: number;
}

export interface SacnSyncPacketOptions {
  cid: Uint8Array;
  /** 0..255. Sync sequence numbers are independent of data sequence numbers. */
  sequence?: number;
  /** The synchronisation universe, 1..63999. */
  syncAddress: number;
}

export interface SacnDataPacket {
  type: 'data';
  cid: string;
  sourceName: string;
  priority: number;
  syncAddress: number;
  sequence: number;
  preview: boolean;
  terminated: boolean;
  forceSync: boolean;
  universe: number;
  startCode: number;
  /** Property values after the start code (a copy; 1..512 bytes, usually 512). */
  data: Uint8Array;
}

export interface SacnSyncPacket {
  type: 'sync';
  cid: string;
  sequence: number;
  syncAddress: number;
}

export type SacnPacket = SacnDataPacket | SacnSyncPacket;

/** Multicast group for a universe: 239.255.(u>>8).(u&0xff). */
export function sacnMulticastAddress(universe: number): string {
  assertUniverse(universe);
  return `239.255.${universe >> 8}.${universe & 0xff}`;
}

export function assertUniverse(universe: number): void {
  if (!Number.isInteger(universe) || universe < SACN_MIN_UNIVERSE || universe > SACN_MAX_UNIVERSE) {
    throw new RangeError(
      `sACN universe must be an integer ${SACN_MIN_UNIVERSE}..${SACN_MAX_UNIVERSE}, got ${universe}`,
    );
  }
}

export function assertPriority(priority: number): void {
  if (!Number.isInteger(priority) || priority < 0 || priority > SACN_MAX_PRIORITY) {
    throw new RangeError(
      `sACN priority must be an integer 0..${SACN_MAX_PRIORITY}, got ${priority}`,
    );
  }
}

/** Generate a random (v4) CID as a UUID string. */
export function generateCid(): string {
  return randomUUID();
}

/** Convert a UUID string to its 16 raw bytes. Throws on malformed input. */
export function cidToBytes(cid: string): Uint8Array {
  const hex = cid.replaceAll('-', '');
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) throw new RangeError(`Invalid CID/UUID: ${cid}`);
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

/** Format 16 bytes as a lower-case UUID string. */
export function cidToString(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function writeRootAndFramingHeader(
  into: Buffer,
  total: number,
  rootVector: number,
  cid: Uint8Array,
  framingVector: number,
): void {
  if (cid.length !== 16) throw new RangeError('CID must be 16 bytes');
  into.writeUInt16BE(0x0010, 0); // Preamble Size
  into.writeUInt16BE(0x0000, 2); // Post-amble Size
  into.set(ACN_PACKET_IDENTIFIER, 4); // ACN Packet Identifier
  into.writeUInt16BE(FLAGS | (total - 16), 16); // Root flags + length (from byte 16 to end)
  into.writeUInt32BE(rootVector, 18); // Root vector
  into.set(cid, 22); // CID
  into.writeUInt16BE(FLAGS | (total - 38), 38); // Framing flags + length (from byte 38 to end)
  into.writeUInt32BE(framingVector, 40); // Framing vector
}

/**
 * Write a complete E1.31 data packet (root, framing and DMP layers) into `into`, which must be at
 * least {@link SACN_DATA_PACKET_LENGTH} bytes. Returns the number of bytes written (always 638).
 */
export function encodeSacnDataPacket(into: Buffer, opts: SacnDataPacketOptions): number {
  if (into.length < SACN_DATA_PACKET_LENGTH) {
    throw new RangeError(`Buffer must be at least ${SACN_DATA_PACKET_LENGTH} bytes`);
  }
  assertUniverse(opts.universe);
  const priority = opts.priority ?? SACN_DEFAULT_PRIORITY;
  assertPriority(priority);
  if (opts.data.length > DMX_SLOTS) throw new RangeError('DMX data must be at most 512 slots');
  const sequence = opts.sequence ?? 0;
  const syncAddress = opts.syncAddress ?? 0;
  if (syncAddress !== 0) assertUniverse(syncAddress);

  const o = SACN_DATA_OFFSET;
  writeRootAndFramingHeader(
    into,
    SACN_DATA_PACKET_LENGTH,
    SACN_VECTOR_ROOT_E131_DATA,
    opts.cid,
    SACN_VECTOR_E131_DATA_PACKET,
  );
  // Source name: 64 bytes, UTF-8, null padded. `write` never splits a multi-byte character.
  into.fill(0, o.sourceName, o.sourceName + SOURCE_NAME_BYTES);
  into.write(opts.sourceName, o.sourceName, SOURCE_NAME_BYTES - 1, 'utf8');
  into[o.priority] = priority;
  into.writeUInt16BE(syncAddress, o.syncAddress);
  into[o.sequence] = sequence & 0xff;
  into[o.options] =
    (opts.preview ? SACN_OPTION_PREVIEW : 0) |
    (opts.terminated ? SACN_OPTION_STREAM_TERMINATED : 0) |
    (opts.forceSync ? SACN_OPTION_FORCE_SYNC : 0);
  into.writeUInt16BE(opts.universe, o.universe);
  into.writeUInt16BE(FLAGS | (SACN_DATA_PACKET_LENGTH - 115), o.dmpFlagsLength); // DMP flags + length
  into[o.dmpVector] = SACN_VECTOR_DMP_SET_PROPERTY;
  into[o.addressDataType] = 0xa1; // Address Type & Data Type
  into.writeUInt16BE(0, o.firstPropertyAddress);
  into.writeUInt16BE(1, o.addressIncrement);
  into.writeUInt16BE(DMX_SLOTS + 1, o.propertyValueCount); // start code + 512 slots
  into[o.startCode] = opts.startCode ?? 0;
  into.set(opts.data, o.slots);
  if (opts.data.length < DMX_SLOTS) into.fill(0, o.slots + opts.data.length, o.slots + DMX_SLOTS);
  return SACN_DATA_PACKET_LENGTH;
}

/** Write a synchronisation packet into `into` (at least 49 bytes). Returns bytes written (49). */
export function encodeSacnSyncPacket(into: Buffer, opts: SacnSyncPacketOptions): number {
  if (into.length < SACN_SYNC_PACKET_LENGTH) {
    throw new RangeError(`Buffer must be at least ${SACN_SYNC_PACKET_LENGTH} bytes`);
  }
  assertUniverse(opts.syncAddress);
  writeRootAndFramingHeader(
    into,
    SACN_SYNC_PACKET_LENGTH,
    SACN_VECTOR_ROOT_E131_EXTENDED,
    opts.cid,
    SACN_VECTOR_E131_EXTENDED_SYNCHRONIZATION,
  );
  const o = SACN_SYNC_OFFSET;
  into[o.sequence] = (opts.sequence ?? 0) & 0xff;
  into.writeUInt16BE(opts.syncAddress, o.syncAddress);
  into.writeUInt16BE(0, o.reserved); // Reserved
  return SACN_SYNC_PACKET_LENGTH;
}

/** Update the sequence number of an encoded data packet in place. */
export function setSacnDataSequence(packet: Buffer, sequence: number): void {
  packet[SACN_DATA_OFFSET.sequence] = sequence & 0xff;
}

/** Set or clear the Stream_Terminated option bit of an encoded data packet in place. */
export function setSacnDataTerminated(packet: Buffer, terminated: boolean): void {
  const current = packet[SACN_DATA_OFFSET.options] ?? 0;
  packet[SACN_DATA_OFFSET.options] = terminated
    ? current | SACN_OPTION_STREAM_TERMINATED
    : current & ~SACN_OPTION_STREAM_TERMINATED;
}

function hasAcnHeader(buf: Buffer): boolean {
  if (buf.readUInt16BE(0) !== 0x0010) return false;
  if (buf.readUInt16BE(2) !== 0x0000) return false;
  for (let i = 0; i < ACN_PACKET_IDENTIFIER.length; i++) {
    if (buf[4 + i] !== ACN_PACKET_IDENTIFIER[i]) return false;
  }
  return true;
}

/** True when `field` has the PDU flags nibble 0x7 and a length that ends exactly at `end`. */
function pduLengthMatches(field: number, start: number, end: number): boolean {
  return (field & 0xf000) === FLAGS && (field & 0x0fff) === end - start;
}

/**
 * Decode an E1.31 data or synchronisation packet. Returns null for anything that is not a valid
 * packet: wrong identifier, unknown vectors, inconsistent length fields, out-of-range values or
 * truncation. Other E1.31 packet kinds (universe discovery) also return null.
 */
export function decodeSacnPacket(buf: Buffer): SacnPacket | null {
  if (buf.length < SACN_SYNC_PACKET_LENGTH || !hasAcnHeader(buf)) return null;

  const rootLengthField = buf.readUInt16BE(16);
  const end = 16 + (rootLengthField & 0x0fff);
  if ((rootLengthField & 0xf000) !== FLAGS || end > buf.length) return null;
  const rootVector = buf.readUInt32BE(18);
  const cid = cidToString(buf.subarray(22, 38));
  const framingVector = buf.readUInt32BE(40);
  if (!pduLengthMatches(buf.readUInt16BE(38), 38, end)) return null;

  if (rootVector === SACN_VECTOR_ROOT_E131_EXTENDED) {
    if (framingVector !== SACN_VECTOR_E131_EXTENDED_SYNCHRONIZATION) return null;
    if (end !== SACN_SYNC_PACKET_LENGTH) return null;
    const syncAddress = buf.readUInt16BE(SACN_SYNC_OFFSET.syncAddress);
    if (syncAddress < SACN_MIN_UNIVERSE || syncAddress > SACN_MAX_UNIVERSE) return null;
    return { type: 'sync', cid, sequence: buf[SACN_SYNC_OFFSET.sequence] ?? 0, syncAddress };
  }

  if (rootVector !== SACN_VECTOR_ROOT_E131_DATA) return null;
  if (framingVector !== SACN_VECTOR_E131_DATA_PACKET) return null;
  const o = SACN_DATA_OFFSET;
  if (end < o.slots) return null;
  if (!pduLengthMatches(buf.readUInt16BE(o.dmpFlagsLength), 115, end)) return null;
  if (buf[o.dmpVector] !== SACN_VECTOR_DMP_SET_PROPERTY) return null;
  if (buf[o.addressDataType] !== 0xa1) return null;
  if (buf.readUInt16BE(o.firstPropertyAddress) !== 0) return null;
  if (buf.readUInt16BE(o.addressIncrement) !== 1) return null;
  const count = buf.readUInt16BE(o.propertyValueCount);
  if (count < 1 || count > DMX_SLOTS + 1 || o.startCode + count !== end) return null;

  const universe = buf.readUInt16BE(o.universe);
  if (universe < SACN_MIN_UNIVERSE || universe > SACN_MAX_UNIVERSE) return null;
  const priority = buf[o.priority] ?? 0;
  if (priority > SACN_MAX_PRIORITY) return null;

  const nameBytes = buf.subarray(o.sourceName, o.sourceName + SOURCE_NAME_BYTES);
  const nul = nameBytes.indexOf(0);
  const sourceName = nameBytes.toString('utf8', 0, nul === -1 ? SOURCE_NAME_BYTES : nul);
  const options = buf[o.options] ?? 0;
  return {
    type: 'data',
    cid,
    sourceName,
    priority,
    syncAddress: buf.readUInt16BE(o.syncAddress),
    sequence: buf[o.sequence] ?? 0,
    preview: (options & SACN_OPTION_PREVIEW) !== 0,
    terminated: (options & SACN_OPTION_STREAM_TERMINATED) !== 0,
    forceSync: (options & SACN_OPTION_FORCE_SYNC) !== 0,
    universe,
    startCode: buf[o.startCode] ?? 0,
    data: Uint8Array.from(buf.subarray(o.slots, end)),
  };
}
