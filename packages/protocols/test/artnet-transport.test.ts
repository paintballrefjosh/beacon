import { createSocket, Socket } from 'node:dgram';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ArtNetTransport,
  decodeArtNetPacket,
  discoverArtNetNodes,
  type ArtDmxPacket,
  type ArtNetPacket,
} from '../src/index.js';
import { bytes, paddedText, rampSlots, tick } from './util.js';

const CLOSEABLE: { close(): Promise<void> }[] = [];
const RAW: Socket[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(CLOSEABLE.splice(0).map((c) => c.close()));
  for (const s of RAW.splice(0)) s.close();
});

/** A UDP socket on 127.0.0.1 that decodes every Art-Net packet it receives. */
async function listener(): Promise<{ socket: Socket; port: number; packets: ArtNetPacket[] }> {
  const socket = createSocket('udp4');
  RAW.push(socket);
  const packets: ArtNetPacket[] = [];
  socket.on('message', (msg) => {
    const p = decodeArtNetPacket(msg);
    if (p) packets.push(p);
  });
  await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return { socket, port: socket.address().port, packets };
}

async function transport(
  port: number,
  extra: Partial<ConstructorParameters<typeof ArtNetTransport>[0]> = {},
): Promise<ArtNetTransport> {
  const tx = new ArtNetTransport({
    mode: 'unicast',
    unicastDestinations: { 1: ['127.0.0.1'], 2: ['127.0.0.1'], 17: ['127.0.0.1'] },
    port,
    ...extra,
  });
  CLOSEABLE.push(tx);
  await tx.open();
  return tx;
}

describe('ArtNetTransport allocation and sequencing', () => {
  function spyOnSend() {
    const buffers: Buffer[] = [];
    const sequences: number[] = [];
    vi.spyOn(Socket.prototype, 'send').mockImplementation(((msg: Buffer) => {
      buffers.push(msg);
      sequences.push(msg[12] ?? -1);
    }) as never);
    return { buffers, sequences };
  }

  it('reuses one packet Buffer per universe', async () => {
    const tx = new ArtNetTransport({ mode: 'broadcast', broadcastAddress: '10.0.0.255' });
    await tx.open();
    const spy = spyOnSend();
    const data = rampSlots();
    tx.send(1, data);
    tx.send(1, data);
    tx.send(2, data);
    expect(spy.buffers[0]).toBe(spy.buffers[1]);
    expect(spy.buffers[2]).not.toBe(spy.buffers[0]);
    expect(spy.buffers[0]?.subarray(18, 530).equals(data)).toBe(true);
    vi.restoreAllMocks();
    await tx.close();
  });

  it('starts at 1, increments per universe, and wraps 255 to 1 (never 0)', async () => {
    const tx = new ArtNetTransport({ mode: 'broadcast' });
    await tx.open();
    const spy = spyOnSend();
    const data = new Uint8Array(512);
    for (let i = 0; i < 257; i++) tx.send(1, data);
    tx.send(2, data);
    expect(spy.sequences.slice(0, 3)).toEqual([1, 2, 3]);
    expect(spy.sequences[254]).toBe(255);
    expect(spy.sequences[255]).toBe(1);
    expect(spy.sequences[256]).toBe(2);
    expect(spy.sequences[257]).toBe(1); // universe 2 has its own counter
    expect(spy.sequences.includes(0)).toBe(false);
    vi.restoreAllMocks();
    await tx.close();
  });

  it('broadcasts to the configured address on 6454 and maps universes to port-addresses', async () => {
    const tx = new ArtNetTransport({ mode: 'broadcast', broadcastAddress: '10.0.0.255' });
    await tx.open();
    const sent: { buf: Buffer; address: string; port: number }[] = [];
    vi.spyOn(Socket.prototype, 'send').mockImplementation(((
      msg: Buffer,
      port: number,
      address: string,
    ) => {
      sent.push({ buf: Buffer.from(msg), address, port });
    }) as never);
    tx.send(1, new Uint8Array(512));
    tx.send(18, new Uint8Array(512)); // port-address 17 = sub-net 1, universe 1
    tx.sync();
    expect(sent.map((s) => s.address)).toEqual(['10.0.0.255', '10.0.0.255', '10.0.0.255']);
    expect(sent.every((s) => s.port === 6454)).toBe(true);
    expect([sent[0]?.buf[14], sent[0]?.buf[15]]).toEqual([0x00, 0x00]);
    expect([sent[1]?.buf[14], sent[1]?.buf[15]]).toEqual([0x11, 0x00]);
    expect(sent[2]?.buf.length).toBe(14);
    vi.restoreAllMocks();
    await tx.close();
  });

  it('honours portAddressOffset and validates arguments', async () => {
    const tx = new ArtNetTransport({ mode: 'broadcast', portAddressOffset: 0 });
    expect(() => tx.send(1, new Uint8Array(512))).toThrow(/not open/);
    await tx.open();
    const spy = spyOnSend();
    tx.send(5, new Uint8Array(512));
    expect(spy.buffers[0]?.[14]).toBe(5);
    expect(() => tx.send(1, new Uint8Array(10))).toThrow(RangeError);
    expect(() => tx.send(0, new Uint8Array(512))).not.toThrow(); // offset 0: port-address 0
    expect(() => tx.send(40000, new Uint8Array(512))).toThrow(RangeError);
    expect(() => new ArtNetTransport({ mode: 'unicast' })).toThrow(RangeError);
    vi.restoreAllMocks();
    await tx.close();
  });
});

