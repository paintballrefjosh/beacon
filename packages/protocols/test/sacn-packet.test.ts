import { describe, expect, it } from 'vitest';
import {
  SACN_DATA_OFFSET,
  SACN_DATA_PACKET_LENGTH,
  SACN_SYNC_PACKET_LENGTH,
  cidToBytes,
  cidToString,
  decodeSacnPacket,
  encodeSacnDataPacket,
  encodeSacnSyncPacket,
  generateCid,
  sacnMulticastAddress,
  setSacnDataSequence,
  setSacnDataTerminated,
  type SacnDataPacket,
} from '../src/index.js';
import { bytes, paddedText, rampSlots, repeat } from './util.js';

const CID = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
const ACN_HEADER = [
  0x00,
  0x10, // Preamble Size = 0x0010
  0x00,
  0x00, // Post-amble Size = 0x0000
  0x41,
  0x53,
  0x43,
  0x2d,
  0x45,
  0x31,
  0x2e,
  0x31,
  0x37,
  0x00,
  0x00,
  0x00, // "ASC-E1.17\0\0\0"
];

/** Spell out the full 638-byte E1.31 data packet for the options used below. */
function expectedDataPacket(over: {
  options: number;
  sequence: number;
  slots: Uint8Array;
}): Buffer {
  return bytes(
    ACN_HEADER,
    0x72,
    0x6e, // Root flags (0x7) + length: 638 - 16 = 622 = 0x26e
    0x00,
    0x00,
    0x00,
    0x04, // VECTOR_ROOT_E131_DATA
    [...CID], // CID (16 bytes)
    0x72,
    0x58, // Framing flags + length: 638 - 38 = 600 = 0x258
    0x00,
    0x00,
    0x00,
    0x02, // VECTOR_E131_DATA_PACKET
    paddedText('Beacon é', 64), // Source Name (64 bytes, UTF-8, null padded)
    0x64, // Priority = 100
    0x01,
    0x02, // Synchronization Address = 258
    over.sequence, // Sequence Number
    over.options, // Options
    0x01,
    0x2c, // Universe = 300
    0x72,
    0x0b, // DMP flags + length: 638 - 115 = 523 = 0x20b
    0x02, // VECTOR_DMP_SET_PROPERTY
    0xa1, // Address Type & Data Type
    0x00,
    0x00, // First Property Address = 0
    0x00,
    0x01, // Address Increment = 1
    0x02,
    0x01, // Property value count = 513
    0x00, // DMX start code
    [...over.slots], // 512 slots
  );
}

describe('sACN data packet encoding', () => {
  const baseOpts = {
    cid: CID,
    sourceName: 'Beacon é',
    priority: 100,
    syncAddress: 258,
    sequence: 0x2a,
    universe: 300,
    data: rampSlots(),
  };

  it('matches the E1.31 layout byte for byte', () => {
    const buf = Buffer.alloc(SACN_DATA_PACKET_LENGTH);
    expect(encodeSacnDataPacket(buf, baseOpts)).toBe(638);
    expect(buf.equals(expectedDataPacket({ options: 0, sequence: 0x2a, slots: rampSlots() }))).toBe(
      true,
    );
  });

  it('sets option bits: preview 0x80, terminated 0x40, force sync 0x20', () => {
    const buf = Buffer.alloc(SACN_DATA_PACKET_LENGTH);
    const at = SACN_DATA_OFFSET.options;
    expect(at).toBe(112);
    encodeSacnDataPacket(buf, { ...baseOpts, preview: true });
    expect(buf[at]).toBe(0x80);
    encodeSacnDataPacket(buf, { ...baseOpts, terminated: true });
    expect(buf[at]).toBe(0x40);
    encodeSacnDataPacket(buf, { ...baseOpts, forceSync: true });
    expect(buf[at]).toBe(0x20);
    encodeSacnDataPacket(buf, { ...baseOpts, preview: true, terminated: true, forceSync: true });
    expect(buf[at]).toBe(0xe0);
  });

  it('defaults priority to 100, sync address and sequence to 0', () => {
    const buf = Buffer.alloc(SACN_DATA_PACKET_LENGTH);
    encodeSacnDataPacket(buf, {
      cid: CID,
      sourceName: 'x',
      universe: 1,
      data: new Uint8Array(512),
    });
    expect(buf[108]).toBe(100); // Priority
    expect(buf.readUInt16BE(109)).toBe(0); // Synchronization Address
    expect(buf[111]).toBe(0); // Sequence Number
  });

  it('truncates the source name to 63 bytes and keeps it null-terminated', () => {
    const buf = Buffer.alloc(SACN_DATA_PACKET_LENGTH);
    encodeSacnDataPacket(buf, {
      ...baseOpts,
      sourceName: 'a'.repeat(100),
    });
    expect(buf.subarray(44, 107).toString()).toBe('a'.repeat(63));
    expect(buf[107]).toBe(0);
    // A multi-byte character that would straddle the limit is dropped, not split.
    encodeSacnDataPacket(buf, { ...baseOpts, sourceName: 'a'.repeat(62) + 'é' });
    expect(buf.subarray(44, 107).toString()).toBe('a'.repeat(62) + '\0');
  });

  it('zero pads short data and rejects invalid options', () => {
    const buf = Buffer.alloc(SACN_DATA_PACKET_LENGTH).fill(0xff);
    encodeSacnDataPacket(buf, { ...baseOpts, data: Uint8Array.of(9, 8, 7) });
    expect([...buf.subarray(126, 130)]).toEqual([9, 8, 7, 0]);
    expect(buf[637]).toBe(0);
    expect(() => encodeSacnDataPacket(buf, { ...baseOpts, universe: 0 })).toThrow(RangeError);
    expect(() => encodeSacnDataPacket(buf, { ...baseOpts, universe: 64000 })).toThrow(RangeError);
    expect(() => encodeSacnDataPacket(buf, { ...baseOpts, priority: 201 })).toThrow(RangeError);
    expect(() => encodeSacnDataPacket(buf, { ...baseOpts, data: new Uint8Array(513) })).toThrow(
      RangeError,
    );
    expect(() => encodeSacnDataPacket(buf, { ...baseOpts, cid: new Uint8Array(15) })).toThrow(
      RangeError,
    );
    expect(() => encodeSacnDataPacket(Buffer.alloc(100), baseOpts)).toThrow(RangeError);
  });

  it('updates sequence and terminated bit in place', () => {
    const buf = Buffer.alloc(SACN_DATA_PACKET_LENGTH);
    encodeSacnDataPacket(buf, { ...baseOpts, preview: true });
    setSacnDataSequence(buf, 0x1ff); // masked to a byte
    expect(buf[111]).toBe(0xff);
    setSacnDataTerminated(buf, true);
    expect(buf[112]).toBe(0xc0);
    setSacnDataTerminated(buf, false);
    expect(buf[112]).toBe(0x80);
  });
});

