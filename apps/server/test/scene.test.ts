import type { ShowChangeEvent, VenueScene } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { api, createToken, disposeAll, v1 } from './helpers.js';
import { buildGlb, buildGltfJson, glbOf } from './mvr-helpers.js';
import { mcpClient, mcpRig, okTool } from './mcp-helpers.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

interface UploadBody {
  scene: VenueScene;
  model: { modelId: string; name: string; bytes: number; format: 'glb' | 'gltf' };
  error?: { code: string; message: string };
}

const upload = (
  h: Harness,
  body: Buffer,
  type = 'model/gltf-binary',
  options: { cookie?: string; query?: Record<string, string>; token?: string } = {},
) =>
  api<UploadBody>(h.server, 'POST', v1('/venue/scene/model'), {
    ...(options.token ? { token: options.token } : { cookie: options.cookie ?? h.admin.cookie }),
    body,
    headers: { 'content-type': type },
    ...(options.query ? { query: options.query } : {}),
  });

const scene = async (h: Harness) => (await h.get<VenueScene>('/venue/scene')).body;

const download = (h: Harness, id: string, headers: Record<string, string> = {}) =>
  h.server.app.inject({
    method: 'GET',
    url: v1(`/venue/scene/model/${id}`),
    headers: { cookie: h.operator.cookie, ...headers },
  });

describe('scene settings', () => {
  it('returns the defaults before anything was set', async () => {
    const h = await harness();
    expect(await scene(h)).toEqual({
      haze: { enabled: false, density: 0.3 },
      floor: { visible: true },
    });
    const venue = await h.get<{ scene?: VenueScene }>(`/venues/${h.venue.id}`);
    expect(venue.body.scene).toBeUndefined();
  });

  it('needs an open show', async () => {
    const h = await harness({ openShow: false });
    expect((await h.get('/venue/scene')).status).toBe(409);
  });

  it('venue.scene.update changes haze and floor, merging fields', async () => {
    const h = await harness();
    await h.ok('venue.scene.update', { haze: { enabled: true } });
    expect((await scene(h)).haze).toEqual({ enabled: true, density: 0.3 });
    await h.ok('venue.scene.update', { haze: { density: 0.8 }, floor: { color: '#223344' } });
    expect(await scene(h)).toMatchObject({
      haze: { enabled: true, density: 0.8 },
      floor: { visible: true, color: '#223344' },
    });
    await h.ok('venue.scene.update', { floor: { visible: false, color: null } });
    expect((await scene(h)).floor).toEqual({ visible: false });
    const venue = await h.get<{ scene?: VenueScene }>(`/venues/${h.venue.id}`);
    expect(venue.body.scene?.haze.enabled).toBe(true);
  });

  it('rejects invalid values and a model change without a model', async () => {
    const h = await harness();
    for (const bad of [
      { haze: { density: 2 } },
      { floor: { color: 'red' } },
      { model: { scale: -1 } },
      { model: { units: 'miles' } },
    ]) {
      expect((await h.run('venue.scene.update', bad)).status, JSON.stringify(bad)).toBe(400);
    }
    // No model yet: placement changes make no sense without a modelId.
    expect((await h.run('venue.scene.update', { model: { scale: 2 } })).status).toBe(400);
    // A modelId that was never uploaded.
    const missing = await h.run('venue.scene.update', {
      model: { modelId: '018f0000-0000-7000-8000-000000000000' },
    });
    expect(missing.status).toBe(404);
  });

  it('is undoable and emits show.changes', async () => {
    const h = await harness();
    await h.ok('venue.scene.update', { haze: { enabled: true } });
    const event = h.events.find((e: ShowChangeEvent) => e.entity === 'scene');
    expect(event).toMatchObject({ op: 'create', ids: [h.venue.id] });
    await h.ok('undo');
    expect((await scene(h)).haze.enabled).toBe(false);
    await h.ok('redo');
    expect((await scene(h)).haze.enabled).toBe(true);
  });

  it('requires patch.edit and respects Show Lock', async () => {
    const h = await harness();
    for (const who of [h.programmer, h.operator]) {
      expect(
        (await h.run('venue.scene.update', { haze: { enabled: true } }, { cookie: who.cookie }))
          .status,
      ).toBe(403);
      expect((await h.run('venue.scene.removeModel', {}, { cookie: who.cookie })).status).toBe(403);
    }
    expect((await h.get('/venue/scene', h.operator.cookie)).status).toBe(200);
    await h.ok('show.lock');
    const token = await createToken(h.server, h.admin.cookie, { role: 'admin' });
    expect(
      (await h.run('venue.scene.update', { haze: { enabled: true } }, { token: token.secret }))
        .status,
    ).toBe(423);
    // The UI is exempt.
    expect((await h.run('venue.scene.update', { haze: { enabled: true } })).status).toBe(200);
  });
});

