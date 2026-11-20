import { join } from 'node:path';
import type { Binding, ShowChangeEvent, Surface, SurfacePorts, SurfaceView } from '@beacon/core';
import { surfacePortsSchema, surfaceViewSchema } from '@beacon/core';
import { listTemplates } from '@beacon/surfaces';
import { afterEach, describe, expect, it } from 'vitest';
import { SYSTEM_MIGRATIONS } from '../src/db/migrations.js';
import { openDatabase } from '../src/db/migrate.js';
import { RealMidiDriver } from '../src/surfaces/real-midi-driver.js';
import { api, createToken, disposeAll, makeTempDir, v1 } from './helpers.js';
import { harness } from './rig-helpers.js';
import {
  addApc,
  APC,
  applyCuelistPlayback,
  makeCuelists,
  surfaceHarness,
} from './surfaces-helpers.js';

afterEach(disposeAll);

interface History {
  applied: number;
  warnings: string[];
}

describe('storage', () => {
  it('migration 5 adds the surfaces and bindings tables, with a backup of the old file', () => {
    const dir = makeTempDir();
    const path = join(dir, 'system.sqlite');
    const old = openDatabase(path, {
      kind: 'system',
      migrations: SYSTEM_MIGRATIONS.slice(0, 4),
      backupDir: join(dir, 'backups'),
    });
    old.db.close();
    const upgraded = openDatabase(path, {
      kind: 'system',
      migrations: SYSTEM_MIGRATIONS,
      backupDir: join(dir, 'backups'),
    });
    expect(upgraded.migration.from).toBe(4);
    expect(upgraded.migration.backupPath).toBeDefined();
    const tables = upgraded.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as { name: string }[];
    expect(tables.map((t) => t.name)).toEqual(expect.arrayContaining(['surfaces', 'bindings']));
    upgraded.db.close();
  });
});

