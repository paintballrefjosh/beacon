import type { Fixture, FixtureProfile, MvrImportResult, MvrUpload, VenueScene } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { parseGltf } from '../src/scene/gltf.js';
import { api, createToken, disposeAll, v1 } from './helpers.js';
import {
  PNG,
  buildGdtf,
  buildGlb,
  buildMvr,
  fixtureXml,
  matrixXml,
  rot90z,
} from './mvr-helpers.js';
import type { MvrFixtureSpec } from './mvr-helpers.js';
import { harness } from './rig-helpers.js';
import type { Harness } from './rig-helpers.js';

afterEach(disposeAll);

const GDTF_FILE = 'Acme@Gobo Spot@1.gdtf';
const SPEC = 'Acme@Gobo Spot@1';

const spec = (n: number, extra: Partial<MvrFixtureSpec> = {}): MvrFixtureSpec => ({
  uuid: `uuid-${n}`,
  name: `Spot ${n}`,
  gdtf: SPEC,
  mode: 'Standard',
  fixtureId: String(100 + n),
  ...extra,
});

const fixturesXml = (...fixtures: MvrFixtureSpec[]): string => fixtures.map(fixtureXml).join('');

const mvrOf = (fixtures: MvrFixtureSpec[], files: Record<string, Uint8Array | string> = {}) =>
  buildMvr({ children: fixturesXml(...fixtures), files: { [GDTF_FILE]: buildGdtf(), ...files } });

const uploadMvr = (
  h: Harness,
  bytes: Buffer,
  type = 'application/x-mvr',
  cookie = h.admin.cookie,
) =>
  api<MvrUpload & { error?: { message: string } }>(h.server, 'POST', v1('/venue/import/mvr'), {
    cookie,
    body: bytes,
    headers: { 'content-type': type },
  });

const importMvr = async (
  h: Harness,
  bytes: Buffer,
  options: Record<string, unknown> = {},
): Promise<MvrImportResult> => {
  const up = await uploadMvr(h, bytes);
  expect(up.status).toBe(201);
  return h.ok<MvrImportResult>('venue.importMvr', { uploadId: up.body.uploadId, ...options });
};

const profiles = async (h: Harness) => (await h.get<FixtureProfile[]>('/profiles')).body;

describe('MVR upload', () => {
  it('parses the file and previews it with the default options', async () => {
    const h = await harness();
    const res = await uploadMvr(
      h,
      mvrOf([spec(1, { address: '514' }), spec(2, { address: '3.10' })]),
    );
    expect(res.status).toBe(201);
    expect(res.body.uploadId).toMatch(/^[0-9a-f-]{36}$/);
    const { preview } = res.body;
    expect(preview.version).toBe('1.6');
    expect(preview.summary).toMatchObject({ fixtures: 2, add: 2, skip: 0, profilesImported: 1 });
    expect(preview.fixtures.map((f) => [f.number, f.patch])).toEqual([
      [101, { universe: 2, address: 2 }],
      [102, { universe: 3, address: 10 }],
    ]);
    // Nothing was written.
    expect(await h.fixtures()).toEqual([]);
    expect(await profiles(h)).toEqual([]);
  });

  it('accepts application/zip and rejects non-MVR files', async () => {
    const h = await harness();
    expect((await uploadMvr(h, mvrOf([spec(1)]), 'application/zip')).status).toBe(201);
    const bad = await uploadMvr(h, Buffer.from('definitely not a zip file'), 'application/x-mvr');
    expect(bad.status).toBe(400);
    expect(bad.body.error?.message).toMatch(/not a valid MVR/);
    const noScene = await uploadMvr(h, Buffer.from(mvrOf([]).subarray(0, 10)), 'application/x-mvr');
    expect(noScene.status).toBe(400);
  });

  it('needs patch.edit and an open show', async () => {
    const h = await harness();
    for (const who of [h.programmer, h.operator]) {
      expect((await uploadMvr(h, mvrOf([spec(1)]), 'application/x-mvr', who.cookie)).status).toBe(
        403,
      );
    }
    const closed = await harness({ openShow: false });
    expect((await uploadMvr(closed, mvrOf([spec(1)]))).status).toBe(409);
  });
});

