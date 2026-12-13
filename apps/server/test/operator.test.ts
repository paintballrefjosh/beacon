import { PERMISSIONS, mastersEventSchema } from '@beacon/core';
import type {
  Actor,
  CueRecord,
  CuelistRecord,
  PlaybackState,
  Show,
  ShowLockState,
} from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import type { FakeEngine } from '../src/engine/fake-engine.js';
import { createContext } from '../src/services.js';
import { api, createToken, createUserAndLogin, disposeAll, v1 } from './helpers.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';
import { TestSocket, closeSockets, listening, sleep } from './ws-helpers.js';

afterEach(() => {
  closeSockets();
  return disposeAll();
});

interface ErrorBody {
  error: { code: string; message: string };
}
interface HouseResult {
  cuelistId: string;
  cueId: string;
}

const fake = (h: Harness) => h.server.services.engine as FakeEngine;

/** A second cuelist with one cue, so there is something to release. */
async function stageCuelist(h: Harness, name = 'Worship') {
  const list = await h.ok<CuelistRecord>('cuelist.create', { name });
  const cue = await h.ok<CueRecord>('cue.create', { cuelistId: list.id });
  return { list, cue };
}

const playbackOf = async (h: Harness) => (await h.get<PlaybackState>('/playback')).body;
const settle = () => sleep(30);

