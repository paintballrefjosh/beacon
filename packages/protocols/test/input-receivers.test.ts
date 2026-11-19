import { createSocket } from 'node:dgram';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ArtNetMerger,
  ArtNetReceiver,
  SacnInput,
  SacnMerger,
  ThresholdTrigger,
  ThresholdTriggerSet,
  cidToBytes,
  decodeSacnPacket,
  encodeArtDmx,
  encodeSacnDataPacket,
  joinPortAddress,
} from '../src/index.js';
import type {
  ArtDmxPacket,
  ArtNetMergedUniverse,
  SacnDataPacket,
  SacnMergedUniverse,
  ThresholdDirection,
} from '../src/index.js';
import { bytes, collect } from './util.js';

// ------------------------------------------------------------------ sACN

let seqCounter = 0;
function sacn(cidSeed: number, data: number[], opts: Partial<SacnDataPacket> = {}): SacnDataPacket {
  const cid = `00000000-0000-0000-0000-${cidSeed.toString(16).padStart(12, '0')}`;
  return {
    type: 'data',
    cid,
    sourceName: `src${cidSeed}`,
    priority: 100,
    syncAddress: 0,
    sequence: seqCounter++ & 0xff,
    preview: false,
    terminated: false,
    forceSync: false,
    universe: 1,
    startCode: 0,
    data: Uint8Array.from(data),
    ...opts,
  };
}

function slots(m: SacnMergedUniverse | null | undefined, n = 4): number[] {
  return m ? [...m.data.subarray(0, n)] : [];
}

