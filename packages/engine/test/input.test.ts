import { afterEach, describe, expect, it } from 'vitest';
import { EngineHost, EngineRuntime, Pipeline } from '../src/index.js';
import type { InputEvent, InputLayerConfig, OutputSink, WorkerToHost } from '../src/index.js';
import { createMemoryHost, waitFor } from './helpers.js';
import { program, slot, slotValues } from './program-helper.js';

/**
 * Pipeline with Beacon's own look driven by parked values (absolute, no fades):
 * u1 ch1 = dimmer slot 0 (intensity), ch2 = colour slot 1 (not intensity), ch3 = dimmer slot 2.
 */
function rig(config?: InputLayerConfig, events?: InputEvent[]): Pipeline {
  const p = new Pipeline(2, undefined, undefined, {
    ...(config ? { config } : {}),
    ...(events ? { onEvent: (e: InputEvent) => events.push(e) } : {}),
  });
  p.state.playback.loadProgram(
    program(
      [
        slot({ key: 'f1/Dimmer', address: 1 }),
        slot({ key: 'f1/ColorAdd_R', address: 2 }),
        slot({ key: 'f2/Dimmer', address: 3 }),
      ],
      [],
    ),
  );
  return p;
}

const bytes = (...v: number[]): Uint8Array => Uint8Array.from(v);
const out = (p: Pipeline, n = 3): number[] => Array.from(p.state.output.subarray(0, n));

describe('InputLayer: pipeline position', () => {
  it('runs after encode and before testLayer', () => {
    const names = new Pipeline(1).stages.map((s) => s.name);
    expect(names.slice(-3)).toEqual(['encode', 'input', 'testLayer']);
  });

  it('does nothing without sources', () => {
    const p = rig();
    p.state.playback.setParked(slotValues({ 0: 1 }));
    p.run(0);
    expect(out(p)).toEqual([255, 0, 0]);
    expect(p.state.frameSource).toBe(p.state.base);
  });

  it('never modifies Beacon base: removing the source restores Beacon exactly', () => {
    const p = rig();
    p.state.playback.setParked(slotValues({ 0: 0.2 })); // 51
    p.run(0);
    p.state.input.set('console', 1, bytes(200, 90), { mode: 'htp' });
    p.run(23);
    expect(out(p)).toEqual([200, 90, 0]);
    expect(p.state.base[0]).toBe(51);
    p.state.input.clear('console');
    p.run(46);
    expect(out(p)).toEqual([51, 0, 0]);
  });

  it('lets raw test channels win over external input', () => {
    const p = rig();
    p.state.input.set('console', 1, bytes(200), { mode: 'priority', priority: 150 });
    p.state.setTestChannel(1, 1, 9);
    p.run(0);
    expect(p.state.output[0]).toBe(9);
  });

  it('keeps dirty tracking correct while input is active', () => {
    const p = rig();
    p.state.input.set('console', 2, bytes(10), { mode: 'htp' });
    p.run(0);
    expect(p.state.dirty[0]).toBe(0);
    expect(p.state.dirty[1]).toBe(1);
    p.run(23);
    expect(p.state.dirtyCount).toBe(0);
    p.state.input.set('console', 2, bytes(11), { mode: 'htp' });
    p.run(46);
    expect(p.state.dirtyCount).toBe(1);
  });
});

describe('InputLayer: htp', () => {
  it('takes the larger of Beacon and input per channel, only over the source length', () => {
    const p = rig();
    p.state.playback.setParked(slotValues({ 0: 100 / 255, 1: 0.5, 2: 0.25 }));
    p.state.input.set('c', 1, bytes(50, 200), { mode: 'htp' });
    p.run(0);
    expect(out(p)).toEqual([100, 200, 64]); // ch3 beyond the 2 slots sent: Beacon only
  });
});

describe('InputLayer: priority', () => {
  it('replaces Beacon above its priority, yields below, merges HTP when equal', () => {
    const p = rig({ beaconPriority: 100 });
    p.state.playback.setParked(slotValues({ 0: 100 / 255, 1: 100 / 255 }));
    const layer = p.state.input;

    layer.set('c', 1, bytes(30, 150), { mode: 'priority', priority: 120 });
    p.run(0);
    expect(out(p, 2)).toEqual([30, 150]); // replaces, even lowering ch1

    layer.set('c', 1, bytes(30, 150), { mode: 'priority', priority: 80 });
    p.run(23);
    expect(out(p, 2)).toEqual([100, 100]);

    layer.set('c', 1, bytes(30, 150), { mode: 'priority', priority: 100 });
    p.run(46);
    expect(out(p, 2)).toEqual([100, 150]);
  });

  it('applies several sources in ascending priority order', () => {
    const p = rig();
    const layer = p.state.input;
    layer.set('hi', 1, bytes(10), { mode: 'priority', priority: 150 });
    layer.set('lo', 1, bytes(77), { mode: 'priority', priority: 120 });
    p.run(0);
    expect(p.state.output[0]).toBe(10); // 120 applied first, 150 replaces it
    layer.set('lo', 1, bytes(77), { mode: 'priority', priority: 190 }); // priority change re-sorts
    p.run(23);
    expect(p.state.output[0]).toBe(77);
  });
});