describe('surface and binding commands', () => {
  it('creates, updates and deletes surfaces; GET /surfaces shows bindings and status', async () => {
    const h = await surfaceHarness();
    const surface = await addApc(h, { templateId: 'akai-apc-mini-mk2' });
    expect(surface).toMatchObject({ name: 'APC', kind: 'midi', enabled: true });

    const bindings = await applyCuelistPlayback(h, surface.id);
    expect(bindings.length).toBeGreaterThan(30);
    expect(bindings.every((b) => b.surfaceId === surface.id)).toBe(true);

    const list = await h.get<SurfaceView[]>('/surfaces');
    expect(list.status).toBe(200);
    expect(() => surfaceViewSchema.array().parse(list.body)).not.toThrow();
    const view = list.body[0] as SurfaceView;
    expect(view.id).toBe(surface.id);
    expect(view.bindings).toHaveLength(bindings.length);
    expect(view.status).toMatchObject({ connected: true, lastInputAt: null, learning: false });
    expect(view.status.error).toBeUndefined();

    const one = await h.get<SurfaceView>(`/surfaces/${surface.id}`);
    expect(one.body.id).toBe(surface.id);
    const bs = await h.get<Binding[]>(`/surfaces/${surface.id}/bindings`);
    expect(bs.body).toHaveLength(bindings.length);
    expect((await h.get('/surfaces/00000000-0000-7000-8000-000000000000')).status).toBe(404);

    const updated = await h.ok<Surface>('surface.update', {
      surfaceId: surface.id,
      name: 'Renamed',
      mscDeviceId: 5,
      clockIn: true,
    });
    expect(updated).toMatchObject({ name: 'Renamed', mscDeviceId: 5, clockIn: true });
    const cleared = await h.ok<Surface>('surface.update', {
      surfaceId: surface.id,
      mscDeviceId: null,
    });
    expect(cleared.mscDeviceId).toBeUndefined();

    const bindingId = bindings[0]?.id as string;
    const changed = await h.ok<Binding>('binding.update', {
      bindingId,
      behavior: 'toggle',
      options: { offArgs: { x: 1 } },
    });
    expect(changed.behavior).toBe('toggle');
    expect(
      (await h.ok<Binding>('binding.update', { bindingId, options: null })).options,
    ).toBeUndefined();
    await h.ok('binding.delete', { bindingId });
    expect((await h.get<Binding[]>(`/surfaces/${surface.id}/bindings`)).body).toHaveLength(
      bindings.length - 1,
    );

    const del = await h.ok<{ deletedBindings: number }>('surface.delete', {
      surfaceId: surface.id,
    });
    expect(del.deletedBindings).toBe(bindings.length - 1);
    expect((await h.get<SurfaceView[]>('/surfaces')).body).toEqual([]);
  });

  it('applyTemplate with replace swaps the bindings and records the template', async () => {
    const h = await surfaceHarness();
    const surface = await addApc(h);
    await applyCuelistPlayback(h, surface.id);
    const faders = await h.ok<{ bindings: Binding[] }>('binding.applyTemplate', {
      surfaceId: surface.id,
      templateId: 'akai-apc-mini-mk2',
      presetId: 'faders-only',
      options: { firstCuelist: 5 },
      replace: true,
    });
    const now = (await h.get<Binding[]>(`/surfaces/${surface.id}/bindings`)).body;
    expect(now.map((b) => b.id).sort()).toEqual(faders.bindings.map((b) => b.id).sort());
    expect(now.every((b) => b.behavior === 'fader')).toBe(true);
    expect(now.some((b) => b.args['cuelistNumber'] === 5)).toBe(true);
    expect((await h.get<SurfaceView>(`/surfaces/${surface.id}`)).body.templateId).toBe(
      'akai-apc-mini-mk2',
    );
  });

  it('rejects bad input', async () => {
    const h = await surfaceHarness();
    const surface = await addApc(h);
    const bad = async (name: string, body: unknown, status: number) =>
      expect((await h.run(name, body)).status, `${name} ${JSON.stringify(body)}`).toBe(status);
    await bad('surface.create', { name: 'x', kind: 'midi', enabled: true }, 400);
    await bad(
      'surface.create',
      { name: 'x', kind: 'osc', osc: { listenPort: 9000 }, mscDeviceId: 1, enabled: true },
      400,
    );
    await bad(
      'surface.create',
      { name: 'x', kind: 'midi', midi: { inputName: 'a' }, templateId: 'nope', enabled: true },
      400,
    );
    await h.ok('surface.create', {
      name: 'osc',
      kind: 'osc',
      osc: { listenPort: 49211 },
      enabled: false,
    });
    await bad(
      'surface.create',
      { name: 'osc2', kind: 'osc', osc: { listenPort: 49211 }, enabled: false },
      409,
    );
    await bad(
      'binding.create',
      {
        surfaceId: surface.id,
        input: { kind: 'midi-note', number: 1 },
        command: 'no.suchCommand',
        args: {},
        behavior: 'trigger',
      },
      400,
    );
    await bad(
      'binding.create',
      {
        surfaceId: '00000000-0000-7000-8000-000000000000',
        input: { kind: 'midi-note', number: 1 },
        command: 'cuelist.go',
        args: {},
        behavior: 'trigger',
      },
      404,
    );
    await bad(
      'binding.applyTemplate',
      { surfaceId: surface.id, templateId: 'akai-apc-mini-mk2', presetId: 'nope' },
      400,
    );
    await bad('binding.applyTemplate', { surfaceId: surface.id, templateId: 'nope' }, 400);
    await bad('surface.delete', { surfaceId: '00000000-0000-7000-8000-000000000000' }, 404);
  });

  it('undo and redo restore a deleted surface together with its bindings (per actor)', async () => {
    const h = await surfaceHarness();
    const surface = await addApc(h);
    await applyCuelistPlayback(h, surface.id);
    const count = (await h.get<Binding[]>(`/surfaces/${surface.id}/bindings`)).body.length;
    await h.ok('surface.delete', { surfaceId: surface.id });
    expect((await h.get<SurfaceView[]>('/surfaces')).body).toEqual([]);

    // Another admin has nothing to undo: histories are per actor.
    const other = await h.ok<History>('undo', {}, { cookie: h.admin2.cookie });
    expect(other.applied).toBe(0);

    expect((await h.ok<History>('undo', {})).applied).toBe(1);
    const back = (await h.get<SurfaceView[]>('/surfaces')).body;
    expect(back).toHaveLength(1);
    expect(back[0]?.bindings).toHaveLength(count);
    expect(back[0]?.status.connected).toBe(true);

    expect((await h.ok<History>('redo', {})).applied).toBe(1);
    expect((await h.get<SurfaceView[]>('/surfaces')).body).toEqual([]);
    // undo the delete and the template, then the creation
    await h.ok('undo', { steps: 3 });
    expect((await h.get<SurfaceView[]>('/surfaces')).body).toEqual([]);
  });

  it('undo works with no show open (the system history bucket)', async () => {
    const h = await surfaceHarness({ openShow: false });
    const surface = await addApc(h);
    expect((await h.ok<History>('undo', {})).applied).toBe(1);
    expect((await h.get<SurfaceView[]>('/surfaces')).body).toEqual([]);
    expect((await h.ok<History>('redo', {})).applied).toBe(1);
    expect((await h.get<SurfaceView[]>('/surfaces')).body.map((s) => s.id)).toEqual([surface.id]);
  });

  it('publishes machine-level change events without a show or venue', async () => {
    const h = await surfaceHarness();
    const surface = await addApc(h, { templateId: 'akai-apc-mini-mk2' });
    await applyCuelistPlayback(h, surface.id);
    await h.ok('surface.delete', { surfaceId: surface.id });
    const events = h.events.filter((e: ShowChangeEvent) => e.entity === 'surface');
    expect(events.map((e) => e.op)).toEqual(['create', 'update', 'delete']);
    expect(events[0]?.patch[0]).toMatchObject({ op: 'add', path: '' });
    expect(events[0]?.actor.kind).toBe('user');
    // Bindings are part of the surface: their changes are an (empty-patch) update of it.
    expect(events[1]?.patch).toEqual([]);
    expect(events[1]?.ids).toEqual([surface.id]);
    for (const e of events) {
      expect(e.showId ?? null).toBeNull();
      expect(e.venueId ?? null).toBeNull();
    }
  });
});