describe('SacnMerger', () => {
  it('passes a single source through, zero padding past its length', () => {
    const m = new SacnMerger();
    const merged = m.ingest(sacn(1, [10, 20, 30]), 0);
    expect(slots(merged)).toEqual([10, 20, 30, 0]);
    expect(merged).toMatchObject({ universe: 1, length: 3, priority: 100, sources: 1 });
  });

  it('merges equal priorities highest-takes-precedence per slot', () => {
    const m = new SacnMerger();
    m.ingest(sacn(1, [10, 200, 30]), 0);
    const merged = m.ingest(sacn(2, [90, 20, 40, 5]), 1);
    expect(slots(merged)).toEqual([90, 200, 40, 5]);
    expect(merged?.sources).toBe(2);
    expect(merged?.length).toBe(4);
  });

  it('lets the higher universe priority win outright, regardless of levels', () => {
    const m = new SacnMerger();
    m.ingest(sacn(1, [255, 255, 255], { priority: 100 }), 0);
    const merged = m.ingest(sacn(2, [1, 2, 3], { priority: 150 }), 1);
    expect(slots(merged, 3)).toEqual([1, 2, 3]);
    expect(merged?.priority).toBe(150);
    // The lower source still wins the slots the higher one does not send.
    const longer = m.ingest(sacn(1, [255, 255, 255, 77], { priority: 100 }), 2);
    expect(slots(longer)).toEqual([1, 2, 3, 77]);
  });

  it('honours per-address priority (start code 0xDD); 0 means the slot is not controlled', () => {
    const m = new SacnMerger();
    m.ingest(sacn(1, [100, 100, 100, 100], { priority: 100 }), 0);
    m.ingest(sacn(2, [5, 6, 7, 8], { priority: 100 }), 1);
    // Source 2 claims slots 1 and 2 at priority 150, ties on slot 3 (HTP) and gives up slot 4.
    const merged = m.ingest(sacn(2, [150, 150, 100, 0], { startCode: 0xdd }), 2);
    expect(slots(merged)).toEqual([5, 6, 100, 100]);
    // Per-address data older than 1.5 s is ignored again: back to HTP at equal priority.
    const later = m.ingest(sacn(1, [100, 100, 100, 100]), 2000);
    expect(slots(later)).toEqual([100, 100, 100, 100]);
    expect(slots(m.ingest(sacn(2, [200, 6, 7, 8]), 2001))).toEqual([200, 100, 100, 100]);
  });

  it('ignores other start codes and preview streams', () => {
    const m = new SacnMerger();
    expect(m.ingest(sacn(1, [1], { startCode: 0x17 }), 0)).toBeNull();
    expect(m.ingest(sacn(1, [1], { preview: true }), 0)).toBeNull();
    expect(
      new SacnMerger({ ignorePreview: false }).ingest(sacn(1, [1], { preview: true }), 0),
    ).not.toBeNull();
  });

  it('drops out-of-order packets (E1.31 6.7.2) but follows a restarted source', () => {
    const m = new SacnMerger();
    expect(m.ingest(sacn(1, [1], { sequence: 10 }), 0)).not.toBeNull();
    expect(m.ingest(sacn(1, [2], { sequence: 11 }), 1)).not.toBeNull();
    expect(m.ingest(sacn(1, [3], { sequence: 11 }), 2)).toBeNull(); // duplicate
    expect(m.ingest(sacn(1, [4], { sequence: 5 }), 3)).toBeNull(); // 6 behind
    expect(slots(m.ingest(sacn(1, [5], { sequence: 12 }), 4), 1)).toEqual([5]);
    // More than 19 behind: the source restarted.
    expect(m.ingest(sacn(1, [6], { sequence: 200 }), 5)).not.toBeNull();
    // Wrap-around 255 -> 0 is forward.
    expect(m.ingest(sacn(1, [7], { sequence: 255 }), 6)).not.toBeNull();
    expect(m.ingest(sacn(1, [8], { sequence: 0 }), 7)).not.toBeNull();
  });

  it('times a source out after 2.5 s and keeps the others', () => {
    const m = new SacnMerger();
    m.ingest(sacn(1, [100, 100]), 0);
    m.ingest(sacn(2, [50, 150]), 1000);
    expect(m.expire(2400)).toEqual([]);
    const changed = m.expire(3600); // source 1 silent for 3.6 s, source 2 for 2.6 s
    expect(changed).toHaveLength(0 + 1);
    expect(changed[0]?.sources).toBe(0);
    expect(slots(changed[0], 2)).toEqual([0, 0]);

    const m2 = new SacnMerger();
    m2.ingest(sacn(1, [100, 100]), 0);
    m2.ingest(sacn(2, [50, 150]), 2000);
    const afterOne = m2.expire(2600);
    expect(afterOne[0]?.sources).toBe(1);
    expect(slots(afterOne[0], 2)).toEqual([50, 150]);
    expect(m2.sources(1).map((s) => s.name)).toEqual(['src2']);
  });

  it('removes a source whose stream is terminated', () => {
    const m = new SacnMerger();
    m.ingest(sacn(1, [100]), 0);
    m.ingest(sacn(2, [50]), 0);
    const merged = m.ingest(sacn(1, [100], { terminated: true }), 1);
    expect(merged?.sources).toBe(1);
    expect(slots(merged, 1)).toEqual([50]);
    expect(m.ingest(sacn(9, [1], { terminated: true }), 2)).toBeNull(); // unknown source
  });

  it('keeps universes apart and forgets a dropped one', () => {
    const m = new SacnMerger();
    m.ingest(sacn(1, [11], { universe: 1 }), 0);
    const two = m.ingest(sacn(1, [22], { universe: 2 }), 0);
    expect(two?.universe).toBe(2);
    expect(slots(two, 1)).toEqual([22]);
    m.drop(1);
    expect(m.sources(1)).toEqual([]);
  });
});