describe('playback.restoreHouseLook', () => {
  it('releases every cuelist and jumps to the venue house cue', async () => {
    const h = await harness();
    const { list } = await stageCuelist(h);
    await h.ok('cuelist.go', { cuelistId: list.id });
    await settle();
    expect(
      (await playbackOf(h)).cuelists.find((l) => l.cuelistId === list.id)?.activeCueNumber,
    ).toBe('1');

    fake(h).playbackCalls.length = 0;
    const res = await h.run<HouseResult>('playback.restoreHouseLook');
    expect(res.status).toBe(200);
    const state = await playbackOf(h);
    const house = state.cuelists.find((l) => l.number === 1000);
    expect(res.body).toEqual({ cuelistId: house?.cuelistId, cueId: house?.activeCueId });
    expect(house?.activeCueNumber).toBe('1');
    expect(state.cuelists.find((l) => l.cuelistId === list.id)?.activeCueId).toBeNull();
    // Release first, then jump to the house cue (cue index 0).
    expect(fake(h).playbackCalls).toEqual(['releaseAll', `jump:${house?.cuelistId}:0`]);
  });

  it('releases over playback.restoreHouseReleaseSec (default 1 s)', async () => {
    const h = await harness();
    const times: (number | undefined)[] = [];
    const engine = fake(h);
    const original = engine.releaseAll.bind(engine);
    engine.releaseAll = (t) => {
      times.push(t);
      original(t);
    };
    await h.ok('playback.restoreHouseLook');
    await h.ok('settings.update', { 'playback.restoreHouseReleaseSec': 0.25 });
    await h.ok('playback.restoreHouseLook');
    expect(times).toEqual([1, 0.25]);
  });

  it('works for Operators and is not undoable, audited as a playback command', async () => {
    const h = await harness();
    const res = await h.run<HouseResult>('playback.restoreHouseLook', {}, h.operator);
    expect(res.status).toBe(200);
    const row = h.server.services.system.audit.query({ command: 'playback.restoreHouseLook' })[0];
    expect(row).toMatchObject({ ok: true, undoable: false, actor: { displayName: 'op' } });
  });

  it('needs playback.run', async () => {
    const h = await harness();
    const viewer = await createToken(h.server, h.admin.cookie, {
      permissions: ['show.view'],
    });
    const res = await h.run<ErrorBody>('playback.restoreHouseLook', {}, { token: viewer.secret });
    expect(res.status).toBe(403);
  });

  it('is allowed for every actor while Show Lock is on', async () => {
    const h = await harness();
    await h.ok('show.lock');
    // Another playback command is blocked for a token, this one is not.
    const token = await createToken(h.server, h.admin.cookie, { role: 'operator' });
    const { list } = { list: (await h.get<{ id: string }[]>('/cuelists')).body[0] };
    const go = await h.run<ErrorBody>(
      'cuelist.go',
      { cuelistId: list?.id },
      { token: token.secret },
    );
    expect(go.status).toBe(423);
    expect((await h.run('playback.restoreHouseLook', {}, { token: token.secret })).status).toBe(
      200,
    );
    expect((await h.run('playback.restoreHouseLook', {}, h.operator)).status).toBe(200);
    for (const via of ['mcp', 'surface', 'api', 'ui'] as const) {
      const actor: Actor = {
        kind: via === 'surface' ? 'surface' : 'token',
        id: `a-${via}`,
        displayName: via,
        role: null,
        permissions: ['playback.run'],
        via,
      };
      const outcome = await h.server.registry.run(
        'playback.restoreHouseLook',
        {},
        createContext(h.server.services, actor),
      );
      expect(outcome.ok, via).toBe(true);
    }
  });

  it('answers CONFLICT with a clear message when there is no house cue to fire', async () => {
    const h = await harness();
    const ask = () => h.run<ErrorBody>('playback.restoreHouseLook');

    await h.ok('venue.setHouseLook', { venueId: h.venue.id, houseLook: { cuelistNumber: 55 } });
    let res = await ask();
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('cuelist 55 does not exist');

    await h.ok('venue.setHouseLook', {
      venueId: h.venue.id,
      houseLook: { cuelistNumber: 1000, cueNumber: '9' },
    });
    res = await ask();
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('cue 9 does not exist');

    await h.ok('venue.setHouseLook', { venueId: h.venue.id, houseLook: null });
    res = await ask();
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('no house look');

    // Nothing was released by the failed attempts.
    expect(fake(h).playbackCalls.filter((c) => c === 'releaseAll')).toEqual([]);
  });

  it('answers CONFLICT when no show is open', async () => {
    const h = await harness({ openShow: false });
    const res = await h.run<ErrorBody>('playback.restoreHouseLook');
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('No show is open');
  });

  it('exposes the confirmation settings to every signed-in user', async () => {
    const h = await harness();
    const read = () =>
      api<Record<string, unknown>>(h.server, 'GET', v1('/settings/ui'), {
        cookie: h.operator.cookie,
      });
    expect((await read()).body).toMatchObject({
      'playback.confirmReleaseAll': true,
      'playback.confirmRestoreHouse': false,
      'playback.restoreHouseReleaseSec': 1,
    });
    await h.ok('settings.update', {
      'playback.confirmReleaseAll': false,
      'playback.confirmRestoreHouse': true,
    });
    expect((await read()).body).toMatchObject({
      'playback.confirmReleaseAll': false,
      'playback.confirmRestoreHouse': true,
    });
    // /settings itself stays Admin-only.
    expect((await h.get('/settings', h.operator.cookie)).status).toBe(403);
  });

  it('changing the house-look settings does not recompile the program', async () => {
    const h = await harness();
    await sleep(400);
    const before = fake(h).loadedPrograms.length;
    await h.ok('settings.update', { 'playback.confirmReleaseAll': false });
    await sleep(150);
    expect(fake(h).loadedPrograms.length).toBe(before);
  });
});

