import { join } from 'node:path';
import type { RoomObject, ShowChangeEvent } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { VENUE_MIGRATIONS } from '../src/db/migrations.js';
import { openDatabase } from '../src/db/migrate.js';
import { createToken, disposeAll, makeTempDir } from './helpers.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

const rect = (overrides: Record<string, unknown> = {}) => ({
  type: 'rectangle',
  name: 'Riser',
  x: 0,
  y: 4,
  widthM: 6,
  depthM: 3,
  heightM: 0.4,
  ...overrides,
});

const person = (name: string, x: number) => ({
  type: 'person',
  name,
  x,
  y: 5,
  widthM: 0.5,
  depthM: 0.4,
  heightM: 1.75,
});

const list = async (h: Harness): Promise<RoomObject[]> =>
  (await h.get<RoomObject[]>('/room-objects')).body;

const create = async (h: Harness, ...objects: Record<string, unknown>[]): Promise<RoomObject[]> =>
  (await h.ok<{ objects: RoomObject[] }>('room.create', { objects })).objects;

/** A harness whose room is empty: the seeded stage and captions are deleted first. */
async function emptyRoom(): Promise<Harness> {
  const h = await harness();
  const seeded = await list(h);
  await h.ok('room.delete', { ids: seeded.map((o) => o.id) });
  return h;
}

