import type {
  AuditEntry,
  CuelistRecord,
  PlaybackState,
  ProPresenterConnection,
  ProPresenterConnectionView,
  ProPresenterEventPayload,
  ProPresenterPresentationView,
  ProPresenterTrigger,
} from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { SHOW_MIGRATIONS, SYSTEM_MIGRATIONS } from '../src/db/migrations.js';
import { api, createToken, disposeAll, onDispose, v1 } from './helpers.js';
import { MockProPresenter } from './mock-propresenter.js';
import type { MockOptions } from './mock-propresenter.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';
import { sleep } from './surfaces-helpers.js';
import { TestSocket, closeSockets } from './ws-helpers.js';

afterEach(() => {
  closeSockets();
  return disposeAll();
});

const AMAZING = '0a0a0a0a-0000-4000-8000-000000000001';
const HOW_GREAT = '0a0a0a0a-0000-4000-8000-000000000002';

/** "Amazing Grace": Verse 1 (3 slides) and Chorus (3 slides). */
function songs(options: MockOptions = {}): MockProPresenter {
  return new MockProPresenter(options)
    .add({
      uuid: AMAZING,
      name: 'Amazing Grace',
      groups: [
        {
          name: 'Verse 1',
          slides: [
            { label: 'V1a', text: 'Amazing grace how sweet the sound' },
            { label: 'V1b', text: 'That saved a wretch like me' },
            { label: 'V1c', text: 'I once was lost but now am found' },
          ],
        },
        {
          name: 'Chorus',
          slides: [
            { label: 'C1', text: 'My chains are gone' },
            { label: 'C2', text: 'I have been set free' },
            { label: 'C3', text: 'My God my Savior has ransomed me' },
          ],
        },
      ],
    })
    .add({
      uuid: HOW_GREAT,
      name: 'How Great Is Our God',
      groups: [{ name: 'Verse', slides: [{ label: 'V1', text: 'The splendor of the King' }] }],
    });
}

const FAST = { pollIntervalMs: 15, backoffInitialMs: 25, backoffMaxMs: 100, requestTimeoutMs: 800 };
/** `FAST`, and quick to notice a machine that went silent. */
const WATCHFUL = { ...FAST, requestTimeoutMs: 100, checkIntervalMs: 50 };

interface PpHarness extends Harness {
  mock: MockProPresenter;
  /** Every event on the `propresenter` topic, in order. */
  events2: ProPresenterEventPayload[];
}

async function ppHarness(
  options: { mock?: MockProPresenter; openShow?: boolean; timing?: typeof FAST } = {},
): Promise<PpHarness> {
  const mock = options.mock ?? songs();
  if (mock.port === 0) await mock.listen();
  onDispose(() => mock.close());
  const h = await harness({
    openShow: options.openShow ?? true,
    server: { port: 0, propresenter: { timing: options.timing ?? FAST } },
  });
  const events2: ProPresenterEventPayload[] = [];
  h.server.services.bus.subscribe((e) => {
    if (e.topic === 'propresenter') events2.push(e.data as ProPresenterEventPayload);
  });
  return Object.assign(h, { mock, events2 });
}

async function connect(
  h: PpHarness,
  extra: Record<string, unknown> = {},
): Promise<ProPresenterConnection> {
  return h.ok<ProPresenterConnection>('propresenter.create', {
    name: 'Main',
    host: '127.0.0.1',
    port: h.mock.port,
    ...extra,
  });
}

const views = async (h: Harness) =>
  (await h.get<ProPresenterConnectionView[]>('/integrations/propresenter')).body;
const statusOf = async (h: Harness, id: string) =>
  (await views(h)).find((v) => v.id === id)?.status;

async function until(fn: () => Promise<boolean> | boolean, what: string, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(8);
  }
}
const connected = (h: Harness, id: string) =>
  until(async () => (await statusOf(h, id))?.state === 'connected', 'connected');

/** A cuelist numbered `number` with cues numbered 1..cues. */
async function cuelistWithCues(h: Harness, number = 1, cues = 5): Promise<CuelistRecord> {
  const list = await h.ok<CuelistRecord>('cuelist.create', { name: `List ${number}`, number });
  for (let n = 1; n <= cues; n++) {
    await h.ok('cue.create', { cuelistId: list.id, number: String(n) });
  }
  return list;
}

const activeCue = async (h: Harness, number: number): Promise<string | null | undefined> => {
  h.server.services.program.ensureFresh();
  const state = (await h.get<PlaybackState>('/playback')).body;
  return state.cuelists.find((l) => l.number === number)?.activeCueNumber;
};