describe('sACN sync packet encoding', () => {
  it('matches the E1.31 layout byte for byte', () => {
    const buf = Buffer.alloc(SACN_SYNC_PACKET_LENGTH);
    expect(encodeSacnSyncPacket(buf, { cid: CID, sequence: 5, syncAddress: 0x1234 })).toBe(49);
    const expected = bytes(
      ACN_HEADER,
      0x70,
      0x21, // Root flags + length: 49 - 16 = 33
      0x00,
      0x00,
      0x00,
      0x08, // VECTOR_ROOT_E131_EXTENDED
      [...CID],
      0x70,
      0x0b, // Framing flags + length: 49 - 38 = 11
      0x00,
      0x00,
      0x00,
      0x01, // VECTOR_E131_EXTENDED_SYNCHRONIZATION
      0x05, // Sequence Number
      0x12,
      0x34, // Synchronization Address
      0x00,
      0x00, // Reserved
    );
    expect(buf.equals(expected)).toBe(true);
  });

  it('rejects an invalid sync universe', () => {
    expect(() => encodeSacnSyncPacket(Buffer.alloc(49), { cid: CID, syncAddress: 0 })).toThrow(
      RangeError,
    );
  });
});

describe('sACN decoding', () => {
  const opts = {
    cid: CID,
    sourceName: 'Beacon',
    priority: 150,
    syncAddress: 7,
    sequence: 200,
    preview: true,
    forceSync: true,
    universe: 63999,
    data: rampSlots(),
  };

  function encoded(): Buffer {
    const buf = Buffer.alloc(SACN_DATA_PACKET_LENGTH);
    encodeSacnDataPacket(buf, opts);
    return buf;
  }

  it('round-trips a data packet', () => {
    const decoded = decodeSacnPacket(encoded()) as SacnDataPacket;
    expect(decoded).toMatchObject({
      type: 'data',
      cid: cidToString(CID),
      sourceName: 'Beacon',
      priority: 150,
      syncAddress: 7,
      sequence: 200,
      preview: true,
      terminated: false,
      forceSync: true,
      universe: 63999,
      startCode: 0,
    });
    expect(decoded.data).toEqual(rampSlots());
  });

  it('round-trips a sync packet', () => {
    const buf = Buffer.alloc(SACN_SYNC_PACKET_LENGTH);
    encodeSacnSyncPacket(buf, { cid: CID, sequence: 9, syncAddress: 42 });
    expect(decodeSacnPacket(buf)).toEqual({
      type: 'sync',
      cid: cidToString(CID),
      sequence: 9,
      syncAddress: 42,
    });
  });

  it('accepts a packet with fewer than 512 slots', () => {
    // Build a 10-slot packet: property value count 11, lengths reduced by 502.
    const full = encoded();
    const short = Buffer.from(full.subarray(0, 126 + 10));
    const total = short.length;
    short.writeUInt16BE(0x7000 | (total - 16), 16);
    short.writeUInt16BE(0x7000 | (total - 38), 38);
    short.writeUInt16BE(0x7000 | (total - 115), 115);
    short.writeUInt16BE(11, 123);
    const decoded = decodeSacnPacket(short) as SacnDataPacket;
    expect(decoded.data).toHaveLength(10);
  });

  it('decodes the terminated flag', () => {
    const buf = encoded();
    setSacnDataTerminated(buf, true);
    expect((decodeSacnPacket(buf) as SacnDataPacket).terminated).toBe(true);
  });

  const corruptions: [string, (b: Buffer) => void][] = [
    ['preamble size', (b) => b.writeUInt16BE(0x0011, 0)],
    ['post-amble size', (b) => b.writeUInt16BE(1, 2)],
    ['ACN identifier', (b) => (b[4] = 0x42)],
    ['root flags', (b) => b.writeUInt16BE(0x3000 | 622, 16)],
    ['root length too long', (b) => b.writeUInt16BE(0x7000 | 700, 16)],
    ['root vector', (b) => b.writeUInt32BE(0x0000000a, 18)],
    ['framing length', (b) => b.writeUInt16BE(0x7000 | 599, 38)],
    ['framing vector', (b) => b.writeUInt32BE(0x00000003, 40)],
    ['priority above 200', (b) => (b[108] = 201)],
    ['universe 0', (b) => b.writeUInt16BE(0, 113)],
    ['universe above 63999', (b) => b.writeUInt16BE(64000, 113)],
    ['DMP length', (b) => b.writeUInt16BE(0x7000 | 522, 115)],
    ['DMP vector', (b) => (b[117] = 0x01)],
    ['address and data type', (b) => (b[118] = 0xa0)],
    ['first property address', (b) => b.writeUInt16BE(1, 119)],
    ['address increment', (b) => b.writeUInt16BE(2, 121)],
    ['property value count 0', (b) => b.writeUInt16BE(0, 123)],
    ['property value count 514', (b) => b.writeUInt16BE(514, 123)],
    ['property value count mismatch', (b) => b.writeUInt16BE(512, 123)],
  ];
  it.each(corruptions)('rejects a bad %s', (_name, corrupt) => {
    const buf = encoded();
    corrupt(buf);
    expect(decodeSacnPacket(buf)).toBeNull();
  });

  it('rejects truncated, empty and unrelated datagrams', () => {
    expect(decodeSacnPacket(Buffer.alloc(0))).toBeNull();
    expect(decodeSacnPacket(Buffer.alloc(20))).toBeNull();
    expect(decodeSacnPacket(encoded().subarray(0, 300))).toBeNull();
    expect(decodeSacnPacket(Buffer.from(repeat(0x55, 700)))).toBeNull();
  });

  it('rejects a sync packet with a bad vector, length or address', () => {
    const good = Buffer.alloc(49);
    encodeSacnSyncPacket(good, { cid: CID, syncAddress: 5 });
    const badVector = Buffer.from(good);
    badVector.writeUInt32BE(2, 40);
    expect(decodeSacnPacket(badVector)).toBeNull();
    const zeroAddr = Buffer.from(good);
    zeroAddr.writeUInt16BE(0, 45);
    expect(decodeSacnPacket(zeroAddr)).toBeNull();
    const badLength = Buffer.from(good);
    badLength.writeUInt16BE(0x7000 | 20, 16);
    expect(decodeSacnPacket(badLength)).toBeNull();
  });
});

describe('sACN helpers', () => {
  it('computes multicast addresses as 239.255.(u>>8).(u&0xff)', () => {
    expect(sacnMulticastAddress(1)).toBe('239.255.0.1');
    expect(sacnMulticastAddress(256)).toBe('239.255.1.0');
    expect(sacnMulticastAddress(300)).toBe('239.255.1.44');
    expect(sacnMulticastAddress(63999)).toBe('239.255.249.255');
    expect(() => sacnMulticastAddress(0)).toThrow(RangeError);
    expect(() => sacnMulticastAddress(64000)).toThrow(RangeError);
  });

  it('converts CIDs between UUID strings and bytes', () => {
    const cid = generateCid();
    expect(cidToString(cidToBytes(cid))).toBe(cid);
    expect(cidToString(CID)).toBe('01020304-0506-0708-090a-0b0c0d0e0f10');
    expect(() => cidToBytes('not-a-uuid')).toThrow(RangeError);
  });
});
