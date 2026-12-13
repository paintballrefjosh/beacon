import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import type { FastifyInstance } from 'fastify';
import { API_PREFIX } from './route.js';

/** Where `pnpm --filter @beacon/web build` writes the app, relative to this file. */
const DEFAULT_WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../web/dist');

const DISABLED = new Set(['off', 'false', '0', 'none']);

/**
 * Which directory to serve the web UI from, or `null` for none.
 *
 * - `option === false` disables it; a string is used as is.
 * - Otherwise `BEACON_WEB_DIR` decides (`off` disables), then the monorepo's `apps/web/dist`.
 * - A directory without an `index.html` (the UI was not built) counts as "none".
 */
export function resolveWebDir(
  option?: string | false,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  if (option === false) return null;
  const fromEnv = env['BEACON_WEB_DIR']?.trim();
  if (option === undefined && fromEnv && DISABLED.has(fromEnv.toLowerCase())) return null;
  const dir = resolve(option ?? (fromEnv || DEFAULT_WEB_DIR));
  try {
    return statSync(join(dir, 'index.html')).isFile() ? dir : null;
  } catch {
    return null;
  }
}

/**
 * Serve the built web UI (`apps/web/dist`) from the same origin as the API, so cookies and the
 * same-origin checks need no configuration. Real files are served as they are (hashed assets
 * are cached for a year); any other GET outside `/api` gets `index.html` so client-side routes
 * survive a reload. Does nothing when there is no built UI.
 */
export function registerStaticWeb(app: FastifyInstance, option?: string | false): void {
  const root = resolveWebDir(option);
  if (!root) {
    app.log.debug('web UI not served: no built apps/web/dist (or disabled)');
    return;
  }
  const assets = join(root, 'assets') + sep;
  void app.register(fastifyStatic, {
    root,
    wildcard: false,
    // `app.js.br` / `app.js.gz` next to a file (the web build writes them) are sent instead of it
    // to browsers that accept them.
    preCompressed: true,
    index: ['index.html'],
    setHeaders(res, path) {
      void res.header(
        'cache-control',
        path.startsWith(assets) ? 'public, max-age=31536000, immutable' : 'no-cache',
      );
    },
  });
  app.get('/*', async (request, reply) => {
    const path = request.url.split('?')[0] ?? '/';
    // The API and files (a missing asset) keep their real 404; only page routes fall back.
    if (path === '/api' || path.startsWith('/api/') || path.startsWith(`${API_PREFIX}/`)) {
      return reply.callNotFound();
    }
    if (/\.[a-z0-9]+$/i.test(path) || !existsSync(join(root, 'index.html'))) {
      return reply.callNotFound();
    }
    return reply
      .header('cache-control', 'no-cache')
      .type('text/html; charset=utf-8')
      .sendFile('index.html');
  });
  app.log.info(`serving the web UI from ${root}`);
}
