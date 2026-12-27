import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { ALL_COMMAND_DEFINITIONS, DEFAULT_OUTPUT_CONFIG } from '@beacon/core';
import type { ShowChangeEvent, Snapshot, Show, Venue } from '@beacon/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeEngine } from '../src/engine/fake-engine.js';
import { createServer } from '../src/server.js';
import {
  api,
  createShow,
  createToken,
  createUserAndLogin,
  createVenue,
  disposeAll,
  makeServer,
  makeTempDir,
  v1,
} from './helpers.js';
import type { TestServer } from './helpers.js';

afterEach(disposeAll);

interface ErrorBody {
  error: {
    code: string;
    message: string;
    issues?: { path: unknown[] }[];
    details?: Record<string, unknown>;
  };
}

const REGISTERED = [
  'system.ping',
  'show.create',
  'show.open',
  'show.rename',
  'show.duplicate',
  'show.delete',
  'show.importParts',
  'venue.create',
  'venue.rename',
  'venue.setPlan',
  'room.create',
  'room.update',
  'room.move',
  'room.delete',
  'venue.scene.update',
  'venue.scene.removeModel',
  'venue.importMvr',
  'venue.delete',
  'snapshot.create',
  'show.lock',
  'show.unlock',
  'output.setChannelTest',
  'master.grand.set',
  'master.blackout.toggle',
  'profile.add',
  'profile.update',
  'profile.delete',
  'fixture.add',
  'fixture.update',
  'fixture.patch',
  'fixture.unpatch',
  'fixture.move',
  'fixture.delete',
  'fixture.renumber',
  'undo',
  'redo',
  'venue.setHouseLook',
  'snapshot.restore',
  'group.create',
  'group.update',
  'limit.create',
  'limit.update',
  'limit.delete',
  'limit.reorder',
  'masterLimit.set',
  'compliance.accept',
  'compliance.fix',
  'compliance.unaccept',
  'input.create',
  'input.delete',
  'input.update',
  'group.delete',
  'group.duplicate',
  'group.record',
  'group.iconPlace',
  'group.iconMove',
  'group.iconRemove',
  'preset.record',
  'preset.unapprove',
  'preset.update',
  'preset.approve',
  'preset.delete',
  'preset.duplicate',
  'presetCategory.create',
  'presetCategory.update',
  'presetCategory.delete',
  'presetCategory.reorder',
  'cuelist.create',
  'cuelist.update',
  'cuelist.delete',
  'cuelist.duplicate',
  'cue.create',
  'cue.paste',
  'cue.update',
  'cue.setValues',
  'cue.setEffect',
  'cue.removeEffect',
  'cue.pasteValues',
  'cue.delete',
  'cue.move',
  'cue.setMode',
  'cue.setTiming',
  'cue.renumber',
  'selection.set',
  'selection.add',
  'selection.clear',
  'selection.next',
  'selection.prev',
  'programmer.setAttribute',
  'programmer.setIntensity',
  'programmer.setColor',
  'programmer.applyPreset',
  'programmer.highlight',
  'programmer.clear',
  'programmer.setMode',
  'programmer.setValues',
  'rdm.discover',
  'rdm.identify',
  'rdm.patch',
  'rdm.refresh',
  'rdm.setAddress',
  'rdm.setLabel',
  'rdm.setPersonality',
  'fixture.park',
  'fixture.unpark',
  'cue.approve',
  'cue.record',
  'cue.reject',
  'preset.recordFromOutput',
  'cuelist.go',
  'cuelist.back',
  'cuelist.pause',
  'cuelist.jump',
  'cuelist.release',
  'cuelist.releaseAll',
  'cuelist.setMaster',
  'playback.restoreHouseLook',
  'user.create',
  'user.update',
  'user.delete',
  'user.setPin',
  'role.setPermissions',
  'token.create',
  'token.revoke',
  'settings.update',
  'layout.save',
  'layout.delete',
  'layout.publish',
  'layout.unpublish',
  'surface.create',
  'surface.update',
  'surface.delete',
  'surface.learn',
  'surface.cancelLearn',
  'binding.create',
  'binding.update',
  'binding.delete',
  'binding.applyTemplate',
  'artnet.setOverride',
  'app.announce',
  'app.setDirection',
  'artnet.clearOverride',
  'backup.run',
  'snapshot.delete',
  'artnet.mapNode',
  'artnet.unmapNode',
  'artnet.setAlias',
  'programmer.setEffect',
  'programmer.removeEffect',
  'programmer.clearEffects',
  'effect.create',
  'effect.update',
  'effect.delete',
  'tempo.set',
  'tempo.tap',
  'pco.configure',
  'pco.disconnect',
  'pco.test',
  'pco.importPlan',
  'pco.syncPlan',
  'propresenter.create',
  'propresenter.update',
  'propresenter.delete',
  'propresenterTrigger.create',
  'propresenterTrigger.update',
  'propresenterTrigger.delete',
  'propresenterTrigger.reorder',
  'timecode.internal.locate',
  'timecode.internal.start',
  'timecode.internal.stop',
];