describe('room objects', () => {
  it('starts with the stage and its UPSTAGE / AUDIENCE captions, needs an open show, and everyone with show.view can read', async () => {
    const h = await harness();
    const seeded = await list(h);
    expect(seeded.map((o) => [o.type, o.name])).toEqual([
      ['stage', ''],
      ['label', 'UPSTAGE'],
      ['label', 'AUDIENCE'],
    ]);
    expect(seeded[0]).toMatchObject({ x: 0, y: 6, widthM: 20, depthM: 12, heightM: 0 });
    expect(seeded[1]).toMatchObject({ x: 0, y: 12.55 });
    expect(seeded[2]).toMatchObject({ x: 0, y: -0.55 });
    expect((await h.get('/room-objects', h.operator.cookie)).status).toBe(200);
    const closed = await harness({ openShow: false });
    expect((await closed.get('/room-objects')).status).toBe(409);
  });

  it('creates objects with defaults, ids and a drawing order that puts new ones on top', async () => {
    const h = await emptyRoom();
    const [riser, vocal] = await create(h, rect(), person('Vocal 1', -1));
    expect(riser).toMatchObject({
      type: 'rectangle',
      name: 'Riser',
      rotationDeg: 0,
      locked: false,
      order: 1,
    });
    expect(vocal).toMatchObject({ name: 'Vocal 1', order: 2 });
    expect(riser?.id).toMatch(/^[0-9a-f-]{36}$/);
    const [later] = await create(h, rect({ name: 'Second' }));
    expect(later?.order).toBe(3);
    expect((await list(h)).map((o) => o.name)).toEqual(['Riser', 'Vocal 1', 'Second']);
  });

  it('validates the shape of each type', async () => {
    const h = await emptyRoom();
    const bad = [
      // a line has exactly two points
      { ...rect(), type: 'line' },
      { ...rect(), type: 'line', points: [{ x: 0, y: 0 }] },
      { ...rect(), type: 'polyline' },
      // only lines have points, only chair rows have a count
      {
        ...rect(),
        points: [
          { x: 0, y: 0 },
          { x: 1, y: 1 },
        ],
      },
      { ...rect(), count: 4 },
      { ...rect(), widthM: 0 },
      { ...rect(), color: 'red' },
    ];
    for (const object of bad) {
      expect((await h.run('room.create', { objects: [object] })).status).toBe(400);
    }
    expect(await list(h)).toEqual([]);
  });

  it('derives the size of lines and chair rows', async () => {
    const h = await emptyRoom();
    const [line, row] = await create(
      h,
      {
        type: 'polyline',
        name: 'Wall',
        x: 2,
        y: 8,
        widthM: 1,
        depthM: 1,
        heightM: 2.4,
        points: [
          { x: -3, y: -1 },
          { x: 1, y: -1 },
          { x: 1, y: 2 },
        ],
      },
      {
        type: 'chair-row',
        name: 'Row A',
        x: 0,
        y: -6,
        widthM: 1,
        depthM: 0.5,
        heightM: 0.9,
        count: 10,
        spacingM: 0.5,
      },
    );
    expect(line).toMatchObject({ widthM: 4, depthM: 3 });
    expect(row).toMatchObject({ count: 10, spacingM: 0.5, widthM: 5 });
    const [updated] = (
      await h.ok<{ objects: RoomObject[] }>('room.update', {
        updates: [{ id: row?.id, count: 12 }],
      })
    ).objects;
    expect(updated).toMatchObject({ count: 12, widthM: 6 });
  });

  it('updates fields and clears color and elevation with null', async () => {
    const h = await emptyRoom();
    const [truss] = await create(h, {
      type: 'truss',
      name: 'Front truss',
      x: 0,
      y: 1,
      widthM: 10,
      depthM: 0.3,
      heightM: 0.3,
      elevationM: 5,
      color: '#aabbcc',
    });
    const res = await h.ok<{ objects: RoomObject[] }>('room.update', {
      updates: [{ id: truss?.id, name: 'FOH truss', elevationM: 6, rotationDeg: 10 }],
    });
    expect(res.objects[0]).toMatchObject({ name: 'FOH truss', elevationM: 6, rotationDeg: 10 });
    const cleared = await h.ok<{ objects: RoomObject[] }>('room.update', {
      updates: [{ id: truss?.id, color: null, elevationM: null }],
    });
    expect(cleared.objects[0]?.color).toBeUndefined();
    expect(cleared.objects[0]?.elevationM).toBeUndefined();
    expect(
      (await h.run('room.update', { updates: [{ id: crypto.randomUUID(), name: 'x' }] })).status,
    ).toBe(404);
  });

  it('moves and rotates a multi-selection in one step, and undoes it', async () => {
    const h = await emptyRoom();
    const objects = await create(h, rect(), person('Vocal 1', -1), person('Vocal 2', 1));
    const ids = objects.map((o) => o.id);
    h.clock.now += 5000;
    await h.ok('room.move', {
      moves: [
        { id: ids[0], x: 1, y: 5 },
        { id: ids[1], x: -2, y: 6, rotationDeg: 90 },
        { id: ids[2], rotationDeg: 45 },
      ],
    });
    let now = await list(h);
    expect(now.find((o) => o.id === ids[0])).toMatchObject({ x: 1, y: 5 });
    expect(now.find((o) => o.id === ids[1])).toMatchObject({ x: -2, y: 6, rotationDeg: 90 });
    expect(now.find((o) => o.id === ids[2])).toMatchObject({ x: 1, y: 5, rotationDeg: 45 });
    expect(h.events.filter((e: ShowChangeEvent) => e.entity === 'roomObject').at(-1)).toMatchObject(
      {
        op: 'update',
      },
    );

    await h.ok('undo');
    now = await list(h);
    expect(now.find((o) => o.id === ids[0])).toMatchObject({ x: 0, y: 4 });
    expect(now.find((o) => o.id === ids[2])).toMatchObject({ rotationDeg: 0 });
    await h.ok('redo');
    expect((await list(h)).find((o) => o.id === ids[1])).toMatchObject({ rotationDeg: 90 });
  });

  it('merges drags within the coalescing window into one undo step', async () => {
    const h = await emptyRoom();
    const [object] = await create(h, rect());
    h.clock.now += 5000;
    await h.ok('room.move', { moves: [{ id: object?.id, x: 1 }] });
    await h.ok('room.move', { moves: [{ id: object?.id, x: 2 }] });
    await h.ok('undo');
    expect((await list(h))[0]).toMatchObject({ x: 0 });
  });

  it('deletes, undoes the delete and the create', async () => {
    const h = await emptyRoom();
    const objects = await create(h, rect(), person('Vocal 1', 0));
    await h.ok('room.delete', { ids: [objects[0]?.id] });
    expect((await list(h)).map((o) => o.name)).toEqual(['Vocal 1']);
    expect((await h.run('room.delete', { ids: [objects[0]?.id] })).status).toBe(404);
    await h.ok('undo');
    expect((await list(h)).map((o) => o.name)).toEqual(['Riser', 'Vocal 1']);
    await h.ok('undo');
    expect(await list(h)).toEqual([]);
  });

  it('refuses to move, change or delete a locked object until it is unlocked', async () => {
    const h = await emptyRoom();
    const [object] = await create(h, rect({ locked: true }));
    const id = object?.id;
    expect((await h.run('room.move', { moves: [{ id, x: 3 }] })).status).toBe(409);
    expect((await h.run('room.update', { updates: [{ id, widthM: 9 }] })).status).toBe(409);
    expect((await h.run('room.delete', { ids: [id] })).status).toBe(409);
    // Renaming and unlocking are allowed.
    await h.ok('room.update', { updates: [{ id, name: 'Main riser' }] });
    await h.ok('room.update', { updates: [{ id, locked: false }] });
    await h.ok('room.move', { moves: [{ id, x: 3 }] });
    expect((await list(h))[0]).toMatchObject({ name: 'Main riser', x: 3, locked: false });
  });

  it('is atomic: one bad item changes nothing', async () => {
    const h = await emptyRoom();
    const [a, b] = await create(h, rect(), rect({ name: 'B', locked: true }));
    const res = await h.run('room.move', {
      moves: [
        { id: a?.id, x: 9 },
        { id: b?.id, x: 9 },
      ],
    });
    expect(res.status).toBe(409);
    expect((await list(h)).find((o) => o.id === a?.id)?.x).toBe(0);
  });

  it('needs patch.edit (read-only roles can look but not change) and respects Show Lock', async () => {
    const h = await emptyRoom();
    const [object] = await create(h, rect());
    for (const who of [h.operator, h.programmer]) {
      const as = { cookie: who.cookie };
      expect((await h.run('room.create', { objects: [rect()] }, as)).status).toBe(403);
      expect(
        (await h.run('room.update', { updates: [{ id: object?.id, name: 'x' }] }, as)).status,
      ).toBe(403);
      expect((await h.run('room.move', { moves: [{ id: object?.id, x: 1 }] }, as)).status).toBe(
        403,
      );
      expect((await h.run('room.delete', { ids: [object?.id] }, as)).status).toBe(403);
      expect((await h.get('/room-objects', who.cookie)).status).toBe(200);
    }
    expect(await list(h)).toHaveLength(1);
    await h.ok('show.lock');
    const token = await createToken(h.server, h.admin.cookie, { role: 'admin' });
    expect(
      (await h.run('room.create', { objects: [rect()] }, { token: token.secret })).status,
    ).toBe(423);
  });

  it('is readable through the MCP describe_rig data and resource', async () => {
    const h = await emptyRoom();
    await create(h, person('Vocal 1', 0));
    const { readResource } = await import('../src/mcp/resources.js');
    const actor = { kind: 'user', id: h.admin.userId, name: 'a', role: 'admin' } as never;
    const read = readResource(h.server.services, actor, 'beacon://room') as RoomObject[];
    expect(read).toHaveLength(1);
    expect(read[0]).toMatchObject({ type: 'person', name: 'Vocal 1' });
  });
});