describe('Art-Net loopback over UDP (unicast)', () => {
  it('delivers ArtDmx and ArtSync packets', async () => {
    const rx = await listener();
    const tx = await transport(rx.port);
    const frame = rampSlots();
    tx.send(1, frame);
    tx.send(17, frame);
    await tick(); // the Buffer is read one tick after send()
    tx.send(1, frame);
    tx.sync();
    await vi.waitFor(() => expect(rx.packets).toHaveLength(4), { timeout: 2000 });
    const dmx = rx.packets.filter((p): p is ArtDmxPacket => p.type === 'dmx');
    expect(dmx.map((p) => [p.portAddress, p.sequence])).toEqual([
      [0, 1],
      [16, 1],
      [0, 2],
    ]);
    expect(dmx[0]?.data).toEqual(frame);
    expect(rx.packets[3]).toEqual({ type: 'sync', protocolVersion: 14 });
    expect(tx.stats).toMatchObject({ packetsSent: 4, errors: 0, lastError: null });
  });

  it('skips universes without a unicast destination and closes idempotently', async () => {
    const rx = await listener();
    const tx = await transport(rx.port);
    tx.send(99, new Uint8Array(512));
    expect(tx.stats.packetsSent).toBe(0);
    await tx.close();
    await tx.close();
  });
});

describe('discoverArtNetNodes', () => {
  /** A fake node that answers every ArtPoll with an ArtPollReply. */
  async function fakeNode(shortName: string, ip: number[]) {
    const socket = createSocket('udp4');
    RAW.push(socket);
    socket.on('message', (msg, rinfo) => {
      if (decodeArtNetPacket(msg)?.type !== 'poll') return;
      const reply = Buffer.alloc(239);
      reply.set([0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0x00], 0);
      reply.writeUInt16LE(0x2100, 8);
      reply.set(ip, 10);
      reply.writeUInt16LE(0x1936, 14);
      reply.set(paddedText(shortName, 18), 26);
      reply.set(paddedText(`${shortName} long name`, 64), 44);
      reply.writeUInt16BE(1, 172);
      reply[174] = 0x80;
      reply[190] = 0x03;
      reply.set([1, 2, 3, 4, 5, 6], 201);
      socket.send(reply, rinfo.port, rinfo.address);
    });
    await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
    return socket.address().port;
  }

  it('sends ArtPoll and collects ArtPollReply into a node list', async () => {
    const port = await fakeNode('Stage Box', [10, 0, 0, 7]);
    const nodes = await discoverArtNetNodes({
      timeoutMs: 300,
      interfaceAddress: '127.0.0.1',
      targetAddress: '127.0.0.1',
      port,
      localPort: 0,
    });
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      ip: '10.0.0.7',
      sourceAddress: '127.0.0.1',
      shortName: 'Stage Box',
      longName: 'Stage Box long name',
      outputPortAddresses: [3],
      mac: '01:02:03:04:05:06',
    });
  });

  it('falls back to the datagram source when the node reports 0.0.0.0', async () => {
    const port = await fakeNode('Loop', [0, 0, 0, 0]);
    const nodes = await discoverArtNetNodes({
      timeoutMs: 200,
      interfaceAddress: '127.0.0.1',
      targetAddress: '127.0.0.1',
      port,
      localPort: 0,
    });
    expect(nodes.map((n) => n.ip)).toEqual(['127.0.0.1']);
  });

  it('returns an empty list when nothing answers', async () => {
    const { port } = await listener(); // listens but never replies
    const nodes = await discoverArtNetNodes({
      timeoutMs: 100,
      interfaceAddress: '127.0.0.1',
      targetAddress: '127.0.0.1',
      port,
      localPort: 0,
    });
    expect(nodes).toEqual([]);
  });

  it('ignores replies that are not valid ArtPollReply packets', async () => {
    const socket = createSocket('udp4');
    RAW.push(socket);
    socket.on('message', (_msg, rinfo) => {
      socket.send(bytes([1, 2, 3]), rinfo.port, rinfo.address);
    });
    await new Promise<void>((resolve) => socket.bind(0, '127.0.0.1', resolve));
    const nodes = await discoverArtNetNodes({
      timeoutMs: 100,
      interfaceAddress: '127.0.0.1',
      targetAddress: '127.0.0.1',
      port: socket.address().port,
      localPort: 0,
    });
    expect(nodes).toEqual([]);
  });
});

