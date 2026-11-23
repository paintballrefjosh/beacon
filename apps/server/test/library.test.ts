import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixtureProfileSchema } from '@beacon/core';
import type { FixtureProfile } from '@beacon/core';
import {
  LIBRARY_BUNDLE_FORMAT,
  LIBRARY_INDEX_FORMAT,
  exportNative,
  importOfl,
  libraryEntryFor,
} from '@beacon/fixtures';
import { afterEach, describe, expect, it } from 'vitest';
import { api, createUserAndLogin, disposeAll, makeServer, makeTempDir, v1 } from './helpers.js';
import type { TestServer } from './helpers.js';

afterEach(disposeAll);

const FIXTURE_FILES = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../../packages/fixtures/test/fixtures',
);
const read = (...path: string[]): Buffer => readFileSync(join(FIXTURE_FILES, ...path));

/** A small OFL-shaped library directory (`<dir>/ofl/index.json` + bundles) from test fixtures. */
function makeLibraryDir(): string {
  const dir = makeTempDir('beacon-lib-');
  const ofl = join(dir, 'ofl');
  mkdirSync(join(ofl, 'profiles'), { recursive: true });
  const sources = [
    ['chauvet-dj', 'Chauvet DJ', 'slim-par-64-rgba'],
    ['chauvet-dj', 'Chauvet DJ', 'intimidator-spot-110'],
    ['american-dj', 'American DJ', 'dotz-par'],
  ] as const;
  const entries = [];
  const bundles = new Map<string, Record<string, unknown>>();
  for (const [man, name, fixture] of sources) {
    const key = `ofl/${man}/${fixture}`;
    const result = importOfl(JSON.parse(read('ofl', man, `${fixture}.json`).toString('utf8')), {
      manufacturerKey: man,
      fixtureKey: fixture,
      manufacturerName: name,
      idSeed: key,
    });
    const file = `profiles/${man}.json`;
    entries.push(libraryEntryFor(key, result.profile, result.categories ?? [], file));
    bundles.set(file, { ...bundles.get(file), [key]: result.profile });
  }
  writeFileSync(
    join(ofl, 'index.json'),
    JSON.stringify({ format: LIBRARY_INDEX_FORMAT, version: 1, source: 'ofl', entries }),
  );
  for (const [file, profiles] of bundles) {
    writeFileSync(
      join(ofl, file),
      JSON.stringify({ format: LIBRARY_BUNDLE_FORMAT, version: 1, profiles }),
    );
  }
  return dir;
}

interface SearchBody {
  available: boolean;
  hint?: string;
  results: { key: string; source: string; manufacturer: string; model: string }[];
}

interface Ctx {
  server: TestServer;
  admin: string;
  programmer: string;
  operator: string;
}

async function setup(libraryDir: string | false = makeLibraryDir()): Promise<Ctx> {
  const server = await makeServer({ libraryDir });
  const admin = await createUserAndLogin(server, 'admin', 'admin-a');
  const programmer = await createUserAndLogin(server, 'programmer', 'prog');
  const operator = await createUserAndLogin(server, 'operator', 'op');
  return {
    server,
    admin: admin.cookie,
    programmer: programmer.cookie,
    operator: operator.cookie,
  };
}

/** POST a fixture file as a raw body. */
async function upload(
  ctx: Ctx,
  bytes: Uint8Array | string,
  options: { query?: string; type?: string; cookie?: string } = {},
) {
  const res = await ctx.server.app.inject({
    method: 'POST',
    url: v1(`/library/import${options.query ?? ''}`),
    headers: {
      cookie: options.cookie ?? ctx.programmer,
      'content-type': options.type ?? 'application/octet-stream',
    },
    payload: typeof bytes === 'string' ? bytes : Buffer.from(bytes),
  });
  return { status: res.statusCode, body: JSON.parse(res.body || '{}') as Record<string, unknown> };
}