const fired = (h: PpHarness) => h.events2.filter((e) => e.type === 'fired');
const triggers = async (h: Harness) =>
  (await h.get<ProPresenterTrigger[]>('/integrations/propresenter/triggers')).body;
const auditOf = (h: Harness, command: string): AuditEntry[] =>
  h.server.services.system.audit.query({ command });

describe('storage', () => {
  it('adds the connection and trigger tables', () => {
    expect(SYSTEM_MIGRATIONS.map((m) => m.name)).toContain('ProPresenter connections');
    expect(SHOW_MIGRATIONS.map((m) => m.name)).toContain('ProPresenter triggers');
  });
});

describe('connection commands', () => {
  it('creates, updates, deletes and undoes; defaults and permissions', async () => {
    const h = await ppHarness();
    const created = await connect(h, { enabled: false });
    expect(created).toMatchObject({
      name: 'Main',
      enabled: false,
      pollFallback: true,
      fireOnConnect: false,
    });
    expect(await statusOf(h, created.id)).toEqual({ state: 'disabled', lastEventAt: null });

    const updated = await h.ok<ProPresenterConnection>('propresenter.update', {
      connectionId: created.id,
      name: 'Stage',
      fireOnConnect: true,
    });
    expect(updated).toMatchObject({ name: 'Stage', fireOnConnect: true, port: h.mock.port });

    // Operators cannot configure; programmers hold surfaces.configure like for surfaces.
    expect(
      (
        await h.run(
          'propresenter.create',
          { name: 'x', host: 'h', port: 1 },
          { cookie: h.operator.cookie },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await h.run(
          'propresenter.create',
          { name: 'x', host: 'h', port: 1 },
          { cookie: h.programmer.cookie },
        )
      ).status,
    ).toBe(200);
    // Bad hosts are refused.
    expect(
      (await h.run('propresenter.create', { name: 'x', host: 'http://h', port: 1 })).status,
    ).toBe(400);

    await h.ok('propresenter.delete', { connectionId: created.id });
    expect((await views(h)).map((v) => v.id)).not.toContain(created.id);
    await h.ok('undo');
    expect((await views(h)).map((v) => v.id)).toContain(created.id);
    expect(h.events.some((e) => e.entity === 'propresenter' && e.op === 'delete')).toBe(true);
  });

  it('unknown ids are NOT_FOUND', async () => {
    const h = await ppHarness();
    const id = '0a0a0a0a-0000-4000-8000-0000000000ff';
    expect((await h.run('propresenter.update', { connectionId: id, name: 'x' })).status).toBe(404);
    expect((await h.get(`/integrations/propresenter/${id}/presentation`)).status).toBe(404);
  });
});

describe('connection runtime', () => {
  it('connects, reports version, mode and the current slide; the baseline fires nothing', async () => {
    const mock = songs();
    mock.select(AMAZING, 2);
    const h = await ppHarness({ mock });
    await cuelistWithCues(h);
    await h.ok('propresenterTrigger.create', {
      match: { event: 'slide' },
      action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
    });
    const c = await connect(h);
    await connected(h, c.id);
    await until(async () => (await statusOf(h, c.id))?.mode === 'stream', 'stream mode');
    expect(await statusOf(h, c.id)).toMatchObject({
      state: 'connected',
      version: '7.16.0',
      mode: 'stream',
      presentation: { uuid: AMAZING, name: 'Amazing Grace' },
      slideIndex: 2,
      lastEventAt: null,
    });
    await sleep(60);
    expect(fired(h)).toEqual([]);
    expect(await activeCue(h, 1)).toBeNull();
    expect(h.events2.some((e) => e.type === 'status' && e.state === 'connected')).toBe(true);
  });

  it('follows stream updates split across chunk boundaries', async () => {
    const mock = songs({ pieceBytes: 7 });
    mock.select(AMAZING, 0);
    const h = await ppHarness({ mock });
    const c = await connect(h);
    await connected(h, c.id);
    await until(() => mock.streamCount === 1, 'stream open');
    await mock.setSlide(AMAZING, 1);
    await mock.setSlide(AMAZING, 4);
    await until(async () => (await statusOf(h, c.id))?.slideIndex === 4, 'slide 4');
    const slides = h.events2.filter((e) => e.type === 'slide');
    expect(slides.map((e) => (e as { slideIndex: number }).slideIndex)).toEqual([1, 4]);
    expect(slides[1]).toMatchObject({
      connectionId: c.id,
      presentation: { uuid: AMAZING, name: 'Amazing Grace' },
      slide: { label: 'C2', group: 'Chorus', text: 'I have been set free' },
    });
    const status = await statusOf(h, c.id);
    expect(status?.lastEventAt).toEqual(expect.any(String));
  });

  it('tolerates messages with no delimiter and ignores unknown endpoints and junk', async () => {
    const mock = songs({ delimiter: '' });
    mock.select(AMAZING, 0);
    const h = await ppHarness({ mock });
    const c = await connect(h);
    await connected(h, c.id);
    await until(() => mock.streamCount === 1, 'stream open');
    await mock.writeRaw(
      '{"url":"timer/system_time","data":{"x":1}}{"url":"presentation/slide_index","data":"junk"}',
    );
    await mock.setSlide(AMAZING, 2);
    await until(async () => (await statusOf(h, c.id))?.slideIndex === 2, 'slide 2');
  });

  it('falls back to polling when the stream is unavailable, and fails without pollFallback', async () => {
    const mock = songs({ stream: false });
    mock.select(AMAZING, 0);
    const h = await ppHarness({ mock });
    const c = await connect(h);
    await until(async () => (await statusOf(h, c.id))?.mode === 'poll', 'poll mode');
    mock.select(AMAZING, 3);
    await until(async () => (await statusOf(h, c.id))?.slideIndex === 3, 'polled slide 3');
    expect(
      mock.requests.filter((r) => r === 'GET /v1/presentation/slide_index').length,
    ).toBeGreaterThanOrEqual(2);

    const c2 = await connect(h, { name: 'No poll', pollFallback: false });
    await until(
      async () => (await statusOf(h, c2.id))?.state === 'error',
      'error without poll fallback',
    );
    expect((await statusOf(h, c2.id))?.error).toMatch(/404/);
  });

  it('reports why it cannot connect, backs off and reconnects when the machine returns', async () => {
    const mock = songs();
    const port = await mock.listen();
    await mock.close();
    const h = await ppHarness({ mock });
    const c = await connect(h, { port });
    await until(async () => (await statusOf(h, c.id))?.state === 'error', 'error state');
    expect((await statusOf(h, c.id))?.error).toMatch(/refused|reset|connect/i);
    // It keeps retrying with backoff (state flips between error and connecting).
    await until(
      () => h.events2.filter((e) => e.type === 'status' && e.state === 'error').length >= 1,
      'status events',
    );

    mock.select(AMAZING, 1);
    await mock.listen(port);
    await connected(h, c.id);
    expect(await statusOf(h, c.id)).toMatchObject({
      state: 'connected',
      slideIndex: 1,
      presentation: { name: 'Amazing Grace' },
    });
    expect((await statusOf(h, c.id))?.error).toBeUndefined();
  });

  it('reconnects after the stream drops and keeps following', async () => {
    const mock = songs();
    mock.select(AMAZING, 0);
    const h = await ppHarness({ mock });
    const c = await connect(h);
    await connected(h, c.id);
    await until(() => mock.streamCount === 1, 'stream open');
    mock.dropStreams();
    await until(
      () =>
        h.events2.some(
          (e) => e.type === 'status' && (e.state === 'error' || e.state === 'connecting'),
        ),
      'drop noticed',
    );
    await until(() => mock.streamCount === 1, 'stream reopened');
    await until(async () => (await statusOf(h, c.id))?.state === 'connected', 'connected again');
    await mock.setSlide(AMAZING, 5);
    await until(async () => (await statusOf(h, c.id))?.slideIndex === 5, 'slide 5');
  });

  it('notices a machine that goes silent without closing the stream', async () => {
    const mock = songs();
    mock.select(AMAZING, 0);
    const h = await ppHarness({ mock, timing: WATCHFUL });
    const c = await connect(h);
    await connected(h, c.id);
    await until(() => mock.streamCount === 1, 'stream open');
    mock.asleep = true;
    await until(async () => (await statusOf(h, c.id))?.state === 'error', 'noticed');
    expect(
      h.events2.some((e) => e.type === 'status' && e.error === '127.0.0.1 stopped answering'),
    ).toBe(true);
    mock.asleep = false;
    await until(async () => (await statusOf(h, c.id))?.mode === 'stream', 'stream again');
    await mock.setSlide(AMAZING, 4);
    await until(async () => (await statusOf(h, c.id))?.slideIndex === 4, 'slide 4');
  });

  it('keeps a quiet stream open while the machine answers, even with errors', async () => {
    const mock = songs();
    const h = await ppHarness({ mock, timing: WATCHFUL });
    const c = await connect(h);
    await until(async () => (await statusOf(h, c.id))?.mode === 'stream', 'stream');
    mock.failing = true;
    const asked = mock.requests.length;
    await until(() => mock.requests.length > asked + 4, 'checks');
    expect((await statusOf(h, c.id))?.state).toBe('connected');
    expect(mock.streamCount).toBe(1);
  });

  it('a server that answers 500 is an error with the reason', async () => {
    const mock = songs();
    mock.failing = true;
    const h = await ppHarness({ mock });
    const c = await connect(h);
    await until(async () => (await statusOf(h, c.id))?.state === 'error', 'error');
    expect((await statusOf(h, c.id))?.error).toMatch(/500/);
    mock.failing = false;
    await connected(h, c.id);
  });

  it('disabling stops the link; editing the host reconnects', async () => {
    const h = await ppHarness();
    const c = await connect(h);
    await connected(h, c.id);
    await h.ok('propresenter.update', { connectionId: c.id, enabled: false });
    await until(async () => (await statusOf(h, c.id))?.state === 'disabled', 'disabled');
    await until(() => h.mock.streamCount === 0, 'stream closed');
    await h.ok('propresenter.update', { connectionId: c.id, enabled: true });
    await connected(h, c.id);
  });

  it('serves the presentation with its slides', async () => {
    const mock = songs();
    mock.select(AMAZING, 4);
    const h = await ppHarness({ mock });
    const c = await connect(h);
    await connected(h, c.id);
    const res = await h.get<ProPresenterPresentationView>(
      `/integrations/propresenter/${c.id}/presentation`,
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      presentation: { uuid: AMAZING, name: 'Amazing Grace' },
      slideIndex: 4,
    });
    expect(res.body.slides).toHaveLength(6);
    expect(res.body.slides[3]).toEqual({
      index: 3,
      label: 'C1',
      group: 'Chorus',
      text: 'My chains are gone',
    });

    // An update sent before the stream is open reaches nobody.
    await until(() => mock.streamCount === 1, 'stream open');
    mock.select(null, null);
    await mock.setActive(null);
    await until(
      async () => (await statusOf(h, c.id))?.presentation === undefined,
      'no presentation',
    );
    expect((await h.get(`/integrations/propresenter/${c.id}/presentation`)).status).toBe(409);

    await h.ok('propresenter.update', { connectionId: c.id, enabled: false });
    expect((await h.get(`/integrations/propresenter/${c.id}/presentation`)).status).toBe(409);
  });
});

