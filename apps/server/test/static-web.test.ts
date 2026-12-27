import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveWebDir } from '../src/http/static-web.js';
import { api, disposeAll, makeServer, makeTempDir, v1 } from './helpers.js';

afterEach(disposeAll);

function makeWebDir(): string {
  const dir = makeTempDir('beacon-web-');
  mkdirSync(join(dir, 'assets'));
  writeFileSync(join(dir, 'index.html'), '<!doctype html><title>Beacon test app</title>');
  writeFileSync(join(dir, 'assets', 'app-abc123.js'), 'console.log("hi");');
  writeFileSync(join(dir, 'popout.html'), '<!doctype html><title>popout</title>');
  return dir;
}

describe('static web UI', () => {
  it('serves index.html, hashed assets and falls back to the app for page routes', async () => {
    const web = makeWebDir();
    const server = await makeServer({ web });

    const root = await api<string>(server, 'GET', '/');
    expect(root.status).toBe(200);
    expect(String(root.headers['content-type'])).toContain('text/html');
    expect(root.body).toContain('Beacon test app');
    expect(root.headers['cache-control']).toBe('no-cache');

    const asset = await api<string>(server, 'GET', '/assets/app-abc123.js');
    expect(asset.status).toBe(200);
    expect(asset.body).toContain('console.log');
    expect(String(asset.headers['cache-control'])).toContain('immutable');

    const popout = await api<string>(server, 'GET', '/popout.html');
    expect(popout.body).toContain('popout');

    const route = await api<string>(server, 'GET', '/workspace/shows?x=1');
    expect(route.status).toBe(200);
    expect(route.body).toContain('Beacon test app');
  });

  it('tells browsers to run only its own scripts, and not to show it inside other sites', async () => {
    const web = makeWebDir();
    const code = '\n  hello();\n';
    writeFileSync(join(web, 'index.html'), `<script>${code}</script><script src="/a.js"></script>`);
    const server = await makeServer({ web });
    const hash = createHash('sha256').update(code).digest('base64');

    for (const url of ['/', '/workspace', '/popout.html']) {
      const { headers } = await api(server, 'GET', url);
      const policy = String(headers['content-security-policy']);
      expect(policy, url).toContain(`script-src 'self' 'sha256-${hash}';`);
      expect(policy).toContain("frame-ancestors 'self'");
      expect(headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(headers['referrer-policy']).toBe('same-origin');
    }
    const docs = await api(server, 'GET', '/api/docs');
    expect(String(docs.headers['content-security-policy'])).not.toContain('script-src');
    expect(String(docs.headers['content-security-policy'])).toContain('frame-ancestors');
    const data = await api(server, 'GET', v1('/health'));
    expect(data.headers['content-security-policy']).toBeUndefined();
    expect(data.headers['x-content-type-options']).toBe('nosniff');
  });

  it('sends the precompressed copy to browsers that accept it', async () => {
    const web = makeWebDir();
    writeFileSync(
      join(web, 'assets', 'app-abc123.js.br'),
      brotliCompressSync('console.log("hi");'),
    );
    writeFileSync(join(web, 'index.html.br'), brotliCompressSync('<title>small</title>'));
    const server = await makeServer({ web });
    const get = (url: string, encoding?: string) =>
      server.app.inject({ url, headers: encoding ? { 'accept-encoding': encoding } : {} });

    const small = await get('/assets/app-abc123.js', 'gzip, br');
    expect(small.headers['content-encoding']).toBe('br');
    expect(String(small.headers['content-type'])).toContain('javascript');
    expect(String(small.headers['cache-control'])).toContain('immutable');
    expect(String(small.headers['vary'])).toContain('accept-encoding');
    expect(brotliDecompressSync(small.rawPayload).toString()).toContain('console.log');

    for (const url of ['/', '/workspace/shows']) {
      const page = await get(url, 'br');
      expect(page.headers['content-encoding']).toBe('br');
      expect(String(page.headers['content-type'])).toContain('text/html');
      expect(page.headers['cache-control']).toBe('no-cache');
    }
    const plain = await get('/assets/app-abc123.js');
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(plain.body).toContain('console.log');
  });

  it('leaves the API alone and keeps real 404s for API paths and missing files', async () => {
    const server = await makeServer({ web: makeWebDir() });

    const commands = await api<unknown[]>(server, 'GET', '/api/v1/commands');
    expect(commands.status).toBe(200);
    expect(Array.isArray(commands.body)).toBe(true);

    const health = await api<{ ok: boolean }>(server, 'GET', '/api/v1/health');
    expect(health.body.ok).toBe(true);

    const unknownApi = await api<{ error: { code: string } }>(server, 'GET', '/api/v1/nope');
    expect(unknownApi.status).toBe(404);
    expect(unknownApi.body.error.code).toBe('NOT_FOUND');

    const missingAsset = await api<{ error: { code: string } }>(server, 'GET', '/assets/gone.js');
    expect(missingAsset.status).toBe(404);
    expect(missingAsset.body.error.code).toBe('NOT_FOUND');

    // Non-GET requests are not page navigations.
    const post = await api(server, 'POST', '/some/page', { body: {} });
    expect(post.status).toBe(404);
  });

  it('serves nothing when disabled or when the UI is not built', async () => {
    const disabled = await makeServer({ web: false });
    const res = await api<{ error: { code: string } }>(disabled, 'GET', '/');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');

    const empty = await makeServer({ web: makeTempDir('beacon-web-empty-') });
    expect((await api(empty, 'GET', '/')).status).toBe(404);
  });
});

describe('resolveWebDir', () => {
  it('honours the option, BEACON_WEB_DIR and the off switch', () => {
    const dir = makeWebDir();
    expect(resolveWebDir(false)).toBeNull();
    expect(resolveWebDir(dir)).toBe(dir);
    expect(resolveWebDir(undefined, { BEACON_WEB_DIR: dir })).toBe(dir);
    expect(resolveWebDir(undefined, { BEACON_WEB_DIR: 'off' })).toBeNull();
    expect(resolveWebDir(undefined, { BEACON_WEB_DIR: join(dir, 'missing') })).toBeNull();
  });
});