describe('masters: Grand Master and blackout', () => {
  it('are pushed on the playback topic and included in the subscribe snapshot', async () => {
    const { server, url } = await listening();
    const admin = await createUserAndLogin(server, 'admin', 'boss');
    const socket = await TestSocket.connect(url, admin);
    await socket.request({ type: 'subscribe', id: 's', topics: ['playback'] });

    const masters = () =>
      socket
        .data<Record<string, unknown>>('playback')
        .filter((d) => d['type'] === 'masters')
        .map((d) => mastersEventSchema.parse(d));
    // Snapshot: current state, even with no show open.
    expect(masters()).toEqual([{ type: 'masters', grandMaster: 1, blackout: false }]);

    const run = (name: string, body: unknown) =>
      api(server, 'POST', v1(`/commands/${name}`), { cookie: admin.cookie, body });
    await run('master.grand.set', { level: 0.4 });
    await run('master.blackout.toggle', {});
    await socket.waitFor(
      (m) => m.topic === 'playback' && (m.data as { blackout?: boolean }).blackout === true,
    );
    await run('master.blackout.toggle', { on: false });
    await socket.waitFor(() => masters().length >= 4);
    expect(masters()).toEqual([
      { type: 'masters', grandMaster: 1, blackout: false },
      { type: 'masters', grandMaster: 0.4, blackout: false },
      { type: 'masters', grandMaster: 0.4, blackout: true },
      { type: 'masters', grandMaster: 0.4, blackout: false },
    ]);

    // A client that subscribes later gets the current values first.
    const late = await TestSocket.connect(url, admin);
    await late.request({ type: 'subscribe', id: 's', topics: ['playback'] });
    expect(
      late.data<Record<string, unknown>>('playback').find((d) => d['type'] === 'masters'),
    ).toEqual({ type: 'masters', grandMaster: 0.4, blackout: false });
    // GET /playback agrees.
    const state = await api<PlaybackState>(server, 'GET', v1('/playback'), {
      cookie: admin.cookie,
    });
    expect(state.body).toMatchObject({ grandMaster: 0.4, blackout: false });
  });
});

describe('GET /outputs/{universe}/values', () => {
  it('returns the 512 current DMX values (show.view)', async () => {
    const h = await harness();
    await h.ok('output.setChannelTest', { universe: 2, channel: 5, value: 200 });
    const res = await api<{ universe: number; at: string; values: number[] }>(
      h.server,
      'GET',
      v1('/outputs/2/values'),
      { cookie: h.operator.cookie },
    );
    expect(res.status).toBe(200);
    expect(res.body.universe).toBe(2);
    expect(res.body.values).toHaveLength(512);
    expect(res.body.values[4]).toBe(200);
    expect(res.body.values.filter((v) => v !== 0)).toHaveLength(1);
    expect(Number.isNaN(Date.parse(res.body.at))).toBe(false);

    const query = await api<{ universe: number; values: number[] }>(
      h.server,
      'GET',
      v1('/output/values'),
      { cookie: h.operator.cookie, query: { universe: '2' } },
    );
    expect(query.body.values[4]).toBe(200);
    expect(
      (
        await api<{ universe: number }>(h.server, 'GET', v1('/output/values'), {
          cookie: h.admin.cookie,
        })
      ).body.universe,
    ).toBe(1);

    for (const bad of ['/outputs/0/values', '/outputs/x/values', '/outputs/64000/values']) {
      expect((await api(h.server, 'GET', v1(bad), { cookie: h.admin.cookie })).status, bad).toBe(
        400,
      );
    }
    expect((await api(h.server, 'GET', v1('/outputs/1/values'))).status).toBe(401);
    const noView = await createToken(h.server, h.admin.cookie, { permissions: ['playback.run'] });
    expect(
      (await api(h.server, 'GET', v1('/outputs/1/values'), { token: noView.secret })).status,
    ).toBe(403);
  });
});