describe('ArtNetTransport runtime routing', () => {
  type Sent = [address: string, port: number, portAddress: number, sequence: number];

  /** Record what leaves the socket, without a network. */
  function spy(): { sent: Sent[]; buffers: Set<Buffer> } {
    const sent: Sent[] = [];
    const buffers = new Set<Buffer>();
    vi.spyOn(Socket.prototype, 'send').mockImplementation(((
      msg: Buffer,
      port: number,
      address: string,
    ) => {
      buffers.add(msg);
      const dmx = msg.length > 14;
      sent.push([address, port, dmx ? msg.readUInt16LE(14) : -1, dmx ? (msg[12] as number) : -1]);
    }) as never);
    return { sent, buffers };
  }
  const data = new Uint8Array(512);

  async function open(options: ConstructorParameters<typeof ArtNetTransport>[0]) {
    const tx = new ArtNetTransport(options);
    CLOSEABLE.push(tx);
    await tx.open();
    return tx;
  }

  it('replaces the broadcast of a universe, keeps its sequence, and restores it', async () => {
    const tx = await open({ mode: 'broadcast', broadcastAddress: '10.0.0.255' });
    const { sent, buffers } = spy();
    tx.send(1, data);
    tx.setRouting({ destinations: { 1: { addresses: ['10.0.0.5', '10.0.0.6'] } } });
    tx.send(1, data);
    tx.send(2, data); // not named: still broadcast
    tx.setRouting({ destinations: { 1: { addresses: [] } } });
    tx.send(1, data); // silent
    tx.setRouting({});
    tx.send(1, data);
    expect(sent).toEqual([
      ['10.0.0.255', 6454, 0, 1],
      ['10.0.0.5', 6454, 0, 2],
      ['10.0.0.6', 6454, 0, 2],
      ['10.0.0.255', 6454, 1, 1],
      ['10.0.0.255', 6454, 0, 3],
    ]);
    // One packet buffer per universe, whatever the routing.
    expect(buffers.size).toBe(2);
  });

  it('routes a universe that has not been sent yet', async () => {
    const tx = await open({ mode: 'broadcast', broadcastAddress: '10.0.0.255' });
    const { sent } = spy();
    tx.setRouting({ destinations: { 3: { addresses: ['10.0.0.5'], port: 7000 } } });
    tx.send(3, data);
    expect(sent).toEqual([['10.0.0.5', 7000, 2, 1]]);
  });

  it('sends a universe as other Port-Addresses with a sequence of their own', async () => {
    const tx = await open({ mode: 'broadcast', broadcastAddress: '10.0.0.255' });
    const { sent, buffers } = spy();
    tx.sendRemapped(17, data); // no remap: nothing
    expect(sent).toEqual([]);
    const remaps = [{ source: 17, portAddress: 4, addresses: ['10.0.0.6'] }];
    tx.setRouting({ remaps });
    tx.sendRemapped(17, data);
    tx.setRouting({ remaps: [...remaps, { source: 17, portAddress: 5, addresses: ['10.0.0.7'] }] });
    tx.sendRemapped(17, data);
    expect(sent).toEqual([
      ['10.0.0.6', 6454, 4, 1],
      ['10.0.0.6', 6454, 4, 2],
      ['10.0.0.7', 6454, 5, 1],
    ]);
    expect(buffers.size).toBe(2);
    tx.setRouting({});
    tx.sendRemapped(17, data);
    expect(sent).toHaveLength(3);
  });

  it('syncs the destinations of a unicast output as they change', async () => {
    const tx = await open({ mode: 'unicast', unicastDestinations: { 1: ['10.0.0.5'] } });
    const { sent } = spy();
    tx.setRouting({
      destinations: { 1: { addresses: [] } },
      remaps: [{ source: 9, portAddress: 0, addresses: ['10.0.0.6'] }],
    });
    tx.sync();
    tx.setRouting({});
    tx.sync();
    expect(sent.map((s) => s[0])).toEqual(['10.0.0.6', '10.0.0.5']);
  });

  it('delivers the new routing over loopback without reopening', async () => {
    const rx = await listener();
    const tx = await transport(rx.port);
    tx.setRouting({
      destinations: { 1: { addresses: [] } },
      remaps: [{ source: 1, portAddress: 40, addresses: ['127.0.0.1'] }],
    });
    const frame = rampSlots();
    tx.send(1, frame);
    tx.sendRemapped(1, frame);
    await vi.waitFor(() => expect(rx.packets).toHaveLength(1), { timeout: 2000 });
    expect(rx.packets[0]).toMatchObject({ type: 'dmx', portAddress: 40, data: frame });
  });
});