describe('library search and browse', () => {
  it('reports status, searches and filters by manufacturer', async () => {
    const ctx = await setup();
    const status = await api<{ available: boolean; counts: { ofl: number; total: number } }>(
      ctx.server,
      'GET',
      v1('/library/status'),
      { cookie: ctx.operator },
    );
    expect(status.body).toMatchObject({ available: true, counts: { ofl: 3, total: 3 } });

    const search = await api<SearchBody>(ctx.server, 'GET', v1('/library/search'), {
      cookie: ctx.operator,
      query: { q: 'slimpar' },
    });
    expect(search.body.results.map((r) => r.key)).toEqual(['ofl/chauvet-dj/slim-par-64-rgba']);

    const byMaker = await api<SearchBody>(ctx.server, 'GET', v1('/library/search'), {
      cookie: ctx.operator,
      query: { manufacturer: 'Chauvet DJ' },
    });
    expect(byMaker.body.results).toHaveLength(2);

    const limited = await api<SearchBody>(ctx.server, 'GET', v1('/library/search'), {
      cookie: ctx.operator,
      query: { limit: '1' },
    });
    expect(limited.body.results).toHaveLength(1);

    const makers = await api<{ manufacturers: { name: string; count: number }[] }>(
      ctx.server,
      'GET',
      v1('/library/manufacturers'),
      { cookie: ctx.operator },
    );
    expect(makers.body.manufacturers).toEqual([
      { name: 'American DJ', count: 1 },
      { name: 'Chauvet DJ', count: 2 },
    ]);
  });

  it('returns a full profile with the OFL licence note', async () => {
    const ctx = await setup();
    const res = await api<{
      key: string;
      source: string;
      profile: FixtureProfile;
      license?: unknown;
    }>(
      ctx.server,
      'GET',
      v1(`/library/fixtures/${encodeURIComponent('ofl/chauvet-dj/slim-par-64-rgba')}`),
      { cookie: ctx.operator },
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ key: 'ofl/chauvet-dj/slim-par-64-rgba', source: 'ofl' });
    expect(fixtureProfileSchema.safeParse(res.body.profile).success).toBe(true);
    expect(res.body.license).toMatchObject({ name: 'MIT' });

    const missing = await api(ctx.server, 'GET', v1('/library/fixtures/ofl%2Fnope%2Fnone'), {
      cookie: ctx.operator,
    });
    expect(missing.status).toBe(404);
  });

  it('answers with available:false and a hint when the library is not installed', async () => {
    const empty = makeTempDir('beacon-lib-empty-');
    const ctx = await setup(empty);
    const status = await api<{ available: boolean; hint?: string; counts: { total: number } }>(
      ctx.server,
      'GET',
      v1('/library/status'),
      { cookie: ctx.operator },
    );
    expect(status.body.available).toBe(false);
    expect(status.body.hint).toContain('library:update-ofl');
    expect(status.body.counts.total).toBe(0);

    const search = await api<SearchBody>(ctx.server, 'GET', v1('/library/search'), {
      cookie: ctx.operator,
      query: { q: 'par' },
    });
    expect(search.status).toBe(200);
    expect(search.body).toMatchObject({ available: false, results: [] });
    expect(search.body.hint).toContain('library:update-ofl');

    const makers = await api<{ available: boolean; manufacturers: unknown[] }>(
      ctx.server,
      'GET',
      v1('/library/manufacturers'),
      { cookie: ctx.operator },
    );
    expect(makers.body).toMatchObject({ available: false, manufacturers: [] });
  });

  it('can be disabled with libraryDir: false', async () => {
    const ctx = await setup(false);
    const status = await api<{ available: boolean }>(ctx.server, 'GET', v1('/library/status'), {
      cookie: ctx.operator,
    });
    expect(status.body.available).toBe(false);
  });

  it('requires a signed-in viewer', async () => {
    const ctx = await setup();
    expect((await api(ctx.server, 'GET', v1('/library/status'))).status).toBe(401);
    expect((await api(ctx.server, 'GET', v1('/library/search'))).status).toBe(401);
  });
});

