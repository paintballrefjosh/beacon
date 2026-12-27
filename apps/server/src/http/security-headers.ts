import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';

/** The page that shows the API reference: its viewer builds code as it runs. */
export const DOCS_PATH = '/api/docs';

/** Never inside a page of another site, no plugins, no other base address. */
const EVERY_PAGE = ["object-src 'none'", "base-uri 'none'", "frame-ancestors 'self'"];

/** The inline scripts of the built page, as the hashes a browser compares them with. */
function inlineScriptHashes(webDir: string | null): string[] {
  if (!webDir) return [];
  const html = readFileSync(join(webDir, 'index.html'), 'utf8');
  return [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    ([, code]) =>
      `'sha256-${createHash('sha256')
        .update(code ?? '')
        .digest('base64')}'`,
  );
}

/**
 * What Beacon's own pages may load: scripts only from Beacon itself, so text that ends up in a
 * page as markup cannot run. Styles may be inline (React and the panel layout set them). `blob:`
 * and `data:` are for 3D models and pictures; `ws:` is spelled out for browsers whose `'self'`
 * does not cover it.
 */
function appPolicy(webDir: string | null): string {
  return [
    "default-src 'self'",
    ["script-src 'self'", ...inlineScriptHashes(webDir)].join(' '),
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self' ws: wss: blob: data:",
    "form-action 'self'",
    ...EVERY_PAGE,
  ].join('; ');
}

/** Headers that tell browsers what Beacon's answers may be used for (SPEC §14). */
export function registerSecurityHeaders(app: FastifyInstance, webDir: string | null): void {
  const pages = appPolicy(webDir);
  const docs = EVERY_PAGE.join('; ');
  app.addHook('onSend', (request, reply, payload, done) => {
    void reply.header('x-content-type-options', 'nosniff');
    void reply.header('referrer-policy', 'same-origin');
    void reply.header('x-frame-options', 'SAMEORIGIN');
    const html = String(reply.getHeader('content-type') ?? '').startsWith('text/html');
    // Uploaded pictures bring a stricter policy of their own.
    if (html && !reply.hasHeader('content-security-policy')) {
      const isDocs = request.url.split('?')[0] === DOCS_PATH;
      void reply.header('content-security-policy', isDocs ? docs : pages);
    }
    done(null, payload);
  });
}
