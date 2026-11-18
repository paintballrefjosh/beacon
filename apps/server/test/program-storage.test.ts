import { join } from 'node:path';
import type {
  CueRecord,
  CuelistRecord,
  CuelistWithCues,
  Preset,
  Show,
  ShowChangeEvent,
  Snapshot,
  Venue,
} from '@beacon/core';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { SHOW_MIGRATIONS, VENUE_MIGRATIONS } from '../src/db/migrations.js';
import { openDatabase } from '../src/db/migrate.js';
import {
  api,
  createShow,
  createToken,
  createVenue,
  disposeAll,
  makeTempDir,
  v1,
} from './helpers.js';
import { addFixtures, harness, rgbwPar } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

const cuelists = async (h: Harness) =>
  (await h.get<(CuelistRecord & { cueCount: number })[]>('/cuelists')).body;

describe('default house look', () => {
  it('a new venue gets a House Lights preset and a house look pointer', async () => {
    const h = await harness();
    const venue = (await h.get<Venue>(`/venues/${h.venue.id}`)).body;
    expect(venue.settings).toEqual({
      createHouseLook: true,
      parked: {},
      houseLook: { cuelistNumber: 1000, cueNumber: '1' },
    });
    const presets = (await h.get<Preset[]>('/presets?scope=venue')).body;
    expect(presets).toHaveLength(1);
    expect(presets[0]).toMatchObject({
      name: 'House Lights',
      category: 'Intensity',
      scope: 'venue',
      number: 1,
      values: { byFixture: {}, byProfile: {} },
    });
  });

  it('a new show gets a House cuelist 1000 with cue 1 "House Lights"', async () => {
    const h = await harness();
    const lists = await cuelists(h);
    expect(lists).toHaveLength(1);
    expect(lists[0]).toMatchObject({ number: 1000, name: 'House', cueCount: 1 });
    const house = (await h.get<CuelistWithCues>(`/cuelists/${lists[0]?.id}`)).body;
    expect(house.cues[0]).toMatchObject({ number: '1', name: 'House Lights', values: {} });
    // The next cuelist the user makes is number 1, not 1001.
    const mine = await h.ok<CuelistRecord>('cuelist.create', { name: 'Service' });
    expect(mine.number).toBe(1);
  });

  it('references the preset for every fixture the venue has when a show is created', async () => {
    const h = await harness();
    const par = rgbwPar();
    const fixtures = await addFixtures(h, par, { count: 2 }, 1);
    // Fixtures that exist at creation time are included; later ones are not.
    const second = await createShow(h.server, h.admin.cookie, h.venue.id, 'Second');
    await addFixtures(h, rgbwPar(), { count: 1 }, 1);
    await h.ok('show.open', { showId: second.id });

    const [house] = await cuelists(h);
    expect(house).toMatchObject({ number: 1000, name: 'House' });
    const cues = (await h.get<CueRecord[]>(`/cuelists/${house?.id}/cues`)).body;
    expect(cues).toHaveLength(1);
    const presets = (await h.get<Preset[]>('/presets?scope=venue')).body;
    const lights = presets.find((p) => p.name === 'House Lights') as Preset;
    // The empty preset was filled with Dimmer 80 % for the profiles in use.
    expect(lights.values.byProfile).toEqual({
      [fixtures[0]?.profileId as string]: { Dimmer: { kind: 'raw', value: 0.8 } },
    });
    expect(Object.keys(cues[0]?.values ?? {}).sort()).toEqual(fixtures.map((f) => f.id).sort());
    for (const attrs of Object.values(cues[0]?.values ?? {})) {
      expect(attrs).toEqual({ Dimmer: { kind: 'preset', presetId: lights.id } });
    }
  });

  it('does not overwrite a House Lights preset the user has already filled in', async () => {
    const h = await harness();
    const par = rgbwPar();
    const [f] = await addFixtures(h, par, { count: 1 }, 1);
    const lights = (await h.get<Preset[]>('/presets?scope=venue')).body[0] as Preset;
    await h.ok('preset.update', {
      presetId: lights.id,
      values: {
        byFixture: { set: { [f?.id as string]: { Dimmer: { kind: 'raw', value: 0.3 } } } },
      },
    });
    await createShow(h.server, h.admin.cookie, h.venue.id, 'Second');
    const after = (await h.get<Preset>(`/presets/${lights.id}`)).body;
    expect(after.values.byProfile).toEqual({});
    expect(after.values.byFixture[f?.id as never]).toEqual({ Dimmer: { kind: 'raw', value: 0.3 } });
  });

  it('creates nothing when the venue was created without a house look', async () => {
    const h = await harness();
    const quiet = (
      await api<Venue>(h.server, 'POST', v1('/commands/venue.create'), {
        cookie: h.admin.cookie,
        body: { name: 'Chapel', createHouseLook: false },
      })
    ).body;
    expect(quiet.settings).toEqual({ createHouseLook: false, houseLook: null, parked: {} });
    const show = await createShow(h.server, h.admin.cookie, quiet.id, 'Chapel service');
    await h.ok('show.open', { showId: show.id });
    expect(await cuelists(h)).toEqual([]);
    expect((await h.get<Preset[]>('/presets')).body).toEqual([]);
  });

  it('follows the venue.createHouseLook setting for new venues', async () => {
    const h = await harness();
    await api(h.server, 'PUT', v1('/settings'), {
      cookie: h.admin.cookie,
      body: { 'venue.createHouseLook': false },
    });
    const venue = await createVenue(h.server, h.admin.cookie, 'Off');
    expect(venue.settings.createHouseLook).toBe(false);
    const show = await createShow(h.server, h.admin.cookie, venue.id, 'Off show');
    await h.ok('show.open', { showId: show.id });
    expect(await cuelists(h)).toEqual([]);
  });

  it('can be pointed at another cuelist, which stops new shows getting "House"', async () => {
    const h = await harness();
    const events: ShowChangeEvent[] = [];
    h.server.services.bus.subscribe((e) => {
      if (e.topic === 'show.changes') events.push(e.data as ShowChangeEvent);
    });
    const venue = await h.ok<Venue>('venue.setHouseLook', {
      venueId: h.venue.id,
      houseLook: { cuelistNumber: 5, cueNumber: '2' },
    });
    expect(venue.settings.houseLook).toEqual({ cuelistNumber: 5, cueNumber: '2' });
    expect(events.at(-1)).toMatchObject({
      entity: 'venue',
      op: 'update',
      ids: [h.venue.id],
      patch: [
        { op: 'replace', path: '/settings/houseLook', value: { cuelistNumber: 5, cueNumber: '2' } },
        expect.objectContaining({ path: '/updatedAt' }),
      ],
    });
    const show = await createShow(h.server, h.admin.cookie, h.venue.id, 'Custom');
    await h.ok('show.open', { showId: show.id });
    expect(await cuelists(h)).toEqual([]);

    // Clearing it goes back to the default.
    await h.ok('venue.setHouseLook', { venueId: h.venue.id, houseLook: null });
    const third = await createShow(h.server, h.admin.cookie, h.venue.id, 'Default again');
    await h.ok('show.open', { showId: third.id });
    expect((await cuelists(h)).map((l) => l.number)).toEqual([1000]);

    // Admin only (patch.edit).
    expect(
      (
        await h.run(
          'venue.setHouseLook',
          { venueId: h.venue.id, houseLook: null },
          { cookie: h.programmer.cookie },
        )
      ).status,
    ).toBe(403);
    expect(
      (await h.run('venue.setHouseLook', { venueId: h.venue.id, houseLook: { cuelistNumber: 0 } }))
        .status,
    ).toBe(400);
  });

  it('a duplicated show keeps its house look', async () => {
    const h = await harness();
    const copy = await h.ok<Show>('show.duplicate', { showId: h.show.id });
    await h.ok('show.open', { showId: copy.id });
    expect((await cuelists(h)).map((l) => l.name)).toEqual(['House']);
  });
});