describe('venue.importMvr', () => {
  it('a dry run reports everything and changes nothing', async () => {
    const h = await harness();
    const up = await uploadMvr(
      h,
      mvrOf([
        spec(1, {
          address: '1',
          matrix: matrixXml(1500, -2000, 6250, rot90z),
        }),
      ]),
    );
    const out = await h.ok<MvrImportResult>('venue.importMvr', {
      uploadId: up.body.uploadId,
      dryRun: true,
    });
    expect(out).toMatchObject({ dryRun: true, applied: false });
    expect(out.fixtures[0]).toMatchObject({
      uuid: 'uuid-1',
      name: 'Spot 1',
      number: 101,
      layer: 'Lighting',
      action: 'add',
      profile: { status: 'imported', name: 'Acme Gobo Spot', gdtfSpec: SPEC },
      mode: { name: 'Standard', found: true },
      patch: { universe: 1, address: 1 },
      position: { x: 1.5, y: -2, z: 6.25 },
      rotation: { x: 0, y: 0, z: 90 },
    });
    expect(await h.fixtures()).toEqual([]);
    expect(await profiles(h)).toEqual([]);
    // No change was recorded.
    expect(h.events.filter((e) => e.entity === 'fixture' || e.entity === 'profile')).toEqual([]);
  });

  it('adds fixtures with profile, patch, position, rotation and the mvr tag', async () => {
    const h = await harness();
    const out = await importMvr(
      h,
      mvrOf([
        spec(1, { address: '1', matrix: matrixXml(1500, -2000, 6250, rot90z) }),
        spec(2, { address: '514', mode: 'Extended' }),
        spec(3),
      ]),
    );
    expect(out).toMatchObject({ dryRun: false, applied: true });
    expect(out.summary).toMatchObject({ add: 3, skip: 0, profilesImported: 1, patchConflicts: 0 });
    const fixtures = await h.fixtures();
    expect(fixtures.map((f) => [f.number, f.name, f.patch])).toEqual([
      [101, 'Spot 1', { universe: 1, address: 1 }],
      [102, 'Spot 2', { universe: 2, address: 2 }],
      [103, 'Spot 3', null],
    ]);
    expect(fixtures[0]).toMatchObject({
      position: { x: 1.5, y: -2, z: 6.25 },
      rotation: { x: 0, y: 0, z: 90 },
      tags: ['mvr:uuid-1'],
    });
    const list = await profiles(h);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ manufacturer: 'Acme', model: 'Gobo Spot', source: 'gdtf' });
    const [first, second] = fixtures as [Fixture, Fixture];
    expect(list[0]?.modes.find((m) => m.id === first.modeId)?.name).toBe('Standard');
    expect(list[0]?.modes.find((m) => m.id === second.modeId)?.name).toBe('Extended');
    expect(h.events.some((e) => e.entity === 'fixture' && e.op === 'create')).toBe(true);
  });

  it('is one undo step (profile, fixtures and room model) and redoes', async () => {
    const h = await harness();
    await importMvr(h, mvrOf([spec(1, { address: '1' }), spec(2, { address: '20' })]));
    expect(await h.fixtures()).toHaveLength(2);
    await h.ok('undo');
    expect(await h.fixtures()).toEqual([]);
    expect(await profiles(h)).toEqual([]);
    await h.ok('redo');
    expect(await h.fixtures()).toHaveLength(2);
    expect(await profiles(h)).toHaveLength(1);
  });

  it('stores the gobo images of the embedded GDTF and serves them', async () => {
    const h = await harness();
    await importMvr(h, mvrOf([spec(1)]));
    const [profile] = await profiles(h);
    const image = profile?.wheels?.[0]?.slots[1]?.image;
    expect(image).toBe('wheels/rings.png');
    const url = v1(`/profiles/${profile?.id}/resources/${encodeURIComponent(image ?? '')}`);
    const got = await h.server.app.inject({
      method: 'GET',
      url,
      headers: { cookie: h.operator.cookie },
    });
    expect(got.statusCode).toBe(200);
    expect(got.headers['content-type']).toBe('image/png');
    expect(got.headers['cache-control']).toContain('max-age');
    expect(got.rawPayload.equals(PNG)).toBe(true);
    const etag = String(got.headers['etag']);
    const cached = await h.server.app.inject({
      method: 'GET',
      url,
      headers: { cookie: h.operator.cookie, 'if-none-match': etag },
    });
    expect(cached.statusCode).toBe(304);
    expect((await h.get(`/profiles/${profile?.id}/resources/nope.png`)).status).toBe(404);
  });

  it('reuses a profile that is already in the venue (no duplicate)', async () => {
    const h = await harness();
    await importMvr(h, mvrOf([spec(1)]));
    const second = await importMvr(h, mvrOf([spec(2), spec(3)]));
    expect(second.fixtures.map((f) => f.profile.status)).toEqual(['matched', 'matched']);
    expect(second.summary.profilesImported).toBe(0);
    expect(await profiles(h)).toHaveLength(1);
    expect(await h.fixtures()).toHaveLength(3);
  });

  it('matches a differently-built profile by manufacturer, model and revision, and by name when the GDTF is not in the file', async () => {
    const h = await harness();
    // A profile added by hand with the same name and revision as the GDTF.
    const gdtf = buildGdtf();
    const preview = await api<{ profile: FixtureProfile }>(
      h.server,
      'POST',
      v1('/library/import'),
      {
        cookie: h.admin.cookie,
        body: gdtf,
        headers: { 'content-type': 'application/octet-stream' },
      },
    );
    expect(preview.status).toBe(200);
    await h.ok('profile.add', preview.body.profile);
    // The wheel pictures of that preview were stored with the profile (no MVR involved).
    const stored = await h.server.app.inject({
      method: 'GET',
      url: v1(
        `/profiles/${preview.body.profile.id}/resources/${encodeURIComponent('wheels/rings.png')}`,
      ),
      headers: { cookie: h.admin.cookie },
    });
    expect(stored.statusCode).toBe(200);
    expect(stored.rawPayload.equals(PNG)).toBe(true);
    const inFile = await importMvr(h, mvrOf([spec(1)]));
    expect(inFile.fixtures[0]?.profile.status).toBe('matched');
    expect(await profiles(h)).toHaveLength(1);
    // The MVR only names the GDTF (as GDTF Share does) but does not carry it.
    const named = buildMvr({ children: fixturesXml(spec(2, { gdtf: 'Acme@Gobo Spot@2' })) });
    const out = await importMvr(h, named);
    expect(out.fixtures[0]?.profile.status).toBe('matched');
    expect(out.fixtures[0]?.action).toBe('add');
  });

  it('skips fixtures without a usable profile or mode and says why', async () => {
    const h = await harness();
    const out = await importMvr(
      h,
      mvrOf([
        spec(1),
        spec(2, { gdtf: 'Nobody@Missing@1' }),
        spec(3, { gdtf: undefined }),
        spec(4, { mode: 'Turbo' }),
        spec(5, { mode: undefined }),
      ]),
    );
    expect(out.fixtures.map((f) => f.action)).toEqual(['add', 'skip', 'skip', 'skip', 'add']);
    expect(out.fixtures[1]).toMatchObject({ profile: { status: 'missing' } });
    expect(out.fixtures[1]?.skipReason).toMatch(/no fixture profile/);
    expect(out.fixtures[3]?.mode).toEqual({ name: 'Turbo', found: false });
    expect(out.fixtures[3]?.skipReason).toMatch(/mode "Turbo" not found/);
    expect(out.warnings.join('\n')).toMatch(/no GDTFMode given, using "Standard"/);
    expect(out.warnings.join('\n')).toMatch(/lack of a profile/);
    expect(out.summary).toMatchObject({ add: 2, skip: 3 });
    expect(await h.fixtures()).toHaveLength(2);
  });

  it('imports colliding patches unpatched and reports the conflict', async () => {
    const h = await harness();
    // An existing venue fixture on universe 1, address 20 (2 channels).
    const first = await importMvr(h, mvrOf([spec(1, { address: '20' })]));
    expect(first.summary.patchConflicts).toBe(0);
    const out = await importMvr(
      h,
      mvrOf([
        spec(2, { address: '21' }), // overlaps the existing fixture
        spec(3, { address: '100' }),
        spec(4, { address: '101' }), // overlaps the previous one in this file
        spec(5, { address: '508', mode: 'Extended' }), // ten channels run past 512
        spec(6, { address: '102' }),
      ]),
    );
    expect(out.summary.patchConflicts).toBe(3);
    const byName = Object.fromEntries(out.fixtures.map((f) => [f.name, f]));
    expect(byName['Spot 2']?.conflict).toMatch(/overlaps fixture 101 "Spot 1" in universe 1/);
    expect(byName['Spot 2']?.patch).toBeNull();
    expect(byName['Spot 3']?.patch).toEqual({ universe: 1, address: 100 });
    expect(byName['Spot 4']?.conflict).toMatch(/overlaps fixture 103/);
    expect(byName['Spot 5']?.conflict).toMatch(/past 512/);
    expect(byName['Spot 6']?.patch).toEqual({ universe: 1, address: 102 });
    expect(out.warnings.join('\n')).toMatch(/Spot 2: imported unpatched/);
    const fixtures = await h.fixtures();
    expect(fixtures.find((f) => f.name === 'Spot 2')?.patch).toBeNull();
    expect(fixtures.find((f) => f.name === 'Spot 6')?.patch).toEqual({ universe: 1, address: 102 });
  });

  it('keeps FixtureIDs when free, renumbers collisions and supports numbering.start', async () => {
    const h = await harness();
    await importMvr(h, mvrOf([spec(1), spec(2)]));
    const out = await importMvr(
      h,
      mvrOf([
        spec(11, { fixtureId: '101' }), // taken
        spec(12, { fixtureId: '500' }),
        spec(13, { fixtureId: 'B7' }), // not numeric
        spec(14, { fixtureId: '500' }), // taken by the line above
      ]),
    );
    expect(out.fixtures.map((f) => f.number)).toEqual([103, 500, 501, 502]);
    expect(out.warnings.join('\n')).toMatch(/FixtureID 101 is already in use, numbered 103/);

    const h2 = await harness();
    const seq = await importMvr(h2, mvrOf([spec(1), spec(2), spec(3)]), {
      numbering: { start: 10 },
    });
    expect(seq.fixtures.map((f) => f.number)).toEqual([10, 11, 12]);
  });

  it('options: patch off and positions off', async () => {
    const h = await harness();
    const out = await importMvr(
      h,
      mvrOf([spec(1, { address: '5', matrix: matrixXml(1000, 2000, 3000) })]),
      { patch: false, positions: false },
    );
    expect(out.fixtures[0]).toMatchObject({
      patch: null,
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
    });
    expect((await h.fixtures())[0]).toMatchObject({ patch: null, position: { x: 0, y: 0, z: 0 } });
  });

  it('add skips fixtures that were imported before; replace updates them in place', async () => {
    const h = await harness();
    await importMvr(h, mvrOf([spec(1, { address: '1', matrix: matrixXml(0, 0, 5000) })]));
    const before = (await h.fixtures())[0] as Fixture;
    await h.ok('fixture.update', { updates: [{ id: before.id, number: 7 }] });

    const again = await importMvr(h, mvrOf([spec(1, { address: '1' })]));
    expect(again.fixtures[0]).toMatchObject({ action: 'skip', number: 7 });
    expect(again.fixtures[0]?.skipReason).toMatch(/already imported/);

    const moved = mvrOf([
      spec(1, { name: 'Renamed', address: '40', matrix: matrixXml(2000, 1000, 5000) }),
      spec(2, { address: '1' }), // takes the address the first fixture gave up
    ]);
    const replaced = await importMvr(h, moved, { fixtures: 'replace' });
    expect(replaced.fixtures.map((f) => f.action)).toEqual(['update', 'add']);
    const fixtures = await h.fixtures();
    expect(fixtures).toHaveLength(2);
    const updated = fixtures.find((f) => f.id === before.id);
    expect(updated).toMatchObject({
      number: 7,
      name: 'Renamed',
      patch: { universe: 1, address: 40 },
      position: { x: 2, y: 1, z: 5 },
    });
    expect(fixtures.find((f) => f.name === 'Spot 2')?.patch).toEqual({ universe: 1, address: 1 });
    // The update is one undo step too.
    await h.ok('undo');
    expect((await h.fixtures()).find((f) => f.id === before.id)).toMatchObject({
      number: 7,
      name: 'Spot 1',
    });
    expect(await h.fixtures()).toHaveLength(1);
  });

  it('replace with patch and positions off leaves those fields alone', async () => {
    const h = await harness();
    await importMvr(h, mvrOf([spec(1, { address: '9', matrix: matrixXml(1000, 0, 0) })]));
    await importMvr(h, mvrOf([spec(1, { address: '300', matrix: matrixXml(9000, 0, 0) })]), {
      fixtures: 'replace',
      patch: false,
      positions: false,
    });
    expect((await h.fixtures())[0]).toMatchObject({
      patch: { universe: 1, address: 9 },
      position: { x: 1, y: 0, z: 0 },
    });
  });

  it('fixtures: skip imports no fixtures and no profiles', async () => {
    const h = await harness();
    const out = await importMvr(h, mvrOf([spec(1), spec(2)]), { fixtures: 'skip' });
    expect(out.summary).toMatchObject({ add: 0, skip: 2, profilesImported: 0 });
    expect(await h.fixtures()).toEqual([]);
    expect(await profiles(h)).toEqual([]);
  });

  it('handles fixtures inside groups and trusses by composing matrices', async () => {
    const h = await harness();
    const children = `<GroupObject uuid="g" name="Front">${matrixXml(1000, 0, 0, rot90z)}<ChildList>
      <Truss uuid="t" name="Truss 1">${matrixXml(0, 0, 5000)}<ChildList>
        ${fixtureXml(spec(1, { matrix: matrixXml(500, 0, -300) }))}
      </ChildList></Truss></ChildList></GroupObject>`;
    const out = await importMvr(h, buildMvr({ children, files: { [GDTF_FILE]: buildGdtf() } }));
    expect(out.fixtures[0]).toMatchObject({
      position: { x: 1, y: 0.5, z: 4.7 },
      rotation: { x: 0, y: 0, z: 90 },
    });
  });

  it('refuses unknown uploads, other roles and a locked show', async () => {
    const h = await harness();
    const unknown = await h.run('venue.importMvr', {
      uploadId: '018f0000-0000-7000-8000-000000000000',
    });
    expect(unknown.status).toBe(404);
    const up = await uploadMvr(h, mvrOf([spec(1)]));
    for (const who of [h.programmer, h.operator]) {
      expect(
        (await h.run('venue.importMvr', { uploadId: up.body.uploadId }, { cookie: who.cookie }))
          .status,
      ).toBe(403);
    }
    await h.ok('show.lock');
    const token = await createToken(h.server, h.admin.cookie, { role: 'admin' });
    const locked = await h.run(
      'venue.importMvr',
      { uploadId: up.body.uploadId },
      { token: token.secret },
    );
    expect(locked.status).toBe(423);
    expect(await h.fixtures()).toEqual([]);
    // The UI may still run it.
    expect((await h.run('venue.importMvr', { uploadId: up.body.uploadId })).status).toBe(200);
  });

  it('uploads expire', async () => {
    const h = await harness();
    const up = await uploadMvr(h, mvrOf([spec(1)]));
    h.clock.now += 31 * 60 * 1000;
    expect((await h.run('venue.importMvr', { uploadId: up.body.uploadId })).status).toBe(404);
  });
});