describe('room objects migration', () => {
  it('adds the table to an existing venue database without touching its rows', () => {
    const dir = makeTempDir();
    const path = join(dir, 'venue.sqlite');
    const old = openDatabase(path, {
      kind: 'venue',
      migrations: VENUE_MIGRATIONS.slice(0, 5),
      backupDir: join(dir, 'backups'),
    });
    old.db
      .prepare("INSERT INTO groups (id, data) VALUES ('g1', ?)")
      .run(JSON.stringify({ id: 'g1', number: 1, name: 'Wash', fixtureIds: [] }));
    old.db.close();
    const upgraded = openDatabase(path, {
      kind: 'venue',
      migrations: VENUE_MIGRATIONS,
      backupDir: join(dir, 'backups'),
    });
    expect(upgraded.migration).toMatchObject({ from: 5, to: VENUE_MIGRATIONS.length });
    expect(upgraded.db.prepare('SELECT COUNT(*) AS n FROM groups').get()).toEqual({ n: 1 });
    // The upgrade seeds the stage and its two captions (and nothing else).
    expect(upgraded.db.prepare('SELECT COUNT(*) AS n FROM room_objects').get()).toEqual({ n: 3 });
    upgraded.db
      .prepare('INSERT INTO room_objects (id, data) VALUES (?, ?)')
      .run('o1', JSON.stringify({ id: 'o1', order: 7 }));
    expect(upgraded.db.prepare('SELECT z_order FROM room_objects WHERE id = ?').get('o1')).toEqual({
      z_order: 7,
    });
    upgraded.db.close();
  });
});