describe('snapshot.restore', () => {
  async function programmed(h: Harness) {
    const list = await h.ok<CuelistRecord>('cuelist.create', { name: 'Service' });
    const cue = await h.ok<CueRecord>('cue.create', { cuelistId: list.id, name: 'Walk in' });
    return { list, cue };
  }

  it('restores the show, takes a safety snapshot, clears undo and keeps working', async () => {
    const h = await harness();
    const { list, cue } = await programmed(h);
    const snapshot = await h.ok<Snapshot>('snapshot.create', { name: 'Good' });

    // Change things after the snapshot.
    await h.ok('cue.create', { cuelistId: list.id, name: 'Oops' });
    await h.ok('cue.update', { cueId: cue.id, name: 'Changed' });
    await h.ok('cuelist.create', { name: 'Extra' });
    expect((await cuelists(h)).length).toBe(3);
    h.events.length = 0;

    const res = await api<{ show: Show; snapshot: Snapshot; safetySnapshot: Snapshot }>(
      h.server,
      'POST',
      v1(`/shows/${h.show.id}/snapshots/${snapshot.id}/restore`),
      { cookie: h.admin.cookie },
    );
    expect(res.status).toBe(200);
    expect(res.body.show.id).toBe(h.show.id);
    expect(res.body.snapshot.id).toBe(snapshot.id);
    expect(res.body.safetySnapshot).toMatchObject({ kind: 'auto', showId: h.show.id });

    expect((await cuelists(h)).map((l) => l.name).sort()).toEqual(['House', 'Service']);
    const cues = (await h.get<CueRecord[]>(`/cuelists/${list.id}/cues`)).body;
    expect(cues.map((c) => c.name)).toEqual(['Walk in']);

    // The safety snapshot is listed and the undo history is gone.
    const snapshots = (await h.get<Snapshot[]>(`/shows/${h.show.id}/snapshots`)).body;
    expect(snapshots.map((s) => s.id)).toContain(res.body.safetySnapshot.id);
    const history = (await h.get<{ undo: unknown[]; redo: unknown[] }>('/history')).body;
    expect(history).toEqual({ undo: [], redo: [] });
    expect((await h.run('undo')).body).toMatchObject({ applied: 0 });

    // Clients are told to reload the show.
    const reload = h.events.find((e) => e.entity === 'show');
    expect(reload).toMatchObject({ op: 'update', ids: [h.show.id], patch: [], showId: h.show.id });
    expect(h.events.some((e) => e.entity === 'snapshot' && e.op === 'create')).toBe(true);
    expect(reload?.actor.id).toBe(h.admin.userId);

    // The reopened file takes writes, undo works again, and the safety snapshot undoes the restore.
    await h.ok('cue.create', { cuelistId: list.id, name: 'After' });
    expect((await h.get<CueRecord[]>(`/cuelists/${list.id}/cues`)).body.length).toBe(2);
    await h.ok('undo');
    expect((await h.get<CueRecord[]>(`/cuelists/${list.id}/cues`)).body.length).toBe(1);
    await h.ok('snapshot.restore', { snapshotId: res.body.safetySnapshot.id });
    expect((await cuelists(h)).length).toBe(3);
  });

  it('restores a show that is not the open one', async () => {
    const h = await harness();
    const { list } = await programmed(h);
    const snapshot = await h.ok<Snapshot>('snapshot.create', {});
    await h.ok('cue.create', { cuelistId: list.id });
    const other = await createShow(h.server, h.admin.cookie, h.venue.id, 'Other');
    await h.ok('show.open', { showId: other.id });
    await h.ok('snapshot.restore', { snapshotId: snapshot.id });
    await h.ok('show.open', { showId: h.show.id });
    expect((await h.get<CueRecord[]>(`/cuelists/${list.id}/cues`)).body.length).toBe(1);
  });

  it('is Admin only, blocked by Show Lock for tokens, and checks the snapshot belongs to the show', async () => {
    const h = await harness();
    const snapshot = await h.ok<Snapshot>('snapshot.create', {});
    for (const cookie of [h.operator.cookie, h.programmer.cookie]) {
      expect(
        (await h.run('snapshot.restore', { snapshotId: snapshot.id }, { cookie })).status,
      ).toBe(403);
    }
    expect((await h.run('snapshot.restore', { snapshotId: crypto.randomUUID() })).status).toBe(404);
    const other = await createShow(h.server, h.admin.cookie, h.venue.id, 'Other');
    expect(
      (
        await api(h.server, 'POST', v1(`/shows/${other.id}/snapshots/${snapshot.id}/restore`), {
          cookie: h.admin.cookie,
        })
      ).status,
    ).toBe(404);
    const token = await createToken(h.server, h.admin.cookie, { role: 'admin' });
    await h.ok('show.lock');
    expect(
      (await h.run('snapshot.restore', { snapshotId: snapshot.id }, { token: token.secret }))
        .status,
    ).toBe(423);
    expect((await h.run('snapshot.restore', { snapshotId: snapshot.id })).status).toBe(200);
  });
});

