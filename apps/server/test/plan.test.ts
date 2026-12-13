import { join } from 'node:path';
import type { ShowChangeEvent, VenuePlan } from '@beacon/core';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { VENUE_MIGRATIONS } from '../src/db/migrations.js';
import { openDatabase } from '../src/db/migrate.js';
import { MAX_PLAN_IMAGE_BYTES } from '../src/http/routes-plan.js';
import { sniffPlanImage } from '../src/import-worker/sniff-image.js';
import { api, createToken, disposeAll, makeTempDir, v1 } from './helpers.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(32)]);
const WEBP = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.from([0x24, 0, 0, 0]),
  Buffer.from('WEBPVP8 '),
  Buffer.alloc(32),
]);
const SVG = Buffer.from(
  '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="10" height="5"><rect width="10" height="5" fill="#ccc"/></svg>',
);

const upload = (h: Harness, body: Buffer, type: string, as = h.admin.cookie, query = {}) =>
  api<VenuePlan & { error?: { code: string; message: string } }>(
    h.server,
    'POST',
    v1('/plan/background'),
    { cookie: as, body, headers: { 'content-type': type }, query },
  );

const plan = async (h: Harness) => (await h.get<VenuePlan>('/plan')).body;

describe('plan settings', () => {
  it('returns the defaults before anything was set', async () => {
    const h = await harness();
    expect(await plan(h)).toEqual({
      widthM: 20,
      depthM: 12,
      gridM: 0.5,
      snap: true,
      origin: 'downstage-center',
      labels: 'number',
      labelIntensity: false,
      labelVisibility: 'always',
    });
  });

  it('needs an open show', async () => {
    const h = await harness({ openShow: false });
    expect((await h.get('/plan')).status).toBe(409);
  });

  it('venue.setPlan changes only the given fields and is visible on the venue', async () => {
    const h = await harness();
    const out = await h.ok<VenuePlan>('venue.setPlan', { widthM: 30, snap: false });
    expect(out).toMatchObject({ widthM: 30, depthM: 12, snap: false, gridM: 0.5 });
    await h.ok('venue.setPlan', { labels: 'both', gridM: 0.25 });
    expect(await plan(h)).toMatchObject({ widthM: 30, snap: false, labels: 'both', gridM: 0.25 });
    await h.ok('venue.setPlan', { labelIntensity: true, labelVisibility: 'focus' });
    expect(await plan(h)).toMatchObject({
      labels: 'both',
      labelIntensity: true,
      labelVisibility: 'focus',
    });
    const venue = await h.get<{ plan?: VenuePlan }>(`/venues/${h.venue.id}`);
    expect(venue.body.plan).toMatchObject({ widthM: 30, labels: 'both' });
  });

  it('rejects invalid values', async () => {
    const h = await harness();
    for (const bad of [{ widthM: 0 }, { gridM: -1 }, { labels: 'huge' }, { depthM: 5000 }]) {
      expect((await h.run('venue.setPlan', bad)).status).toBe(400);
    }
    expect((await plan(h)).widthM).toBe(20);
  });

  it('is undoable and redoable, and emits show.changes', async () => {
    const h = await harness();
    await h.ok('venue.setPlan', { widthM: 40 });
    const event = h.events.find((e: ShowChangeEvent) => e.entity === 'plan');
    expect(event).toMatchObject({ op: 'create', ids: [h.venue.id] });
    await h.ok('venue.setPlan', { widthM: 50 });
    expect(h.events.filter((e) => e.entity === 'plan').at(-1)).toMatchObject({
      op: 'update',
      patch: [{ op: 'replace', path: '/widthM', value: 50 }],
    });
    // The two edits are within the coalescing window: one undo step back to the defaults.
    await h.ok('undo');
    expect((await plan(h)).widthM).toBe(20);
    await h.ok('redo');
    expect((await plan(h)).widthM).toBe(50);
  });

  it('keeps separate undo steps when edits are further apart than the window', async () => {
    const h = await harness();
    await h.ok('venue.setPlan', { widthM: 40 });
    h.clock.now += 5000;
    await h.ok('venue.setPlan', { widthM: 50 });
    await h.ok('undo');
    expect((await plan(h)).widthM).toBe(40);
  });

  it('requires patch.edit and respects Show Lock', async () => {
    const h = await harness();
    for (const who of [h.programmer, h.operator]) {
      expect((await h.run('venue.setPlan', { gridM: 1 }, { cookie: who.cookie })).status).toBe(403);
    }
    // Everybody with show.view can read it.
    expect((await h.get('/plan', h.operator.cookie)).status).toBe(200);
    await h.ok('show.lock');
    const token = await createToken(h.server, h.admin.cookie, { role: 'admin' });
    expect((await h.run('venue.setPlan', { gridM: 1 }, { token: token.secret })).status).toBe(423);
  });
});

