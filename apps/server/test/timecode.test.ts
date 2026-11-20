import type {
  CuelistRecord,
  PlaybackState,
  ProgramDiagnostics,
  TimecodeSourceStatus,
  Surface,
} from '@beacon/core';
import { framesToTimecode, parseTimecodeFrames } from '@beacon/core';
import { encodeMtcFullFrame, generateMtc } from '@beacon/surfaces';
import type { MtcTimedMessage } from '@beacon/surfaces';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeMidiDriver } from '../src/surfaces/fake-midi-driver.js';
import { createToken, disposeAll, api, v1 } from './helpers.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';
import { TestSocket, closeSockets } from './ws-helpers.js';
import { sleep, waitUntil } from './surfaces-helpers.js';

afterEach(() => {
  closeSockets();
  return disposeAll();
});

const DEVICE = 'Beacon MTC Source';

interface TcHarness extends Harness {
  mono: { t: number };
  driver: FakeMidiDriver;
  poll: () => void;
  /** Move the fake clock to `ms` after the start and poll the generator once. */
  at: (ms: number) => void;
}

async function tcHarness(): Promise<TcHarness> {
  const mono = { t: 100_000 };
  const driver = new FakeMidiDriver([DEVICE]);
  const h = await harness({
    server: {
      port: 0,
      timecode: { monotonicNow: () => mono.t, pollMs: 0, publishIntervalMs: 5 },
      surfaces: { midiDriver: driver, manager: { feedbackIntervalMs: 5 } },
    },
  });
  const origin = mono.t;
  const poll = (): void => h.server.services.timecode.poll();
  return Object.assign(h, {
    mono,
    driver,
    poll,
    at: (ms: number) => {
      mono.t = origin + ms;
      poll();
    },
  });
}

/** A cuelist with cues numbered 1..n at the given frames (`HH:MM:SS:FF`). */
async function showWith(
  h: Harness,
  frames: string[],
  timecode: Record<string, unknown> = { enabled: true, source: 'internal' },
): Promise<CuelistRecord> {
  const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'TC', number: 1 });
  await h.ok('cuelist.update', { cuelistId: list.id, timecode });
  for (const frame of frames) {
    await h.ok('cue.create', { cuelistId: list.id, trigger: { kind: 'timecode', frame } });
  }
  h.server.services.program.ensureFresh();
  return list;
}

const playback = async (h: Harness) => {
  h.server.services.program.ensureFresh();
  return (await h.get<PlaybackState>('/playback')).body;
};
const activeCue = async (h: Harness): Promise<string | null | undefined> =>
  (await playback(h)).cuelists.find((l) => l.number === 1)?.activeCueNumber;
const settle = (): Promise<void> => sleep(25);

async function expectActive(h: Harness, cue: string | null): Promise<void> {
  const deadline = Date.now() + 3000;
  while ((await activeCue(h)) !== cue) {
    if (Date.now() > deadline) throw new Error(`expected cue ${cue}, got ${await activeCue(h)}`);
    await sleep(5);
  }
}