describe('venue.importMvr room model', () => {
  const geometryXml = `
    <SceneObject uuid="o1" name="Stage">${matrixXml(1000, 2000, 3000)}<Geometries><Geometry3D fileName="stage.glb"/></Geometries></SceneObject>
    <SceneObject uuid="o2" name="Chair A">${matrixXml(0, 0, 0)}<Geometries><Geometry3D fileName="chair.glb"/></Geometries></SceneObject>
    <SceneObject uuid="o3" name="Chair B">${matrixXml(2000, 0, 0, rot90z)}<Geometries><Geometry3D fileName="chair.glb"/></Geometries></SceneObject>
    <SceneObject uuid="o4" name="Old set"><Geometries><Geometry3D fileName="old.3ds"/></Geometries></SceneObject>`;
  const files = {
    [GDTF_FILE]: buildGdtf(),
    'stage.glb': buildGlb({ name: 'stage' }),
    'chair.glb': buildGlb({ name: 'chair' }),
    'old.3ds': Buffer.from('3ds data'),
  };

  it('reports geometry in the preview and skips unsupported formats', async () => {
    const h = await harness();
    const up = await uploadMvr(
      h,
      buildMvr({ children: geometryXml + fixturesXml(spec(1)), files }),
    );
    const geometry = up.body.preview.geometry;
    expect(geometry.map((g) => [g.file, g.instances, g.status])).toEqual([
      ['stage.glb', 1, 'used'],
      ['chair.glb', 2, 'used'],
      ['old.3ds', 1, 'skipped'],
    ]);
    expect(geometry[2]?.reason).toMatch(/unsupported format \(\.3ds\)/);
    expect(up.body.preview.summary.roomModel).toBe(false);
  });

  it('merges every GLB, placing each object, into one room model', async () => {
    const h = await harness();
    const out = await importMvr(h, buildMvr({ children: geometryXml, files }), {
      roomModel: true,
      fixtures: 'skip',
    });
    expect(out.summary.roomModel).toBe(true);
    const scene = (await h.get<VenueScene>('/venue/scene')).body;
    expect(scene.model).toMatchObject({
      name: 'MVR scene',
      units: 'm',
      upAxis: 'y',
      scale: 1,
      position: { x: 0, y: 0, z: 0 },
    });
    const got = await h.server.app.inject({
      method: 'GET',
      url: v1(`/venue/scene/model/${scene.model?.modelId}`),
      headers: { cookie: h.operator.cookie },
    });
    expect(got.headers['content-type']).toBe('model/gltf-binary');
    const merged = parseGltf(new Uint8Array(got.rawPayload));
    const json = merged.json as {
      scenes: { nodes: number[] }[];
      nodes: { name?: string; matrix?: number[]; mesh?: number; children?: number[] }[];
      meshes: unknown[];
      bufferViews: unknown[];
    };
    // Three placements; the chair file is stored once (two meshes in total) and instanced.
    expect(json.scenes[0]?.nodes).toHaveLength(3);
    expect(json.meshes).toHaveLength(2);
    expect(json.bufferViews).toHaveLength(2);
    const roots = json.scenes[0]?.nodes.map((i) => json.nodes[i]) ?? [];
    expect(roots.map((r) => r?.name)).toEqual(['Stage', 'Chair A', 'Chair B']);
    // (1, 2, 3) m in MVR (z up) is (1, 3, -2) in glTF (y up).
    expect(roots[0]?.matrix?.slice(12)).toEqual([1, 3, -2, 1]);
    expect(roots[1]?.matrix).toBeUndefined();
    // A 90 degree turn about the up axis stays a turn about the up axis (glTF +y).
    const turned = roots[2]?.matrix ?? [];
    expect(turned.slice(12)).toEqual([2, 0, 0, 1]);
    expect(turned[0]).toBeCloseTo(0);
    expect(turned[2]).toBeCloseTo(-1); // glTF x axis now points along -z (upstage)
    expect(turned[5]).toBeCloseTo(1);
    // Instances do not share nodes (a node has one parent).
    const chairMeshNodes = json.nodes.filter((n) => n.mesh !== undefined);
    expect(chairMeshNodes).toHaveLength(3);
    // The scene change is part of the same undo step.
    await h.ok('undo');
    expect((await h.get<VenueScene>('/venue/scene')).body.model).toBeUndefined();
  });

  it('reports a bad GLB and keeps the rest', async () => {
    const h = await harness();
    const out = await importMvr(
      h,
      buildMvr({
        children: geometryXml,
        files: { ...files, 'chair.glb': Buffer.from('not a glb at all, sorry') },
      }),
      { roomModel: true, fixtures: 'skip' },
    );
    expect(out.geometry.find((g) => g.file === 'chair.glb')).toMatchObject({ status: 'skipped' });
    expect(out.warnings.join('\n')).toMatch(/chair.glb: skipped, not a usable GLB/);
    expect(out.summary.roomModel).toBe(true);
  });

  it('warns when nothing can be used as a room model', async () => {
    const h = await harness();
    const children = `<SceneObject uuid="o4" name="Old set"><Geometries><Geometry3D fileName="old.3ds"/></Geometries></SceneObject>`;
    const out = await importMvr(h, buildMvr({ children, files: { 'old.3ds': 'x' } }), {
      roomModel: true,
      fixtures: 'skip',
    });
    expect(out.summary.roomModel).toBe(false);
    expect(out.warnings.join('\n')).toMatch(/No geometry in a supported format/);
    expect((await h.get<VenueScene>('/venue/scene')).body.model).toBeUndefined();
  });

  it('replaces an existing room model and keeps haze', async () => {
    const h = await harness();
    await h.ok('venue.scene.update', { haze: { enabled: true } });
    await importMvr(h, buildMvr({ children: geometryXml, files }), {
      roomModel: true,
      fixtures: 'skip',
    });
    const scene = (await h.get<VenueScene>('/venue/scene')).body;
    expect(scene.haze.enabled).toBe(true);
    expect(scene.model?.name).toBe('MVR scene');
  });
});
