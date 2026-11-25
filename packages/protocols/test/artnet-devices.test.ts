import { describe, expect, it } from 'vitest';
import {
  ARTNET_ADDRESS_PACKET_LENGTH,
  ARTNET_POLL_REPLY_LENGTH,
  ArtNetDeviceRegistry,
  artnetManufacturerName,
  artnetStyleName,
  decodeArtNetPacket,
  encodeArtAddress,
  encodeArtPollReply,
  type ArtAddressPacket,
  type ArtPollReplyOptions,
  type ArtPollReplyPacket,
} from '../src/index.js';
import { bytes } from './util.js';

const ART_ID = [0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00];

function reply(opts: ArtPollReplyOptions): ArtPollReplyPacket {
  const buf = Buffer.alloc(ARTNET_POLL_REPLY_LENGTH);
  encodeArtPollReply(buf, opts);
  return decodeArtNetPacket(buf) as ArtPollReplyPacket;
}

describe('ArtPollReply ports', () => {
  it('computes Port-Addresses from net, sub-net and the port nibble, per direction', () => {
    // Net 1, sub-net 2, universe nibbles 3 and 4: 0x0123 and 0x0124.
    const decoded = reply({
      ip: '10.0.0.7',
      shortName: 'Node',
      mac: 'aa:bb:cc:00:00:01',
      ports: [
        { direction: 'output', portAddress: 0x0123 },
        { direction: 'both', portAddress: 0x0124, inputPortAddress: 0x0125 },
        { direction: 'input', portAddress: 0x0126 },
      ],
    });
    expect(decoded.netSwitch).toBe(1);
    expect(decoded.subSwitch).toBe(2);
    expect(decoded.ports.map((p) => [p.slot, p.direction, p.portAddress])).toEqual([
      [0, 'output', 0x0123],
      [1, 'output', 0x0124],
      [1, 'input', 0x0125],
      [2, 'input', 0x0126],
    ]);
    expect(decoded.outputPortAddresses).toEqual([0x0123, 0x0124]);
    expect(decoded.inputPortAddresses).toEqual([0x0125, 0x0126]);
  });

  it('reads the status flags of outputs and inputs', () => {
    const decoded = reply({
      ip: '10.0.0.7',
      shortName: 'Node',
      mac: 'aa:bb:cc:00:00:01',
      ports: [
        // transmitting, merging, short circuit, LTP, sACN
        { direction: 'output', portAddress: 0, good: 0x80 | 0x08 | 0x04 | 0x02 | 0x01 },
        { direction: 'output', portAddress: 1, good: 0x00 },
        // receiving with errors, then disabled
        { direction: 'input', portAddress: 2, good: 0x80 | 0x04 },
        { direction: 'input', portAddress: 3, good: 0x08 },
      ],
    });
    const [a, b, c, d] = decoded.ports;
    expect(a).toMatchObject({
      active: true,
      merging: true,
      shortCircuit: true,
      mergeMode: 'ltp',
      sacn: true,
    });
    expect(b).toMatchObject({ active: false, merging: false, mergeMode: 'htp', sacn: false });
    expect(c).toMatchObject({ direction: 'input', active: true, receiveErrors: true });
    expect(d).toMatchObject({ direction: 'input', active: false, disabled: true });
  });

  it('names the signal type from PortTypes bits 5-0', () => {
    const buf = Buffer.alloc(ARTNET_POLL_REPLY_LENGTH);
    encodeArtPollReply(buf, {
      ip: '10.0.0.7',
      shortName: 'Node',
      mac: 'aa:bb:cc:00:00:01',
      ports: [
        { direction: 'output', portAddress: 0 },
        { direction: 'output', portAddress: 1 },
      ],
    });
    buf[175] = 0x80 | 0x06; // DALI
    expect((decodeArtNetPacket(buf) as ArtPollReplyPacket).ports.map((p) => p.protocol)).toEqual([
      'dmx',
      'dali',
    ]);
  });

  it('reads who may program the Port-Addresses, and the capability bits', () => {
    const base = { ip: '10.0.0.7', shortName: 'Node', mac: 'aa:bb:cc:00:00:01' };
    expect(reply({ ...base, status1: 0x20 }).programmingAuthority).toBe('network');
    expect(reply({ ...base, status1: 0x10 }).programmingAuthority).toBe('panel');
    expect(reply({ ...base, status1: 0x00 }).programmingAuthority).toBe('unknown');
    expect(reply({ ...base, status1: 0x02 }).rdmCapable).toBe(true);
    const status2 = reply({ ...base, status2: 0x01 | 0x02 | 0x08 });
    expect(status2).toMatchObject({ webConfig: true, dhcp: true, supports15Bit: true });
  });

  it('has no Status2 and no bind index on a 207-byte reply', () => {
    const buf = Buffer.alloc(ARTNET_POLL_REPLY_LENGTH);
    encodeArtPollReply(buf, { ip: '10.0.0.7', shortName: 'Old', mac: 'aa:bb:cc:00:00:01' });
    const old = decodeArtNetPacket(buf.subarray(0, 207)) as ArtPollReplyPacket;
    expect(old.status2).toBe(0);
    expect(old.supports15Bit).toBe(false);
    expect(old.bindIndex).toBe(0);
  });

  it('round-trips names, MAC, bind index and style', () => {
    const decoded = reply({
      ip: '192.168.1.50',
      shortName: 'FOH Box',
      longName: 'Front of house DMX node',
      mac: 'de:ad:be:ef:00:01',
      bindIndex: 2,
      style: 2,
      estaManufacturer: 0x454e,
      versionInfo: 0x0203,
    });
    expect(decoded).toMatchObject({
      ip: '192.168.1.50',
      shortName: 'FOH Box',
      longName: 'Front of house DMX node',
      mac: 'de:ad:be:ef:00:01',
      bindIndex: 2,
      style: 2,
      estaManufacturer: 0x454e,
      versionInfo: 0x0203,
    });
  });

  it('refuses a malformed address or too many ports', () => {
    const buf = Buffer.alloc(ARTNET_POLL_REPLY_LENGTH);
    expect(() =>
      encodeArtPollReply(buf, { ip: '1.2.3', shortName: 'x', mac: 'a:b:c:d:e:f' }),
    ).toThrow(RangeError);
    expect(() =>
      encodeArtPollReply(buf, {
        ip: '1.2.3.4',
        shortName: 'x',
        mac: 'aa:bb:cc:00:00:01',
        ports: Array.from({ length: 5 }, () => ({ direction: 'output' as const, portAddress: 0 })),
      }),
    ).toThrow(RangeError);
  });
});

