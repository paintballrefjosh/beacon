import { Socket } from 'node:dgram';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SacnReceiver,
  SacnTransport,
  type SacnDataPacket,
  type SacnSyncPacket,
} from '../src/index.js';
import { collect, rampSlots, tick } from './util.js';

const CLOSEABLE: { close(): Promise<void> }[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(CLOSEABLE.splice(0).map((c) => c.close()));
});

async function receiver(): Promise<SacnReceiver> {
  const rx = new SacnReceiver({ port: 0, bindAddress: '127.0.0.1' });
  CLOSEABLE.push(rx);
  await rx.open();
  return rx;
}

async function transport(
  rx: SacnReceiver,
  extra: Partial<ConstructorParameters<typeof SacnTransport>[0]> = {},
): Promise<SacnTransport> {
  const tx = new SacnTransport({
    sourceName: 'Beacon test',
    mode: 'unicast',
    unicastDestinations: { 1: ['127.0.0.1'], 2: ['127.0.0.1'] },
    port: rx.port,
    ...extra,
  });
  CLOSEABLE.push(tx);
  await tx.open();
  return tx;
}

describe('SacnTransport allocation and sequencing', () => {
  /** Replace Socket.send with a recorder that captures (buffer identity, sequence byte). */
  function spyOnSend() {
    const buffers: Buffer[] = [];
    const sequences: number[] = [];
    vi.spyOn(Socket.prototype, 'send').mockImplementation(((msg: Buffer) => {
      buffers.push(msg);
      sequences.push(msg[111] ?? -1);
    }) as never);
    return { buffers, sequences };
  }

  it('reuses one packet Buffer per universe', async () => {
    const tx = new SacnTransport({
      sourceName: 'x',
      mode: 'multicast',
      cid: '00112233-4455-6677-8899-aabbccddeeff',
    });
    await tx.open();
    const spy = spyOnSend();
    const data = rampSlots();
    tx.send(1, data);
    tx.send(1, data);
    tx.send(2, data);
    expect(spy.buffers[0]).toBe(spy.buffers[1]);
    expect(spy.buffers[2]).not.toBe(spy.buffers[0]);
    // The data was written into the preallocated packet in place.
    expect(spy.buffers[0]?.subarray(126, 638).equals(data)).toBe(true);
    vi.restoreAllMocks();
    await tx.close();
  });

  it('increments the sequence per universe and wraps 255 to 0', async () => {
    const tx = new SacnTransport({ sourceName: 'x', mode: 'multicast' });
    await tx.open();
    const spy = spyOnSend();
    const data = new Uint8Array(512);
    for (let i = 0; i < 258; i++) tx.send(1, data);
    tx.send(2, data);
    expect(spy.sequences.slice(0, 3)).toEqual([0, 1, 2]);
    expect(spy.sequences[255]).toBe(255);
    expect(spy.sequences[256]).toBe(0);
    expect(spy.sequences[257]).toBe(1);
    expect(spy.sequences[258]).toBe(0); // universe 2 has its own counter
    vi.restoreAllMocks();
    await tx.close();
  });

  it('addresses multicast universes and applies per-universe priority', async () => {
    const tx = new SacnTransport({
      sourceName: 'x',
      mode: 'multicast',
      priority: 90,
      universePriorities: { 2: 200 },
      preview: true,
      syncUniverse: 9,
    });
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
    tx.send(300, new Uint8Array(512));
    tx.send(2, new Uint8Array(512));
    tx.sync();
    expect(sent.map((s) => s.address)).toEqual([
      '239.255.0.1',
      '239.255.1.44',
      '239.255.0.2',
      '239.255.0.9',
    ]);
    expect(sent.every((s) => s.port === 5568)).toBe(true);
    expect(sent[0]?.buf[108]).toBe(90);
    expect(sent[2]?.buf[108]).toBe(200);
    expect(sent[0]?.buf[112]).toBe(0x80); // preview bit
    expect(sent[0]?.buf.readUInt16BE(109)).toBe(9); // sync address
    expect(sent[3]?.buf.length).toBe(49);
    vi.restoreAllMocks();
    await tx.close();
  });

  it('validates arguments and state', async () => {
    const tx = new SacnTransport({ sourceName: 'x', mode: 'multicast' });
    expect(() => tx.send(1, new Uint8Array(512))).toThrow(/not open/);
    await tx.open();
    expect(() => tx.send(1, new Uint8Array(100))).toThrow(RangeError);
    expect(() => tx.send(0, new Uint8Array(512))).toThrow(RangeError);
    expect(() => new SacnTransport({ sourceName: 'x', mode: 'unicast' })).toThrow(RangeError);
    expect(() => new SacnTransport({ sourceName: 'x', mode: 'multicast', priority: 201 })).toThrow(
      RangeError,
    );
    expect(new SacnTransport({ sourceName: 'x', mode: 'multicast' }).cid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    await tx.close();
  });
});

describe('sACN loopback over UDP (unicast)', () => {
  it('delivers data packets from SacnTransport to SacnReceiver', async () => {
    const rx = await receiver();
    const tx = await transport(rx, {
      cid: '00112233-4455-6677-8899-aabbccddeeff',
      priority: 120,
    });
    const pending = collect<SacnDataPacket>(rx, 'data', 3);
    const frame = rampSlots();
    tx.send(1, frame);
    tx.send(2, frame);
    await tick(); // the Buffer is read one tick after send(), so no same-universe send per tick
    tx.send(1, frame);
    const packets = await pending;
    expect(packets.map((p) => [p.universe, p.sequence])).toEqual([
      [1, 0],
      [2, 0],
      [1, 1],
    ]);
    expect(packets[0]).toMatchObject({
      cid: '00112233-4455-6677-8899-aabbccddeeff',
      sourceName: 'Beacon test',
      priority: 120,
      startCode: 0,
      terminated: false,
    });
    expect(packets[0]?.data).toEqual(frame);
    expect(tx.stats).toMatchObject({ packetsSent: 3, errors: 0, lastError: null });
    expect(rx.invalidPackets).toBe(0);
  });

  it('sends sync packets and carries the sync address in data packets', async () => {
    const rx = await receiver();
    const tx = await transport(rx, { syncUniverse: 5 });
    const data = collect<SacnDataPacket>(rx, 'data', 1);
    const sync = collect<SacnSyncPacket>(rx, 'sync', 2);
    tx.send(1, new Uint8Array(512));
    tx.sync();
    await tick();
    tx.sync();
    expect((await data)[0]?.syncAddress).toBe(5);
    expect((await sync).map((p) => [p.syncAddress, p.sequence])).toEqual([
      [5, 0],
      [5, 1],
    ]);
  });

  it('does not send sync without a sync universe', async () => {
    const rx = await receiver();
    const tx = await transport(rx);
    tx.sync();
    expect(tx.stats.packetsSent).toBe(0);
  });

  it('sends three stream-terminated packets per active universe on close', async () => {
    const rx = await receiver();
    const tx = await transport(rx);
    const packets: SacnDataPacket[] = [];
    rx.on('data', (p) => packets.push(p));
    tx.send(1, rampSlots()); // universe 1 active; universe 2 never used
    await tx.close(); // flushes the pending data packet before terminating
    await vi.waitFor(() => expect(packets).toHaveLength(4), { timeout: 2000 });
    expect(packets.map((p) => p.terminated)).toEqual([false, true, true, true]);
    expect(packets.map((p) => p.sequence)).toEqual([0, 1, 2, 3]);
    expect(packets.every((p) => p.universe === 1)).toBe(true);
    expect(tx.stats.packetsSent).toBe(4);
    // close is idempotent
    await tx.close();
  });

  it('fans out to several unicast destinations', async () => {
    const rx = await receiver();
    const tx = await transport(rx, { unicastDestinations: { 1: ['127.0.0.1', '127.0.0.1'] } });
    const pending = collect<SacnDataPacket>(rx, 'data', 2);
    tx.send(1, new Uint8Array(512));
    expect(await pending).toHaveLength(2);
    expect(tx.stats.packetsSent).toBe(2);
  });

  it('ignores universes with no unicast destination', async () => {
    const rx = await receiver();
    const tx = await transport(rx);
    tx.send(77, new Uint8Array(512));
    expect(tx.stats.packetsSent).toBe(0);
  });
});

describe('SacnReceiver', () => {
  it('drops invalid datagrams and counts them', async () => {
    const rx = await receiver();
    const { createSocket } = await import('node:dgram');
    const raw = createSocket('udp4');
    await new Promise<void>((resolve, reject) => {
      raw.send(Buffer.from('not an sACN packet'), rx.port, '127.0.0.1', (e) =>
        e ? reject(e) : resolve(),
      );
    });
    await vi.waitFor(() => expect(rx.invalidPackets).toBe(1), { timeout: 2000 });
    raw.close();
  });
});