describe('plan background', () => {
  it('uploads, serves and deletes an image', async () => {
    const h = await harness();
    const res = await upload(h, PNG, 'image/png', h.admin.cookie, { aspect: 0.5 });
    expect(res.status).toBe(201);
    const bg = res.body.background;
    expect(bg).toMatchObject({ x: 0, y: 6, widthM: 20, heightM: 10, opacity: 0.5, rotationDeg: 0 });
    expect((await plan(h)).background?.imageId).toBe(bg?.imageId);

    const got = await api<Buffer>(h.server, 'GET', v1(`/plan/background/${bg?.imageId}`), {
      cookie: h.operator.cookie,
    });
    expect(got.status).toBe(200);
    expect(got.headers['content-type']).toBe('image/png');
    expect(got.headers['cache-control']).toContain('immutable');
    expect(got.headers['x-content-type-options']).toBe('nosniff');
    expect(got.headers['etag']).toBe(`"${bg?.imageId}"`);

    const cached = await api(h.server, 'GET', v1(`/plan/background/${bg?.imageId}`), {
      cookie: h.operator.cookie,
      headers: { 'if-none-match': `"${bg?.imageId}"` },
    });
    expect(cached.status).toBe(304);

    const del = await api<VenuePlan>(h.server, 'DELETE', v1('/plan/background'), {
      cookie: h.admin.cookie,
    });
    expect(del.status).toBe(200);
    expect(del.body.background).toBeUndefined();
    expect(
      (
        await api(h.server, 'GET', v1(`/plan/background/${bg?.imageId}`), {
          cookie: h.admin.cookie,
        })
      ).status,
    ).toBe(404);
    // Deleting again is fine.
    expect(
      (await api(h.server, 'DELETE', v1('/plan/background'), { cookie: h.admin.cookie })).status,
    ).toBe(200);
  });

  it('accepts jpeg, webp and svg', async () => {
    const h = await harness();
    expect((await upload(h, JPEG, 'image/jpeg')).status).toBe(201);
    expect((await upload(h, WEBP, 'image/webp')).status).toBe(201);
    expect((await upload(h, SVG, 'image/svg+xml')).status).toBe(201);
  });

  it('serves svg sandboxed with the right type', async () => {
    const h = await harness();
    const { body } = await upload(h, SVG, 'image/svg+xml; charset=utf-8');
    const got = await api(h.server, 'GET', v1(`/plan/background/${body.background?.imageId}`), {
      cookie: h.admin.cookie,
    });
    expect(got.headers['content-type']).toContain('image/svg+xml');
    expect(got.headers['content-security-policy']).toContain('sandbox');
    expect(got.headers['x-content-type-options']).toBe('nosniff');
  });

  it('rejects unsupported types, mismatched content, scripts and empty bodies', async () => {
    const h = await harness();
    const gif = Buffer.from('GIF89a' + 'x'.repeat(20));
    expect((await upload(h, gif, 'image/gif')).status).toBe(400);
    expect((await upload(h, PNG, 'image/jpeg')).status).toBe(400);
    expect(
      (await upload(h, Buffer.from('<html><script>1</script></html>'), 'image/png')).status,
    ).toBe(400);
    const evil = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    );
    expect((await upload(h, evil, 'image/svg+xml')).status).toBe(400);
    const handler = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="x()"></svg>');
    expect((await upload(h, handler, 'image/svg+xml')).status).toBe(400);
    expect((await upload(h, Buffer.alloc(0), 'image/png')).status).toBe(400);
    // Wrong content type altogether.
    expect((await upload(h, PNG, 'application/json')).status).toBe(400);
    expect((await plan(h)).background).toBeUndefined();
  });

  it('rejects images over 15 MB', async () => {
    const h = await harness();
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_PLAN_IMAGE_BYTES)]);
    const res = await upload(h, big, 'image/png');
    expect([400, 413]).toContain(res.status);
    expect((await plan(h)).background).toBeUndefined();
  });

  it('requires patch.edit to upload or delete, show.view to read', async () => {
    const h = await harness();
    expect((await upload(h, PNG, 'image/png', h.programmer.cookie)).status).toBe(403);
    expect((await upload(h, PNG, 'image/png', h.operator.cookie)).status).toBe(403);
    const ok = await upload(h, PNG, 'image/png');
    const id = ok.body.background?.imageId;
    expect(
      (await api(h.server, 'DELETE', v1('/plan/background'), { cookie: h.programmer.cookie }))
        .status,
    ).toBe(403);
    expect((await api(h.server, 'GET', v1(`/plan/background/${id}`))).status).toBe(401);
    expect((await h.get(`/plan/background/${id}`, h.operator.cookie)).status).toBe(200);
  });

  it('does not store the image when the command is refused (Show Lock)', async () => {
    const h = await harness();
    await h.ok('show.lock');
    const token = await createToken(h.server, h.admin.cookie, { role: 'admin' });
    const res = await api(h.server, 'POST', v1('/plan/background'), {
      token: token.secret,
      body: PNG,
      headers: { 'content-type': 'image/png' },
    });
    expect(res.status).toBe(423);
    const db = h.server.services.catalog.venues.handle(h.venue.id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM plan_images').get()).toEqual({ n: 0 });
  });

  it('places the background through venue.setPlan and validates it', async () => {
    const h = await harness();
    const first = await upload(h, PNG, 'image/png');
    const imageId = first.body.background?.imageId as string;
    const out = await h.ok<VenuePlan>('venue.setPlan', {
      background: { x: 1, y: 2, widthM: 8, heightM: 4, opacity: 0.8, rotationDeg: 90 },
    });
    expect(out.background).toEqual({
      imageId,
      x: 1,
      y: 2,
      widthM: 8,
      heightM: 4,
      opacity: 0.8,
      rotationDeg: 90,
    });
    // A background that does not exist yet needs every placement field and a stored image.
    await h.ok('venue.setPlan', { background: null });
    expect((await h.run('venue.setPlan', { background: { opacity: 0.2 } })).status).toBe(400);
    expect(
      (
        await h.run('venue.setPlan', {
          background: {
            imageId: '018f0000-0000-7000-8000-000000000000',
            x: 0,
            y: 0,
            widthM: 1,
            heightM: 1,
          },
        })
      ).status,
    ).toBe(404);
  });

  it('keeps a replaced image for undo and prunes old unreferenced ones', async () => {
    const h = await harness();
    const first = (await upload(h, PNG, 'image/png')).body.background?.imageId as string;
    h.clock.now += 5000;
    const second = (await upload(h, JPEG, 'image/jpeg')).body.background?.imageId as string;
    expect(second).not.toBe(first);
    const db = h.server.services.catalog.venues.handle(h.venue.id);
    const ids = () =>
      (db.prepare('SELECT id FROM plan_images').all() as { id: string }[]).map((r) => r.id).sort();
    expect(ids()).toEqual([first, second].sort());
    await h.ok('undo');
    expect((await plan(h)).background?.imageId).toBe(first);
    h.clock.now += 25 * 60 * 60 * 1000;
    const third = (await upload(h, WEBP, 'image/webp')).body.background?.imageId as string;
    expect(ids()).toEqual([third]);
  });
});

