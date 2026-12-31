import {
  commandDescriptorSchema,
  errorShapeSchema,
  inputJsonSchema,
  outputJsonSchema,
} from '@beacon/core';
import type { AnyCommandDefinition } from '@beacon/core';
import { z } from 'zod';
import type { RouteDef } from './route.js';
import { API_PREFIX, SESSION_COOKIE } from './route.js';

type Json = Record<string, unknown>;

export interface OpenApiDocument {
  openapi: '3.1.0';
  info: Json;
  servers: Json[];
  tags: Json[];
  paths: Record<string, Record<string, Json>>;
  components: {
    schemas: Record<string, Json>;
    securitySchemes: Record<string, Json>;
  };
}

/**
 * Collects JSON Schemas under `components.schemas`. zod emits shared/recursive definitions in
 * a local `$defs` with `#/$defs/...` references; here they are hoisted (under a unique prefix)
 * so every `$ref` in the document resolves.
 */
class SchemaCollector {
  readonly schemas: Record<string, Json> = {};
  #counter = 0;

  /** Convert a zod schema; `hint` names any hoisted components. */
  convert(schema: z.ZodType, io: 'input' | 'output', hint: string): Json {
    return this.hoist(z.toJSONSchema(schema, { io, unrepresentable: 'any' }), hint);
  }

  hoist(raw: Json, hint: string): Json {
    const { $schema: _schema, $defs, ...root } = raw;
    const prefix = `${hint.replace(/[^A-Za-z0-9_]/g, '_')}_${this.#counter++}`;
    let rootNeeded = false;
    const rewrite = (node: unknown): unknown => {
      if (Array.isArray(node)) return node.map(rewrite);
      if (node && typeof node === 'object') {
        const out: Json = {};
        for (const [key, value] of Object.entries(node)) {
          if (key === '$ref' && typeof value === 'string') {
            if (value === '#') {
              rootNeeded = true;
              out[key] = `#/components/schemas/${prefix}`;
            } else if (value.startsWith('#/$defs/')) {
              out[key] = `#/components/schemas/${prefix}_${value.slice('#/$defs/'.length)}`;
            } else {
              out[key] = value;
            }
          } else {
            out[key] = rewrite(value);
          }
        }
        return out;
      }
      return node;
    };
    if ($defs && typeof $defs === 'object') {
      for (const [name, def] of Object.entries($defs)) {
        this.schemas[`${prefix}_${name}`] = rewrite(def) as Json;
      }
    }
    const rewritten = rewrite(root) as Json;
    if (rootNeeded) {
      this.schemas[prefix] = rewritten;
      return { $ref: `#/components/schemas/${prefix}` };
    }
    return rewritten;
  }
}

const errorEnvelope = z.object({ error: errorShapeSchema });

const STATUS_TEXT: Record<number, string> = {
  200: 'Success',
  201: 'Created',
  204: 'No content',
  400: 'Validation failed (VALIDATION)',
  401: 'Not authenticated (UNAUTHORIZED)',
  403: 'Missing permission (FORBIDDEN)',
  404: 'Not found (NOT_FOUND)',
  409: 'Conflict (CONFLICT)',
  423: 'Show Lock is on (SHOW_LOCKED)',
  429: 'Rate limited (RATE_LIMITED)',
  500: 'Internal error (INTERNAL)',
};

function objectParameters(
  collector: SchemaCollector,
  schema: z.ZodType,
  where: 'path' | 'query',
  hint: string,
): Json[] {
  const converted = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as {
    properties?: Record<string, Json>;
    required?: string[];
  };
  return Object.entries(converted.properties ?? {}).map(([name, prop]) => ({
    name,
    in: where,
    required: where === 'path' || (converted.required ?? []).includes(name),
    schema: collector.hoist(prop, `${hint}_${name}`),
  }));
}

function operationId(method: string, path: string): string {
  const words = path
    .replace(/[{}]/g, '')
    .split(/[/.:_-]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1));
  return method.toLowerCase() + words.join('');
}