describe('internal generator: cue firing', () => {
  it('fires each cue at its frame (+-1 frame) while running forward', async () => {
    const h = await tcHarness();
    await showWith(h, ['00:00:01:00', '00:00:02:00', '00:00:04:00']);
    await h.ok('timecode.internal.start', { frame: '00:00:00:00', rate: 30 });
    h.at(0);
    h.at(966); // frame 28
    await settle();
    expect(await activeCue(h)).toBeNull();
    h.at(1000); // frame 30
    await expectActive(h, '1');
    h.at(1990); // frame 59
    await settle();
    expect(await activeCue(h)).toBe('1');
    h.at(2000); // frame 60
    await expectActive(h, '2');
    h.at(3999);
    await settle();
    expect(await activeCue(h)).toBe('2');
    h.at(4000);
    await expectActive(h, '3');
    // each cue fired exactly once
    const jumps = (
      h.server.services.engine as unknown as { playbackCalls: string[] }
    ).playbackCalls.filter((c) => c.startsWith('jump:'));
    expect(jumps).toHaveLength(3);
    // audited as the timecode surface actor
    const audit = h.server.services.system.audit.query({ command: 'cuelist.jump' });
    expect(audit.length).toBe(3);
    expect(audit[0]?.actor).toMatchObject({ kind: 'surface', id: 'timecode:internal' });
  });

  it('chases on a locate (also while stopped) and releases before the first cue', async () => {
    const h = await tcHarness();
    await showWith(h, ['00:00:01:00', '00:00:02:00', '00:00:04:00']);
    await h.ok('timecode.internal.locate', { frame: '00:00:02:15' });
    await expectActive(h, '2');
    await h.ok('timecode.internal.locate', { frame: '00:00:04:05' });
    await expectActive(h, '3');
    await h.ok('timecode.internal.locate', { frame: '00:00:00:10' });
    await expectActive(h, null);
    // starting mid-show chases too
    await h.ok('timecode.internal.start', { frame: '00:00:01:10' });
    await expectActive(h, '1');
  });

  it('trigger mode fires only on crossing, not on a locate', async () => {
    const h = await tcHarness();
    await showWith(h, ['00:00:01:00', '00:00:02:00'], {
      enabled: true,
      source: 'internal',
      followMode: 'trigger',
    });
    await h.ok('timecode.internal.locate', { frame: '00:00:01:15' });
    await settle();
    expect(await activeCue(h)).toBeNull();
    await h.ok('timecode.internal.start', {});
    h.at(0);
    h.at(500); // frame 15 + 15 = 30 -> 00:00:02:00
    await expectActive(h, '2');
  });

  it('applies the offset', async () => {
    const h = await tcHarness();
    await showWith(h, ['00:00:01:00'], {
      enabled: true,
      source: 'internal',
      offsetFrames: -108000,
    });
    await h.ok('timecode.internal.start', { frame: '01:00:00:00', rate: 30 });
    h.at(0);
    h.at(966);
    await settle();
    expect(await activeCue(h)).toBeNull();
    h.at(1000);
    await expectActive(h, '1');
  });

  it('stop fires nothing and keeps the position', async () => {
    const h = await tcHarness();
    await showWith(h, ['00:00:01:00', '00:00:02:00'], {
      enabled: true,
      source: 'internal',
      followMode: 'trigger',
    });
    await h.ok('timecode.internal.start', { frame: '00:00:00:00', rate: 30 });
    h.at(0);
    h.at(500);
    const stopped = await h.ok<TimecodeSourceStatus>('timecode.internal.stop', {});
    expect(stopped).toMatchObject({ running: false, timecode: '00:00:00:15', frames: 15 });
    h.at(5000);
    await settle();
    expect(await activeCue(h)).toBeNull();
    // resume from 00:00:00:15
    await h.ok('timecode.internal.start', {});
    h.at(5500);
    await expectActive(h, '1');
  });

  it('shared frames: the later cue wins and fires once; the compiler warns', async () => {
    const h = await tcHarness();
    await showWith(h, ['00:00:01:00', '00:00:01:00']);
    const diag = (await h.get<ProgramDiagnostics>('/program/diagnostics')).body;
    expect(diag.diagnostics.map((d) => d.message).join('\n')).toMatch(/shares timecode/);
    await h.ok('timecode.internal.start', { frame: '00:00:00:00', rate: 30 });
    h.at(0);
    h.at(1000);
    await expectActive(h, '2');
    const calls = (h.server.services.engine as unknown as { playbackCalls: string[] })
      .playbackCalls;
    expect(calls.filter((c) => c.startsWith('jump:'))).toHaveLength(1);
  });

  it('keeps timecode cues manually GO-able and warns only when timecode is off', async () => {
    const h = await tcHarness();
    const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'TC', number: 1 });
    await h.ok('cue.create', {
      cuelistId: list.id,
      trigger: { kind: 'timecode', frame: '00:00:01:00' },
    });
    h.server.services.program.ensureFresh();
    let diag = (await h.get<ProgramDiagnostics>('/program/diagnostics')).body;
    expect(diag.diagnostics.some((d) => /timecode is off/.test(d.message))).toBe(true);
    await h.ok('cuelist.update', {
      cuelistId: list.id,
      timecode: { enabled: true, source: 'internal' },
    });
    h.server.services.program.ensureFresh();
    diag = (await h.get<ProgramDiagnostics>('/program/diagnostics')).body;
    expect(diag.diagnostics).toHaveLength(0);
    await h.ok('cuelist.go', { cuelistId: list.id });
    await expectActive(h, '1');
  });
});