describe('command registry', () => {
  it('registers exactly the commands the server can support', async () => {
    const server = await makeServer();
    expect(
      server.registry
        .list()
        .map((d) => d.name)
        .sort(),
    ).toEqual([...REGISTERED].sort());
    const missing = server.registry.missing(ALL_COMMAND_DEFINITIONS).map((d) => d.name);
    expect(missing).not.toContain('tempo.set');
    expect(missing).not.toContain('show.open');
  });

  it('lists commands with schemas, permissions and flags, without authentication', async () => {
    const server = await makeServer();
    const res = await api<
      {
        name: string;
        permission: string;
        inputSchema: object;
        outputSchema: object;
        showEdit: boolean;
        liveOutput: boolean;
      }[]
    >(server, 'GET', v1('/commands'));
    expect(res.status).toBe(200);
    expect(res.body.map((c) => c.name).sort()).toEqual([...REGISTERED].sort());
    const create = res.body.find((c) => c.name === 'show.create');
    expect(create).toMatchObject({ permission: 'show.manage', showEdit: true, liveOutput: false });
    expect(create?.inputSchema).toMatchObject({ type: 'object' });
    expect(create?.outputSchema).toMatchObject({ type: 'object' });

    const one = await api<{ name: string }>(server, 'GET', v1('/commands/master.grand.set'));
    expect(one.body.name).toBe('master.grand.set');
    expect((await api(server, 'GET', v1('/commands/tempo.set'))).status).toBe(200);
    expect((await api(server, 'GET', v1('/commands/tempo.nothing'))).status).toBe(404);
  });

  it('requires authentication and reports unknown commands as 404', async () => {
    const server = await makeServer();
    expect((await api(server, 'POST', v1('/commands/system.ping'), { body: {} })).status).toBe(401);
    const admin = await createUserAndLogin(server, 'admin');
    const unknown = await api<ErrorBody>(server, 'POST', v1('/commands/tempo.nothing'), {
      cookie: admin.cookie,
      body: {},
    });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe('NOT_FOUND');
  });
});