describe('InputLayer: ltp', () => {
  it('hands a channel to whoever changed it last', () => {
    const p = rig();
    const layer = p.state.input;
    p.state.playback.setParked(slotValues({ 1: 100 / 255 }));
    p.run(0); // Beacon ch2 = 100

    // A console connecting at zero does not blank Beacon; non-zero channels take over.
    layer.set('c', 1, bytes(0, 0, 40), { mode: 'ltp' });
    p.run(23);
    expect(out(p)).toEqual([0, 100, 40]);

    // The console moves ch2: it takes the channel.
    layer.set('c', 1, bytes(0, 60, 40), { mode: 'ltp' });
    p.run(46);
    expect(p.state.output[1]).toBe(60);

    // Beacon changes ch2: Beacon takes it back, the (unchanged) console value stays out.
    p.state.playback.setParked(slotValues({ 1: 200 / 255 }));
    p.run(69);
    layer.set('c', 1, bytes(0, 60, 40), { mode: 'ltp' });
    p.run(92);
    expect(p.state.output[1]).toBe(200);
    // ch3 was never touched by Beacon, so the console still owns it.
    expect(p.state.output[2]).toBe(40);

    // The console moves ch2 again.
    layer.set('c', 1, bytes(0, 61, 40), { mode: 'ltp' });
    p.run(115);
    expect(p.state.output[1]).toBe(61);
  });

  it('does not let a zero-level first frame override Beacon', () => {
    const p = rig();
    p.state.playback.setParked(slotValues({ 0: 1 }));
    p.state.input.set('c', 1, bytes(0, 0, 0), { mode: 'ltp' });
    p.run(0);
    expect(p.state.output[0]).toBe(255);
  });
});

