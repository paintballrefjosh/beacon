import { describe, expect, it } from 'vitest';
import { ENGINE_STATE, EngineRuntime, HEADER, STATS_WINDOW } from '../src/index.js';
import type { FrameInfo, OutputSink, WorkerToHost } from '../src/index.js';
import { heapGrowth } from './helpers.js';
import { cue, cuelist, program, slot, slotValues } from './program-helper.js';

class RecordingSink implements OutputSink {
  opened = false;
  closed = false;
  order: string[] = [];
  readonly dataRefs = new Set<Uint8Array>();
  readonly infoRefs = new Set<FrameInfo>();
  readonly dirtyHistory: number[] = [];
  sends = 0;
  failNextSend = false;
  open(): Promise<void> {
    this.opened = true;
    return Promise.resolve();
  }
  send(universe: number, data: Uint8Array): void {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new Error('send failed');
    }
    this.sends++;
    this.dataRefs.add(data);
    if (universe === 1) this.order.push('send');
  }
  frameEnd(info: FrameInfo): void {
    this.infoRefs.add(info);
    this.dirtyHistory.push(info.dirtyCount);
    this.order.push('frameEnd');
  }
  close(): Promise<void> {
    this.closed = true;
    return Promise.resolve();
  }
}

function setup(
  universeCount: number,
  sinks: OutputSink[] = [new RecordingSink()],
  post?: (message: WorkerToHost) => void,
  statsEveryFrames?: number,
) {
  const universes = new SharedArrayBuffer(universeCount * 512);
  const header = new SharedArrayBuffer(32);
  const posted: WorkerToHost[] = [];
  const runtime = new EngineRuntime({
    config: { universeCount, frameRateHz: 44, heartbeatEveryFrames: 11, spinMs: 1.5 },
    universes,
    header,
    sinks,
    post: post ?? ((m) => posted.push(m)),
    statsEveryFrames,
  });
  return { runtime, universes: new Uint8Array(universes), header: new Int32Array(header), posted };
}