describe('command handlers', () => {
  let server: TestServer;
  let cookie: string;
  let engine: FakeEngine;
  let events: ShowChangeEvent[];

  beforeEach(async () => {
    engine = new FakeEngine();
    server = await makeServer({ engine });
    cookie = (await createUserAndLogin(server, 'admin')).cookie;
    events = [];
    server.services.bus.subscribe((e) => {
      if (e.topic === 'show.changes') events.push(e.data as ShowChangeEvent);
    });
  });

  const run = <T>(
    name: string,
    body: unknown = {},
    as: { cookie?: string; token?: string } = { cookie },
  ) => api<T>(server, 'POST', v1(`/commands/${name}`), { body, ...as });

  it('system.ping echoes and returns server time', async () => {
    const res = await run<{ pong: true; echo: string; serverTime: string }>('system.ping', {
      echo: 'hi',
    });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ pong: true, echo: 'hi' });
    expect(Date.parse(res.body.serverTime)).not.toBeNaN();
    const bad = await run<ErrorBody>('system.ping', { echo: 5 });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('VALIDATION');
    expect(bad.body.error.issues?.[0]?.path).toEqual(['echo']);
  });

  it('venue.create / rename / delete', async () => {
    const created = await run<Venue>('venue.create', {
      name: '  Main Sanctuary  ',
      notes: 'Stage left',
    });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ name: 'Main Sanctuary', notes: 'Stage left' });
    expect(created.body.settings.createHouseLook).toBe(true);

    const noLook = await run<Venue>('venue.create', { name: 'Chapel', createHouseLook: false });
    expect(noLook.body.settings.createHouseLook).toBe(false);

    const renamed = await run<Venue>('venue.rename', {
      venueId: created.body.id,
      name: 'Sanctuary',
    });
    expect(renamed.body.name).toBe('Sanctuary');
    expect(renamed.body.updatedAt >= created.body.updatedAt).toBe(true);

    const gone = await run('venue.delete', { venueId: created.body.id });
    expect(gone.body).toEqual({ venueId: created.body.id, deleted: true });
    expect((await api(server, 'GET', v1(`/venues/${created.body.id}`), { cookie })).status).toBe(
      404,
    );

    const missing = await run<ErrorBody>('venue.rename', {
      venueId: created.body.id,
      name: 'x',
    });
    expect(missing.status).toBe(404);
    expect(existsSync(join(server.dataDir, 'venues', `${created.body.id}.sqlite`))).toBe(false);
  });

  it('venue.create honours the venue.createHouseLook setting by default', async () => {
    await api(server, 'PUT', v1('/settings'), { cookie, body: { 'venue.createHouseLook': false } });
    const venue = await run<Venue>('venue.create', { name: 'Gym' });
    expect(venue.body.settings.createHouseLook).toBe(false);
  });

  it('venue.delete fails while a show uses the venue', async () => {
    const venue = await createVenue(server, cookie);
    const show = await createShow(server, cookie, venue.id);
    const res = await run<ErrorBody>('venue.delete', { venueId: venue.id });
    expect(res.status).toBe(409);
    expect(res.body.error.details?.['showIds']).toEqual([show.id]);
    await run('show.delete', { showId: show.id });
    expect((await run('venue.delete', { venueId: venue.id })).status).toBe(200);
  });

  it('show.create / rename / duplicate / delete', async () => {
    const venue = await createVenue(server, cookie);
    const created = await run<Show>('show.create', {
      name: 'Easter',
      venueId: venue.id,
      description: 'Big one',
    });
    expect(created.body).toMatchObject({
      name: 'Easter',
      venueId: venue.id,
      description: 'Big one',
    });
    expect(created.body.settings.tempoBpm).toBe(120);

    const renamed = await run<Show>('show.rename', {
      showId: created.body.id,
      name: 'Easter 2027',
    });
    expect(renamed.body.name).toBe('Easter 2027');

    const copy = await run<Show>('show.duplicate', { showId: created.body.id });
    expect(copy.status).toBe(200);
    expect(copy.body.id).not.toBe(created.body.id);
    expect(copy.body.name).toBe('Easter 2027 (copy)');
    expect(copy.body.venueId).toBe(venue.id);
    const named = await run<Show>('show.duplicate', {
      showId: created.body.id,
      name: 'Good Friday',
    });
    expect(named.body.name).toBe('Good Friday');

    const shows = await api<Show[]>(server, 'GET', v1('/shows'), { cookie });
    expect(shows.body.map((s) => s.name).sort()).toEqual([
      'Easter 2027',
      'Easter 2027 (copy)',
      'Good Friday',
    ]);
    // The original is untouched by the copy.
    expect(
      (await api<Show>(server, 'GET', v1(`/shows/${created.body.id}`), { cookie })).body.name,
    ).toBe('Easter 2027');

    const del = await run('show.delete', { showId: copy.body.id });
    expect(del.body).toEqual({ showId: copy.body.id, deleted: true });
    expect((await api(server, 'GET', v1(`/shows/${copy.body.id}`), { cookie })).status).toBe(404);
  });

  it('show.create fails for an unknown venue; invalid ids are validation errors', async () => {
    const res = await run<ErrorBody>('show.create', {
      name: 'x',
      venueId: '018f0000-0000-7000-8000-000000000000',
    });
    expect(res.status).toBe(404);
    const bad = await run<ErrorBody>('show.create', { name: 'x', venueId: 'not-a-uuid' });
    expect(bad.status).toBe(400);
    const blank = await run<ErrorBody>('show.create', { name: '   ', venueId: 'x' });
    expect(blank.status).toBe(400);
  });

  it('show.open records the open show, persists it, and blocks deleting it', async () => {
    const venue = await createVenue(server, cookie);
    const show = await createShow(server, cookie, venue.id);
    expect(
      (await api<{ currentShowId: string | null }>(server, 'GET', v1('/status'), { cookie })).body
        .currentShowId,
    ).toBeNull();

    const opened = await run<Show>('show.open', { showId: show.id });
    expect(opened.body.id).toBe(show.id);
    expect(server.services.system.settings.currentShowId).toBe(show.id);
    expect(
      (await api<{ currentShowId: string }>(server, 'GET', v1('/status'), { cookie })).body
        .currentShowId,
    ).toBe(show.id);

    const del = await run<ErrorBody>('show.delete', { showId: show.id });
    expect(del.status).toBe(409);
    expect(del.body.error.message).toMatch(/open show/i);

    expect(
      (await run<ErrorBody>('show.open', { showId: '018f0000-0000-7000-8000-000000000000' }))
        .status,
    ).toBe(404);

    // The open show survives a restart; a vanished one is forgotten.
    const dataDir = server.dataDir;
    await server.close();
    const restarted = createServer({ dataDir, logLevel: 'silent' });
    await restarted.app.ready();
    expect(restarted.services.system.settings.currentShowId).toBe(show.id);
    await restarted.close();
  });

  it('forgets an open show whose file has disappeared', async () => {
    const venue = await createVenue(server, cookie);
    const show = await createShow(server, cookie, venue.id);
    await run('show.open', { showId: show.id });
    const dataDir = server.dataDir;
    await server.close();
    const { rmSync } = await import('node:fs');
    rmSync(join(dataDir, 'shows', `${show.id}.sqlite`));
    const restarted = createServer({ dataDir, logLevel: 'silent' });
    await restarted.app.ready();
    expect(restarted.services.system.settings.currentShowId).toBeNull();
    await restarted.close();
  });

  it('show.lock / show.unlock toggle the persisted lock', async () => {
    expect((await run('show.lock')).body).toMatchObject({
      locked: true,
      lockedBy: { kind: 'user', displayName: 'admin-user', via: 'ui' },
    });
    expect(server.services.system.settings.showLocked).toBe(true);
    expect(
      (await api<{ showLocked: boolean }>(server, 'GET', v1('/status'), { cookie })).body
        .showLocked,
    ).toBe(true);
    expect((await run('show.unlock')).body).toEqual({
      locked: false,
      lockedBy: null,
      lockedAt: null,
    });
    expect(server.services.system.settings.showLocked).toBe(false);
  });

  it('output.setChannelTest drives the engine and can release a channel', async () => {
    const set = await run('output.setChannelTest', { universe: 2, channel: 17, value: 200 });
    expect(set.body).toEqual({ universe: 2, channel: 17, value: 200 });
    expect(engine.getUniverse(2)[16]).toBe(200);
    expect(engine.getUniverse(1)[16]).toBe(0);
    await run('output.setChannelTest', { universe: 2, channel: 17, value: null });
    expect(engine.getUniverse(2)[16]).toBe(0);
    expect(engine.channelCalls.map((c) => c.value)).toEqual([200, null]);

    for (const body of [
      { universe: 1, channel: 513, value: 1 },
      { universe: 1, channel: 1, value: 256 },
      { universe: 0, channel: 1, value: 1 },
    ]) {
      const bad = await run<ErrorBody>('output.setChannelTest', body);
      expect(bad.status).toBe(400);
    }
    expect(engine.channelCalls).toHaveLength(2);
  });

  it('master.grand.set and master.blackout.toggle drive the engine', async () => {
    expect((await run('master.grand.set', { level: 0.5 })).body).toEqual({ level: 0.5 });
    expect(engine.stats()['grandMaster']).toBe(0.5);
    // A channel test is not scaled by the masters and wins over blackout (see the engine README).
    await run('output.setChannelTest', { universe: 1, channel: 1, value: 200 });
    expect(engine.getUniverse(1)[0]).toBe(200);

    expect((await run('master.blackout.toggle')).body).toEqual({ blackout: true });
    expect(engine.stats()['blackout']).toBe(true);
    expect(engine.getUniverse(1)[0]).toBe(200);
    expect((await run('master.blackout.toggle')).body).toEqual({ blackout: false });
    expect((await run('master.blackout.toggle', { on: true })).body).toEqual({ blackout: true });
    expect((await run('master.blackout.toggle', { on: true })).body).toEqual({ blackout: true });
    expect((await run('master.blackout.toggle', { on: false })).body).toEqual({ blackout: false });

    const bad = await run<ErrorBody>('master.grand.set', { level: 1.5 });
    expect(bad.status).toBe(400);
    expect(engine.stats()['grandMaster']).toBe(0.5);
  });

  it('snapshot.create copies the open show and venue files with metadata', async () => {
    const venue = await createVenue(server, cookie, 'Chapel');
    const show = await createShow(server, cookie, venue.id, 'Easter');

    const none = await run<ErrorBody>('snapshot.create', { name: 'x' });
    expect(none.status).toBe(409);
    expect(none.body.error.message).toMatch(/no show is open/i);

    await run('show.open', { showId: show.id });
    const snap = await run<Snapshot>('snapshot.create', { name: 'Before service' });
    expect(snap.status).toBe(200);
    expect(snap.body).toMatchObject({ showId: show.id, name: 'Before service', kind: 'manual' });

    const dir = join(server.dataDir, 'snapshots', snap.body.id);
    for (const file of ['show.sqlite', 'venue.sqlite', 'meta.json']) {
      expect(existsSync(join(dir, file))).toBe(true);
    }

    // The copies are consistent, independent SQLite files.
    await run('show.rename', { showId: show.id, name: 'Easter (edited)' });
    const copy = new Database(join(dir, 'show.sqlite'), { readonly: true });
    expect(copy.prepare('SELECT name, venue_id FROM show').get()).toEqual({
      name: 'Easter',
      venue_id: venue.id,
    });
    copy.close();
    const venueCopy = new Database(join(dir, 'venue.sqlite'), { readonly: true });
    expect(venueCopy.prepare('SELECT name FROM venue').get()).toEqual({ name: 'Chapel' });
    venueCopy.close();

    const auto = await run<Snapshot>('snapshot.create', {});
    expect(auto.body.name).toMatch(/Easter/);

    const list = await api<Snapshot[]>(server, 'GET', v1('/snapshots'), { cookie });
    expect(list.body.map((s) => s.id)).toEqual([auto.body.id, snap.body.id]);
    const forShow = await api<Snapshot[]>(server, 'GET', v1(`/shows/${show.id}/snapshots`), {
      cookie,
    });
    expect(forShow.body).toHaveLength(2);
    const filtered = await api<Snapshot[]>(server, 'GET', v1('/snapshots'), {
      cookie,
      query: { showId: '018f0000-0000-7000-8000-000000000000' },
    });
    expect(filtered.body).toEqual([]);
    expect(
      (await api<Snapshot>(server, 'GET', v1(`/snapshots/${snap.body.id}`), { cookie })).body.name,
    ).toBe('Before service');
  });

  describe('show.changes events', () => {
    it('are published for show, venue, snapshot and lock mutations', async () => {
      const venue = await createVenue(server, cookie);
      const show = await createShow(server, cookie, venue.id);
      await run('show.rename', { showId: show.id, name: 'Renamed' });
      await run('show.open', { showId: show.id });
      await run('snapshot.create', {});
      await run('show.lock');
      await run('venue.rename', { venueId: venue.id, name: 'Venue 2' });
      const copy = await run<Show>('show.duplicate', { showId: show.id });
      await run('show.delete', { showId: copy.body.id });
      await run('output.setChannelTest', { universe: 1, channel: 1, value: 1 }); // no event

      expect(events.map((e) => `${e.entity}.${e.op}`)).toEqual([
        'venue.create',
        'show.create',
        'show.update',
        'settings.update',
        'snapshot.create',
        'settings.update',
        'settings.update',
        'venue.update',
        'show.create',
        'show.delete',
      ]);
      const [venueCreate, showCreate, showRename, open] = events;
      expect(venueCreate).toMatchObject({ ids: [venue.id], venueId: venue.id });
      expect(venueCreate?.patch[0]).toMatchObject({ op: 'add', path: '' });
      expect(showCreate).toMatchObject({ ids: [show.id], showId: show.id, venueId: venue.id });
      expect(showCreate?.actor).toMatchObject({
        kind: 'user',
        via: 'ui',
        displayName: 'admin-user',
      });
      expect(JSON.stringify(showCreate?.actor)).not.toContain('permissions');
      expect(showRename?.patch[0]).toEqual({ op: 'replace', path: '/name', value: 'Renamed' });
      expect(open).toMatchObject({ entity: 'settings', ids: ['currentShowId'] });
      // Revisions are monotonic per show.
      const revisions = events.filter((e) => e.showId === show.id).map((e) => e.revision ?? 0);
      expect(revisions).toEqual([...revisions].sort((a, b) => a - b));
      expect(new Set(revisions).size).toBe(revisions.length);
    });

    it('are not published for failed commands', async () => {
      await run('show.create', { name: 'x', venueId: '018f0000-0000-7000-8000-000000000000' });
      await run('venue.delete', { venueId: 'nope' });
      expect(events).toEqual([]);
    });
  });
});