describe('commands and validation', () => {
  it('validates cuelist timecode settings and cue frames for the rate', async () => {
    const h = await tcHarness();
    const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'TC', number: 1 });
    const bad = await h.run('cuelist.update', {
      cuelistId: list.id,
      timecode: { enabled: true, source: 'internal', rate: 23.976 },
    });
    expect(bad.status).toBe(400);
    const updated = await h.ok<CuelistRecord>('cuelist.update', {
      cuelistId: list.id,
      timecode: { enabled: true, source: 'internal', rate: 24 },
    });
    expect(updated.timecode).toEqual({
      enabled: true,
      source: 'internal',
      rate: 24,
      followMode: 'chase',
    });
    const tooHigh = await h.run('cue.create', {
      cuelistId: list.id,
      trigger: { kind: 'timecode', frame: '00:00:00:24' },
    });
    expect(tooHigh.status).toBe(400);
    const fine = await h.run('cue.create', {
      cuelistId: list.id,
      trigger: { kind: 'timecode', frame: '00:00:00:23' },
    });
    expect(fine.status).toBe(200);
    const cleared = await h.ok<CuelistRecord>('cuelist.update', {
      cuelistId: list.id,
      timecode: null,
    });
    expect(cleared.timecode).toBeUndefined();
    const locate = await h.run('timecode.internal.locate', { frame: '00:00:00:99' });
    expect(locate.status).toBe(400);
  });

  it('GET /timecode lists the sources; the internal generator reports its state', async () => {
    const h = await tcHarness();
    let sources = (await h.get<TimecodeSourceStatus[]>('/timecode')).body;
    expect(sources).toEqual([
      {
        id: 'internal',
        kind: 'internal',
        name: 'Internal generator',
        running: false,
        timecode: '00:00:00:00',
        frames: 0,
        rate: 30,
        direction: null,
        lastAt: null,
      },
    ]);
    await h.ok('timecode.internal.start', { frame: '00:01:00;02', rate: 29.97 });
    h.at(0);
    sources = (await h.get<TimecodeSourceStatus[]>('/timecode')).body;
    expect(sources[0]).toMatchObject({
      running: true,
      timecode: '00:01:00;02',
      frames: 1800,
      rate: 29.97,
      direction: 'forward',
    });
    expect(sources[0]?.lastAt).toEqual(expect.any(String));
  });

  it('is playback: Operators may run it, tokens may not under Show Lock, timecode still fires', async () => {
    const h = await tcHarness();
    await showWith(h, ['00:00:01:00']);
    const token = await createToken(h.server, h.admin.cookie, { role: 'operator' });
    const viaToken = (name: string, body: unknown) =>
      api(h.server, 'POST', v1(`/commands/${name}`), { token: token.secret, body });
    expect((await viaToken('timecode.internal.stop', {})).status).toBe(200);
    expect((await h.run('timecode.internal.stop', {}, { cookie: h.operator.cookie })).status).toBe(
      200,
    );
    await h.ok('show.lock');
    expect((await viaToken('timecode.internal.start', {})).status).toBe(423);
    // the Operator in the UI can still run it, and the cue it reaches fires under Show Lock
    await h.ok(
      'timecode.internal.start',
      { frame: '00:00:00:00', rate: 30 },
      { cookie: h.operator.cookie },
    );
    h.at(0);
    h.at(1000);
    await expectActive(h, '1');
  });

  it('publishes status on the timecode topic: initial, start, ticks, stop', async () => {
    const h = await tcHarness();
    const url = await h.server.listen();
    const ws = await TestSocket.connect(url, { cookie: h.operator.cookie });
    await ws.request({ id: 's', type: 'subscribe', topics: ['timecode'] });
    await ws.waitFor(
      (m) => m.type === 'event' && (m.data as TimecodeSourceStatus).id === 'internal',
    );
    await h.ok('timecode.internal.start', { frame: '00:00:10:00', rate: 25 });
    await waitUntil(
      () => ws.data<TimecodeSourceStatus>('timecode').some((e) => e.running),
      'running event',
    );
    h.at(0);
    h.at(2000);
    await sleep(30);
    h.at(2040);
    await waitUntil(
      () => ws.data<TimecodeSourceStatus>('timecode').some((e) => e.timecode === '00:00:12:01'),
      'tick event',
    );
    await h.ok('timecode.internal.stop', {});
    await waitUntil(
      () => ws.data<TimecodeSourceStatus>('timecode').at(-1)?.running === false,
      'stop event',
    );
  });
});

// ---- MTC through the MIDI driver ---------------------------------------------------------

async function mtcSurface(h: TcHarness, extra: Record<string, unknown> = {}): Promise<Surface> {
  return h.ok<Surface>('surface.create', {
    name: 'MTC',
    kind: 'midi',
    midi: { inputName: DEVICE },
    mtcIn: true,
    enabled: true,
    ...extra,
  });
}

/** Deliver generated MTC to the fake device, advancing the fake clock with the message times. */
function send(h: TcHarness, stream: MtcTimedMessage[]): void {
  const t0 = h.mono.t;
  for (const m of stream) {
    h.mono.t = t0 + m.atMs;
    h.driver.inject(DEVICE, [0xf1, m.message.value]);
    h.poll();
  }
}

