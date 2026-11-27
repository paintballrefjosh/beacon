import { outputConfigSchema } from '@beacon/core';
import type { OutputConfig } from '@beacon/core';
import type { OutputTransport } from '@beacon/protocols';
import { describe, expect, it } from 'vitest';
import {
  EnttecOutputSink,
  buildSinks,
  enttecSinkConfig,
  TransportSink,
} from '../src/engine/sinks.js';
import { planOutputs, validateOutputConfig } from '../src/engine/output-plan.js';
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
    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message).toMatchObject({
        kind: 'output-stats',
        index: 4,
        protocol: 'sacn',
        packetsSent: 7,
        errors: 1,
        lastError: 'boom',
      });
      expect(Math.abs(message.at - Date.now())).toBeLessThan(5000);
    }
    // `frames` counts the frames the sink has seen: with `at` it gives frames per second.
    expect(messages.map((m) => m.frames)).toEqual([3, 6]);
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
        parse([{ universe: 1, outputs: [{ protocol: 'enttec', port: 2 }] }]),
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

describe('Enttec outputs', () => {
  const parse = (universes: unknown[]): OutputConfig => outputConfigSchema.parse({ universes });

  it('plans one output per Enttec entry, with ids, timing and selectors', () => {
    const plan = planOutputs(
      parse([
        {
          universe: 1,
          outputs: [
            { protocol: 'enttec', serialNumber: 'EN1', breakUs: 120, mabUs: 16, rateHz: 30 },
            { protocol: 'enttec', id: 'wash', path: 'COM4' },
          ],
        },
        { universe: 2, enabled: false, outputs: [{ protocol: 'enttec' }] },
      ]),
    );
    expect(plan.problems).toEqual([]);
    expect(plan.transports).toEqual([]);
    expect(plan.enttec).toEqual([
      {
        id: 'enttec-1',
        universe: 1,
        serialNumber: 'EN1',
        path: undefined,
        breakUs: 120,
        mabUs: 16,
        rateHz: 30,
      },
      {
        id: 'wash',
        universe: 1,
        serialNumber: undefined,
        path: 'COM4',
        breakUs: undefined,
        mabUs: undefined,
        rateHz: undefined,
      },
    ]);
  });

  it('rejects what a widget cannot do or what is ambiguous', () => {
    const problems = (outputs: unknown[]) =>
      validateOutputConfig(parse([{ universe: 1, outputs }]));
    expect(problems([{ protocol: 'enttec', port: 2 }])[0]).toMatch(/only port 1 of an Enttec/);
    expect(problems([{ protocol: 'enttec' }, { protocol: 'enttec' }]).join()).toMatch(
      /serial number or device path/,
    );
    expect(
      problems([
        { protocol: 'enttec', id: 'a', serialNumber: 'X' },
        { protocol: 'enttec', id: 'a', serialNumber: 'Y' },
      ]).join(),
    ).toMatch(/used twice/);
    expect(
      problems([
        { protocol: 'enttec', serialNumber: 'X' },
        { protocol: 'enttec', serialNumber: 'X' },
      ]).join(),
    ).toMatch(/used by two outputs/);
    expect(
      outputConfigSchema.safeParse({
        universes: [{ universe: 1, outputs: [{ protocol: 'enttec', breakUs: 50 }] }],
      }).success,
    ).toBe(false);
    expect(
      outputConfigSchema.safeParse({
        universes: [{ universe: 1, outputs: [{ protocol: 'enttec', rateHz: 41 }] }],
      }).success,
    ).toBe(false);
  });

  it('converts timing to widget units and adds the input binding', () => {
    const base = { id: 'e', universe: 2, serialNumber: 'S', path: undefined } as const;
    expect(
      enttecSinkConfig({ ...base, breakUs: 120, mabUs: 16, rateHz: 30 }, { universe: 5 }),
    ).toEqual({
      universe: 2,
      serialNumber: 'S',
      maxRateHz: 30,
      params: { breakUnits: 11, mabUnits: 1, refreshRate: 30 },
      input: { universe: 5 },
    });
    expect(
      enttecSinkConfig(
        { ...base, breakUs: undefined, mabUs: undefined, rateHz: undefined },
        undefined,
      ),
    ).toEqual({ universe: 2, serialNumber: 'S' });
  });

  it('builds a sink per output whose messages carry the output id', async () => {
    const messages: unknown[] = [];
    const sinks = buildSinks(
      parse([{ universe: 1, outputs: [{ protocol: 'enttec', serialNumber: 'EN1' }] }]),
      { universeCount: 16, frameRateHz: 44, emit: (m) => messages.push(m) },
      [],
      { list: () => Promise.resolve([]) },
    );
    expect(sinks).toHaveLength(1);
    expect(sinks[0]).toBeInstanceOf(EnttecOutputSink);
    await sinks[0]?.open();
    try {
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      await sinks[0]?.close();
    }
    const status = messages.find((m) => (m as { kind?: string }).kind === 'enttec-status');
    expect(status).toMatchObject({
      kind: 'enttec-status',
      outputId: 'enttec-1',
      connected: false,
      serialNumber: 'EN1',
    });
    expect((status as { error: string }).error).toEqual(expect.any(String));
  });
});