describe('REST convenience routes and resource reads', () => {
  it('maps shows/venues/snapshots routes onto commands', async () => {
    const server = await makeServer();
    const { cookie } = await createUserAndLogin(server, 'admin');

    const venue = await api<Venue>(server, 'POST', v1('/venues'), {
      cookie,
      body: { name: 'Hall' },
    });
    expect(venue.status).toBe(201);
    const show = await api<Show>(server, 'POST', v1('/shows'), {
      cookie,
      body: { name: 'Advent', venueId: venue.body.id },
    });
    expect(show.status).toBe(201);
    expect(
      (
        await api<Show>(server, 'PATCH', v1(`/shows/${show.body.id}`), {
          cookie,
          body: { name: 'Advent 1' },
        })
      ).body.name,
    ).toBe('Advent 1');
    expect(
      (
        await api<Venue>(server, 'PATCH', v1(`/venues/${venue.body.id}`), {
          cookie,
          body: { name: 'Hall 2' },
        })
      ).body.name,
    ).toBe('Hall 2');
    expect((await api(server, 'POST', v1(`/shows/${show.body.id}/open`), { cookie })).status).toBe(
      200,
    );
    expect((await api(server, 'POST', v1('/snapshots'), { cookie, body: {} })).status).toBe(201);
    const dup = await api<Show>(server, 'POST', v1(`/shows/${show.body.id}/duplicate`), {
      cookie,
      body: { name: 'Advent 2' },
    });
    expect(dup.status).toBe(201);
    expect(dup.body.name).toBe('Advent 2');
    expect((await api(server, 'DELETE', v1(`/shows/${dup.body.id}`), { cookie })).status).toBe(200);
    expect((await api(server, 'GET', v1('/venues'), { cookie })).status).toBe(200);

    // Bad ids and unknown resources.
    expect((await api(server, 'GET', v1('/shows/not-a-uuid'), { cookie })).status).toBe(400);
    expect(
      (await api(server, 'GET', v1('/shows/018f0000-0000-7000-8000-000000000000'), { cookie }))
        .status,
    ).toBe(404);
    expect((await api(server, 'GET', v1('/nope'), { cookie })).status).toBe(404);
    const malformed = await server.app.inject({
      method: 'POST',
      url: v1('/venues'),
      headers: { cookie, 'content-type': 'application/json' },
      payload: '{not json',
    });
    expect(malformed.statusCode).toBe(400);
    expect((JSON.parse(malformed.body) as ErrorBody).error.code).toBe('VALIDATION');
  });

  it('requires authentication and show.view for reads', async () => {
    const server = await makeServer();
    for (const path of ['/shows', '/venues', '/snapshots', '/status', '/audit', '/settings']) {
      expect((await api(server, 'GET', v1(path))).status).toBe(401);
    }
    const operator = await createUserAndLogin(server, 'operator');
    for (const path of ['/shows', '/venues', '/snapshots', '/status']) {
      expect((await api(server, 'GET', v1(path), { cookie: operator.cookie })).status).toBe(200);
    }
    // Audit and settings are admin material.
    for (const path of ['/audit', '/settings']) {
      expect((await api(server, 'GET', v1(path), { cookie: operator.cookie })).status).toBe(403);
    }
  });

  it('reads and updates settings with validation and change events', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const events: ShowChangeEvent[] = [];
    server.services.bus.subscribe((e) => {
      if (e.topic === 'show.changes') events.push(e.data as ShowChangeEvent);
    });

    const initial = await api<Record<string, unknown>>(server, 'GET', v1('/settings'), {
      cookie: admin.cookie,
    });
    expect(initial.body).toEqual({
      'network.host': '127.0.0.1',
      'network.port': 8080,
      'network.https': false,
      'security.adminPinLength': 4,
      'startup.mode': 'onOpen',
      'venue.createHouseLook': true,
      'playback.backTimeSec': null,
      'playback.backFromFirst': 'stay',
      'presets.unlink': 'type',
      'playback.snapAt': 0,
      'playback.restoreHouseReleaseSec': 1,
      'playback.confirmReleaseAll': true,
      'playback.confirmRestoreHouse': false,
      'mcp.enabled': true,
      'mcp.requireReview': true,
      'mcp.rateLimitPerMinute': 120,
      'mcp.allowedOrigins': [],
      'autosave.enabled': true,
      'autosave.intervalEnabled': true,
      'autosave.intervalMinutes': 30,
      'autosave.onlyIfChanged': true,
      'autosave.changesEnabled': false,
      'autosave.changes': 50,
      'autosave.keep': 48,
      'restorePoints.showLock.enabled': true,
      'restorePoints.showLock.onlyIfChanged': true,
      'restorePoints.service.enabled': true,
      'restorePoints.service.idleHours': 2,
      'restorePoints.pco.enabled': true,
      'backup.enabled': false,
      'backup.folder': '',
      'backup.time': '03:00',
      'backup.keep': 14,
      backupState: null,
      'midi.network.enabled': false,
      'midi.network.port': 5004,
      'midi.network.name': 'Beacon',
      'midi.network.allowed': [],
      'surfaces.ignoredPorts': [],
      showLock: false,
      showLockedBy: null,
      currentShowId: null,
      outputs: DEFAULT_OUTPUT_CONFIG,
      inputs: [],
    });

    const updated = await api<Record<string, unknown>>(server, 'PUT', v1('/settings'), {
      cookie: admin.cookie,
      body: { 'network.host': '0.0.0.0', 'startup.mode': 'onBoot' },
    });
    expect(updated.status).toBe(200);
    expect(updated.body).toMatchObject({ 'network.host': '0.0.0.0', 'startup.mode': 'onBoot' });
    expect(events.map((e) => e.ids[0])).toEqual(['network.host', 'startup.mode']);

    for (const body of [
      { 'network.port': 70000 },
      { 'startup.mode': 'sometimes' },
      { showLock: true }, // managed by commands
      { unknown: 1 },
      { 'network.host': 'bad host!' },
    ]) {
      expect(
        (await api(server, 'PUT', v1('/settings'), { cookie: admin.cookie, body })).status,
      ).toBe(400);
    }
    const programmer = await createUserAndLogin(server, 'programmer');
    expect(
      (await api(server, 'PUT', v1('/settings'), { cookie: programmer.cookie, body: {} })).status,
    ).toBe(403);
  });
});