describe('SacnInput (UDP loopback)', () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((c) => c()));
  });

  function wire(cidSeed: number, universe: number, data: number[], priority = 100, seq = 0) {
    const buf = Buffer.alloc(638);
    const length = encodeSacnDataPacket(buf, {
      cid: cidToBytes(`00000000-0000-0000-0000-${cidSeed.toString(16).padStart(12, '0')}`),
      sourceName: `console${cidSeed}`,
      priority,
      sequence: seq,
      universe,
      data: Uint8Array.from(data),
    });
    return buf.subarray(0, length);
  }

  it('merges two sources arriving over UDP and emits the merged universe', async () => {
    const input = new SacnInput({ port: 0, bindAddress: '127.0.0.1' });
    closers.push(() => input.close());
    await input.open();
    const tx = createSocket('udp4');
    closers.push(() => new Promise<void>((resolve) => tx.close(() => resolve())));

    // The merged `data` view is reused, so snapshot it as events arrive.
    const snapshots: number[][] = [];
    input.on('universe', (m) => snapshots.push([...m.data.subarray(0, 2)]));
    const got = collect<SacnMergedUniverse>(input, 'universe', 2);
    tx.send(wire(1, 3, [10, 200], 100), input.port, '127.0.0.1');
    tx.send(wire(2, 3, [90, 20], 100), input.port, '127.0.0.1');
    const merged = await got;
    expect(merged[1]?.universe).toBe(3);
    expect(snapshots).toEqual([
      [10, 200],
      [90, 200],
    ]);
    expect(merged[1]?.sources).toBe(2);
    expect(input.merger.sources(3)).toHaveLength(2);
  });

  it('joins and leaves universes and drops invalid datagrams', async () => {
    const input = new SacnInput({ port: 0, bindAddress: '127.0.0.1' });
    closers.push(() => input.close());
    await input.open();
    expect(() => input.join(1)).not.toThrow(); // multicast join may fail without a route; tolerate
    input.leave(1);
    const tx = createSocket('udp4');
    closers.push(() => new Promise<void>((resolve) => tx.close(() => resolve())));
    const lost = collect<SacnMergedUniverse>(input, 'sourceLost', 1);
    const packet = wire(1, 1, [1, 2, 3]);
    tx.send(Buffer.from([1, 2, 3]), input.port, '127.0.0.1'); // garbage
    tx.send(packet, input.port, '127.0.0.1');
    const terminated = Buffer.from(packet);
    expect(decodeSacnPacket(terminated)).not.toBeNull();
    terminated[112] = (terminated[112] ?? 0) | 0x40; // stream terminated
    terminated[111] = 1; // next sequence number
    tx.send(terminated, input.port, '127.0.0.1');
    const [merged] = await lost;
    expect(merged?.sources).toBe(0);
    expect(input.receiver.invalidPackets).toBe(1);
  });
});

// ------------------------------------------------------------------ Art-Net

function art(portAddress: number, data: number[], sequence = 0): ArtDmxPacket {
  return {
    type: 'dmx',
    protocolVersion: 14,
    sequence,
    physical: 0,
    portAddress,
    data: Uint8Array.from(data),
  };
}

function aSlots(m: ArtNetMergedUniverse | null | undefined, n = 4): number[] {
  return m ? [...m.data.subarray(0, n)] : [];
}