describe('sniffPlanImage', () => {
  it('identifies by content', () => {
    expect(sniffPlanImage(PNG)).toBe('image/png');
    expect(sniffPlanImage(JPEG)).toBe('image/jpeg');
    expect(sniffPlanImage(WEBP)).toBe('image/webp');
    expect(sniffPlanImage(SVG)).toBe('image/svg+xml');
    expect(sniffPlanImage(Buffer.from('plain text'))).toBeNull();
    expect(sniffPlanImage(Buffer.from('<svg xmlns:x="a"><foreignObject/></svg>'))).toBeNull();
  });
});

describe('venue migration 3', () => {
  it('adds the plan tables to an existing venue file and keeps its data', () => {
    const dir = makeTempDir();
    const path = join(dir, 'venue.sqlite');
    const options = { kind: 'venue' as const, backupDir: join(dir, 'backups') };
    const old = openDatabase(path, { ...options, migrations: VENUE_MIGRATIONS.slice(0, 2) });
    old.db
      .prepare(
        `INSERT INTO venue (id, name, settings, created_at, updated_at) VALUES ('v', 'Old', '{}', 't', 't')`,
      )
      .run();
    old.db.close();
    const { db, migration } = openDatabase(path, { ...options, migrations: VENUE_MIGRATIONS });
    expect(migration).toMatchObject({ from: 2, to: VENUE_MIGRATIONS.length });
    const names = (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
    ).map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(['plan', 'plan_images']));
    expect(db.prepare('SELECT name FROM venue').get()).toEqual({ name: 'Old' });
    db.close();
    expect(Database).toBeDefined();
  });
});

describe('openapi', () => {
  it('documents the plan routes', async () => {
    const h = await harness();
    const doc = await api<{ paths: Record<string, unknown> }>(h.server, 'GET', v1('/openapi.json'));
    expect(Object.keys(doc.body.paths)).toEqual(
      expect.arrayContaining(['/plan', '/plan/background', '/plan/background/{imageId}']),
    );
  });
});