describe('InputLayer: timeout and release', () => {
  it('snaps a silent source away after timeoutMs and reports it', () => {
    const events: InputEvent[] = [];
    const p = rig({ timeoutMs: 1000 }, events);
    p.state.input.set('c', 1, bytes(200), { mode: 'htp' });
    p.run(0);
    expect(events).toEqual([{ kind: 'active', sourceId: 'c', universe: 1 }]);
    p.run(999);
    expect(p.state.output[0]).toBe(200);
    p.run(1000);
    expect(p.state.output[0]).toBe(0);
    expect(events[1]).toEqual({ kind: 'lost', sourceId: 'c', universe: 1 });
    expect(p.state.input.activeCount).toBe(0);
  });

  it('refreshing data keeps the source alive; per-source timeout overrides the default', () => {
    const p = rig({ timeoutMs: 1000 });
    p.state.input.set('c', 1, bytes(5), { mode: 'htp', timeoutMs: 100 });
    for (let t = 0; t < 1000; t += 50) {
      p.state.input.set('c', 1, bytes(5), { mode: 'htp', timeoutMs: 100 });
      p.run(t);
    }
    expect(p.state.output[0]).toBe(5);
    p.run(1100);
    expect(p.state.output[0]).toBe(0);
  });

  it('fades a lost source out over fadeMs and restores it when data returns', () => {
    const p = rig({ timeoutMs: 100, release: 'fade', fadeMs: 1000 });
    p.state.input.set('c', 1, bytes(200), { mode: 'htp' });
    p.run(0);
    p.run(100); // timeout: fade starts at level 1
    expect(p.state.output[0]).toBe(200);
    p.run(600);
    expect(p.state.output[0]).toBe(100);
    p.run(1099);
    expect(p.state.output[0]).toBeLessThanOrEqual(1);
    p.run(1100);
    expect(p.state.output[0]).toBe(0);
    expect(p.state.input.activeCount).toBe(0);

    p.state.input.set('c', 1, bytes(200), { mode: 'htp' });
    p.run(1200);
    p.run(1300); // fading again
    p.state.input.set('c', 1, bytes(200), { mode: 'htp' });
    p.run(1400);
    expect(p.state.output[0]).toBe(200); // restored at full level
  });

  it('fades toward Beacon, not toward zero, in priority mode', () => {
    const p = rig({ timeoutMs: 10, release: 'fade', fadeMs: 100 });
    p.state.playback.setParked(slotValues({ 0: 100 / 255 }));
    p.state.input.set('c', 1, bytes(200), { mode: 'priority', priority: 150 });
    p.run(0);
    expect(p.state.output[0]).toBe(200);
    p.run(10);
    p.run(60); // halfway: halfway between 200 and Beacon's 100
    expect(p.state.output[0]).toBe(150);
  });

  it('clear() drops one universe or the whole source', () => {
    const p = rig();
    const layer = p.state.input;
    layer.set('c', 1, bytes(10), { mode: 'htp' });
    layer.set('c', 2, bytes(20), { mode: 'htp' });
    layer.set('d', 1, bytes(30), { mode: 'htp' });
    layer.clear('c', 2);
    expect(layer.activeCount).toBe(2);
    layer.clear('c');
    expect(layer.activeCount).toBe(1);
    layer.clearAll();
    expect(layer.activeCount).toBe(0);
    p.run(0);
    expect(out(p)).toEqual([0, 0, 0]);
  });

  it('reuses released entries and enforces maxSources', () => {
    const p = rig({ maxSources: 2 });
    const layer = p.state.input;
    layer.set('a', 1, bytes(1), { mode: 'htp' });
    layer.set('b', 1, bytes(2), { mode: 'htp' });
    expect(() => layer.set('c', 1, bytes(3), { mode: 'htp' })).toThrow(RangeError);
    layer.clear('a');
    expect(layer.pooledCount).toBe(1);
    layer.set('c', 1, bytes(3), { mode: 'htp' });
    expect(layer.pooledCount).toBe(0);
    expect(layer.read('c', 1)?.data[0]).toBe(3);
  });

  it('validates its arguments', () => {
    const p = rig();
    const layer = p.state.input;
    expect(() => layer.set('a', 3, bytes(1), { mode: 'htp' })).toThrow(RangeError);
    expect(() => layer.set('a', 1, bytes(), { mode: 'htp' })).toThrow(RangeError);
    expect(() => layer.set('a', 1, bytes(1), { mode: 'nope' as 'htp' })).toThrow(TypeError);
    expect(() => layer.set('a', 1, bytes(1), { mode: 'htp', priority: 201 })).toThrow(RangeError);
    expect(() => layer.set('a', 1, bytes(1), { mode: 'htp', timeoutMs: 0 })).toThrow(RangeError);
  });
});

describe('InputLayer: masters option', () => {
  function withMasters(applyMasters: 'none' | 'intensity' | 'all') {
    const p = rig({ applyMasters });
    p.state.input.set('c', 1, bytes(200, 200), { mode: 'priority', priority: 150 });
    p.state.grandMaster = 0.5;
    p.run(0);
    return p;
  }

  it('does not scale the feed by default', () => {
    const p = withMasters('none');
    expect(out(p, 2)).toEqual([200, 200]);
    p.state.blackout = true;
    p.run(23);
    expect(out(p, 2)).toEqual([200, 200]);
  });

  it('scales only the channels Beacon knows as intensity with applyMasters: intensity', () => {
    const p = withMasters('intensity');
    expect(out(p, 2)).toEqual([100, 200]); // ch1 is a dimmer, ch2 a colour channel
    p.state.blackout = true;
    p.run(23);
    expect(out(p, 2)).toEqual([0, 200]);
  });

  it('scales every covered channel with applyMasters: all, and per source overrides the layer', () => {
    const p = withMasters('all');
    expect(out(p, 2)).toEqual([100, 100]);
    p.state.input.set('c', 1, bytes(200, 200), {
      mode: 'priority',
      priority: 150,
      applyMasters: 'none',
    });
    p.run(23);
    expect(out(p, 2)).toEqual([200, 200]);
  });

  it('follows a newly loaded program', () => {
    const p = withMasters('intensity');
    p.state.playback.loadProgram(
      program(
        [slot({ key: 'x/Dimmer', address: 2 }), slot({ key: 'x/ColorAdd_R', address: 1 })],
        [],
      ),
    );
    p.run(23);
    expect(out(p, 2)).toEqual([200, 100]);
  });
});