describe('ArtNetMerger', () => {
  it('maps port-address N to Beacon universe N+1 by default, with a configurable offset', () => {
    const m = new ArtNetMerger();
    expect(m.ingest(art(0, [1, 2]), 'a', 0)?.universe).toBe(1);
    expect(m.ingest(art(9, [1, 2]), 'a', 0)?.universe).toBe(10);
    const shifted = new ArtNetMerger({ portAddressOffset: 0 });
    expect(shifted.ingest(art(0, [1, 2]), 'a', 0)).toBeNull(); // universe 0 does not exist
    expect(shifted.ingest(art(5, [1, 2]), 'a', 0)?.universe).toBe(5);
  });

  it('maps net / sub-net / universe through the 15-bit port-address', () => {
    const m = new ArtNetMerger();
    const portAddress = joinPortAddress({ net: 1, subNet: 2, universe: 3 }); // 0x123
    const merged = m.ingest(art(portAddress, [9, 9]), 'a', 0);
    expect(merged?.portAddress).toBe(0x123);
    expect(merged?.universe).toBe(0x124);
  });

  it('only accepts the configured port-addresses', () => {
    const m = new ArtNetMerger({ portAddresses: [3, 4] });
    expect(m.ingest(art(2, [1, 2]), 'a', 0)).toBeNull();
    expect(m.ingest(art(3, [1, 2]), 'a', 0)?.universe).toBe(4);
  });

  it('merges sources HTP by default and LTP on request', () => {
    const htp = new ArtNetMerger();
    htp.ingest(art(0, [10, 200]), 'a', 0);
    expect(aSlots(htp.ingest(art(0, [90, 20, 5, 6]), 'b', 1))).toEqual([90, 200, 5, 6]);
    const ltp = new ArtNetMerger({ merge: 'ltp' });
    ltp.ingest(art(0, [10, 200]), 'a', 0);
    expect(aSlots(ltp.ingest(art(0, [90, 20]), 'b', 1))).toEqual([90, 20, 0, 0]);
  });

  it('applies sequence numbers: stale packets are dropped, 0 disables sequencing', () => {
    const m = new ArtNetMerger({ resyncMs: 1000 });
    expect(m.ingest(art(0, [1, 1], 10), 'a', 0)).not.toBeNull();
    expect(m.ingest(art(0, [2, 2], 11), 'a', 10)).not.toBeNull();
    expect(m.ingest(art(0, [3, 3], 11), 'a', 20)).toBeNull(); // duplicate
    expect(m.ingest(art(0, [3, 3], 9), 'a', 30)).toBeNull(); // behind
    expect(m.ingest(art(0, [4, 4], 13), 'a', 40)).not.toBeNull(); // a little ahead is fine (loss)
    expect(m.ingest(art(0, [5, 5], 0), 'a', 50)).not.toBeNull(); // sequencing off
    expect(m.ingest(art(0, [6, 6], 20), 'a', 60)).not.toBeNull(); // counter after a 0 packet
  });

  it('treats 255 -> 1 as forward (the counter skips 0)', () => {
    const m = new ArtNetMerger();
    expect(m.ingest(art(0, [1], 254), 'a', 0)).not.toBeNull();
    expect(m.ingest(art(0, [1], 255), 'a', 1)).not.toBeNull();
    expect(m.ingest(art(0, [1], 1), 'a', 2)).not.toBeNull();
    expect(m.ingest(art(0, [1], 255), 'a', 3)).toBeNull(); // now behind
  });

  it('resyncs to a source whose counter restarted after it was quiet for resyncMs', () => {
    const m = new ArtNetMerger({ resyncMs: 1000 });
    m.ingest(art(0, [1], 200), 'a', 0);
    expect(m.ingest(art(0, [2], 150), 'a', 500)).toBeNull(); // 50 behind: stale
    expect(m.ingest(art(0, [3], 150), 'a', 1200)).not.toBeNull(); // 1.2 s since the last accepted
  });

  it('keeps sequences per source and per port-address', () => {
    const m = new ArtNetMerger();
    m.ingest(art(0, [1], 100), 'a', 0);
    expect(m.ingest(art(0, [1], 5), 'b', 1)).not.toBeNull(); // another source
    expect(m.ingest(art(1, [1], 5), 'a', 2)).not.toBeNull(); // another universe
  });

  it('times sources out after 5 s', () => {
    const m = new ArtNetMerger();
    m.ingest(art(0, [100, 100]), 'a', 0);
    m.ingest(art(0, [50, 150]), 'b', 3000);
    expect(m.expire(4000)).toEqual([]);
    const changed = m.expire(5500);
    expect(changed[0]?.sources).toBe(1);
    expect(aSlots(changed[0], 2)).toEqual([50, 150]);
    const gone = m.expire(9000);
    expect(gone[0]?.sources).toBe(0);
    expect(aSlots(gone[0], 2)).toEqual([0, 0]);
  });
});

describe('ArtNetReceiver (UDP loopback)', () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    await Promise.all(closers.splice(0).map((c) => c()));
  });

  it('receives ArtDmx, maps it to a Beacon universe and ignores other opcodes', async () => {
    const rx = new ArtNetReceiver({ port: 0, bindAddress: '127.0.0.1' });
    closers.push(() => rx.close());
    await rx.open();
    const tx = createSocket('udp4');
    closers.push(() => new Promise<void>((resolve) => tx.close(() => resolve())));

    const buf = Buffer.alloc(530);
    const n = encodeArtDmx(buf, { portAddress: 4, sequence: 1, data: bytes(7, 8, 9, 10) });
    const got = collect<ArtNetMergedUniverse>(rx, 'universe', 1);
    tx.send(
      Buffer.from([0x41, 0x72, 0x74, 0x2d, 0x4e, 0x65, 0x74, 0, 0, 0x20, 0, 14, 0, 0]),
      rx.port,
      '127.0.0.1',
    ); // ArtPoll
    tx.send(Buffer.from('not art-net'), rx.port, '127.0.0.1');
    tx.send(buf.subarray(0, n), rx.port, '127.0.0.1');
    const [merged] = await got;
    expect(merged?.universe).toBe(5);
    expect([...(merged?.data.subarray(0, 5) ?? [])]).toEqual([7, 8, 9, 10, 0]);
    expect(rx.invalidPackets).toBe(1);
  });
});

// ------------------------------------------------------------------ triggers