describe('trigger commands', () => {
  const slideTrigger = {
    name: 'Cue it',
    match: { event: 'slide', presentation: { nameEquals: 'Amazing Grace' } },
    action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
  };

  it('creates, updates, reorders, deletes and undoes', async () => {
    const h = await ppHarness();
    const c = await connect(h);
    const a = await h.ok<ProPresenterTrigger>('propresenterTrigger.create', slideTrigger);
    const b = await h.ok<ProPresenterTrigger>('propresenterTrigger.create', {
      match: { event: 'presentation' },
      action: { kind: 'command', command: 'cuelist.go', args: { cuelistNumber: 2 } },
      continue: true,
      connectionId: c.id,
    });
    expect([a.order, b.order]).toEqual([0, 1]);
    expect(a).toMatchObject({ enabled: true, name: 'Cue it' });
    expect((await triggers(h)).map((t) => t.id)).toEqual([a.id, b.id]);

    const upd = await h.ok<ProPresenterTrigger>('propresenterTrigger.update', {
      triggerId: b.id,
      enabled: false,
      continue: null,
      connectionId: null,
      name: 'Presentation go',
    });
    expect(upd).toMatchObject({ enabled: false, name: 'Presentation go' });
    expect(upd.continue).toBeUndefined();
    expect(upd.connectionId).toBeUndefined();

    const reordered = await h.ok<ProPresenterTrigger[]>('propresenterTrigger.reorder', {
      triggerIds: [b.id, a.id],
    });
    expect(reordered.map((t) => [t.id, t.order])).toEqual([
      [b.id, 0],
      [a.id, 1],
    ]);
    expect((await triggers(h)).map((t) => t.id)).toEqual([b.id, a.id]);
    await h.ok('undo');
    expect((await triggers(h)).map((t) => t.id)).toEqual([a.id, b.id]);

    await h.ok('propresenterTrigger.delete', { triggerId: a.id });
    expect((await triggers(h)).map((t) => t.id)).toEqual([b.id]);
    await h.ok('undo');
    expect((await triggers(h)).map((t) => t.id)).toEqual([a.id, b.id]);
    await h.ok('undo'); // the update
    await h.ok('undo'); // create b
    expect((await triggers(h)).map((t) => t.id)).toEqual([a.id]);
    expect(h.events.some((e) => e.entity === 'propresenterTrigger' && e.op === 'create')).toBe(
      true,
    );
  });

  it('validates', async () => {
    const h = await ppHarness();
    const bad = async (body: unknown, status = 400) =>
      expect((await h.run('propresenterTrigger.create', body)).status).toBe(status);
    await bad({ ...slideTrigger, action: { kind: 'command', command: 'no.such', args: {} } });
    await bad({
      match: { event: 'presentation', slide: { index: 1 } },
      action: { kind: 'command', command: 'cuelist.go', args: {} },
    });
    await bad({ match: { event: 'presentation' }, action: slideTrigger.action });
    await bad({ ...slideTrigger, connectionId: '0a0a0a0a-0000-4000-8000-0000000000ff' }, 404);
    const a = await h.ok<ProPresenterTrigger>('propresenterTrigger.create', slideTrigger);
    expect((await h.run('propresenterTrigger.reorder', { triggerIds: [a.id, a.id] })).status).toBe(
      400,
    );
    expect((await h.run('propresenterTrigger.reorder', { triggerIds: [] })).status).toBe(400);
    expect(
      (
        await h.run('propresenterTrigger.update', {
          triggerId: a.id,
          match: { event: 'presentation' },
        })
      ).status,
    ).toBe(400); // goCueByIndex on a presentation event
  });

  it('needs an open show, program.edit, and is refused for API tokens while Show Lock is on', async () => {
    const h = await ppHarness({ openShow: false });
    expect((await h.run('propresenterTrigger.create', slideTrigger)).status).toBe(409);
    expect((await triggers(h)).length).toBe(0);
    await h.ok('show.open', { showId: h.show.id });

    expect(
      (await h.run('propresenterTrigger.create', slideTrigger, { cookie: h.operator.cookie }))
        .status,
    ).toBe(403);
    expect(
      (await h.run('propresenterTrigger.create', slideTrigger, { cookie: h.programmer.cookie }))
        .status,
    ).toBe(200);

    const token = await createToken(h.server, h.admin.cookie, { role: 'admin' });
    await h.ok('show.lock');
    const locked = await api(h.server, 'POST', v1('/commands/propresenterTrigger.create'), {
      token: token.secret,
      body: slideTrigger,
    });
    expect(locked.status).toBe(423);
    const lockedConn = await api(h.server, 'POST', v1('/commands/propresenter.create'), {
      token: token.secret,
      body: { name: 'x', host: 'h', port: 1 },
    });
    expect(lockedConn.status).toBe(423);
    // The UI still can.
    expect((await h.run('propresenterTrigger.create', slideTrigger)).status).toBe(200);
  });

  it('triggers belong to the show: another show has none', async () => {
    const h = await ppHarness();
    await h.ok('propresenterTrigger.create', slideTrigger);
    const other = await h.ok<{ id: string }>('show.create', {
      name: 'Other',
      venueId: h.venue.id,
    });
    await h.ok('show.open', { showId: other.id });
    expect(await triggers(h)).toEqual([]);
    await h.ok('show.open', { showId: h.show.id });
    expect((await triggers(h)).length).toBe(1);
  });
});

