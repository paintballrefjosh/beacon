import { BeaconError, commandDescriptorSchema, describeCommand } from '@beacon/core';
import type { Actor } from '@beacon/core';
import { z } from 'zod';
import { executeCommand } from './deps.js';
import type { RouteDeps } from './deps.js';
import { buildOpenApiDocument } from './openapi.js';
import type { OpenApiDocument } from './openapi.js';
import { API_PREFIX, defineRoute } from './route.js';
import type { RouteDef } from './route.js';

const SCALAR_VERSION = '1.76.2';

/** The interactive docs page (Scalar, loaded from a pinned CDN version). */
const DOCS_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Beacon API</title>
  </head>
  <body>
    <script id="api-reference" data-url="${API_PREFIX}/openapi.json"></script>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference@${SCALAR_VERSION}"></script>
  </body>
</html>
`;

/** Header that puts several command calls into one undo step (see `ServerContext.undoGroup`). */
export const UNDO_GROUP_HEADER = 'x-beacon-undo-group';

/** A valid undo group from the header, or undefined (an invalid one is ignored). */
export function undoGroupOf(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' && /^[\w-]{1,64}$/.test(value) ? value : undefined;
}

export function commandRoutes(
  deps: RouteDeps,
  getRoutes: () => readonly RouteDef[],
  version: string,
): RouteDef[] {
  const { registry } = deps;
  let document: OpenApiDocument | undefined;

  return [
    defineRoute({
      method: 'GET',
      path: '/commands',
      summary: 'List registered commands',
      description:
        'Every command this server can run, with JSON Schemas, the required permission and ' +
        'flags. Public: it is the same information as the OpenAPI document.',
      tags: ['Commands'],
      auth: 'public',
      hidden: true,
      response: z.array(commandDescriptorSchema),
      handler: () => registry.list().map((def) => describeCommand(def)),
    }),

    defineRoute({
      method: 'GET',
      path: '/commands/:name',
      summary: 'Describe one command',
      tags: ['Commands'],
      auth: 'public',
      hidden: true,
      params: z.object({ name: z.string().min(1).max(100) }),
      response: commandDescriptorSchema,
      handler: ({ params }) => {
        const def = registry.get(params.name);
        if (!def) throw BeaconError.notFound(`Unknown command "${params.name}"`);
        return describeCommand(def);
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/commands/:name',
      summary: 'Run a command',
      description:
        'The body is the command input; the response is the command output. The registry ' +
        'checks permission, Show Lock and input validation, in that order. Optional header ' +
        '`X-Beacon-Undo-Group` (1-64 letters, digits, `-`, `_`): undoable calls with the same ' +
        'group within a few seconds become one undo step.',
      tags: ['Commands'],
      auth: 'authenticated',
      hidden: true,
      params: z.object({ name: z.string().min(1).max(100) }),
      body: z.unknown(),
      handler: ({ actor, params, body, request }) =>
        executeCommand(
          deps,
          actor as Actor,
          params.name,
          body,
          request.id,
          undoGroupOf(request.headers[UNDO_GROUP_HEADER]),
        ),
    }),

    defineRoute({
      method: 'GET',
      path: '/openapi.json',
      summary: 'OpenAPI 3.1 document',
      tags: ['System'],
      auth: 'public',
      hidden: true,
      handler: () => {
        document ??= buildOpenApiDocument({
          routes: getRoutes(),
          commands: registry.list(),
          version,
        });
        return document;
      },
    }),
  ];
}

/** `/api/docs` lives outside `/api/v1` because it is a page, not part of the API. */
export function docsHtml(): string {
  return DOCS_HTML;
}
