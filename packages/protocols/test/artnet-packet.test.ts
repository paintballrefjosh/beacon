import { describe, expect, it } from 'vitest';
import {
  ARTNET_DMX_PACKET_LENGTH,
  decodeArtNetPacket,
  encodeArtDmx,
  encodeArtPoll,
  encodeArtSync,
  joinPortAddress,
  portAddressToUniverse,
  splitPortAddress,
  universeToPortAddress,
  type ArtDmxPacket,
  type ArtPollReplyPacket,
} from '../src/index.js';
import { bytes, paddedText, rampSlots } from './util.js';

const ART_ID = [0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00]; // "Art-Net\0"

describe('Art-Net port-address helpers', () => {
  it('maps 1-based Beacon universes to 0-based port-addresses by default', () => {
    expect(universeToPortAddress(1)).toBe(0);
    expect(universeToPortAddress(16)).toBe(15);
    expect(universeToPortAddress(17)).toBe(16);
    expect(universeToPortAddress(1, 0)).toBe(1);
    expect(portAddressToUniverse(0)).toBe(1);
    expect(() => universeToPortAddress(0)).toThrow(RangeError);
    expect(() => universeToPortAddress(32769)).toThrow(RangeError);
    expect(universeToPortAddress(32768)).toBe(32767);
  });

  it('splits into net (7 bits), sub-net (4 bits), universe (4 bits)', () => {
    expect(splitPortAddress(0)).toEqual({ net: 0, subNet: 0, universe: 0 });
    expect(splitPortAddress(0x7fff)).toEqual({ net: 127, subNet: 15, universe: 15 });
    expect(splitPortAddress(0x1234)).toEqual({ net: 0x12, subNet: 3, universe: 4 });
    expect(joinPortAddress({ net: 0x12, subNet: 3, universe: 4 })).toBe(0x1234);
    expect(() => splitPortAddress(0x8000)).toThrow(RangeError);
    expect(() => joinPortAddress({ net: 128, subNet: 0, universe: 0 })).toThrow(RangeError);
    expect(() => joinPortAddress({ net: 0, subNet: 16, universe: 0 })).toThrow(RangeError);
    expect(() => joinPortAddress({ net: 0, subNet: 0, universe: 16 })).toThrow(RangeError);
  });
});

describe('ArtDmx encoding', () => {
  it('matches the Art-Net 4 layout byte for byte', () => {
    const buf = Buffer.alloc(ARTNET_DMX_PACKET_LENGTH);
    const n = encodeArtDmx(buf, {
      portAddress: 0x1234,
      sequence: 0x2a,
      physical: 3,
      data: rampSlots(),
    });
    expect(n).toBe(530);
    const expected = bytes(
      ART_ID, // ID
      0x00,
      0x50, // OpCode OpOutput 0x5000, low byte first
      0x00,
      0x0e, // ProtVerHi, ProtVerLo = 14
      0x2a, // Sequence
      0x03, // Physical
      0x34, // SubUni: sub-net 3, universe 4
      0x12, // Net
      0x02,
      0x00, // LengthHi, Length = 512 (big-endian)
      [...rampSlots()],
    );
    expect(buf.equals(expected)).toBe(true);
  });

  it('writes a shorter even length and rejects invalid ones', () => {
    const buf = Buffer.alloc(ARTNET_DMX_PACKET_LENGTH);
    expect(encodeArtDmx(buf, { portAddress: 0, data: Uint8Array.of(1, 2) })).toBe(20);
    expect([...buf.subarray(16, 20)]).toEqual([0, 2, 1, 2]);
    expect(() => encodeArtDmx(buf, { portAddress: 0, data: new Uint8Array(0) })).toThrow(
      RangeError,
    );
    expect(() => encodeArtDmx(buf, { portAddress: 0, data: new Uint8Array(3) })).toThrow(
      RangeError,
    );
    expect(() => encodeArtDmx(buf, { portAddress: 0, data: new Uint8Array(514) })).toThrow(
      RangeError,
    );
    expect(() =>
      encodeArtDmx(buf, { portAddress: 0, sequence: 256, data: new Uint8Array(2) }),
    ).toThrow(RangeError);
    expect(() => encodeArtDmx(buf, { portAddress: 0x8000, data: new Uint8Array(2) })).toThrow(
      RangeError,
    );
    expect(() =>
      encodeArtDmx(Buffer.alloc(20), { portAddress: 0, data: new Uint8Array(512) }),
    ).toThrow(RangeError);
  });
});