describe('room model upload', () => {
  it('stores a GLB, places it with defaults and serves it with immutable caching', async () => {
    const h = await harness();
    const glb = buildGlb();
    const res = await upload(h, glb, 'model/gltf-binary', { query: { name: 'Sanctuary.glb' } });
    expect(res.status).toBe(201);
    expect(res.body.model).toMatchObject({
      name: 'Sanctuary.glb',
      bytes: glb.length,
      format: 'glb',
    });
    const id = res.body.model.modelId;
    expect(res.body.scene.model).toEqual({
      modelId: id,
      name: 'Sanctuary.glb',
      position: { x: 0, y: 0, z: 0 },
      rotationDeg: { x: 0, y: 0, z: 0 },
      scale: 1,
      units: 'm',
      upAxis: 'y',
      visible: true,
    });
    expect((await scene(h)).model?.modelId).toBe(id);

    const got = await download(h, id);
    expect(got.statusCode).toBe(200);
    expect(got.headers['content-type']).toBe('model/gltf-binary');
    expect(got.headers['cache-control']).toContain('immutable');
    expect(got.headers['etag']).toBe(`"${id}"`);
    expect(got.headers['x-content-type-options']).toBe('nosniff');
    expect(got.rawPayload.equals(glb)).toBe(true);

    const cached = await download(h, id, { 'if-none-match': `"${id}"` });
    expect(cached.statusCode).toBe(304);
    expect((await h.get(`/venue/scene/model/018f0000-0000-7000-8000-000000000000`)).status).toBe(
      404,
    );
  });

  it('accepts glTF JSON with embedded buffers and octet-stream, with units and up axis', async () => {
    const h = await harness();
    const gltf = await upload(h, buildGltfJson(), 'model/gltf+json', {
      query: { units: 'mm', upAxis: 'z' },
    });
    expect(gltf.status).toBe(201);
    expect(gltf.body.model.format).toBe('gltf');
    expect(gltf.body.scene.model).toMatchObject({ units: 'mm', upAxis: 'z' });
    const got = await download(h, gltf.body.model.modelId);
    expect(got.headers['content-type']).toBe('model/gltf+json');

    const raw = await upload(h, buildGlb(), 'application/octet-stream');
    expect(raw.status).toBe(201);
    expect(raw.body.model.format).toBe('glb');
    // A replacement keeps the placement the venue already has.
    expect(raw.body.scene.model).toMatchObject({ units: 'mm', upAxis: 'z' });
  });

  it('rejects bad magic, truncated files, old versions and a mismatched content type', async () => {
    const h = await harness();
    const cases: [string, Buffer, string][] = [
      ['random bytes', Buffer.from('this is not a model at all'), 'application/octet-stream'],
      ['a png', Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), 'model/gltf-binary'],
      ['truncated glb', buildGlb().subarray(0, 40), 'model/gltf-binary'],
      ['glTF 1.0', Buffer.from(JSON.stringify({ asset: { version: '1.0' } })), 'model/gltf+json'],
      ['json without asset', Buffer.from('{"nodes":[]}'), 'model/gltf+json'],
      ['empty scene', Buffer.from('{"asset":{"version":"2.0"}}'), 'model/gltf+json'],
      ['glb sent as gltf json', buildGlb(), 'model/gltf+json'],
      ['gltf sent as glb', buildGltfJson(), 'model/gltf-binary'],
    ];
    for (const [label, body, type] of cases) {
      const res = await upload(h, body, type);
      expect(res.status, label).toBe(400);
    }
    expect((await upload(h, Buffer.alloc(0))).status).toBe(400);
    expect((await scene(h)).model).toBeUndefined();
  });

  it('rejects external references (files and URLs)', async () => {
    const h = await harness();
    const external = await upload(h, buildGlb({ externalUri: 'scene.bin' }));
    expect(external.status).toBe(400);
    expect(external.body.error?.message).toMatch(/external file/);
    const url = await upload(h, buildGlb({ externalUri: 'https://example.com/scene.bin' }));
    expect(url.status).toBe(400);
    const image = await upload(
      h,
      buildGlb({ extra: { images: [{ uri: 'http://example.com/tex.png' }] } }),
    );
    expect(image.status).toBe(400);
    expect(image.body.error?.message).toMatch(/image 0/);
    const gltfExternal = await upload(
      h,
      buildGltfJson({ buffers: [{ uri: 'file:///etc/passwd', byteLength: 36 }] }),
      'model/gltf+json',
    );
    expect(gltfExternal.status).toBe(400);
    // data: URIs are fine.
    const dataImage = await upload(
      h,
      buildGlb({ extra: { images: [{ uri: 'data:image/png;base64,AAAA' }] } }),
    );
    expect(dataImage.status).toBe(201);
  });

  it('enforces the size limit (configurable)', async () => {
    const h = await harness({ server: { maxModelBytes: 1000 } });
    const big = glbOf({ asset: { version: '2.0' }, nodes: [{ name: 'x'.repeat(2000) }] });
    expect(big.length).toBeGreaterThan(1000);
    const res = await upload(h, big);
    expect([400, 413]).toContain(res.status);
    expect((await scene(h)).model).toBeUndefined();
    expect((await upload(h, buildGlb())).status).toBe(201);
  });

  it('requires patch.edit, needs Show Lock off for tokens and stores nothing when refused', async () => {
    const h = await harness();
    expect(
      (await upload(h, buildGlb(), 'model/gltf-binary', { cookie: h.programmer.cookie })).status,
    ).toBe(403);
    expect(
      (await upload(h, buildGlb(), 'model/gltf-binary', { cookie: h.operator.cookie })).status,
    ).toBe(403);
    expect(
      (await api(h.server, 'GET', v1('/venue/scene/model/018f0000-0000-7000-8000-000000000000')))
        .status,
    ).toBe(401);
    await h.ok('show.lock');
    const token = await createToken(h.server, h.admin.cookie, { role: 'admin' });
    const locked = await upload(h, buildGlb(), 'model/gltf-binary', { token: token.secret });
    expect(locked.status).toBe(423);
    const db = h.server.services.catalog.venues.handle(h.venue.id);
    expect(db.prepare('SELECT COUNT(*) AS n FROM scene_models').get()).toEqual({ n: 0 });
  });

  it('placement updates merge per axis and undo restores the previous placement', async () => {
    const h = await harness();
    const { body } = await upload(h, buildGlb());
    h.clock.now += 5000;
    const out = await h.ok<VenueScene>('venue.scene.update', {
      model: { position: { z: 2.5 }, rotationDeg: { z: 90 }, scale: 2, units: 'ft' },
    });
    expect(out.model).toMatchObject({
      modelId: body.model.modelId,
      position: { x: 0, y: 0, z: 2.5 },
      rotationDeg: { x: 0, y: 0, z: 90 },
      scale: 2,
      units: 'ft',
    });
    h.clock.now += 5000;
    await h.ok('venue.scene.update', { model: { position: { x: 1 }, visible: false } });
    expect((await scene(h)).model).toMatchObject({
      position: { x: 1, y: 0, z: 2.5 },
      visible: false,
    });
    await h.ok('undo');
    expect((await scene(h)).model).toMatchObject({
      position: { x: 0, y: 0, z: 2.5 },
      visible: true,
    });
  });

  it('a replacement keeps the old file for undo and prunes files older than a day', async () => {
    const h = await harness();
    const first = (await upload(h, buildGlb({ name: 'first' }))).body.model.modelId;
    h.clock.now += 60_000;
    const second = (await upload(h, buildGlb({ name: 'second' }))).body.model.modelId;
    expect((await scene(h)).model?.modelId).toBe(second);
    expect((await download(h, first)).statusCode).toBe(200);
    await h.ok('undo');
    expect((await scene(h)).model?.modelId).toBe(first);
    h.clock.now += 2 * 24 * 60 * 60 * 1000;
    const third = (await upload(h, buildGlb({ name: 'third' }))).body.model.modelId;
    expect((await download(h, first)).statusCode).toBe(404);
    expect((await download(h, second)).statusCode).toBe(404);
    expect((await download(h, third)).statusCode).toBe(200);
  });

  it('venue.scene.removeModel removes the model, keeps haze and is undoable', async () => {
    const h = await harness();
    const { body } = await upload(h, buildGlb());
    h.clock.now += 5000;
    await h.ok('venue.scene.update', { haze: { enabled: true } });
    h.clock.now += 5000;
    const out = await h.ok<VenueScene>('venue.scene.removeModel');
    expect(out.model).toBeUndefined();
    expect(out.haze.enabled).toBe(true);
    // The file stays for undo.
    expect((await download(h, body.model.modelId)).statusCode).toBe(200);
    await h.ok('undo');
    expect((await scene(h)).model?.modelId).toBe(body.model.modelId);
    // Removing when there is none is fine; the DELETE route does the same.
    await h.ok('venue.scene.removeModel');
    const del = await api<VenueScene>(h.server, 'DELETE', v1('/venue/scene/model'), {
      cookie: h.admin.cookie,
    });
    expect(del.status).toBe(200);
    expect(del.body.model).toBeUndefined();
    expect((await h.run('venue.scene.removeModel', {}, { cookie: h.operator.cookie })).status).toBe(
      403,
    );
  });
});

describe('MCP describe_rig', () => {
  it('says whether the venue has a room model', async () => {
    const rig = await mcpRig();
    const c = await mcpClient(rig);
    const before = await okTool<{ venue: { hasRoomModel: boolean } }>(c, 'describe_rig', {
      detail: 'summary',
    });
    expect(before.data.venue.hasRoomModel).toBe(false);
    expect(before.text).not.toMatch(/room model/);
    const up = await upload(rig.h, buildGlb(), 'model/gltf-binary', { query: { name: 'Hall' } });
    expect(up.status).toBe(201);
    const after = await okTool<{ venue: { hasRoomModel: boolean } }>(c, 'describe_rig', {
      detail: 'summary',
    });
    expect(after.data.venue.hasRoomModel).toBe(true);
    expect(after.text).toMatch(/room model \("Hall"\)/);
  });
});