describe('library import preview', () => {
  it('detects and converts GDTF, QLC+, OFL and native files without saving', async () => {
    const ctx = await setup();

    const gdtf = await upload(ctx, read('gdtf', 'beacon-test-spot.gdtf'));
    expect(gdtf.status).toBe(200);
    expect(gdtf.body).toMatchObject({ format: 'gdtf' });
    expect(fixtureProfileSchema.safeParse(gdtf.body['profile']).success).toBe(true);

    const qlc = await upload(ctx, read('qlcplus', 'chauvet-corepar-40-usb.qxf'), {
      type: 'application/xml',
    });
    expect(qlc.body).toMatchObject({ format: 'qlcplus' });
    expect((qlc.body['profile'] as FixtureProfile).manufacturer).toBe('Chauvet');

    const oflText = read('ofl', 'chauvet-dj', 'slim-par-64-rgba.json').toString('utf8');
    const ofl = await upload(ctx, oflText, {
      type: 'application/json',
      query: '?filename=slim-par-64-rgba.json&manufacturer=Chauvet%20DJ',
    });
    expect(ofl.body).toMatchObject({ format: 'ofl' });
    expect(ofl.body['profile']).toMatchObject({
      manufacturer: 'Chauvet DJ',
      model: 'SlimPAR 64 RGBA',
    });
    expect(ofl.body['warnings']).not.toContain(expect.stringMatching(/who makes/));

    const noMaker = await upload(ctx, oflText, { type: 'application/octet-stream' });
    expect((noMaker.body['warnings'] as string[])[0]).toMatch(/who makes the fixture/);

    const profile = fixtureProfileSchema.parse((qlc.body as { profile: unknown }).profile);
    const native = await upload(ctx, exportNative(profile), { type: 'application/json' });
    expect(native.body).toMatchObject({ format: 'native', warnings: [] });
    expect((native.body['profile'] as FixtureProfile).id).toBe(profile.id);

    // nothing was saved anywhere
    const search = await api<SearchBody>(ctx.server, 'GET', v1('/library/search'), {
      cookie: ctx.operator,
    });
    expect(search.body.results.every((r) => r.source === 'ofl')).toBe(true);
  });

  it('rejects empty, unknown and malformed files with VALIDATION', async () => {
    const ctx = await setup();
    const empty = await upload(ctx, '', { type: 'application/octet-stream' });
    expect(empty.status).toBe(400);

    const junk = await upload(ctx, 'hello world');
    expect(junk.status).toBe(400);
    expect(JSON.stringify(junk.body)).toContain('Unrecognised file');

    const badXml = await upload(ctx, '<root/>', { type: 'text/xml' });
    expect(badXml.status).toBe(400);
    expect(badXml.body).toMatchObject({ error: { code: 'VALIDATION' } });

    const badZip = await upload(ctx, Buffer.from('PK\u0003\u0004 not really a zip'));
    expect(badZip.status).toBe(400);

    const badNative = await upload(
      ctx,
      JSON.stringify({ format: 'beacon-fixture', version: 1, profile: { nope: true } }),
      { type: 'application/json' },
    );
    expect(badNative.status).toBe(400);
    expect(JSON.stringify(badNative.body)).toContain('invalid fixture profile');

    const wrongJson = await upload(ctx, JSON.stringify({ hello: 'world' }), {
      type: 'application/json',
    });
    expect(wrongJson.status).toBe(400);
  });

  it('enforces the 20 MB size limit', async () => {
    const ctx = await setup();
    const big = Buffer.alloc(20 * 1024 * 1024 + 10, 1);
    const res = await upload(ctx, big);
    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).toMatch(/too large/i);
  });

  it('needs library.edit', async () => {
    const ctx = await setup();
    const bytes = read('qlcplus', 'chauvet-corepar-40-usb.qxf');
    expect((await upload(ctx, bytes, { cookie: ctx.operator, type: 'text/xml' })).status).toBe(403);
    expect((await upload(ctx, bytes, { cookie: ctx.admin, type: 'text/xml' })).status).toBe(200);
    const anon = await ctx.server.app.inject({
      method: 'POST',
      url: v1('/library/import'),
      headers: { 'content-type': 'text/xml' },
      payload: bytes,
    });
    expect(anon.statusCode).toBe(401);
  });
});

