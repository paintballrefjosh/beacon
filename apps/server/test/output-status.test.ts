import { outputConfigSchema, readOutputStatus } from '@beacon/core';
import type { OutputConfig } from '@beacon/core';
import { SacnReceiver } from '@beacon/protocols';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeEngine } from '../src/engine/fake-engine.js';
import { STALE_AFTER_MS, transportStatus, usbStatus } from '../src/engine/output-status.js';
import type { OutputSample, StatusContext } from '../src/engine/output-status.js';
import { RealEngine } from '../src/engine/real-engine.js';
import { disposeAll, onDispose } from './helpers.js';

afterEach(disposeAll);

const NOW = 1_000_000;
const ctx = (extra: Partial<StatusContext> = {}): StatusContext => ({
  running: true,
  startError: null,
  now: NOW,
  ...extra,
});

/** A sample taken `agoMs` before NOW. */
const sample = (agoMs: number, extra: Partial<OutputSample> = {}): OutputSample => ({
  packetsSent: 0,
  errors: 0,
  frames: 0,
  lastError: null,
  at: NOW - agoMs,
  ...extra,
});

describe('transportStatus', () => {
  it('has nothing to say when no transport of that kind is configured', () => {
    expect(transportStatus('artnet', 0, [], ctx())).toBeNull();
  });

  it('measures frames and packets per second from the latest two reports', () => {
    // 2 universes at 44 fps: 88 packets per second, 44 frames per second.
    const status = transportStatus(
      'artnet',
      1,
      [
        {
          prev: sample(2000, { packetsSent: 1000, frames: 500 }),
          cur: sample(1000, { packetsSent: 1088, frames: 544 }),
        },
      ],
      ctx(),
    );
    expect(status).toEqual({
      kind: 'artnet',
      count: 1,
      state: 'sending',
      fps: 44,
      pps: 88,
      error: null,
    });
  });

  it('adds up transports of one kind and reports the fastest frame rate', () => {
    const status = transportStatus(
      'sacn',
      2,
      [
        {
          prev: sample(1000, { packetsSent: 0, frames: 0 }),
          cur: sample(0, { packetsSent: 44, frames: 44 }),
        },
        {
          prev: sample(1000, { packetsSent: 0, frames: 0 }),
          cur: sample(0, { packetsSent: 88, frames: 44 }),
        },
      ],
      ctx(),
    );
    expect(status).toMatchObject({ state: 'sending', count: 2, fps: 44, pps: 132 });
  });

  it('is idle until a rate can be measured, then once the reports stop', () => {
    expect(transportStatus('sacn', 1, [{}], ctx())).toMatchObject({ state: 'idle', fps: null });
    expect(
      transportStatus('sacn', 1, [{ cur: sample(100, { packetsSent: 40, frames: 40 }) }], ctx()),
    ).toMatchObject({ state: 'idle' });
    const quiet = {
      prev: sample(STALE_AFTER_MS + 2000, { packetsSent: 0, frames: 0 }),
      cur: sample(STALE_AFTER_MS + 1000, { packetsSent: 44, frames: 44 }),
    };
    expect(transportStatus('sacn', 1, [quiet], ctx())).toMatchObject({ state: 'idle' });
  });

  it('is idle when nothing goes out although frames run (no universe routed)', () => {
    const status = transportStatus(
      'artnet',
      1,
      [{ prev: sample(1000, { frames: 0 }), cur: sample(0, { frames: 44 }) }],
      ctx(),
    );
    expect(status).toMatchObject({ state: 'idle', pps: null });
  });

  it('is an error while send failures grow, and sending again once they stop', () => {
    const failing = {
      prev: sample(1000, { packetsSent: 100, errors: 2, frames: 100 }),
      cur: sample(0, { packetsSent: 100, errors: 46, frames: 144, lastError: 'ENETUNREACH' }),
    };
    expect(transportStatus('artnet', 1, [failing], ctx())).toMatchObject({
      state: 'error',
      error: 'ENETUNREACH',
    });
    // The error counter is cumulative: an old error does not keep the output red.
    const recovered = {
      prev: failing.cur,
      cur: sample(-1000, { packetsSent: 188, errors: 46, frames: 188, lastError: 'ENETUNREACH' }),
    };
    expect(transportStatus('artnet', 1, [recovered], ctx({ now: NOW + 1000 }))).toMatchObject({
      state: 'sending',
      error: null,
    });
  });

  it('reports the engine failing to start as an error, and a stopped engine as idle', () => {
    const readings = [
      {
        prev: sample(1000, { packetsSent: 0, frames: 0 }),
        cur: sample(0, { packetsSent: 44, frames: 44 }),
      },
    ];
    expect(transportStatus('sacn', 1, readings, ctx({ startError: 'bind failed' }))).toMatchObject({
      state: 'error',
      error: 'bind failed',
    });
    expect(transportStatus('sacn', 1, readings, ctx({ running: false }))).toMatchObject({
      state: 'idle',
    });
  });
});

