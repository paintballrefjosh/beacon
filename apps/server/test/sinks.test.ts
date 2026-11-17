import { outputConfigSchema } from '@beacon/core';
import type { OutputConfig } from '@beacon/core';
import type { OutputTransport } from '@beacon/protocols';
import { describe, expect, it } from 'vitest';
import { buildSinks, TransportSink } from '../src/engine/sinks.js';
import type { OutputStatsMessage } from '../src/engine/sinks.js';

class FakeTransport implements OutputTransport {
  readonly kind = 'sacn';
  readonly sent: [number, number][] = [];
  syncs = 0;
  opened = false;
  closed = false;
  packetsSent = 0;
  get stats() {
    return { packetsSent: this.packetsSent, errors: 1, lastError: new Error('boom') };
  }
  open(): Promise<void> {
    this.opened = true;
    return Promise.resolve();
  }
  send(universe: number, data: Uint8Array): void {
    this.sent.push([universe, data[0] as number]);
    this.packetsSent++;
  }
  sync(): void {
    this.syncs++;
  }
  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

const plan = {
  protocol: 'sacn',
  mode: 'multicast',
  sourceName: 'x',
  priority: 100,
  interfaceAddress: undefined,
  preview: false,
  syncUniverse: undefined,
  port: undefined,
  unicastDestinations: {},
  routes: [
    { universe: 1, wireUniverse: 11 },
    { universe: 1, wireUniverse: 12 },
    { universe: 3, wireUniverse: 3 },
  ],
} as const;

describe('TransportSink', () => {
  it('routes engine universes to wire universes and ignores unrouted ones', async () => {
    const transport = new FakeTransport();
    const sink = new TransportSink(
      transport,
      { ...plan, routes: [...plan.routes] },
      { index: 0, sync: false, statsEveryFrames: 1000 },
    );
    await sink.open();
    expect(transport.opened).toBe(true);
    for (const universe of [1, 2, 3]) sink.send(universe, Uint8Array.of(universe));
    expect(transport.sent).toEqual([
      [11, 1],
      [12, 1],
      [3, 3],
    ]);
    await sink.close();
    expect(transport.closed).toBe(true);
  });

  it('releases synchronised output at the end of every frame when sync is on', () => {
    const transport = new FakeTransport();
    const on = new TransportSink(
      transport,
      { ...plan, routes: [] },
      { index: 0, sync: true, statsEveryFrames: 1000 },
    );
    on.frameEnd();
    on.frameEnd();
    expect(transport.syncs).toBe(2);
    const off = new TransportSink(
      transport,
      { ...plan, routes: [] },
      { index: 0, sync: false, statsEveryFrames: 1000 },
    );
    off.frameEnd();
    expect(transport.syncs).toBe(2);
  });

  it('reports transport counters about once per statsEveryFrames', () => {
    const transport = new FakeTransport();
    const messages: OutputStatsMessage[] = [];
    const sink = new TransportSink(
      transport,
      { ...plan, routes: [] },
      {
        index: 4,
        sync: false,
        statsEveryFrames: 3,
        onStats: (m) => messages.push(m),
      },
    );
    transport.packetsSent = 7;
    for (let i = 0; i < 7; i++) sink.frameEnd();
    const expected = {
      kind: 'output-stats',
      index: 4,
      protocol: 'sacn',
      packetsSent: 7,
      errors: 1,
      lastError: 'boom',
    };
    expect(messages).toEqual([expected, expected]);
  });
});

describe('buildSinks', () => {
  const context = (emit: (p: unknown) => void = () => undefined) => ({
    universeCount: 16,
    frameRateHz: 44,
    emit,
  });
  const parse = (universes: unknown[]): OutputConfig => outputConfigSchema.parse({ universes });

  it('builds one sink per planned transport, without opening any socket', () => {
    const sinks = buildSinks(
      parse([
        { universe: 1, outputs: [{ protocol: 'sacn' }, { protocol: 'artnet' }] },
        { universe: 2, outputs: [{ protocol: 'sacn' }] },
      ]),
      context(),
      [],
    );
    expect(sinks).toHaveLength(2);
    expect(sinks.every((s) => s instanceof TransportSink)).toBe(true);
  });

  it('builds nothing for an empty or fully disabled configuration', () => {
    expect(buildSinks(parse([]), context(), [])).toEqual([]);
    expect(
      buildSinks(
        parse([{ universe: 1, enabled: false, outputs: [{ protocol: 'sacn' }] }]),
        context(),
        [],
      ),
    ).toEqual([]);
  });

  it('throws for configurations the output layer cannot run', () => {
    expect(() =>
      buildSinks(
        parse([{ universe: 1, outputs: [{ protocol: 'enttec', devicePath: 'COM3' }] }]),
        context(),
        [],
      ),
    ).toThrow(/Enttec/);
    expect(() => buildSinks({ universes: 'nope' }, context(), [])).toThrow();
    expect(() =>
      buildSinks(
        parse([{ universe: 1, outputs: [{ protocol: 'sacn', interface: 'nic9' }] }]),
        context(),
        [],
      ),
    ).toThrow(/nic9/);
  });
});