describe('user library', () => {
  async function importedProfile(ctx: Ctx): Promise<FixtureProfile> {
    const res = await upload(ctx, read('qlcplus', 'chauvet-corepar-40-usb.qxf'), {
      type: 'text/xml',
    });
    return fixtureProfileSchema.parse(res.body['profile']);
  }

  it('saves, lists in search with source "user", loads, replaces and deletes', async () => {
    const ctx = await setup();
    const profile = await importedProfile(ctx);

    const saved = await api<{ key: string; created: boolean }>(
      ctx.server,
      'POST',
      v1('/library/user'),
      { cookie: ctx.programmer, body: { profile } },
    );
    expect(saved.status).toBe(201);
    expect(saved.body).toEqual(
      expect.objectContaining({ key: 'user/chauvet/corepar-40-usb', created: true }),
    );
    expect(readdirSync(join(ctx.server.dataDir, 'library', 'user'))).toEqual([
      'chauvet__corepar-40-usb.json',
    ]);

    const search = await api<SearchBody>(ctx.server, 'GET', v1('/library/search'), {
      cookie: ctx.operator,
      query: { q: 'corepar' },
    });
    expect(search.body.results).toEqual([
      expect.objectContaining({ key: 'user/chauvet/corepar-40-usb', source: 'user' }),
    ]);
    // `source=user` lists only the custom profiles, whatever else matches.
    const custom = await api<SearchBody>(ctx.server, 'GET', v1('/library/search'), {
      cookie: ctx.operator,
      query: { source: 'user' },
    });
    expect(custom.body.results.map((r) => r.key)).toEqual(['user/chauvet/corepar-40-usb']);
    const bundled = await api<SearchBody>(ctx.server, 'GET', v1('/library/search'), {
      cookie: ctx.operator,
      query: { source: 'ofl' },
    });
    expect(bundled.body.results).toHaveLength(3);
    expect(bundled.body.results.every((r) => r.source === 'ofl')).toBe(true);
    const status = await api<{ counts: { user: number; total: number } }>(
      ctx.server,
      'GET',
      v1('/library/status'),
      { cookie: ctx.operator },
    );
    expect(status.body.counts).toMatchObject({ user: 1, total: 4 });

    const loaded = await api<{ source: string; profile: FixtureProfile }>(
      ctx.server,
      'GET',
      v1(`/library/fixtures/${encodeURIComponent('user/chauvet/corepar-40-usb')}`),
      { cookie: ctx.operator },
    );
    expect(loaded.body.source).toBe('user');
    expect(loaded.body.profile.id).toBe(profile.id);

    // saving again replaces it
    const again = await api<{ created: boolean }>(ctx.server, 'POST', v1('/library/user'), {
      cookie: ctx.admin,
      body: { profile: { ...profile, revision: '2' } },
    });
    expect(again.body.created).toBe(false);
    const reloaded = await api<{ profile: FixtureProfile }>(
      ctx.server,
      'GET',
      v1(`/library/fixtures/${encodeURIComponent('user/chauvet/corepar-40-usb')}`),
      { cookie: ctx.operator },
    );
    expect(reloaded.body.profile.revision).toBe('2');

    const del = await api(
      ctx.server,
      'DELETE',
      v1(`/library/user/${encodeURIComponent('user/chauvet/corepar-40-usb')}`),
      { cookie: ctx.programmer },
    );
    expect(del.status).toBe(200);
    const after = await api<SearchBody>(ctx.server, 'GET', v1('/library/search'), {
      cookie: ctx.operator,
      query: { q: 'corepar' },
    });
    expect(after.body.results).toEqual([]);
    const gone = await api(
      ctx.server,
      'DELETE',
      v1(`/library/user/${encodeURIComponent('user/chauvet/corepar-40-usb')}`),
      { cookie: ctx.programmer },
    );
    expect(gone.status).toBe(404);
  });

  it('survives a server restart and works without the bundled library', async () => {
    const dataDir = makeTempDir();
    const first = await makeServer({ dataDir, libraryDir: false });
    const admin = await createUserAndLogin(first, 'admin', 'admin-a');
    const ctx1: Ctx = { server: first, admin: admin.cookie, programmer: '', operator: '' };
    const profile = await importedProfile({ ...ctx1, programmer: admin.cookie });
    await api(first, 'POST', v1('/library/user'), { cookie: admin.cookie, body: { profile } });
    await first.dispose();

    const second = await makeServer({ dataDir, libraryDir: false });
    const login = await api(second, 'POST', v1('/auth/login'), {
      body: { name: 'admin-a', pin: '4321' },
    });
    const cookie = `beacon_session=${login.cookies[0]?.value ?? ''}`;
    const search = await api<SearchBody>(second, 'GET', v1('/library/search'), {
      cookie,
      query: { q: 'corepar' },
    });
    expect(search.body.available).toBe(false);
    expect(search.body.results.map((r) => r.key)).toEqual(['user/chauvet/corepar-40-usb']);
  });

  it('checks permissions and refuses to delete bundled fixtures', async () => {
    const ctx = await setup();
    const profile = await importedProfile(ctx);
    expect(
      (
        await api(ctx.server, 'POST', v1('/library/user'), {
          cookie: ctx.operator,
          body: { profile },
        })
      ).status,
    ).toBe(403);
    expect((await api(ctx.server, 'POST', v1('/library/user'), { body: { profile } })).status).toBe(
      401,
    );
    const invalid = await api(ctx.server, 'POST', v1('/library/user'), {
      cookie: ctx.programmer,
      body: { profile: { ...profile, modes: [] } },
    });
    expect(invalid.status).toBe(400);

    const bundled = await api(
      ctx.server,
      'DELETE',
      v1(`/library/user/${encodeURIComponent('ofl/chauvet-dj/slim-par-64-rgba')}`),
      { cookie: ctx.programmer },
    );
    expect(bundled.status).toBe(400);
    const operatorDelete = await api(
      ctx.server,
      'DELETE',
      v1(`/library/user/${encodeURIComponent('user/a/b')}`),
      { cookie: ctx.operator },
    );
    expect(operatorDelete.status).toBe(403);
  });

  it('documents the library endpoints in OpenAPI', async () => {
    const ctx = await setup();
    const doc = await api<{ paths: Record<string, Record<string, Record<string, unknown>>> }>(
      ctx.server,
      'GET',
      v1('/openapi.json'),
    );
    expect(Object.keys(doc.body.paths).filter((p) => p.startsWith('/library'))).toEqual(
      expect.arrayContaining([
        '/library/status',
        '/library/search',
        '/library/manufacturers',
        '/library/fixtures/{key}',
        '/library/import',
        '/library/user',
        '/library/user/{key}',
      ]),
    );
    const importOp = doc.body.paths['/library/import']?.['post'];
    expect(importOp?.['x-beacon-permission']).toBe('library.edit');
    expect(JSON.stringify(importOp?.['requestBody'])).toContain('application/octet-stream');
  });
});