describe('EngineRuntime: input messages', () => {
  it('applies setInput / clearInput, reports events and forwards sink commands', () => {
    const commands: unknown[] = [];
    const sink: OutputSink = {
      open: () => Promise.resolve(),
      send: () => {},
      onCommand: (payload) => {
        commands.push(payload);
      },
      close: () => Promise.resolve(),
    };
    const universes = new SharedArrayBuffer(2 * 512);
    const posted: WorkerToHost[] = [];
    const runtime = new EngineRuntime({
      config: {
        universeCount: 2,
        frameRateHz: 44,
        heartbeatEveryFrames: 11,
        spinMs: 1.5,
        input: { timeoutMs: 500 },
      },
      universes,
      header: new SharedArrayBuffer(32),
      sinks: [sink],
      post: (m) => posted.push(m),
    });
    const view = new Uint8Array(universes);
    const data = new Uint8Array(512);
    data[0] = 77;
    runtime.handle({
      type: 'setInput',
      sourceId: 'console',
      universe: 2,
      data,
      length: 4,
      opts: { mode: 'htp' },
    });
    runtime.runFrame(0, 0);
    expect(view[512]).toBe(77);
    expect(posted).toContainEqual({
      type: 'input',
      kind: 'active',
      sourceId: 'console',
      universe: 2,
    });

    runtime.runFrame(600, 600);
    expect(view[512]).toBe(0);
    expect(posted).toContainEqual({
      type: 'input',
      kind: 'lost',
      sourceId: 'console',
      universe: 2,
    });

    runtime.handle({ type: 'sinkCommand', payload: { kind: 'x' } });
    expect(commands).toEqual([{ kind: 'x' }]);

    runtime.handle({
      type: 'setInput',
      sourceId: 'console',
      universe: 2,
      data,
      length: 4,
      opts: { mode: 'htp' },
    });
    runtime.handle({ type: 'clearInput', sourceId: 'console' });
    runtime.runFrame(700, 700);
    expect(view[512]).toBe(0);
  });
});

describe('EngineHost: input (worker integration)', () => {
  const hosts: EngineHost[] = [];
  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((h) => h.stop()));
  });

  it('merges setInput into the output, exposes it, and releases it on timeout', async () => {
    const { host } = createMemoryHost({ universeCount: 2, input: { timeoutMs: 400 } });
    hosts.push(host);
    const events: InputEvent[] = [];
    host.on('input', (e) => events.push(e));
    await host.start();

    const frame = new Uint8Array(512);
    frame[4] = 123;
    host.setInput('console', 1, frame, { mode: 'htp' });
    await waitFor(() => host.getUniverse(1)[4] === 123, 5000, 'merged value');
    expect(host.getInputUniverse('console', 1)?.[4]).toBe(123);
    expect(host.getInputUniverse('console', 2)).toBeNull();
    expect(host.listInputs()).toMatchObject([{ sourceId: 'console', universe: 1, mode: 'htp' }]);

    await waitFor(() => host.getUniverse(1)[4] === 0, 5000, 'timeout release');
    await waitFor(() => events.some((e) => e.kind === 'lost'), 5000, 'lost event');
    expect(events[0]).toEqual({ kind: 'active', sourceId: 'console', universe: 1 });
    expect(host.getInputUniverse('console', 1)).toBeNull();

    host.setInput('console', 2, frame.subarray(0, 8), { mode: 'priority', priority: 150 });
    await waitFor(() => host.getUniverse(2)[4] === 123, 5000, 'second universe');
    host.clearInput('console');
    await waitFor(() => host.getUniverse(2)[4] === 0, 5000, 'cleared');
    expect(host.getInputUniverse('console', 2)).toBeNull();
    await host.stop();
  });

  it('re-applies live sources after a worker restart', async () => {
    const { host } = createMemoryHost({ universeCount: 1, input: { timeoutMs: 30_000 } });
    hosts.push(host);
    await host.start();
    const frame = new Uint8Array(512);
    frame[0] = 200;
    host.setInput('console', 1, frame, { mode: 'htp' });
    await waitFor(() => host.getUniverse(1)[0] === 200, 5000, 'value');
    const restarted = new Promise<void>((resolve) => host.on('restart', () => resolve()));
    host.injectFault('throw');
    await restarted;
    await waitFor(() => host.isRunning, 10_000, 'running again');
    await host.waitForFrames(3);
    expect(host.getUniverse(1)[0]).toBe(200);
    await host.stop();
  });

  it('rejects bad arguments', () => {
    const host = new EngineHost({ universeCount: 2 });
    expect(() => host.setInput('c', 3, bytes(1), { mode: 'htp' })).toThrow(RangeError);
    expect(() => host.setInput('', 1, bytes(1), { mode: 'htp' })).toThrow(TypeError);
    expect(() => host.setInput('c', 1, new Uint8Array(513), { mode: 'htp' })).toThrow(RangeError);
    expect(() => host.setInput('c', 1, bytes(1), { mode: 'x' as 'htp' })).toThrow(TypeError);
  });
});