describe('ArtSync and ArtPoll encoding', () => {
  it('encodes ArtSync', () => {
    const buf = Buffer.alloc(14);
    expect(encodeArtSync(buf)).toBe(14);
    expect(
      buf.equals(
        bytes(
          ART_ID,
          0x00,
          0x52, // OpCode OpSync 0x5200
          0x00,
          0x0e, // ProtVer 14
          0x00, // Aux1
          0x00, // Aux2
        ),
      ),
    ).toBe(true);
  });

  it('encodes ArtPoll', () => {
    const buf = Buffer.alloc(14);
    expect(encodeArtPoll(buf)).toBe(14);
    expect(
      buf.equals(
        bytes(
          ART_ID,
          0x00,
          0x20, // OpCode OpPoll 0x2000
          0x00,
          0x0e, // ProtVer 14
          0x00, // TalkToMe: reply once, no diagnostics
          0x10, // DiagPriority = DpLow
        ),
      ),
    ).toBe(true);
    encodeArtPoll(buf, { flags: 0x06, diagPriority: 0x80 });
    expect([buf[12], buf[13]]).toEqual([0x06, 0x80]);
  });
});

describe('Art-Net decoding', () => {
  it('round-trips ArtDmx', () => {
    const buf = Buffer.alloc(ARTNET_DMX_PACKET_LENGTH);
    encodeArtDmx(buf, { portAddress: 0x7fff, sequence: 255, physical: 1, data: rampSlots() });
    const decoded = decodeArtNetPacket(buf) as ArtDmxPacket;
    expect(decoded).toMatchObject({
      type: 'dmx',
      protocolVersion: 14,
      sequence: 255,
      physical: 1,
      portAddress: 0x7fff,
    });
    expect(decoded.data).toEqual(rampSlots());
  });

  it('round-trips ArtSync and ArtPoll', () => {
    const sync = Buffer.alloc(14);
    encodeArtSync(sync);
    expect(decodeArtNetPacket(sync)).toEqual({ type: 'sync', protocolVersion: 14 });
    const poll = Buffer.alloc(14);
    encodeArtPoll(poll, { flags: 2, diagPriority: 0x40 });
    expect(decodeArtNetPacket(poll)).toEqual({
      type: 'poll',
      protocolVersion: 14,
      flags: 2,
      diagPriority: 0x40,
    });
  });

  it('masks the top bit of Net', () => {
    const buf = Buffer.alloc(ARTNET_DMX_PACKET_LENGTH);
    encodeArtDmx(buf, { portAddress: 0x0102, data: new Uint8Array(512) });
    buf[15] = 0x81;
    expect((decodeArtNetPacket(buf) as ArtDmxPacket).portAddress).toBe(0x0102);
  });

  function validDmx(): Buffer {
    const buf = Buffer.alloc(ARTNET_DMX_PACKET_LENGTH);
    encodeArtDmx(buf, { portAddress: 1, sequence: 1, data: new Uint8Array(512) });
    return buf;
  }

  const corruptions: [string, (b: Buffer) => void][] = [
    ['identifier', (b) => (b[0] = 0x61)],
    ['identifier terminator', (b) => (b[7] = 0x01)],
    ['unknown opcode', (b) => b.writeUInt16LE(0x9999, 8)],
    ['protocol version 13', (b) => b.writeUInt16BE(13, 10)],
    ['length 0', (b) => b.writeUInt16BE(0, 16)],
    ['odd length', (b) => b.writeUInt16BE(511, 16)],
    ['length 514', (b) => b.writeUInt16BE(514, 16)],
  ];
  it.each(corruptions)('rejects ArtDmx with a bad %s', (_name, corrupt) => {
    const buf = validDmx();
    corrupt(buf);
    expect(decodeArtNetPacket(buf)).toBeNull();
  });

  it('rejects truncated and tiny datagrams', () => {
    expect(decodeArtNetPacket(Buffer.alloc(0))).toBeNull();
    expect(decodeArtNetPacket(Buffer.from(ART_ID))).toBeNull();
    expect(decodeArtNetPacket(validDmx().subarray(0, 100))).toBeNull();
    expect(decodeArtNetPacket(validDmx().subarray(0, 17))).toBeNull();
    expect(decodeArtNetPacket(validDmx().subarray(0, 12))).toBeNull();
  });
});