describe('MTC end to end (fake MIDI driver)', () => {
  it('fires cues at the right frames from quarter-frame messages', async () => {
    const h = await tcHarness();
    const surface = await mtcSurface(h);
    await showWith(h, ['00:00:01:00', '00:00:02:00'], { enabled: true, source: surface.id });
    const stream = generateMtc({ rate: 30, startFrames: 0, quarterFrames: 8 * 40 });
    // frame f starts at quarter 4f: cue 1 (frame 30) is crossed at message 120
    send(h, stream.slice(0, 120));
    await settle();
    expect(await activeCue(h)).toBeNull();
    send(h, stream.slice(120, 121));
    await expectActive(h, '1');
    const status = (await h.get<TimecodeSourceStatus[]>('/timecode')).body.find(
      (s) => s.id === surface.id,
    );
    expect(status).toMatchObject({
      kind: 'mtc',
      name: 'MTC',
      running: true,
      rate: 30,
      timecode: '00:00:01:00',
      direction: 'forward',
    });
    send(h, stream.slice(121, 8 * 40));
    // 8*40 quarters = 80 frames: frame 60 (cue 2) was crossed
    await expectActive(h, '2');
  });

  it('detects the dropout, then a full-frame locate chases', async () => {
    const h = await tcHarness();
    const surface = await mtcSurface(h);
    await showWith(h, ['00:00:01:00', '00:00:02:00', '00:00:04:00'], {
      enabled: true,
      source: surface.id,
    });
    send(h, generateMtc({ rate: 30, startFrames: 0, quarterFrames: 40 }));
    h.mono.t += 250;
    h.poll();
    const stopped = (await h.get<TimecodeSourceStatus[]>('/timecode')).body.find(
      (s) => s.id === surface.id,
    );
    expect(stopped?.running).toBe(false);
    h.driver.inject(DEVICE, [
      0xf0,
      ...encodeMtcFullFrame(framesToTimecode(parseTimecodeFrames('00:00:02:15', 30)!, 30), 30),
      0xf7,
    ]);
    await expectActive(h, '2');
    expect(
      (await h.get<TimecodeSourceStatus[]>('/timecode')).body.find((s) => s.id === surface.id),
    ).toMatchObject({ running: false, timecode: '00:00:02:15' });
  });

  it('fires nothing running backward', async () => {
    const h = await tcHarness();
    const surface = await mtcSurface(h);
    await showWith(h, ['00:00:01:00', '00:00:02:00'], {
      enabled: true,
      source: surface.id,
      followMode: 'trigger',
    });
    send(
      h,
      generateMtc({ rate: 30, startFrames: 100, quarterFrames: 8 * 30, direction: 'backward' }),
    );
    await settle();
    expect(await activeCue(h)).toBeNull();
    expect(
      (await h.get<TimecodeSourceStatus[]>('/timecode')).body.find((s) => s.id === surface.id),
    ).toMatchObject({ direction: 'backward', running: true });
  });

  it('works at 29.97 drop-frame across a minute boundary', async () => {
    const h = await tcHarness();
    const surface = await mtcSurface(h);
    await showWith(h, ['00:01:00;02'], {
      enabled: true,
      source: surface.id,
      rate: 29.97,
      followMode: 'trigger',
    });
    send(h, generateMtc({ rate: 29.97, startFrames: 1790, quarterFrames: 4 * 9 }));
    await settle();
    expect(await activeCue(h)).toBeNull(); // frame 1799 reached, 1800 not yet
    send(h, generateMtc({ rate: 29.97, startFrames: 1799, quarterFrames: 8 }));
    await expectActive(h, '1');
  });

  it('a surface without mtcIn is not a source, and toggling it off drops the source', async () => {
    const h = await tcHarness();
    const surface = await mtcSurface(h);
    expect((await h.get<TimecodeSourceStatus[]>('/timecode')).body.map((s) => s.id)).toEqual([
      'internal',
      surface.id,
    ]);
    await h.ok('surface.update', { surfaceId: surface.id, mtcIn: false });
    expect((await h.get<TimecodeSourceStatus[]>('/timecode')).body.map((s) => s.id)).toEqual([
      'internal',
    ]);
    const osc = await h.run('surface.create', {
      name: 'OSC',
      kind: 'osc',
      osc: { listenPort: 49999 },
      mtcIn: true,
      enabled: false,
    });
    expect(osc.status).toBe(400);
  });
});