describe('ArtAddress encoding', () => {
  it('matches the Art-Net 4 layout byte for byte', () => {
    const buf = Buffer.alloc(ARTNET_ADDRESS_PACKET_LENGTH);
    const n = encodeArtAddress(buf, {
      bindIndex: 2,
      net: 3,
      subNet: 4,
      swOut: [undefined, 9, undefined, undefined],
    });
    expect(n).toBe(107);
    const expected = bytes(
      ART_ID, // ID
      0x00,
      0x60, // OpCode OpAddress 0x6000, low byte first
      0x00,
      0x0e, // ProtVer 14
      0x83, // NetSwitch: program net 3
      0x02, // BindIndex
      new Array(18).fill(0), // PortName: empty = no change
      new Array(64).fill(0), // LongName: empty = no change
      0x7f,
      0x7f,
      0x7f,
      0x7f, // SwIn: no change
      0x7f,
      0x89,
      0x7f,
      0x7f, // SwOut: port 2 programmed to universe 9
      0x84, // SubSwitch: program sub-net 4
      0x00, // SwVideo
      0x00, // Command: AcNone
    );
    expect(buf.equals(expected)).toBe(true);
  });

  it('marks everything "no change" by default', () => {
    const buf = Buffer.alloc(ARTNET_ADDRESS_PACKET_LENGTH);
    encodeArtAddress(buf);
    expect(buf[12]).toBe(0x7f);
    expect(buf[13]).toBe(1);
    expect([...buf.subarray(96, 104)]).toEqual(new Array(8).fill(0x7f));
    expect(buf[104]).toBe(0x7f);
  });

  it('can hand a switch back to the panel (0x00) and write names', () => {
    const buf = Buffer.alloc(ARTNET_ADDRESS_PACKET_LENGTH);
    encodeArtAddress(buf, {
      net: 'reset',
      subNet: 'reset',
      swOut: ['reset'],
      swIn: [0],
      shortName: 'Stage',
      longName: 'Stage left box',
    });
    expect(buf[12]).toBe(0x00);
    expect(buf[104]).toBe(0x00);
    expect(buf[100]).toBe(0x00);
    expect(buf[96]).toBe(0x80); // universe 0 is a programmed value, not a reset
    expect(buf.subarray(14, 19).toString('latin1')).toBe('Stage');
    expect(buf.subarray(32, 46).toString('latin1')).toBe('Stage left box');
  });

  it('rejects out-of-range values', () => {
    const buf = Buffer.alloc(ARTNET_ADDRESS_PACKET_LENGTH);
    expect(() => encodeArtAddress(buf, { net: 128 })).toThrow(RangeError);
    expect(() => encodeArtAddress(buf, { subNet: 16 })).toThrow(RangeError);
    expect(() => encodeArtAddress(buf, { swOut: [16] })).toThrow(RangeError);
    expect(() => encodeArtAddress(buf, { swIn: [-1] })).toThrow(RangeError);
    expect(() => encodeArtAddress(Buffer.alloc(50))).toThrow(RangeError);
  });

  it('decodes back what it wrote', () => {
    const buf = Buffer.alloc(ARTNET_ADDRESS_PACKET_LENGTH);
    encodeArtAddress(buf, { bindIndex: 3, net: 1, swOut: [5] });
    expect(decodeArtNetPacket(buf)).toMatchObject({
      type: 'address',
      bindIndex: 3,
      netSwitch: 0x81,
      swOut: [0x85, 0x7f, 0x7f, 0x7f],
      subSwitch: 0x7f,
      command: 0,
    } satisfies Partial<ArtAddressPacket>);
  });
});