describe('storage migrations', () => {
  it('adds unique numbers to existing venue and show files', () => {
    const dir = makeTempDir();
    const showPath = join(dir, 'show.sqlite');
    const venuePath = join(dir, 'venue.sqlite');
    const options = { backupDir: join(dir, 'backups') };

    const oldShow = openDatabase(showPath, {
      ...options,
      kind: 'show',
      migrations: SHOW_MIGRATIONS.slice(0, 1),
    });
    oldShow.db.prepare('INSERT INTO cuelists (id, data) VALUES (?, ?)').run('l1', '{"number":1}');
    oldShow.db.prepare('INSERT INTO cuelists (id, data) VALUES (?, ?)').run('l2', '{"number":2}');
    oldShow.db
      .prepare('INSERT INTO cues (id, cuelist_id, data) VALUES (?, ?, ?)')
      .run('c1', 'l1', '{"number":"1.5"}');
    oldShow.db.close();
    const oldVenue = openDatabase(venuePath, {
      ...options,
      kind: 'venue',
      migrations: VENUE_MIGRATIONS.slice(0, 3),
    });
    oldVenue.db.prepare('INSERT INTO groups (id, data) VALUES (?, ?)').run('g1', '{"number":1}');
    oldVenue.db.close();

    const show = openDatabase(showPath, { ...options, kind: 'show', migrations: SHOW_MIGRATIONS });
    expect(show.migration).toMatchObject({ from: 1, to: SHOW_MIGRATIONS.length });
    expect(show.migration.backupPath).toBeDefined();
    const insertCue = show.db.prepare('INSERT INTO cues (id, cuelist_id, data) VALUES (?, ?, ?)');
    // "1.50" is the same number as "1.5" in the same cuelist, but not in another one.
    expect(() => insertCue.run('c2', 'l1', '{"number":"1.50"}')).toThrow(/UNIQUE/);
    insertCue.run('c3', 'l2', '{"number":"1.50"}');
    insertCue.run('c4', 'l1', '{"number":"1.15"}');
    expect(() => insertCue.run('c5', 'l1', '{"number":"1.15"}')).toThrow(/UNIQUE/);
    expect(() =>
      show.db.prepare('INSERT INTO cuelists (id, data) VALUES (?, ?)').run('l3', '{"number":2}'),
    ).toThrow(/UNIQUE/);
    const insertPreset = show.db.prepare('INSERT INTO presets (id, data) VALUES (?, ?)');
    insertPreset.run('p1', '{"category":"Color","number":1}');
    insertPreset.run('p2', '{"category":"Beam","number":1}');
    expect(() => insertPreset.run('p3', '{"category":"Color","number":1}')).toThrow(/UNIQUE/);
    // Deleting a cuelist still cascades to its cues in SQL.
    show.db.prepare('DELETE FROM cuelists WHERE id = ?').run('l1');
    expect(show.db.prepare('SELECT COUNT(*) AS n FROM cues').get()).toEqual({ n: 1 });
    show.db.close();

    const venue = openDatabase(venuePath, {
      ...options,
      kind: 'venue',
      migrations: VENUE_MIGRATIONS,
    });
    expect(venue.migration).toMatchObject({ from: 3, to: VENUE_MIGRATIONS.length });
    expect(() =>
      venue.db.prepare('INSERT INTO groups (id, data) VALUES (?, ?)').run('g2', '{"number":1}'),
    ).toThrow(/UNIQUE/);
    venue.db.prepare('INSERT INTO groups (id, data) VALUES (?, ?)').run('g3', '{"number":2}');
    const venuePresets = venue.db.prepare('INSERT INTO presets (id, data) VALUES (?, ?)');
    venuePresets.run('p1', '{"category":"Position","number":1}');
    expect(() => venuePresets.run('p2', '{"category":"Position","number":1}')).toThrow(/UNIQUE/);
    venue.db.close();

    const check = new Database(showPath, { readonly: true });
    expect(check.pragma('user_version', { simple: true })).toBe(SHOW_MIGRATIONS.length);
    check.close();
  });
});