describe('permission matrix', () => {
  type Role = 'operator' | 'programmer' | 'admin';
  interface Fixture {
    venueId: string;
    showId: string;
    open(): Promise<void>;
  }
  const cases: {
    command: string;
    input: (f: Fixture) => unknown;
    allowed: Role[];
    destructive?: boolean;
  }[] = [
    { command: 'system.ping', input: () => ({}), allowed: ['operator', 'programmer', 'admin'] },
    { command: 'show.lock', input: () => ({}), allowed: ['operator', 'programmer', 'admin'] },
    { command: 'show.unlock', input: () => ({}), allowed: ['operator', 'programmer', 'admin'] },
    {
      command: 'master.grand.set',
      input: () => ({ level: 0.4 }),
      allowed: ['operator', 'programmer', 'admin'],
    },
    {
      command: 'master.blackout.toggle',
      input: () => ({}),
      allowed: ['operator', 'programmer', 'admin'],
    },
    {
      command: 'show.open',
      input: (f) => ({ showId: f.showId }),
      allowed: ['programmer', 'admin'],
    },
    { command: 'snapshot.create', input: () => ({}), allowed: ['programmer', 'admin'] },
    {
      command: 'show.create',
      input: (f) => ({ name: 'New', venueId: f.venueId }),
      allowed: ['admin'],
    },
    {
      command: 'show.rename',
      input: (f) => ({ showId: f.showId, name: 'Renamed' }),
      allowed: ['admin'],
    },
    { command: 'show.duplicate', input: (f) => ({ showId: f.showId }), allowed: ['admin'] },
    { command: 'venue.create', input: () => ({ name: 'V' }), allowed: ['admin'] },
    {
      command: 'venue.rename',
      input: (f) => ({ venueId: f.venueId, name: 'V2' }),
      allowed: ['admin'],
    },
    { command: 'venue.setPlan', input: () => ({ gridM: 1 }), allowed: ['admin'] },
    {
      command: 'room.create',
      input: () => ({
        objects: [{ type: 'chair', x: 0, y: 1, widthM: 0.5, depthM: 0.5, heightM: 0.9 }],
      }),
      allowed: ['admin'],
    },
    {
      command: 'venue.scene.update',
      input: () => ({ haze: { enabled: true } }),
      allowed: ['admin'],
    },
    { command: 'venue.scene.removeModel', input: () => ({}), allowed: ['admin'] },
    {
      command: 'output.setChannelTest',
      input: () => ({ universe: 1, channel: 1, value: 5 }),
      allowed: ['admin'],
    },
    {
      command: 'show.delete',
      input: () => ({ showId: '018f0000-0000-7000-8000-000000000000' }),
      allowed: ['admin'],
    },
    {
      command: 'venue.delete',
      input: () => ({ venueId: '018f0000-0000-7000-8000-000000000000' }),
      allowed: ['admin'],
    },
  ];

  it.each(['operator', 'programmer', 'admin'] as const)(
    '%s gets exactly its permitted commands',
    async (role) => {
      const server = await makeServer();
      const admin = await createUserAndLogin(server, 'admin');
      const venue = await createVenue(server, admin.cookie);
      const show = await createShow(server, admin.cookie, venue.id);
      await api(server, 'POST', v1('/commands/show.open'), {
        cookie: admin.cookie,
        body: { showId: show.id },
      });
      const user = role === 'admin' ? admin : await createUserAndLogin(server, role);
      const fixture: Fixture = {
        venueId: venue.id,
        showId: show.id,
        open: () => Promise.resolve(),
      };

      for (const c of cases) {
        const res = await api<ErrorBody>(server, 'POST', v1(`/commands/${c.command}`), {
          cookie: user.cookie,
          body: c.input(fixture),
        });
        if (c.allowed.includes(role)) {
          // Allowed means "not forbidden": destructive probes on missing ids legitimately 404.
          expect(res.status, `${role} ${c.command}`).not.toBe(403);
          expect(res.status, `${role} ${c.command}`).not.toBe(423);
          if (!c.command.endsWith('.delete')) expect(res.status, `${role} ${c.command}`).toBe(200);
        } else {
          expect(res.status, `${role} ${c.command}`).toBe(403);
          expect(res.body.error.code).toBe('FORBIDDEN');
          expect(res.body.error.message).toContain(`"${c.command}"`);
        }
      }
    },
  );

  it('lets a Programmer open shows but not delete or create them', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const programmer = await createUserAndLogin(server, 'programmer');
    const venue = await createVenue(server, admin.cookie);
    const show = await createShow(server, admin.cookie, venue.id);
    const call = (name: string, body: unknown) =>
      api(server, 'POST', v1(`/commands/${name}`), { cookie: programmer.cookie, body });
    expect((await call('show.open', { showId: show.id })).status).toBe(200);
    expect((await call('show.delete', { showId: show.id })).status).toBe(403);
    expect((await call('show.create', { name: 'x', venueId: venue.id })).status).toBe(403);
    expect((await call('venue.delete', { venueId: venue.id })).status).toBe(403);
  });

  it('checks permission before Show Lock and validation', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    await api(server, 'POST', v1('/commands/show.lock'), { cookie: admin.cookie, body: {} });
    const token = await createToken(server, admin.cookie, { role: 'operator' });
    // operator lacks output.configure: 403 even though the lock is on and the input is invalid.
    const res = await api<ErrorBody>(server, 'POST', v1('/commands/output.setChannelTest'), {
      token: token.secret,
      body: { garbage: true },
    });
    expect(res.status).toBe(403);
  });
});