describe('Show Lock state', () => {
  it('records who locked it, in /show-lock, /status, settings and show.changes', async () => {
    const h = await harness();
    const read = () => h.get<ShowLockState>('/show-lock', h.operator.cookie);
    expect((await read()).body).toEqual({ locked: false, by: null, at: null });

    await h.ok('show.lock', {}, h.operator);
    const locked = (await read()).body;
    expect(locked).toMatchObject({
      locked: true,
      by: { kind: 'user', displayName: 'op', via: 'ui' },
    });
    expect(locked.at).toBe(new Date(h.clock.now).toISOString());
    const status = await h.get<{ showLock: ShowLockState; showLocked: boolean }>('/status');
    expect(status.body).toMatchObject({ showLocked: true, showLock: locked });

    // Locking again keeps the original locker.
    h.clock.now += 5000;
    await h.ok('show.lock', {}, { cookie: h.admin.cookie });
    expect((await read()).body).toEqual(locked);

    const settingEvents = h.events.filter((e) => e.entity === 'settings');
    const byEvent = settingEvents.find((e) => e.ids[0] === 'showLockedBy');
    expect(byEvent?.patch[0]).toMatchObject({
      op: 'replace',
      path: '/value',
      value: { by: { displayName: 'op' }, at: locked.at },
    });

    await h.ok('show.unlock', {}, { cookie: h.admin.cookie });
    expect((await read()).body).toEqual({ locked: false, by: null, at: null });
    expect(h.events.filter((e) => e.ids[0] === 'showLockedBy').at(-1)?.patch[0]).toMatchObject({
      value: null,
    });
  });

  it('MCP actors can lock but never unlock', async () => {
    const h = await harness();
    const mcp: Actor = {
      kind: 'token',
      id: 'tok-mcp',
      displayName: 'AI',
      role: null,
      permissions: PERMISSIONS,
      via: 'mcp',
    };
    const ctx = () => createContext(h.server.services, mcp);
    expect((await h.server.registry.run('show.lock', {}, ctx())).ok).toBe(true);
    const unlock = await h.server.registry.run('show.unlock', {}, ctx());
    expect(!unlock.ok && unlock.error.code).toBe('FORBIDDEN');
    expect(h.server.services.system.settings.showLocked).toBe(true);
    // An API token (Companion) and the UI can.
    const token = await createToken(h.server, h.admin.cookie, { role: 'operator' });
    expect((await h.run('show.unlock', {}, { token: token.secret })).status).toBe(200);
    expect(h.server.services.system.settings.showLocked).toBe(false);
  });
});

describe('deleting the open show', () => {
  it('is refused (CONFLICT) without force', async () => {
    const h = await harness();
    const res = await h.run<ErrorBody>('show.delete', { showId: h.show.id });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('force');
    expect(h.server.services.system.settings.currentShowId).toBe(h.show.id);
    expect((await h.get<Show[]>('/shows')).body).toHaveLength(1);
  });

  it('closes the show first with force: releases playback and unloads the program', async () => {
    const h = await harness();
    const { list } = await stageCuelist(h);
    await h.ok('cuelist.go', { cuelistId: list.id });
    await settle();
    // The first GO makes a restore point in the background, which has an event of its own.
    await h.server.services.restorePoints.settled();
    h.events.length = 0;
    fake(h).playbackCalls.length = 0;

    const res = await h.run<{ showId: string; deleted: boolean; closed?: boolean }>('show.delete', {
      showId: h.show.id,
      force: true,
    });
    expect(res.body).toEqual({ showId: h.show.id, deleted: true, closed: true });
    expect(fake(h).playbackCalls).toContain('releaseAll');
    expect(h.server.services.system.settings.currentShowId).toBeNull();
    expect((await h.get<Show[]>('/shows')).body).toEqual([]);
    // The change events say the show closed, then that it is gone.
    expect(h.events.map((e) => `${e.entity}.${e.op}:${e.ids[0]}`)).toEqual([
      'settings.update:currentShowId',
      `show.delete:${h.show.id}`,
    ]);
    await sleep(200);
    expect((await playbackOf(h)).cuelists).toEqual([]);
    // Playback commands now report that no show is open.
    expect((await h.run('playback.restoreHouseLook')).status).toBe(409);
  });

  it('deleting another show with force does not touch the open one; REST ?force=true works', async () => {
    const h = await harness();
    const other = (await h.run<Show>('show.create', { name: 'Other', venueId: h.venue.id })).body;
    const closedFlag = await h.run<{ closed?: boolean }>('show.delete', {
      showId: other.id,
      force: true,
    });
    expect(closedFlag.body.closed).toBeUndefined();
    expect(h.server.services.system.settings.currentShowId).toBe(h.show.id);

    const del = await api<{ closed?: boolean }>(h.server, 'DELETE', v1(`/shows/${h.show.id}`), {
      cookie: h.admin.cookie,
      query: { force: 'true' },
    });
    expect(del.status).toBe(200);
    expect(del.body.closed).toBe(true);
  });

  it('needs show.manage: a Programmer cannot force-delete', async () => {
    const h = await harness();
    const res = await h.run<ErrorBody>(
      'show.delete',
      { showId: h.show.id, force: true },
      h.programmer,
    );
    expect(res.status).toBe(403);
  });
});