function security(route: RouteDef): Json[] | undefined {
  return route.auth === 'public' || route.auth === 'loopback'
    ? undefined
    : [{ bearerAuth: [] }, { cookieAuth: [] }];
}

export interface OpenApiInput {
  routes: readonly RouteDef[];
  commands: readonly AnyCommandDefinition[];
  version: string;
}

/** Build the OpenAPI 3.1 document from the registered routes and commands (SPEC §3.1, §9). */
export function buildOpenApiDocument({ routes, commands, version }: OpenApiInput): OpenApiDocument {
  const collector = new SchemaCollector();
  const errorSchemaRef = collector.convert(errorEnvelope, 'output', 'ErrorEnvelope');
  collector.schemas['ErrorEnvelope'] = errorSchemaRef;
  const errorContent = {
    'application/json': { schema: { $ref: '#/components/schemas/ErrorEnvelope' } },
  };
  const errorResponse = (status: number, extra?: string): Json => ({
    description: extra ?? STATUS_TEXT[status] ?? 'Error',
    content: errorContent,
  });

  const paths: OpenApiDocument['paths'] = {};
  const usedIds = new Set<string>();
  const uniqueId = (base: string): string => {
    let id = base;
    for (let n = 2; usedIds.has(id); n++) id = `${base}${n}`;
    usedIds.add(id);
    return id;
  };
  const add = (path: string, method: string, operation: Json): void => {
    (paths[path] ??= {})[method.toLowerCase()] = operation;
  };

  for (const route of routes) {
    if (route.hidden) continue;
    const path = route.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
    const hint = `${route.method}_${route.path}`;
    const parameters = [
      ...(route.params ? objectParameters(collector, route.params, 'path', hint) : []),
      ...(route.query ? objectParameters(collector, route.query, 'query', hint) : []),
    ];
    const responses: Record<string, Json> = {};
    responses[String(route.status)] =
      route.response && route.status !== 204
        ? {
            description: STATUS_TEXT[route.status] ?? 'Success',
            content: {
              'application/json': { schema: collector.convert(route.response, 'output', hint) },
            },
          }
        : { description: STATUS_TEXT[route.status] ?? 'Success' };
    if (route.body || route.rawBody || route.params || route.query)
      responses['400'] = errorResponse(400);
    if (route.auth !== 'public') responses['401'] = errorResponse(401);
    if (route.auth !== 'public' && route.auth !== 'authenticated') {
      responses['403'] = errorResponse(403);
    }
    for (const [status, text] of Object.entries(route.responses)) {
      responses[status] = errorResponse(Number(status), text);
    }
    const sec = security(route);
    add(path, route.method, {
      operationId: uniqueId(operationId(route.method, path)),
      summary: route.summary,
      ...(route.description ? { description: route.description } : {}),
      tags: route.tags,
      ...(parameters.length ? { parameters } : {}),
      ...(route.body
        ? {
            requestBody: {
              required: true,
              content: {
                'application/json': { schema: collector.convert(route.body, 'input', hint) },
              },
            },
          }
        : route.rawBody
          ? {
              requestBody: {
                required: true,
                content: Object.fromEntries(
                  route.rawBody.map((type) => [
                    type,
                    { schema: { type: 'string', format: 'binary' } },
                  ]),
                ),
              },
            }
          : {}),
      responses,
      ...(sec ? { security: sec } : {}),
      ...(typeof route.auth === 'object' ? { 'x-beacon-permission': route.auth.permission } : {}),
    });
  }

  // One documented endpoint per registered command, with its exact input/output schemas.
  for (const def of commands) {
    const hint = `command_${def.name}`;
    add(`/commands/${def.name}`, 'POST', {
      operationId: uniqueId(`command_${def.name.replace(/\./g, '_')}`),
      summary: def.title,
      description:
        `${def.description}\n\nRequires permission \`${def.permission}\`.` +
        (def.undoable ? ' Undoable.' : '') +
        (def.showLockExempt
          ? ' Never blocked by Show Lock.'
          : def.category === 'playback'
            ? ' Works for API tokens while Show Lock is on; blocked with SHOW_LOCKED for AI assistants.'
            : def.liveOutput || def.showEdit
              ? ' Blocked with SHOW_LOCKED for non-UI callers while Show Lock is on.'
              : ''),
      tags: ['Commands'],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: collector.hoist(inputJsonSchema(def), `${hint}_in`),
          },
        },
      },
      responses: {
        '200': {
          description: 'The command output',
          content: {
            'application/json': {
              schema: collector.hoist(outputJsonSchema(def), `${hint}_out`),
            },
          },
        },
        '400': errorResponse(400),
        '401': errorResponse(401),
        '403': errorResponse(403),
        '423': errorResponse(423),
        '429': errorResponse(429),
      },
      security: [{ bearerAuth: [] }, { cookieAuth: [] }],
      'x-beacon-permission': def.permission,
      'x-beacon-undoable': def.undoable,
      'x-beacon-live-output': def.liveOutput,
      'x-beacon-show-edit': def.showEdit,
      'x-beacon-show-lock-exempt': def.showLockExempt,
    });
  }

  add('/commands', 'GET', {
    operationId: uniqueId('listCommands'),
    summary: 'List registered commands',
    description:
      'Every command this server can run, with JSON Schemas for input and output, the required ' +
      'permission and flags. Run one with `POST /commands/{name}`.',
    tags: ['Commands'],
    responses: {
      '200': {
        description: 'Registered commands',
        content: {
          'application/json': {
            schema: collector.convert(z.array(commandDescriptorSchema), 'output', 'commands'),
          },
        },
      },
    },
  });

  add('/ws', 'GET', {
    operationId: uniqueId('webSocket'),
    summary: 'WebSocket (upgrade)',
    description:
      'Upgrade to a WebSocket. Authenticate with the session cookie or `?token=<API token>`. ' +
      'Client messages: `subscribe`/`unsubscribe` (`topics`: `show.changes`, `playback`, ' +
      '`audit`, `engine.stats`, `engine.events`, `output:N`, `output:N-M`), and `command` (`id`, ' +
      '`name`, `input`). Programs also have `cue.events`, `macros`, `app.changed` and ' +
      '`cuelists.changed`. ' +
      'Server messages: `result`, `event` (`topic`, `data`) and `error`.',
    tags: ['WebSocket'],
    responses: { '101': { description: 'Switching protocols' }, '401': errorResponse(401) },
    security: [{ bearerAuth: [] }, { cookieAuth: [] }],
  });

  return {
    openapi: '3.1.0',
    info: {
      title: 'Beacon API',
      version,
      description:
        'API-first DMX lighting control for churches. Every action is a command in the ' +
        'registry; the web UI uses nothing else. Errors are `{ "error": { code, message, ... } }`.',
      license: { name: 'GPL-3.0-only', identifier: 'GPL-3.0-only' },
    },
    servers: [{ url: API_PREFIX }],
    tags: [
      { name: 'System' },
      { name: 'Auth' },
      { name: 'Commands' },
      { name: 'Shows' },
      { name: 'Venues' },
      { name: 'Snapshots' },
      { name: 'Profiles' },
      { name: 'Fixtures' },
      { name: 'Patch' },
      { name: 'History' },
      { name: 'Users' },
      { name: 'Tokens' },
      { name: 'Audit' },
      { name: 'Settings' },
      { name: 'Output' },
      { name: 'WebSocket' },
    ],
    paths,
    components: {
      schemas: collector.schemas,
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'API token from `POST /tokens` (`bcn_...`).',
        },
        cookieAuth: {
          type: 'apiKey',
          in: 'cookie',
          name: SESSION_COOKIE,
          description: `Session cookie set by \`POST /auth/login\` (\`${SESSION_COOKIE}_https\` over HTTPS).`,
        },
      },
    },
  };
}