describe('Show Lock over the API', () => {
  it('blocks token callers with 423 except for playback, and not UI sessions', async () => {
    const engine = new FakeEngine();
    const server = await makeServer({ engine });
    const admin = await createUserAndLogin(server, 'admin');
    const operator = await createUserAndLogin(server, 'operator');
    const venue = await createVenue(server, admin.cookie);
    const show = await createShow(server, admin.cookie, venue.id);
    await api(server, 'POST', v1('/commands/show.open'), {
      cookie: admin.cookie,
      body: { showId: show.id },
    });
    const adminToken = await createToken(server, admin.cookie, { role: 'admin' });
    const opToken = await createToken(server, admin.cookie, { role: 'operator' });

    const tokenCall = (name: string, body: unknown, secret = adminToken.secret) =>
      api<ErrorBody>(server, 'POST', v1(`/commands/${name}`), { token: secret, body });

    // Unlocked: tokens work.
    expect((await tokenCall('master.grand.set', { level: 0.9 })).status).toBe(200);

    expect(
      (await api(server, 'POST', v1('/commands/show.lock'), { cookie: operator.cookie, body: {} }))
        .status,
    ).toBe(200);

    // Locked: token callers are blocked from output tests and show edits...
    for (const [name, body] of [
      ['output.setChannelTest', { universe: 1, channel: 1, value: 255 }],
      ['show.create', { name: 'Sneaky', venueId: venue.id }],
      ['show.rename', { showId: show.id, name: 'Sneaky' }],
      ['show.open', { showId: show.id }],
      ['show.delete', { showId: show.id }],
      ['venue.rename', { venueId: venue.id, name: 'Sneaky' }],
    ] as const) {
      const res = await tokenCall(name, body);
      expect(res.status, name).toBe(423);
      expect(res.body.error.code).toBe('SHOW_LOCKED');
    }
    // ...but not from commands that touch neither (reads, snapshots, ping, unlock).
    expect((await tokenCall('system.ping', {})).status).toBe(200);
    expect((await tokenCall('snapshot.create', {})).status).toBe(200);
    // Playback goes on under the lock.
    expect((await tokenCall('master.grand.set', { level: 0.2 }, opToken.secret)).status).toBe(200);
    expect(engine.stats()['grandMaster']).toBe(0.2);

    // The UI is exempt (its permissions still apply).
    expect(
      (
        await api(server, 'POST', v1('/commands/master.grand.set'), {
          cookie: operator.cookie,
          body: { level: 0.3 },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(server, 'POST', v1('/commands/show.rename'), {
          cookie: admin.cookie,
          body: { showId: show.id, name: 'UI edit' },
        })
      ).status,
    ).toBe(200);
    expect(engine.stats()['grandMaster']).toBe(0.3);

    // A token may release the lock (otherwise an integration could never recover).
    expect((await tokenCall('show.unlock', {})).status).toBe(200);
    expect((await tokenCall('master.grand.set', { level: 0.8 })).status).toBe(200);
  });
});

describe('audit log', () => {
  it('records every call including rejected ones, and serves them filtered', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin');
    const operator = await createUserAndLogin(server, 'operator');
    const token = await createToken(server, admin.cookie, { role: 'admin' });

    const call = (name: string, body: unknown, as: { cookie?: string; token?: string }) =>
      api(server, 'POST', v1(`/commands/${name}`), { body, ...as });

    await call('system.ping', { echo: 'ok' }, { cookie: admin.cookie });
    await call(
      'show.create',
      { name: 'x', venueId: '018f0000-0000-7000-8000-000000000000' },
      { cookie: operator.cookie },
    ); // FORBIDDEN
    await call(
      'output.setChannelTest',
      { universe: 1, channel: 999, value: 1 },
      { cookie: admin.cookie },
    ); // VALIDATION
    await call('show.lock', {}, { cookie: operator.cookie });
    await call('undo', {}, { token: token.secret }); // SHOW_LOCKED
    await call(
      'show.create',
      { name: 'x', venueId: '018f0000-0000-7000-8000-000000000000' },
      { cookie: admin.cookie },
    ); // NOT_FOUND

    const res = await api<
      {
        command: string;
        ok: boolean;
        errorCode?: string;
        actor: { kind: string; displayName: string; via: string };
        input?: unknown;
        durationMs?: number;
      }[]
    >(server, 'GET', v1('/audit'), { cookie: admin.cookie, query: { command: 'show.create' } });
    expect(res.status).toBe(200);
    expect(res.body.map((e) => e.errorCode)).toEqual(['NOT_FOUND', 'FORBIDDEN']);
    expect(res.body[1]).toMatchObject({
      command: 'show.create',
      ok: false,
      actor: { kind: 'user', displayName: 'operator-user', via: 'ui' },
    });
    expect(res.body[0]?.input).toEqual({
      name: 'x',
      venueId: '018f0000-0000-7000-8000-000000000000',
    });
    expect(res.body[0]?.durationMs).toBeGreaterThanOrEqual(0);

    const all = await api<{ command: string; ok: boolean; errorCode?: string }[]>(
      server,
      'GET',
      v1('/audit'),
      {
        cookie: admin.cookie,
        query: { limit: '50' },
      },
    );
    const byCommand = (name: string) => all.body.filter((e) => e.command === name);
    expect(byCommand('output.setChannelTest')[0]).toMatchObject({
      ok: false,
      errorCode: 'VALIDATION',
    });
    expect(byCommand('undo')[0]).toMatchObject({ ok: false, errorCode: 'SHOW_LOCKED' });
    expect(byCommand('system.ping')[0]).toMatchObject({ ok: true });

    // Filters.
    const tokenOnly = await api<{ actor: { kind: string } }[]>(server, 'GET', v1('/audit'), {
      cookie: admin.cookie,
      query: { actor: token.id },
    });
    expect(tokenOnly.body.length).toBeGreaterThan(0);
    expect(tokenOnly.body.every((e) => e.actor.kind === 'token')).toBe(true);
    const byName = await api<unknown[]>(server, 'GET', v1('/audit'), {
      cookie: admin.cookie,
      query: { actor: 'OPERATOR-USER' },
    });
    expect(byName.body.length).toBeGreaterThan(0);
    const limited = await api<unknown[]>(server, 'GET', v1('/audit'), {
      cookie: admin.cookie,
      query: { limit: '2' },
    });
    expect(limited.body).toHaveLength(2);
    const future = await api<unknown[]>(server, 'GET', v1('/audit'), {
      cookie: admin.cookie,
      query: { since: '2999-01-01T00:00:00.000Z' },
    });
    expect(future.body).toEqual([]);
    expect(
      (await api(server, 'GET', v1('/audit'), { cookie: admin.cookie, query: { limit: '0' } }))
        .status,
    ).toBe(400);
  });

  it('never stores PINs, passwords or token secrets', async () => {
    const server = await makeServer();
    const admin = await createUserAndLogin(server, 'admin', 'root', '5555');
    await api(server, 'POST', v1('/auth/login'), { body: { name: 'root', pin: '5555' } });
    await api(server, 'POST', v1('/auth/login'), { body: { name: 'root', pin: 'wrong-pin-9' } });
    await api(server, 'POST', v1('/users'), {
      cookie: admin.cookie,
      body: { name: 'Fran', role: 'operator', password: 'super secret pw' },
    });
    const token = await createToken(server, admin.cookie, { role: 'operator' });
    await api(server, 'POST', v1('/commands/system.ping'), {
      cookie: admin.cookie,
      body: {
        echo: 'x',
        pin: '8686',
        nested: { apiToken: token.secret, password: 'hunter2hunter2' },
        list: [{ secret: 'abc' }],
      },
    });

    const rows = server.services.system.db.prepare('SELECT * FROM audit_log').all();
    const dump = JSON.stringify(rows);
    for (const secret of [
      '5555',
      'wrong-pin-9',
      'super secret pw',
      token.secret,
      '8686',
      'hunter2hunter2',
      '"abc"',
    ]) {
      expect(dump, secret).not.toContain(secret);
    }
    const ping = server.services.system.audit.query({ command: 'system.ping' })[0];
    expect(ping?.input).toEqual({
      echo: 'x',
      pin: '[redacted]',
      nested: { apiToken: '[redacted]', password: '[redacted]' },
      list: [{ secret: '[redacted]' }],
    });
    // Account events are audited too.
    const commands = server.services.system.audit.query({ limit: 100 }).map((e) => e.command);
    expect(commands).toEqual(expect.arrayContaining(['auth.login', 'user.create', 'token.create']));
    const failed = server.services.system.audit
      .query({ command: 'auth.login' })
      .filter((e) => !e.ok);
    expect(failed[0]).toMatchObject({ errorCode: 'UNAUTHORIZED', actor: { displayName: 'root' } });
  });
});

describe('rate limiting', () => {
  it('limits tokens (not UI sessions) with a token bucket and Retry-After', async () => {
    const server = await makeServer({ rateLimit: { capacity: 3, refillPerSec: 0.01 } });
    const admin = await createUserAndLogin(server, 'admin');
    const token = await createToken(server, admin.cookie, { role: 'operator' });
    const ping = () =>
      api<ErrorBody>(server, 'POST', v1('/commands/system.ping'), {
        token: token.secret,
        body: {},
      });

    expect([await ping(), await ping(), await ping()].map((r) => r.status)).toEqual([
      200, 200, 200,
    ]);
    const limited = await ping();
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    expect(Number(limited.headers['retry-after'])).toBeGreaterThan(0);

    // Sessions are not limited, and another token has its own bucket.
    for (let i = 0; i < 10; i++) {
      expect(
        (await api(server, 'POST', v1('/commands/system.ping'), { cookie: admin.cookie, body: {} }))
          .status,
      ).toBe(200);
    }
    const other = await createToken(server, admin.cookie, { role: 'operator' });
    expect(
      (await api(server, 'POST', v1('/commands/system.ping'), { token: other.secret, body: {} }))
        .status,
    ).toBe(200);

    // Rejected-by-limit calls are audited.
    const entries = server.services.system.audit.query({ command: 'system.ping', limit: 100 });
    expect(entries.some((e) => e.errorCode === 'RATE_LIMITED')).toBe(true);
  });

  it('can be disabled', async () => {
    const server = await makeServer({ rateLimit: false });
    const admin = await createUserAndLogin(server, 'admin');
    const token = await createToken(server, admin.cookie, { role: 'operator' });
    for (let i = 0; i < 150; i++) {
      const res = await api(server, 'POST', v1('/commands/system.ping'), {
        token: token.secret,
        body: {},
      });
      expect(res.status).toBe(200);
    }
  });
});

describe('data directory', () => {
  it('creates the standard layout under the configured directory', async () => {
    const dataDir = join(makeTempDir(), 'nested', 'beacon');
    const server = await makeServer({ dataDir });
    const admin = await createUserAndLogin(server, 'admin');
    const venue = await createVenue(server, admin.cookie);
    await createShow(server, admin.cookie, venue.id);
    for (const path of ['system.sqlite', 'venues', 'shows', 'snapshots']) {
      expect(existsSync(join(dataDir, path)), path).toBe(true);
    }
  });
});