describe('ArtNetDeviceRegistry', () => {
  const BOX = { ip: '10.0.0.7', shortName: 'Box', mac: 'aa:bb:cc:00:00:07' };

  it('merges the replies of every bind index into one device, numbering ports from 1', () => {
    const registry = new ArtNetDeviceRegistry();
    for (const bindIndex of [2, 1]) {
      registry.ingest(
        reply({
          ...BOX,
          bindIndex,
          ports: [
            { direction: 'output', portAddress: (bindIndex - 1) * 2 },
            { direction: 'output', portAddress: (bindIndex - 1) * 2 + 1 },
          ],
        }),
        '10.0.0.7',
        1000,
      );
    }
    const [device, ...rest] = registry.devices();
    expect(rest).toEqual([]);
    expect(device?.bindIndexes).toEqual([1, 2]);
    expect(device?.ports.map((p) => [p.bindIndex, p.slot, p.number, p.portAddress])).toEqual([
      [1, 0, 1, 0],
      [1, 1, 2, 1],
      [2, 0, 3, 2],
      [2, 1, 4, 3],
    ]);
  });

  it('keys devices by MAC, falling back to the IP for a node with no MAC', () => {
    const registry = new ArtNetDeviceRegistry();
    registry.ingest(reply(BOX), '10.0.0.7', 0);
    registry.ingest(reply({ ...BOX, mac: '00:00:00:00:00:00', ip: '10.0.0.8' }), '10.0.0.8', 0);
    expect(registry.devices().map((d) => d.id)).toEqual(['aa:bb:cc:00:00:07', '10.0.0.8']);
    // The same MAC at a new address is the same device that moved.
    registry.ingest(reply({ ...BOX, ip: '10.0.0.9' }), '10.0.0.9', 5);
    expect(registry.devices().find((d) => d.mac === BOX.mac)?.ip).toBe('10.0.0.9');
  });

  it('uses the datagram source when the node advertises 0.0.0.0', () => {
    const registry = new ArtNetDeviceRegistry();
    registry.ingest(reply({ ...BOX, ip: '0.0.0.0' }), '10.0.0.77', 0);
    expect(registry.devices()[0]?.ip).toBe('10.0.0.77');
  });

  it('counts a missed poll when nothing answered since the previous one, and goes offline', () => {
    const registry = new ArtNetDeviceRegistry({ offlineAfterMissedPolls: 3 });
    registry.ingest(reply(BOX), '10.0.0.7', 0);
    registry.pollSent(); // heard since the start: not missed
    expect(registry.devices()[0]).toMatchObject({ missedPolls: 0, online: true });
    registry.pollSent();
    expect(registry.devices()[0]).toMatchObject({ missedPolls: 1, online: true });
    registry.pollSent();
    expect(registry.devices()[0]).toMatchObject({ missedPolls: 2, online: true });
    registry.pollSent();
    expect(registry.devices()[0]).toMatchObject({ missedPolls: 3, online: false });
    // Any reply, solicited or not, brings it back.
    registry.ingest(reply(BOX), '10.0.0.7', 20_000);
    expect(registry.devices()[0]).toMatchObject({ missedPolls: 0, online: true, lastSeen: 20_000 });
  });

  it('keeps the last known ports of an offline device', () => {
    const registry = new ArtNetDeviceRegistry({ offlineAfterMissedPolls: 1 });
    registry.ingest(
      reply({ ...BOX, ports: [{ direction: 'output', portAddress: 4 }] }),
      '10.0.0.7',
      0,
    );
    registry.pollSent();
    registry.pollSent();
    const device = registry.devices()[0];
    expect(device?.online).toBe(false);
    expect(device?.ports.map((p) => p.portAddress)).toEqual([4]);
  });

  it('drops a bind that went quiet while another still answers', () => {
    const registry = new ArtNetDeviceRegistry({ offlineAfterMissedPolls: 2 });
    const ports = (n: number) => [{ direction: 'output' as const, portAddress: n }];
    registry.ingest(reply({ ...BOX, bindIndex: 1, ports: ports(0) }), '10.0.0.7', 0);
    registry.ingest(reply({ ...BOX, bindIndex: 2, ports: ports(1) }), '10.0.0.7', 0);
    registry.pollSent();
    for (let i = 0; i < 2; i++) {
      registry.pollSent();
      registry.ingest(reply({ ...BOX, bindIndex: 1, ports: ports(0) }), '10.0.0.7', 1 + i);
    }
    const device = registry.devices()[0];
    expect(device?.online).toBe(true);
    expect(device?.bindIndexes).toEqual([1]);
  });

  it('forgets a device and sorts the rest by IP address', () => {
    const registry = new ArtNetDeviceRegistry();
    registry.ingest(reply({ ...BOX, ip: '10.0.0.20', mac: 'aa:bb:cc:00:00:20' }), '', 0);
    registry.ingest(reply({ ...BOX, ip: '10.0.0.3', mac: 'aa:bb:cc:00:00:03' }), '', 0);
    registry.ingest(reply({ ...BOX, ip: '9.9.9.9', mac: 'aa:bb:cc:00:00:99' }), '', 0);
    expect(registry.devices().map((d) => d.ip)).toEqual(['9.9.9.9', '10.0.0.3', '10.0.0.20']);
    expect(registry.forget('aa:bb:cc:00:00:03')).toBe(true);
    expect(registry.forget('aa:bb:cc:00:00:03')).toBe(false);
    expect(registry.devices()).toHaveLength(2);
  });
});

describe('Art-Net names', () => {
  it('knows a few manufacturers and says nothing about the rest', () => {
    expect(artnetManufacturerName(0x454e)).toBe('ENTTEC');
    expect(artnetManufacturerName(0x4e45)).toBe('ENTTEC'); // the other byte order
    expect(artnetManufacturerName(0x1234)).toBeNull();
  });

  it('names the Style byte', () => {
    expect(artnetStyleName(0)).toBe('node');
    expect(artnetStyleName(1)).toBe('controller');
    expect(artnetStyleName(99)).toBe('unknown');
  });
});