describe('permissions and Show Lock', () => {
  it('needs surfaces.configure to change things and show.view to read', async () => {
    const h = await surfaceHarness();
    const body = {
      name: 'X',
      kind: 'midi',
      midi: { inputName: APC },
      enabled: true,
    };
    // Operators cannot configure; Programmers can (SPEC §2.1 default), Admins can.
    expect((await h.run('surface.create', body, { cookie: h.operator.cookie })).status).toBe(403);
    expect((await h.run('surface.create', body, { cookie: h.programmer.cookie })).status).toBe(200);
    // ... but everyone with show.view can read.
    expect((await h.get('/surfaces', h.operator.cookie)).status).toBe(200);
    expect((await h.get('/surfaces/ports', h.operator.cookie)).status).toBe(200);
    expect((await api(h.server, 'GET', v1('/surfaces'))).status).toBe(401);

    const viewer = await createToken(h.server, h.admin.cookie, { permissions: ['show.view'] });
    expect((await h.run('surface.create', body, { token: viewer.secret })).status).toBe(403);
    expect((await api(h.server, 'GET', v1('/surfaces'), { token: viewer.secret })).status).toBe(
      200,
    );
    const configurer = await createToken(h.server, h.admin.cookie, {
      permissions: ['show.view', 'surfaces.configure'],
    });
    expect((await h.run('surface.create', body, { token: configurer.secret })).status).toBe(200);

    // Revoking the permission from the Programmer role takes effect at once.
    await h.ok('role.setPermissions', {
      overrides: { programmer: { 'surfaces.configure': false } },
    });
    expect((await h.run('surface.create', body, { cookie: h.programmer.cookie })).status).toBe(403);
  });

  it('configuration is UI-only while Show Lock is on', async () => {
    const h = await surfaceHarness();
    const surface = await addApc(h);
    const configurer = await createToken(h.server, h.admin.cookie, {
      permissions: ['show.view', 'surfaces.configure'],
    });
    await h.ok('show.lock');
    const res = await h.run(
      'surface.update',
      { surfaceId: surface.id, name: 'Nope' },
      { token: configurer.secret },
    );
    expect(res.status).toBe(423);
    expect((await h.run('surface.update', { surfaceId: surface.id, name: 'Yes' })).status).toBe(
      200,
    );
  });

  it('commands are audited and not offered to MCP', async () => {
    const h = await surfaceHarness();
    await addApc(h);
    const row = h.server.services.system.audit.query({ command: 'surface.create' })[0];
    expect(row?.actor.kind).toBe('user');
    expect(h.server.registry.get('surface.create')?.mcp).toBe(false);
    expect(h.server.registry.missing([]).length).toBe(0);
    const missing = h.server.registry
      .list()
      .map((d) => d.name)
      .filter((n) => n.startsWith('surface.') || n.startsWith('binding.'));
    expect(missing.sort()).toEqual(
      [
        'binding.applyTemplate',
        'binding.create',
        'binding.delete',
        'binding.update',
        'surface.cancelLearn',
        'surface.create',
        'surface.delete',
        'surface.learn',
        'surface.update',
      ].sort(),
    );
  });
});