describe('ArtPollReply decoding', () => {
  /** A hand-built Art-Net 4 ArtPollReply (239 bytes) following the specification's field table. */
  function pollReply(over: { bindIndex?: number; ip?: number[] } = {}): Buffer {
    const b = Buffer.alloc(239);
    b.set(ART_ID, 0); // ID
    b.writeUInt16LE(0x2100, 8); // OpCode OpPollReply, low byte first
    b.set(over.ip ?? [192, 168, 1, 50], 10); // IP address
    b.writeUInt16LE(0x1936, 14); // Port 6454, low byte first
    b.writeUInt16BE(0x0102, 16); // VersInfo
    b[18] = 0x01; // NetSwitch
    b[19] = 0x02; // SubSwitch
    b.writeUInt16BE(0x00ff, 20); // Oem
    b.writeUInt16LE(0x7a70, 24); // EstaMan (lo, hi)
    b.set(paddedText('Node', 18), 26); // PortName
    b.set(paddedText('Test Art-Net Node', 64), 44); // LongName
    b.set(paddedText('#0001 [0000] OK', 64), 108); // NodeReport
    b.writeUInt16BE(3, 172); // NumPorts
    b[174] = 0x80; // PortTypes[0]: output
    b[175] = 0xc0; // PortTypes[1]: input and output
    b[176] = 0x40; // PortTypes[2]: input
    b[177] = 0x80; // PortTypes[3]: beyond NumPorts, ignored
    b.set([0x05, 0x06, 0x07, 0x08], 186); // SwIn
    b.set([0x01, 0x12, 0x03, 0x04], 190); // SwOut (0x12: only the low nibble counts)
    b.set([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01], 201); // MAC
    b[211] = over.bindIndex ?? 1; // BindIndex
    return b;
  }

  it('decodes node identity and port-addresses', () => {
    const decoded = decodeArtNetPacket(pollReply()) as ArtPollReplyPacket;
    expect(decoded).toMatchObject({
      type: 'pollReply',
      ip: '192.168.1.50',
      port: 6454,
      versionInfo: 0x0102,
      netSwitch: 1,
      subSwitch: 2,
      oem: 0x00ff,
      estaManufacturer: 0x7a70,
      shortName: 'Node',
      longName: 'Test Art-Net Node',
      nodeReport: '#0001 [0000] OK',
      numPorts: 3,
      // base = net 1, sub-net 2 = 0x0120; outputs use SwOut, inputs use SwIn.
      outputPortAddresses: [0x0121, 0x0122],
      inputPortAddresses: [0x0126, 0x0127],
      mac: 'de:ad:be:ef:00:01',
      bindIndex: 1,
    });
  });

  it('accepts the 207-byte pre-Art-Net-4 layout (no bind index)', () => {
    const decoded = decodeArtNetPacket(pollReply().subarray(0, 207)) as ArtPollReplyPacket;
    expect(decoded.bindIndex).toBe(0);
    expect(decoded.shortName).toBe('Node');
  });

  it('rejects truncated and malformed replies', () => {
    expect(decodeArtNetPacket(pollReply().subarray(0, 100))).toBeNull();
    const bad = pollReply();
    bad[0] = 0;
    expect(decodeArtNetPacket(bad)).toBeNull();
  });

  it('keeps 18/64 byte names that fill the whole field', () => {
    const b = pollReply();
    b.fill(0x41, 26, 44);
    expect((decodeArtNetPacket(b) as ArtPollReplyPacket).shortName).toBe('A'.repeat(18));
  });
});