describe('stage migration (version 7)', () => {
  const objectsOf = (db: { prepare(sql: string): { all(): unknown[] } }) =>
    (db.prepare('SELECT data FROM room_objects ORDER BY z_order').all() as { data: string }[]).map(
      (row) => JSON.parse(row.data) as RoomObject,
    );
  const open = (path: string, version: number, dir: string) =>
    openDatabase(path, {
      kind: 'venue',
      migrations: VENUE_MIGRATIONS.slice(0, version),
      backupDir: join(dir, 'backups'),
    });

  it('turns the plan box and captions of an existing venue into objects, once', () => {
    const dir = makeTempDir();
    const path = join(dir, 'venue.sqlite');
    const old = open(path, 6, dir);
    old.db
      .prepare("INSERT INTO plan (id, data) VALUES ('v1', ?)")
      .run(JSON.stringify({ id: 'v1', widthM: 30, depthM: 10, gridM: 1 }));
    old.db.close();

    const upgraded = open(path, VENUE_MIGRATIONS.length, dir);
    expect(upgraded.migration).toMatchObject({ from: 6, to: VENUE_MIGRATIONS.length });
    const [stage, upstage, audience] = objectsOf(upgraded.db);
    expect(stage).toMatchObject({
      type: 'stage',
      x: 0,
      y: 5,
      widthM: 30,
      depthM: 10,
      heightM: 0,
      rotationDeg: 0,
      locked: false,
    });
    expect(upstage).toMatchObject({ type: 'label', name: 'UPSTAGE', x: 0 });
    expect(audience).toMatchObject({ type: 'label', name: 'AUDIENCE', x: 0 });
    // Above the upstage edge and below the downstage edge, text behind everything else.
    expect(upstage?.y).toBeGreaterThan(10);
    expect(audience?.y).toBeLessThan(0);
    expect(stage?.order).toBeLessThan(upstage?.order ?? 0);

    // The user deletes them all; opening the file again never puts them back.
    upgraded.db.prepare('DELETE FROM room_objects').run();
    upgraded.db.close();
    const again = open(path, VENUE_MIGRATIONS.length, dir);
    expect(again.migration).toMatchObject({
      from: VENUE_MIGRATIONS.length,
      to: VENUE_MIGRATIONS.length,
    });
    expect(objectsOf(again.db)).toEqual([]);
    again.db.close();
  });

  it('uses the default 20 x 12 stage without a plan, and sits behind existing objects', () => {
    const dir = makeTempDir();
    const path = join(dir, 'venue.sqlite');
    const old = open(path, 6, dir);
    old.db
      .prepare('INSERT INTO room_objects (id, data) VALUES (?, ?)')
      .run('o1', JSON.stringify({ id: 'o1', type: 'person', order: -4 }));
    old.db.close();
    const upgraded = open(path, VENUE_MIGRATIONS.length, dir);
    const objects = objectsOf(upgraded.db);
    expect(objects).toHaveLength(4);
    expect(objects[0]).toMatchObject({ type: 'stage', y: 6, widthM: 20, depthM: 12 });
    expect(Math.max(...objects.slice(0, 3).map((o) => o.order))).toBeLessThan(-4);
    expect(objects[3]?.id).toBe('o1');
    upgraded.db.close();
  });
});

describe('stage captions', () => {
  it('are seeded in the language the venue was created with', async () => {
    const h = await harness();
    const venue = await h.ok<{ id: string }>('venue.create', {
      name: 'Kirche',
      captions: { upstage: 'HINTERBÜHNE', audience: 'PUBLIKUM' },
    });
    const show = await h.ok<{ id: string }>('show.create', {
      name: 'Gottesdienst',
      venueId: venue.id,
    });
    await h.ok('show.open', { showId: show.id });
    const labels = (await list(h)).filter((o) => o.type === 'label');
    expect(labels.map((o) => o.name)).toEqual(['HINTERBÜHNE', 'PUBLIKUM']);
    // The width follows the longer text.
    expect(labels[0]?.widthM).toBeGreaterThan(labels[1]?.widthM ?? 0);
  });
});