describe('ports and templates', () => {
  it('GET /surfaces/ports lists the fake driver ports', async () => {
    const h = await surfaceHarness({ devices: [APC, 'Other'] });
    const res = await h.get<SurfacePorts>('/surfaces/ports');
    expect(() => surfacePortsSchema.parse(res.body)).not.toThrow();
    expect(res.body.midi).toEqual({
      available: true,
      inputs: [APC, 'Other'],
      outputs: [APC, 'Other'],
      driver: 'fake',
    });
    expect(res.body.osc.available).toBe(true);
  });

  it('GET /surfaces/templates returns every template with controls and presets', async () => {
    const h = await surfaceHarness();
    const res =
      await h.get<{ id: string; controls: unknown[]; presets: { id: string }[] }[]>(
        '/surfaces/templates',
      );
    expect(res.status).toBe(200);
    expect(res.body.map((t) => t.id)).toEqual(listTemplates().map((t) => t.id));
    const apc = res.body.find((t) => t.id === 'akai-apc-mini-mk2');
    expect(apc?.controls.length).toBeGreaterThan(50);
    expect(apc?.presets.map((p) => p.id)).toContain('cuelist-playback');
  });

  it('a real driver that cannot load reports available: false and the server keeps running', async () => {
    const driver = new RealMidiDriver({
      load: () => {
        throw new Error('libasound.so.2: cannot open shared object file');
      },
    });
    const h = await harness({ server: { surfaces: { midiDriver: driver } } });
    const ports = await h.get<SurfacePorts>('/surfaces/ports');
    expect(ports.status).toBe(200);
    expect(ports.body.midi).toMatchObject({
      available: false,
      error: expect.stringContaining('libasound') as unknown,
      inputs: [],
      outputs: [],
      driver: 'real',
    });
    // A MIDI surface can still be configured; it just reports why it is not connected.
    const surface = await addApc(h);
    const view = (await h.get<SurfaceView>(`/surfaces/${surface.id}`)).body;
    expect(view.status.connected).toBe(false);
    expect(view.status.error).toContain('libasound');
    // ... and the rest of the API works.
    expect((await h.run('system.ping')).status).toBe(200);
  });

  it('the default real driver never crashes the server whatever the machine offers', async () => {
    const h = await harness();
    const ports = (await h.get<SurfacePorts>('/surfaces/ports')).body;
    expect(ports.midi.driver).toBe('real');
    expect(typeof ports.midi.available).toBe('boolean');
    if (!ports.midi.available) expect(ports.midi.error).toBeTruthy();
  });

  it('an RtMidi that cannot initialise is reported, not thrown', () => {
    const driver = new RealMidiDriver({
      load: () => ({
        Input: class {
          constructor() {
            throw new Error('Failed to initialise RtMidi');
          }
        } as never,
        Output: class {} as never,
      }),
    });
    expect(driver.listPorts()).toEqual({
      available: false,
      error: 'Failed to initialise RtMidi',
      inputs: [],
      outputs: [],
    });
    expect(driver.status().available).toBe(false);
    driver.close();
  });
});

describe('surfaces survive show changes', () => {
  it('are machine-level: a second show sees the same surfaces', async () => {
    const h = await surfaceHarness();
    await addApc(h);
    const show2 = await h.ok<{ id: string }>('show.create', { name: 'Other', venueId: h.venue.id });
    await h.ok('show.open', { showId: show2.id });
    expect((await h.get<SurfaceView[]>('/surfaces')).body).toHaveLength(1);
    await makeCuelists(h, 1);
  });
});