describe('usbStatus', () => {
  it('has nothing to say without a widget', () => {
    expect(usbStatus([], ctx())).toBeNull();
  });

  it('is sending while every widget is connected and the engine runs', () => {
    const status = usbStatus([{ connected: true, error: null }], ctx());
    expect(status).toEqual({
      kind: 'usb',
      count: 1,
      state: 'sending',
      fps: null,
      pps: null,
      error: null,
    });
    expect(usbStatus([{ connected: true, error: null }], ctx({ running: false }))).toMatchObject({
      state: 'idle',
    });
  });

  it('is an error when a widget is not connected, with the reason', () => {
    expect(
      usbStatus(
        [
          { connected: true, error: null },
          { connected: false, error: 'Port /dev/ttyUSB0 is busy' },
        ],
        ctx(),
      ),
    ).toMatchObject({ count: 2, state: 'error', error: 'Port /dev/ttyUSB0 is busy' });
    expect(usbStatus([{ connected: false, error: null }], ctx())).toMatchObject({
      state: 'error',
      error: 'Not connected',
    });
  });
});

const sacnTo = (port: number): OutputConfig =>
  outputConfigSchema.parse({
    universes: [
      {
        universe: 1,
        outputs: [{ protocol: 'sacn', mode: 'unicast', unicastAddresses: ['127.0.0.1'], port }],
      },
    ],
  });

async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 12_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('RealEngine output status', () => {
  it('reports sACN as sending at the engine frame rate, in engine.stats too', async () => {
    const receiver = new SacnReceiver({ port: 0, bindAddress: '127.0.0.1' });
    await receiver.open();
    onDispose(() => receiver.close());
    const engine = new RealEngine();
    onDispose(() => engine.stop());
    expect(engine.outputStatus()).toEqual([]);
    await engine.start(sacnTo(receiver.port));
    await waitUntil(
      () => engine.outputStatus().find((o) => o.kind === 'sacn')?.state === 'sending',
      'sACN to be sending',
    );
    const sacn = engine.outputStatus().find((o) => o.kind === 'sacn');
    expect(sacn).toMatchObject({ kind: 'sacn', count: 1, state: 'sending', error: null });
    // 44 frames per second, one packet per frame (one universe), give or take a report.
    expect(sacn?.fps).toBeGreaterThan(30);
    expect(sacn?.fps).toBeLessThan(50);
    expect(sacn?.pps).toBeGreaterThan(30);
    // Only what is configured is listed, and the stats payload carries it as flat scalars.
    expect(engine.outputStatus().map((o) => o.kind)).toEqual(['sacn']);
    expect(readOutputStatus(engine.stats())).toEqual(engine.outputStatus());
  });

  it('reports a configured output as an error when the engine could not start', async () => {
    const engine = new RealEngine();
    onDispose(() => engine.stop());
    await engine
      .start(
        outputConfigSchema.parse({
          universes: [{ universe: 1, outputs: [{ protocol: 'sacn', interface: '203.0.113.7' }] }],
        }),
      )
      .catch(() => undefined);
    const sacn = engine.outputStatus().find((o) => o.kind === 'sacn');
    expect(sacn?.state).toBe('error');
    expect(sacn?.error).toBeTruthy();
  });
});

describe('FakeEngine output status', () => {
  it('reports each configured kind as sending, with overrides for tests', async () => {
    const engine = new FakeEngine();
    expect(engine.outputStatus()).toEqual([]);
    await engine.start(
      outputConfigSchema.parse({
        universes: [
          { universe: 1, outputs: [{ protocol: 'sacn' }, { protocol: 'artnet' }] },
          { universe: 2, outputs: [{ protocol: 'sacn' }] },
        ],
      }),
    );
    const status = engine.outputStatus();
    expect(status.map((o) => [o.kind, o.state])).toEqual([
      ['artnet', 'sending'],
      ['sacn', 'sending'],
    ]);
    engine.outputOverrides.set('artnet', { state: 'error', error: 'No route to host' });
    const stats = engine.stats();
    expect(readOutputStatus(stats).find((o) => o.kind === 'artnet')).toMatchObject({
      state: 'error',
      error: 'No route to host',
    });
  });
});
