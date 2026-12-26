import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LOCAL_SCALAR, SCALAR_VERSION } from '../src/http/routes-commands.js';
import { inputJsonSchema, outputJsonSchema } from '@beacon/core';
import { afterEach, describe, expect, it } from 'vitest';
import { api, makeTempDir, disposeAll, makeServer, v1 } from './helpers.js';

afterEach(disposeAll);

type Json = Record<string, unknown>;
interface Doc {
  openapi: string;
  info: { title: string; version: string };
  servers: { url: string }[];
  paths: Record<string, Record<string, Json>>;
  components: { schemas: Record<string, Json>; securitySchemes: Record<string, Json> };
}

const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'options', 'head', 'trace'];

/** Every `$ref` string found anywhere in `node`. */
function collectRefs(node: unknown, out: string[] = []): string[] {
  if (Array.isArray(node)) node.forEach((n) => collectRefs(n, out));
  else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === '$ref' && typeof value === 'string') out.push(value);
      else collectRefs(value, out);
    }
  }
  return out;
}

function resolve(doc: Doc, ref: string): unknown {
  expect(ref.startsWith('#/'), ref).toBe(true);
  let node: unknown = doc;
  for (const part of ref.slice(2).split('/')) {
    node = (node as Record<string, unknown> | undefined)?.[
      part.replaceAll('~1', '/').replaceAll('~0', '~')
    ];
  }
  return node;
}