describe('ThresholdTrigger', () => {
  function make(options: Partial<ConstructorParameters<typeof ThresholdTrigger>[0]> = {}) {
    const calls: [ThresholdDirection, number][] = [];
    const trigger = new ThresholdTrigger({
      high: 128,
      onCross: (d, v) => calls.push([d, v]),
      ...options,
    });
    return { trigger, calls };
  }

  it('fires up at the high threshold and down at the low one, once each', () => {
    const { trigger, calls } = make({ high: 128, low: 100 });
    for (const v of [0, 50, 127, 128, 200, 255, 130, 101, 100, 50, 0]) trigger.update(v);
    expect(calls).toEqual([
      ['up', 128],
      ['down', 100],
    ]);
  });

  it('does not chatter inside the hysteresis band', () => {
    const { trigger, calls } = make({ high: 128, low: 100 });
    for (let i = 0; i < 50; i++) trigger.update(i % 2 === 0 ? 105 : 127); // below high, above low
    expect(calls).toEqual([]);
    trigger.update(130);
    for (let i = 0; i < 50; i++) trigger.update(i % 2 === 0 ? 101 : 127); // above low
    expect(calls).toEqual([['up', 130]]);
    trigger.update(99);
    trigger.update(110); // back in the band: still down
    expect(calls.map((c) => c[0])).toEqual(['up', 'down']);
  });

  it('derives the low threshold from the hysteresis by default', () => {
    const { trigger } = make({ high: 20, hysteresis: 5 });
    expect(trigger.low).toBe(15);
    expect(make({ high: 10 }).trigger.low).toBe(0);
    expect(() => make({ high: 0 })).toThrow(RangeError);
    expect(() => make({ high: 100, low: 100 })).toThrow(RangeError);
  });

  it('can start up, or ignore the first sample', () => {
    const up = make({ initial: 'up', high: 128, low: 100 });
    up.trigger.update(200);
    expect(up.calls).toEqual([]);
    up.trigger.update(50);
    expect(up.calls).toEqual([['down', 50]]);

    const silent = make({ initial: 'silent', high: 128, low: 100 });
    silent.trigger.update(255);
    expect(silent.calls).toEqual([]);
    expect(silent.trigger.level).toBe('up');
    silent.trigger.update(0);
    expect(silent.calls).toEqual([['down', 0]]);

    const plain = make({ high: 128, low: 100 });
    plain.trigger.update(255); // default: a console already above the threshold fires up
    expect(plain.calls).toEqual([['up', 255]]);
    plain.trigger.reset('silent');
    plain.trigger.update(255);
    expect(plain.calls).toHaveLength(1);
  });
});

describe('ThresholdTriggerSet', () => {
  it('feeds channels per universe, passes the binding and unsubscribes', () => {
    const set = new ThresholdTriggerSet();
    const calls: string[] = [];
    const off = set.add({
      universe: 2,
      channel: 3,
      high: 200,
      low: 100,
      onCross: (d, v, b) => calls.push(`${b.universe}/${b.channel} ${d} ${v}`),
    });
    set.add({
      universe: 2,
      channel: 4,
      high: 10,
      hysteresis: 5,
      onCross: (d) => calls.push(`ch4 ${d}`),
    });
    const data = new Uint8Array(512);
    set.feed(1, data);
    data[2] = 250;
    set.feed(1, data); // another universe: nothing
    expect(calls).toEqual([]);
    set.feed(2, data);
    data[3] = 255;
    set.feed(2, data);
    data[2] = 0;
    set.feed(2, data);
    expect(calls).toEqual(['2/3 up 250', 'ch4 up', '2/3 down 0']);

    off();
    data[2] = 255;
    set.feed(2, data);
    expect(calls).toHaveLength(3);

    // Short frames read as zero for channels they do not cover.
    set.feed(2, new Uint8Array(2));
    expect(calls.at(-1)).toBe('ch4 down');
    expect(() => set.add({ universe: 1, channel: 513, high: 1, onCross: () => {} })).toThrow(
      RangeError,
    );
  });

  it('resets the triggers of a universe', () => {
    const set = new ThresholdTriggerSet();
    const calls: string[] = [];
    set.add({ universe: 1, channel: 1, high: 100, onCross: (d) => calls.push(d) });
    const data = Uint8Array.of(200);
    set.feed(1, data);
    set.reset(1, 'silent');
    set.feed(1, data);
    expect(calls).toEqual(['up']);
  });
});