describe('firing', () => {
  it('slide N of "Amazing Grace" goes to cue N+1; other presentations fire nothing', async () => {
    // M8 exit (ProPresenter part): "ProPresenter fires cues".
    const mock = songs();
    mock.select(AMAZING, 0);
    const h = await ppHarness({ mock });
    await cuelistWithCues(h, 1, 5);
    const trigger = await h.ok<ProPresenterTrigger>('propresenterTrigger.create', {
      name: 'Amazing Grace slide N -> cue N+1',
      match: { event: 'slide', presentation: { nameEquals: 'Amazing Grace' } },
      action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
    });
    const c = await connect(h);
    await connected(h, c.id);
    await until(() => mock.streamCount === 1, 'stream open');
    expect(await activeCue(h, 1)).toBeNull(); // the initial state fired nothing

    await mock.setSlide(AMAZING, 1);
    await until(async () => (await activeCue(h, 1)) === '2', 'cue 2');
    await mock.setSlide(AMAZING, 2);
    await until(async () => (await activeCue(h, 1)) === '3', 'cue 3');
    await mock.setSlide(AMAZING, 0);
    await until(async () => (await activeCue(h, 1)) === '1', 'cue 1');

    // A slide of another presentation fires nothing (and nothing happens to the cuelist).
    const before = fired(h).length;
    await mock.setSlide(HOW_GREAT, 0, { announcePresentation: true });
    await until(
      async () => (await statusOf(h, c.id))?.presentation?.uuid === HOW_GREAT,
      'other presentation',
    );
    await sleep(60);
    expect(fired(h).length).toBe(before);
    expect(await activeCue(h, 1)).toBe('1');

    // Back to the song: it fires again.
    await mock.setSlide(AMAZING, 3, { announcePresentation: true });
    await until(async () => (await activeCue(h, 1)) === '4', 'cue 4');

    expect(fired(h).map((e) => (e as { command: string; ok: boolean }).command)).toEqual(
      Array(4).fill('cuelist.jump'),
    );
    expect(fired(h).every((e) => e.type === 'fired' && e.ok && e.triggerId === trigger.id)).toBe(
      true,
    );

    // It ran through the normal pipeline as a surface actor (the connection).
    const row = auditOf(h, 'cuelist.jump')[0];
    expect(row).toMatchObject({ ok: true });
    expect(row?.actor).toEqual({
      kind: 'surface',
      id: c.id,
      displayName: 'ProPresenter: Main',
      via: 'surface',
    });
  });

  it('a slide not present as a cue (or a missing cuelist) fires nothing', async () => {
    const mock = songs();
    mock.select(AMAZING, 0);
    const h = await ppHarness({ mock });
    await cuelistWithCues(h, 1, 2);
    await h.ok('propresenterTrigger.create', {
      match: { event: 'slide' },
      action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
    });
    await h.ok('propresenterTrigger.create', {
      match: { event: 'slide' },
      action: { kind: 'goCueByIndex', cuelistNumber: 9 },
      continue: true,
      order: 0,
    });
    const c = await connect(h);
    await connected(h, c.id);
    await until(() => mock.streamCount === 1, 'stream open');
    await mock.setSlide(AMAZING, 4); // would be cue 5: there are two
    await until(async () => (await statusOf(h, c.id))?.slideIndex === 4, 'slide 4');
    await sleep(60);
    expect(fired(h).filter((e) => e.type === 'fired' && !e.ok).length).toBe(1);
    expect(await activeCue(h, 1)).toBeNull();
  });

  it('matches by slide label, group and text through the presentation structure', async () => {
    const mock = songs();
    mock.select(HOW_GREAT, 0);
    const h = await ppHarness({ mock });
    await cuelistWithCues(h, 1, 3);
    await cuelistWithCues(h, 2, 1);
    await h.ok('propresenterTrigger.create', {
      match: { event: 'slide', slide: { groupEquals: 'Chorus', textContains: 'FREE' } },
      action: {
        kind: 'command',
        command: 'cuelist.jump',
        args: { cuelistNumber: 1, cueNumber: '3' },
      },
    });
    await h.ok('propresenterTrigger.create', {
      match: { event: 'slide', slide: { labelEquals: 'v1a' } },
      action: { kind: 'command', command: 'cuelist.go', args: { cuelistNumber: 2 } },
    });
    const c = await connect(h);
    await connected(h, c.id);
    await until(() => mock.streamCount === 1, 'stream open');
    await mock.setSlide(AMAZING, 1, { announcePresentation: true }); // V1b: neither
    await until(async () => (await statusOf(h, c.id))?.slideIndex === 1, 'slide 1');
    await sleep(40);
    expect(fired(h)).toEqual([]);
    await mock.setSlide(AMAZING, 0);
    await until(async () => (await activeCue(h, 2)) === '1', 'label rule');
    await mock.setSlide(AMAZING, 4); // C2 "I have been set free"
    await until(async () => (await activeCue(h, 1)) === '3', 'group+text rule');
  });

  it('first match wins; continue lets later rules run; disabled rules are skipped', async () => {
    const mock = songs();
    mock.select(AMAZING, 0);
    const h = await ppHarness({ mock });
    await cuelistWithCues(h, 1, 1);
    await cuelistWithCues(h, 2, 1);
    await cuelistWithCues(h, 3, 1);
    await cuelistWithCues(h, 4, 1);
    const go = (n: number) => ({
      match: { event: 'slide', slide: { index: 1 } },
      action: { kind: 'command', command: 'cuelist.go', args: { cuelistNumber: n } },
    });
    await h.ok('propresenterTrigger.create', { ...go(1), enabled: false });
    await h.ok('propresenterTrigger.create', { ...go(2), continue: true });
    await h.ok('propresenterTrigger.create', go(3)); // wins, ends
    await h.ok('propresenterTrigger.create', go(4)); // never reached
    const c = await connect(h);
    await connected(h, c.id);
    await until(() => mock.streamCount === 1, 'stream open');
    await mock.setSlide(AMAZING, 1);
    await until(async () => (await activeCue(h, 3)) === '1', 'rule 3');
    expect(await activeCue(h, 2)).toBe('1');
    expect(await activeCue(h, 1)).toBeNull();
    expect(await activeCue(h, 4)).toBeNull();
    expect(fired(h).length).toBe(2);
  });

  it('presentation events fire once per presentation change', async () => {
    const mock = songs();
    mock.select(HOW_GREAT, 0);
    const h = await ppHarness({ mock });
    await cuelistWithCues(h, 1, 1);
    await h.ok('propresenterTrigger.create', {
      match: { event: 'presentation', presentation: { nameContains: 'grace' } },
      action: { kind: 'command', command: 'cuelist.go', args: { cuelistNumber: 1 } },
    });
    const c = await connect(h);
    await connected(h, c.id);
    await until(() => mock.streamCount === 1, 'stream open');
    await mock.setSlide(AMAZING, 0, { announcePresentation: true });
    await until(async () => (await activeCue(h, 1)) === '1', 'presentation rule');
    await mock.setSlide(AMAZING, 1);
    await mock.setSlide(AMAZING, 2);
    await until(async () => (await statusOf(h, c.id))?.slideIndex === 2, 'slides moved');
    expect(fired(h).length).toBe(1);
  });

  it('ignores the same slide re-sent', async () => {
    const mock = songs();
    mock.select(AMAZING, 0);
    const h = await ppHarness({ mock });
    await cuelistWithCues(h, 1, 5);
    await h.ok('propresenterTrigger.create', {
      match: { event: 'slide' },
      action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
    });
    const c = await connect(h);
    await connected(h, c.id);
    await until(() => mock.streamCount === 1, 'stream open');
    await mock.setSlide(AMAZING, 1);
    await mock.resend();
    await mock.resend();
    await mock.setSlide(AMAZING, 1);
    await mock.setSlide(AMAZING, 2);
    await mock.resend();
    await until(async () => (await activeCue(h, 1)) === '3', 'cue 3');
    await sleep(60);
    expect(fired(h).length).toBe(2);
  });

  it('fireOnConnect evaluates the state found on connecting (and not otherwise)', async () => {
    const mock = songs();
    mock.select(AMAZING, 2);
    const h = await ppHarness({ mock });
    await cuelistWithCues(h, 1, 5);
    await h.ok('propresenterTrigger.create', {
      match: { event: 'slide' },
      action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
    });
    const quiet = await connect(h, { name: 'Quiet' });
    await connected(h, quiet.id);
    await sleep(80);
    expect(await activeCue(h, 1)).toBeNull();
    await h.ok('propresenter.update', { connectionId: quiet.id, enabled: false });

    await connect(h, { name: 'Loud', fireOnConnect: true });
    await until(async () => (await activeCue(h, 1)) === '3', 'fired on connect');
    expect(fired(h).length).toBe(1);
  });

  it('works by polling too', async () => {
    const mock = songs({ stream: false });
    mock.select(AMAZING, 0);
    const h = await ppHarness({ mock });
    await cuelistWithCues(h, 1, 5);
    await h.ok('propresenterTrigger.create', {
      match: { event: 'slide' },
      action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
    });
    const c = await connect(h);
    await until(async () => (await statusOf(h, c.id))?.mode === 'poll', 'poll');
    mock.select(AMAZING, 1);
    await until(async () => (await activeCue(h, 1)) === '2', 'cue 2');
    mock.select(AMAZING, 2);
    await until(async () => (await activeCue(h, 1)) === '3', 'cue 3');
  });

  it('keeps firing as the show changes: triggers are read per event', async () => {
    const mock = songs();
    mock.select(AMAZING, 0);
    const h = await ppHarness({ mock });
    await cuelistWithCues(h, 1, 5);
    const c = await connect(h);
    await connected(h, c.id);
    await until(() => mock.streamCount === 1, 'stream open');
    await mock.setSlide(AMAZING, 1);
    await until(async () => (await statusOf(h, c.id))?.slideIndex === 1, 'slide 1');
    expect(fired(h)).toEqual([]);
    const t = await h.ok<ProPresenterTrigger>('propresenterTrigger.create', {
      match: { event: 'slide' },
      action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
    });
    await mock.setSlide(AMAZING, 2);
    await until(async () => (await activeCue(h, 1)) === '3', 'cue 3');
    await h.ok('propresenterTrigger.update', { triggerId: t.id, enabled: false });
    await mock.setSlide(AMAZING, 3);
    await until(async () => (await statusOf(h, c.id))?.slideIndex === 3, 'slide 3');
    expect(await activeCue(h, 1)).toBe('3');
  });

  it('runs as a surface: playback works under Show Lock, edits are refused', async () => {
    const mock = songs();
    mock.select(AMAZING, 0);
    const h = await ppHarness({ mock });
    await cuelistWithCues(h, 1, 3);
    await h.ok('propresenterTrigger.create', {
      match: { event: 'slide', slide: { index: 1 } },
      action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
    });
    // Surfaces never hold program.edit: this rule can only fail.
    await h.ok('propresenterTrigger.create', {
      match: { event: 'slide', slide: { index: 2 } },
      action: { kind: 'command', command: 'cuelist.create', args: { name: 'Sneaky' } },
    });
    await h.ok('propresenterTrigger.create', {
      match: { event: 'slide', slide: { index: 3 } },
      action: { kind: 'command', command: 'show.unlock', args: {} },
    });
    const c = await connect(h);
    await connected(h, c.id);
    await until(() => mock.streamCount === 1, 'stream open');
    await h.ok('show.lock');

    await mock.setSlide(AMAZING, 1);
    await until(async () => (await activeCue(h, 1)) === '2', 'GO while locked');

    await mock.setSlide(AMAZING, 2);
    await until(
      () => fired(h).some((e) => e.type === 'fired' && !e.ok && e.command === 'cuelist.create'),
      'refused edit',
    );
    expect(
      fired(h).find((e) => e.type === 'fired' && e.command === 'cuelist.create'),
    ).toMatchObject({ ok: false, error: 'FORBIDDEN' });
    const lists = (await h.get<{ name: string }[]>('/cuelists')).body;
    expect(lists.map((l) => l.name)).not.toContain('Sneaky');
    expect(auditOf(h, 'cuelist.create')[0]).toMatchObject({ ok: false });

    // show.unlock needs show.lock permission, which an Operator-level surface has (like a pad).
    await mock.setSlide(AMAZING, 3);
    await until(
      () => fired(h).some((e) => e.type === 'fired' && e.command === 'show.unlock'),
      'unlock',
    );
  });

  it('an Admin-revoked playback permission stops the rules from running', async () => {
    const mock = songs();
    mock.select(AMAZING, 0);
    const h = await ppHarness({ mock });
    await cuelistWithCues(h, 1, 3);
    await h.ok('propresenterTrigger.create', {
      match: { event: 'slide' },
      action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
    });
    const c = await connect(h);
    await connected(h, c.id);
    await until(() => mock.streamCount === 1, 'stream open');
    await h.ok('role.setPermissions', { overrides: { operator: { 'playback.run': false } } });
    await mock.setSlide(AMAZING, 1);
    await until(() => fired(h).length === 1, 'fired');
    expect(fired(h)[0]).toMatchObject({ ok: false, error: 'FORBIDDEN' });
    expect(await activeCue(h, 1)).toBeNull();
  });
});