describe('OpenAPI document', () => {
  it('is served publicly as valid-looking OpenAPI 3.1', async () => {
    const server = await makeServer();
    const res = await api<Doc>(server, 'GET', v1('/openapi.json'));
    expect(res.status).toBe(200);
    expect(String(res.headers['content-type'])).toContain('application/json');
    const doc = res.body;

    expect(doc.openapi).toBe('3.1.0');
    expect(doc.info).toMatchObject({ title: 'Beacon API' });
    // Beacon versions are major.minor (package.json's third number, always 0, is not shown).
    expect(doc.info.version).toMatch(/^\d+\.\d+$/);
    expect(doc.servers).toEqual([{ url: '/api/v1' }]);

    const operationIds = new Set<string>();
    let operations = 0;
    for (const [path, item] of Object.entries(doc.paths)) {
      expect(path.startsWith('/'), path).toBe(true);
      const templated = [...path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      for (const [method, op] of Object.entries(item)) {
        expect(METHODS, `${method} ${path}`).toContain(method);
        operations++;
        const operation = op as {
          operationId: string;
          responses: Record<string, unknown>;
          parameters?: { name: string; in: string; required?: boolean; schema: unknown }[];
          security?: Record<string, string[]>[];
          summary: string;
        };
        expect(operation.summary, `${method} ${path}`).toBeTruthy();
        expect(operation.operationId, `${method} ${path}`).toBeTruthy();
        expect(operationIds.has(operation.operationId), `dup ${operation.operationId}`).toBe(false);
        operationIds.add(operation.operationId);
        expect(Object.keys(operation.responses).length, `${method} ${path}`).toBeGreaterThan(0);
        for (const status of Object.keys(operation.responses)) {
          expect(status).toMatch(/^[1-5]\d\d$/);
        }
        // Every templated segment is declared as a required path parameter.
        const pathParams = (operation.parameters ?? []).filter((p) => p.in === 'path');
        expect(pathParams.map((p) => p.name).sort(), `${method} ${path}`).toEqual(
          [...templated].sort(),
        );
        for (const p of pathParams) expect(p.required).toBe(true);
        for (const requirement of operation.security ?? []) {
          for (const scheme of Object.keys(requirement)) {
            expect(doc.components.securitySchemes[scheme], scheme).toBeDefined();
          }
        }
      }
    }
    expect(operations).toBeGreaterThan(40);
    expect(doc.components.securitySchemes).toMatchObject({
      bearerAuth: { type: 'http', scheme: 'bearer' },
      cookieAuth: { type: 'apiKey', in: 'cookie', name: 'beacon_session' },
    });

    // The whole document is plain JSON and every reference resolves.
    expect(JSON.parse(JSON.stringify(doc))).toEqual(doc);
    const refs = collectRefs(doc);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(resolve(doc, ref), ref).toBeDefined();
    for (const name of Object.keys(doc.components.schemas)) {
      expect(name).toMatch(/^[A-Za-z0-9._-]+$/);
    }
    expect(JSON.stringify(doc)).not.toContain('#/$defs');
    expect(JSON.stringify(doc)).not.toContain('"$schema"');
  });

  it('documents every registered command with the exact core schemas', async () => {
    const server = await makeServer();
    const doc = (await api<Doc>(server, 'GET', v1('/openapi.json'))).body;
    for (const def of server.registry.list()) {
      const op = doc.paths[`/commands/${def.name}`]?.['post'] as
        | {
            requestBody: { content: { 'application/json': { schema: Json } } };
            responses: Record<string, { content?: { 'application/json': { schema: Json } } }>;
            [key: string]: unknown;
          }
        | undefined;
      expect(op, def.name).toBeDefined();
      expect(op?.['x-beacon-permission']).toBe(def.permission);
      expect(op?.['x-beacon-undoable']).toBe(def.undoable);
      expect(op?.['x-beacon-live-output']).toBe(def.liveOutput);
      expect(op?.['x-beacon-show-edit']).toBe(def.showEdit);
      expect(op?.['description']).toContain(def.description);

      const input = op?.requestBody.content['application/json'].schema as Json;
      const expectedInput = inputJsonSchema(def) as Json;
      delete expectedInput['$schema'];
      const output = op?.responses['200']?.content?.['application/json'].schema as Json;
      const expectedOutput = outputJsonSchema(def) as Json;
      delete expectedOutput['$schema'];
      for (const [actual, expected] of [
        [input, expectedInput],
        [output, expectedOutput],
      ] as const) {
        if (expected['$defs']) {
          // Recursive schemas (opaque JSON payloads): the document hoists `$defs` into
          // `components`, so compare what is left at the top level.
          const { $defs: _defs, ...rest } = expected;
          expect(Object.keys(actual).sort(), def.name).toEqual(Object.keys(rest).sort());
          expect(actual['required'], def.name).toEqual(rest['required']);
        } else {
          expect(actual, def.name).toEqual(expected);
        }
      }
    }
    // Commands without a handler are not advertised.
    expect(doc.paths['/commands/tempo.nothing']).toBeUndefined();
    expect(doc.paths['/commands/tempo.set']).toBeDefined();
    expect(doc.paths['/commands']?.['get']).toBeDefined();
  });

  it('documents the resource, auth and admin routes', async () => {
    const server = await makeServer();
    const doc = (await api<Doc>(server, 'GET', v1('/openapi.json'))).body;
    const expected: [string, string][] = [
      ['/health', 'get'],
      ['/setup', 'get'],
      ['/setup', 'post'],
      ['/auth/login', 'post'],
      ['/auth/logout', 'post'],
      ['/auth/me', 'get'],
      ['/shows', 'get'],
      ['/shows', 'post'],
      ['/shows/{id}', 'get'],
      ['/shows/{id}', 'patch'],
      ['/shows/{id}', 'delete'],
      ['/shows/{id}/open', 'post'],
      ['/shows/{id}/duplicate', 'post'],
      ['/shows/{id}/snapshots', 'get'],
      ['/venues', 'get'],
      ['/venues/{id}', 'get'],
      ['/snapshots', 'get'],
      ['/snapshots', 'post'],
      ['/audit', 'get'],
      ['/settings', 'get'],
      ['/settings', 'put'],
      ['/cuelists/{id}/go', 'post'],
      ['/cuelists/{id}/playback', 'get'],
      ['/cuelists/{id}/cues/{cueId}/go', 'post'],
      ['/playback/release-all', 'post'],
      ['/outputs', 'get'],
      ['/outputs', 'put'],
      ['/outputs/artnet/assign', 'post'],
      ['/outputs/artnet/devices', 'get'],
      ['/outputs/artnet/devices/{id}', 'delete'],
      ['/outputs/artnet/poll', 'post'],
      ['/outputs/interfaces', 'get'],
      ['/outputs/nodes', 'get'],
      ['/users', 'get'],
      ['/users/{id}', 'patch'],
      ['/roles/permissions', 'put'],
      ['/tokens', 'post'],
      ['/tokens/{id}', 'delete'],
      ['/status', 'get'],
      ['/show-lock', 'get'],
      ['/settings/ui', 'get'],
      ['/layouts', 'get'],
      ['/layouts', 'post'],
      ['/layouts/default', 'get'],
      ['/layouts/{id}', 'patch'],
      ['/layouts/{id}/publish', 'post'],
      ['/outputs/{universe}/values', 'get'],
      ['/output/values', 'get'],
      ['/ws', 'get'],
    ];
    for (const [path, method] of expected) {
      expect(doc.paths[path]?.[method], `${method} ${path}`).toBeDefined();
    }

    const audit = doc.paths['/audit']?.['get'] as { parameters: { name: string; in: string }[] };
    expect(audit.parameters.map((p) => p.name).sort()).toEqual([
      'actor',
      'before',
      'category',
      'command',
      'limit',
      'limits',
      'ok',
      'since',
      'until',
      'via',
    ]);
    const login = doc.paths['/auth/login']?.['post'] as {
      security?: unknown;
      requestBody: unknown;
    };
    expect(login.security).toBeUndefined(); // public
    expect(login.requestBody).toBeDefined();
    const createToken = doc.paths['/tokens']?.['post'] as {
      security: unknown[];
      'x-beacon-permission': string;
    };
    expect(createToken['x-beacon-permission']).toBe('integrations.manage');
    expect(createToken.security).toHaveLength(2);
  });

  it('serves interactive docs at /api/docs', async () => {
    const server = await makeServer({ web: false });
    const res = await api<string>(server, 'GET', '/api/docs');
    expect(res.status).toBe(200);
    expect(String(res.headers['content-type'])).toContain('text/html');
    expect(res.body).toContain('/api/v1/openapi.json');
    expect(res.body).toMatch(/@scalar\/api-reference@\d+\.\d+\.\d+/);
  });

  it('loads the docs viewer from the built web UI when it is there', async () => {
    const web = makeTempDir();
    mkdirSync(join(web, 'assets'));
    writeFileSync(join(web, 'index.html'), '<!doctype html>');
    writeFileSync(join(web, LOCAL_SCALAR), '');
    const server = await makeServer({ web });
    const res = await api<string>(server, 'GET', '/api/docs');
    expect(res.body).toContain(`src="${LOCAL_SCALAR}"`);
    expect(res.body).not.toContain('https://');

    const webPackage = JSON.parse(
      readFileSync(new URL('../../web/package.json', import.meta.url), 'utf8'),
    ) as { devDependencies: Record<string, string> };
    expect(webPackage.devDependencies['@scalar/api-reference']).toBe(SCALAR_VERSION);
  });
});