describe('EngineRuntime', () => {
  it('runs pipeline -> sinks -> counter for each frame and sends every universe', () => {
    const sink = new RecordingSink();
    const { runtime, universes, header } = setup(3, [sink]);
    runtime.handle({ type: 'setChannel', universe: 3, channel: 1, value: 123 });

    runtime.runFrame(0, 0);
    expect(universes[2 * 512]).toBe(123);
    expect(Atomics.load(header, HEADER.FRAME_COUNTER)).toBe(1);
    expect(sink.sends).toBe(3);
    expect(sink.order).toEqual(['send', 'frameEnd']);
    expect(sink.dirtyHistory).toEqual([1]);

    // Nothing changed: still sent (continuous refresh), but not dirty.
    runtime.runFrame(22, 22);
    expect(sink.sends).toBe(6);
    expect(sink.dirtyHistory).toEqual([1, 0]);
    expect(Atomics.load(header, HEADER.FRAME_COUNTER)).toBe(2);
    expect(Atomics.load(header, HEADER.LAST_DIRTY_COUNT)).toBe(0);
  });

  it('applies restored state before the first frame', () => {
    const { runtime, universes } = setup(2);
    runtime.applyState({
      testChannels: [
        { universe: 1, channel: 1, value: 200 },
        { universe: 2, channel: 2, value: 50 },
      ],
      grandMaster: 0.5,
      blackout: false,
      program: program([slot({ key: 'f/Dimmer', address: 5 })], []),
      cuelists: [],
      masters: [],
      programmer: null,
      parked: slotValues({ 0: 1 }),
      programmerEffects: [],
      tempo: { bpm: 120, beatPhase: 0 },
    });
    runtime.runFrame(0, 0);
    expect(universes[0]).toBe(200);
    expect(universes[512 + 1]).toBe(50);
    expect(universes[4]).toBe(128); // parked 1.0 x Grand Master 0.5
  });

  it('routes playback messages: slot buffer, playback state, cue events and notices', () => {
    const { runtime, universes, posted } = setup(1);
    runtime.handle({
      type: 'loadProgram',
      program: program(
        [slot({ key: 'f/Dimmer', address: 3 })],
        [cuelist('L', [cue('c1', { 0: 1 })])],
      ),
    });
    runtime.handle({ type: 'go', cuelistId: 'L' });
    runtime.handle({ type: 'go', cuelistId: 'missing' });
    runtime.runFrame(100, 100);
    expect(universes[2]).toBe(255);
    const types = posted.map((m) => m.type);
    expect(types).toContain('slotBuffer');
    expect(types).toContain('playback');
    expect(
      posted.filter((m) => m.type === 'cueEvent').map((m) => m.type === 'cueEvent' && m.kind),
    ).toEqual(['started', 'completed']);
    const buffer = posted.find((m) => m.type === 'slotBuffer');
    expect(buffer?.type === 'slotBuffer' && buffer.buffer instanceof SharedArrayBuffer).toBe(true);
    expect(buffer?.type === 'slotBuffer' && new Float32Array(buffer.buffer)[0]).toBe(1);
    expect(
      posted.some((m) => m.type === 'error' && !m.fatal && /unknown cuelist/.test(m.message)),
    ).toBe(true);

    runtime.handle({ type: 'release', cuelistId: 'L', timeSec: 0 });
    runtime.runFrame(120, 120);
    expect(universes[2]).toBe(0);
    runtime.handle({ type: 'setProgrammer', values: slotValues({ 0: 1 }), fadeSec: 0 });
    runtime.handle({ type: 'setParked', values: slotValues({ 0: 0.5 }) });
    runtime.handle({ type: 'setCuelistMaster', cuelistId: 'L', level: 0.5 });
    runtime.runFrame(140, 140);
    expect(universes[2]).toBe(128);
    runtime.handle({ type: 'setParked', values: slotValues({}) });
    runtime.handle({ type: 'clearProgrammer', fadeSec: 0 });
    runtime.handle({ type: 'jump', cuelistId: 'L', cueIndex: 0 });
    runtime.handle({ type: 'back', cuelistId: 'L' });
    runtime.handle({ type: 'releaseAll', timeSec: 0 });
    runtime.runFrame(160, 160);
    expect(universes[2]).toBe(0);
  });

  it('opens sinks, runs, then closes them on stop and updates the state flag', async () => {
    const sink = new RecordingSink();
    const { runtime, header } = setup(1, [sink]);
    await runtime.open();
    expect(sink.opened).toBe(true);
    runtime.start();
    expect(Atomics.load(header, HEADER.STATE)).toBe(ENGINE_STATE.RUNNING);
    await runtime.stop();
    expect(sink.closed).toBe(true);
    expect(Atomics.load(header, HEADER.STATE)).toBe(ENGINE_STATE.IDLE);
  });

  it('closes already-opened sinks when a later sink fails to open', async () => {
    const good = new RecordingSink();
    const bad = new RecordingSink();
    bad.open = () => Promise.reject(new Error('no device'));
    const { runtime } = setup(1, [good, bad]);
    await expect(runtime.open()).rejects.toThrow('no device');
    expect(good.closed).toBe(true);
  });

  it('survives a throwing sink: counts the error, keeps producing frames, reports it', () => {
    const sink = new RecordingSink();
    const { runtime, header, posted } = setup(1, [sink]);
    sink.failNextSend = true;
    for (let i = 0; i < 44; i++) runtime.runFrame(i, i);
    expect(Atomics.load(header, HEADER.FRAME_COUNTER)).toBe(44);
    const stats = posted.find((m) => m.type === 'stats');
    expect(stats?.type === 'stats' && stats.stats.sinkErrors).toBe(1);
    expect(posted.some((m) => m.type === 'error' && !m.fatal)).toBe(true);
  });

  it('posts heartbeats and stats at a low rate, never per frame', () => {
    const { runtime, posted } = setup(1);
    for (let i = 0; i < 88; i++) runtime.runFrame(i, i);
    const heartbeats = posted.filter((m) => m.type === 'heartbeat');
    const stats = posted.filter((m) => m.type === 'stats');
    expect(heartbeats.length).toBe(8);
    expect(stats.length).toBe(2);
    expect(posted.length).toBeLessThan(88 / 4);
  });

  it('reuses the same buffers and objects every frame (no per-frame allocation)', () => {
    const sink = new RecordingSink();
    const { runtime } = setup(8, [sink]);
    for (let i = 0; i < 100; i++) runtime.runFrame(i, i);
    // 8 universes -> exactly 8 distinct data views and 1 FrameInfo, however many frames ran.
    expect(sink.dataRefs.size).toBe(8);
    expect(sink.infoRefs.size).toBe(1);

    // Clear the sink's own bookkeeping so only the engine path is measured.
    const quiet: OutputSink = {
      open: () => Promise.resolve(),
      send: () => {},
      frameEnd: () => {},
      close: () => Promise.resolve(),
    };
    const quietRun = setup(8, [quiet], () => {}, 1_000_000).runtime;
    quietRun.pipeline.state.setTestChannel(1, 1, 10);
    for (let i = 0; i < 4000; i++) quietRun.runFrame(i, i); // warm up (JIT)
    const grown = heapGrowth(() => {
      for (let i = 0; i < 2 * STATS_WINDOW + 5000; i++) {
        quietRun.pipeline.state.grandMaster = (i % 10) / 10;
        quietRun.runFrame(i, i);
      }
    });
    // Stats snapshots (disabled here) allocate by design; per-frame garbage would be MBs.
    // What remains is V8 boxing the doubles returned by performance.now() (~60 B/frame). Any
    // per-universe object (a subarray view is >= 48 B each, 8 per frame) would exceed 2.5 MB.
    expect(grown).toBeLessThan(1024 * 1024);
  });
});
