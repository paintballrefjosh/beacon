import { BeaconError, DEFAULT_OUTPUT_CONFIG, outputConfigSchema } from '@beacon/core';
import type { OutputConfig, PlaybackProgram, ProgramSlot } from '@beacon/core';
import { SacnReceiver } from '@beacon/protocols';
import { afterEach, describe, expect, it } from 'vitest';
import type { EngineFacadeEvent } from '../src/engine/facade.js';
import { RealEngine } from '../src/engine/real-engine.js';
import { disposeAll, onDispose } from './helpers.js';

afterEach(disposeAll);

const FAULTY = new URL('./fixtures/faulty-sink.ts', import.meta.url);
const empty = (extra: object = {}): OutputConfig =>
  outputConfigSchema.parse({ universes: [], ...extra });

/** A configuration whose only output cannot bind (TEST-NET-3 is not a local address). */
const unbindable = (): OutputConfig =>
  outputConfigSchema.parse({
    universes: [{ universe: 1, outputs: [{ protocol: 'sacn', interface: '203.0.113.7' }] }],
  });

async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function newEngine(options?: ConstructorParameters<typeof RealEngine>[0]): RealEngine {
  const engine = new RealEngine(options);
  onDispose(() => engine.stop());
  return engine;
}

describe('RealEngine', () => {
  it('maps EngineHost stats to flat JSON scalars', async () => {
    const engine = newEngine();
    await engine.start(empty());
    await waitUntil(() => (engine.stats()['frames'] as number) > 3, 'a few frames');
    const stats = engine.stats();
    expect(stats).toMatchObject({
      engine: 'real',
      running: true,
      startError: null,
      universeCount: 16,
      frameRateHz: 44,
      restarts: 0,
      grandMaster: 1,
      blackout: false,
      channelOverrides: 0,
      packetsSent: 0,
    });
    for (const value of Object.values(stats)) {
      expect(['number', 'string', 'boolean'].includes(typeof value) || value === null).toBe(true);
    }
    expect(JSON.parse(JSON.stringify(stats))).toEqual(stats);
  });

  it('returns universe copies and validates universe numbers', async () => {
    const engine = newEngine();
    await engine.start(empty());
    engine.setChannel(2, 7, 99);
    await waitUntil(() => engine.getUniverse(2)[6] === 99, 'channel value');
    const a = engine.getUniverse(2);
    expect(a).toHaveLength(512);
    expect(a.buffer).not.toBeInstanceOf(SharedArrayBuffer);
    a[6] = 0;
    expect(engine.getUniverse(2)[6]).toBe(99);

    // Unknown universes read as silence; writing to one is a validation error.
    expect(engine.getUniverse(17)).toEqual(new Uint8Array(512));
    expect(engine.getUniverse(0)).toEqual(new Uint8Array(512));
    expect(() => engine.setChannel(17, 1, 1)).toThrow(BeaconError);
    expect(() => engine.setChannel(17, 1, 1)).toThrow(/universes 1 to 16/);
  });

  it('provides universes up to the highest configured one', async () => {
    const engine = newEngine();
    await engine.start(outputConfigSchema.parse({ universes: [{ universe: 40, outputs: [] }] }));
    expect(engine.stats()['universeCount']).toBe(40);
    engine.setChannel(40, 1, 5);
    await waitUntil(() => engine.getUniverse(40)[0] === 5, 'universe 40');
  });

  it('keeps test channels, Grand Master and Blackout across a reconfiguration', async () => {
    const engine = newEngine();
    await engine.start(empty());
    engine.setChannel(1, 1, 200);
    engine.setChannel(16, 2, 50);
    engine.setGrandMaster(0.5);
    engine.setBlackout(true);
    await waitUntil(() => engine.getUniverse(1)[0] === 200, 'initial value');

    // A different universe count forces a brand new EngineHost.
    await engine.applyOutputConfig(
      outputConfigSchema.parse({ frameRateHz: 30, universes: [{ universe: 24, outputs: [] }] }),
    );
    expect(engine.stats()).toMatchObject({
      universeCount: 24,
      frameRateHz: 30,
      grandMaster: 0.5,
      blackout: true,
      channelOverrides: 2,
    });
    await waitUntil(() => engine.getUniverse(1)[0] === 200, 'value after reconfiguration');
    await waitUntil(() => engine.getUniverse(16)[1] === 50, 'second value after reconfiguration');
    engine.setChannel(1, 1, null);
    await waitUntil(() => engine.getUniverse(1)[0] === 0, 'released value');
  });

  it('keeps the previous configuration when the new one cannot start', async () => {
    const engine = newEngine();
    await engine.start(empty());
    engine.setChannel(1, 1, 10);
    const error = await engine.applyOutputConfig(unbindable()).catch((e: unknown) => e);
    expect(BeaconError.is(error) && error.code).toBe('CONFLICT');
    expect((error as BeaconError).message).toMatch(/could not apply/i);
    expect(engine.stats()).toMatchObject({ running: true, universeCount: 16 });
    engine.setChannel(1, 1, 11);
    await waitUntil(() => engine.getUniverse(1)[0] === 11, 'engine still controllable');
  });

  it('serialises overlapping applies and ends on the last one', async () => {
    const engine = newEngine();
    await engine.start(empty());
    const a = engine.applyOutputConfig(empty({ frameRateHz: 10 }));
    const b = engine.applyOutputConfig(empty({ frameRateHz: 20 }));
    const c = engine.applyOutputConfig(empty({ frameRateHz: 30 }));
    await Promise.all([a, b, c]);
    expect(engine.stats()['frameRateHz']).toBe(30);
  });

  it('survives a failed start: the API can fix it later', async () => {
    const engine = newEngine();
    await expect(engine.start(unbindable())).rejects.toThrow();
    expect(engine.stats()).toMatchObject({ running: false, universeCount: 0 });
    expect(engine.stats()['startError']).toEqual(expect.any(String));
    expect(engine.getUniverse(1)).toEqual(new Uint8Array(512));

    await engine.applyOutputConfig(empty());
    expect(engine.stats()).toMatchObject({ running: true, startError: null });
  });

  it('only records the configuration before start() and after stop()', async () => {
    const engine = new RealEngine();
    await engine.applyOutputConfig(DEFAULT_OUTPUT_CONFIG);
    expect(engine.stats()['running']).toBe(false);
    await engine.start(empty());
    expect(engine.stats()['running']).toBe(true);
    await engine.stop();
    expect(engine.stats()['running']).toBe(false);
    await engine.stop(); // idempotent
  });

  it('sends stream-terminated packets when it stops', async () => {
    const receiver = new SacnReceiver({ port: 0, bindAddress: '127.0.0.1' });
    await receiver.open();
    onDispose(() => receiver.close());
    let terminated = false;
    let packets = 0;
    receiver.on('data', (p) => {
      packets++;
      if (p.terminated) terminated = true;
    });
    const engine = newEngine();
    await engine.start(
      outputConfigSchema.parse({
        universes: [
          {
            universe: 1,
            outputs: [
              {
                protocol: 'sacn',
                mode: 'unicast',
                unicastAddresses: ['127.0.0.1'],
                port: receiver.port,
              },
            ],
          },
        ],
      }),
    );
    await waitUntil(() => packets > 2, 'sACN traffic');
    await engine.stop();
    await waitUntil(() => terminated, 'a stream-terminated packet');
  });

  it('forwards non-fatal sink errors as events', async () => {
    const events: EngineFacadeEvent[] = [];
    const engine = newEngine({ sinkModule: FAULTY });
    engine.onEvent((e) => events.push(e));
    await engine.start({ ...empty(), mode: 'throw' } as OutputConfig);
    await waitUntil(() => events.some((e) => e.type === 'error'), 'a sink error event', 10_000);
    expect(events.find((e) => e.type === 'error')).toMatchObject({
      type: 'error',
      fatal: false,
      message: expect.stringContaining('sink exploded') as string,
    });
  });

  it('forwards watchdog restarts as events', async () => {
    const events: EngineFacadeEvent[] = [];
    const engine = newEngine({ sinkModule: FAULTY });
    engine.onEvent((e) => events.push(e));
    await engine.start({ ...empty(), mode: 'exit' } as OutputConfig);
    await waitUntil(() => events.some((e) => e.type === 'restart'), 'a restart event', 10_000);
    expect(events.some((e) => e.type === 'error' && e.fatal)).toBe(true);
    expect(events.find((e) => e.type === 'restart')).toMatchObject({
      type: 'restart',
      restarts: 1,
    });
    expect(engine.stats()['restarts']).toBeGreaterThanOrEqual(1);
  });

  it('keeps the program, running cuelists, masters, programmer and parked values across a new host', async () => {
    const slot = (n: number): ProgramSlot => ({
      key: `f1/Slot${n}`,
      fixtureId: 'f1',
      attribute: n === 1 ? 'Dimmer' : `Other${n}`,
      category: n === 1 ? 'Intensity' : 'Beam',
      universe: 1,
      address: n,
      resolution: 8,
      default: 0,
      intensity: n === 1,
      snap: false,
      invert: false,
      offset: 0,
      curve: 0,
      scaledBy: -1,
    });
    const program: PlaybackProgram = {
      version: 7,
      slots: [slot(1), slot(2), slot(3)],
      settings: { backTimeSec: null, snapAt: 0 },
      cuelists: [
        {
          id: 'L1',
          number: 1,
          name: 'Main',
          priority: 0,
          intensityMerge: 'HTP',
          unrecordedFixtures: 'release',
          releaseTimeSec: 0,
          wrap: false,
          masterLevel: 1,
          cues: [
            {
              id: 'C1',
              number: '1',
              name: 'One',
              slots: Int32Array.from([0]),
              values: Float32Array.from([1]),
              timing: {
                fadeInSec: 0,
                delayInSec: 0,
                fadeOutSec: 0,
                delayOutSec: 0,
                byCategory: {},
                curve: 'linear',
              },
              trigger: { kind: 'go' },
              link: null,
              markEnabled: true,
              effects: [],
            },
          ],
        },
      ],
    };
    const engine = newEngine();
    const reported: (string | null)[] = [];
    engine.onPlayback(({ states }) => {
      for (const st of states) reported.push(st.activeCueId);
    });
    await engine.start(empty());
    engine.loadProgram(program);
    engine.go('L1');
    engine.setCuelistMaster('L1', 0.5);
    engine.setProgrammer({ slots: Int32Array.from([1]), values: Float32Array.from([1]) }, 0);
    engine.setParked({ slots: Int32Array.from([2]), values: Float32Array.from([0.4]) });
    await waitUntil(
      () => engine.getUniverse(1)[0] === 128 && engine.getUniverse(1)[1] === 255,
      'running state',
    );
    expect(engine.getUniverse(1)[2]).toBe(102);
    await waitUntil(() => reported.includes('C1'), 'a playback report');
    expect(engine.getSlotValues()?.programVersion).toBe(7);

    // A different universe count forces a brand new EngineHost: everything must come back.
    await engine.applyOutputConfig(
      outputConfigSchema.parse({ frameRateHz: 30, universes: [{ universe: 20, outputs: [] }] }),
    );
    await waitUntil(
      () =>
        engine.getUniverse(1)[0] === 128 &&
        engine.getUniverse(1)[1] === 255 &&
        engine.getUniverse(1)[2] === 102,
      'state restored on the new host',
    );
    await waitUntil(() => engine.getSlotValues()?.programVersion === 7, 'slot buffer');

    // Loading a program without the programmed slot drops it from the mirror.
    engine.loadProgram({ ...program, version: 8, slots: [slot(1), slot(3)] });
    engine.clearProgrammer(0);
    await waitUntil(() => engine.getUniverse(1)[1] === 0, 'programmer cleared');
  });
});