describe('websocket and client', () => {
  it('sends the current status on subscribing, then slide and fired events', async () => {
    const mock = songs();
    mock.select(AMAZING, 0);
    const h = await ppHarness({ mock });
    await cuelistWithCues(h, 1, 5);
    const t = await h.ok<ProPresenterTrigger>('propresenterTrigger.create', {
      match: { event: 'slide' },
      action: { kind: 'goCueByIndex', cuelistNumber: 1, offset: 1 },
    });
    const c = await connect(h);
    await connected(h, c.id);
    await until(() => mock.streamCount === 1, 'stream open');

    const url = await h.server.listen();
    const ws = await TestSocket.connect(url, { cookie: h.operator.cookie });
    await ws.request({ id: 's', type: 'subscribe', topics: ['propresenter'] });
    const initial = await ws.waitFor(
      (m) => m.type === 'event' && (m.data as ProPresenterEventPayload).type === 'status',
    );
    expect(initial.data).toMatchObject({
      type: 'status',
      connectionId: c.id,
      state: 'connected',
      presentation: { name: 'Amazing Grace' },
      slideIndex: 0,
    });

    await mock.setSlide(AMAZING, 1);
    const slide = await ws.waitFor(
      (m) => m.type === 'event' && (m.data as ProPresenterEventPayload).type === 'slide',
    );
    expect(slide.data).toMatchObject({ type: 'slide', connectionId: c.id, slideIndex: 1 });
    const fire = await ws.waitFor(
      (m) => m.type === 'event' && (m.data as ProPresenterEventPayload).type === 'fired',
    );
    expect(fire.data).toEqual({
      type: 'fired',
      connectionId: c.id,
      triggerId: t.id,
      command: 'cuelist.jump',
      ok: true,
    });
  });
});
