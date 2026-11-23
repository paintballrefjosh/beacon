import { BeaconError, fixtureProfileSchema, summarizeActor } from '@beacon/core';
import type { Actor } from '@beacon/core';
import { libraryEntrySchema } from '@beacon/fixtures';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { importFixtureFile, MAX_IMPORT_BYTES } from '../library/import-file.js';
import { keepProfileImages } from '../mvr/plan.js';
import { LIBRARY_HINT } from '../library/library-service.js';
import { audited } from './deps.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

/** Upload content types read as raw bytes (JSON uploads use the normal JSON parser). */
const RAW_TYPES = [
  'application/octet-stream',
  'application/zip',
  'application/x-zip-compressed',
  'application/xml',
  'text/xml',
];

/** Accept fixture files (up to {@link MAX_IMPORT_BYTES}) as raw bodies. */
export function registerLibraryBodyParsers(app: FastifyInstance): void {
  app.addContentTypeParser(
    RAW_TYPES,
    { parseAs: 'buffer', bodyLimit: MAX_IMPORT_BYTES },
    (_request, body, done) => done(null, body),
  );
}

const keyParam = z.object({ key: z.string().min(1).max(300) });

const searchQuery = z.object({
  q: z.string().max(200).default(''),
  manufacturer: z.string().max(200).optional(),
  category: z.string().max(100).optional(),
  /** Only the user library (`user`) or only the bundled Open Fixture Library (`ofl`). */
  source: z.enum(['user', 'ofl']).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

const statusSchema = z.object({
  /** Whether the bundled Open Fixture Library data is installed. */
  available: z.boolean(),
  hint: z.string().optional(),
  counts: z.object({ ofl: z.number().int(), user: z.number().int(), total: z.number().int() }),
  manufacturers: z.number().int(),
});

const searchResultSchema = z.object({
  available: z.boolean(),
  hint: z.string().optional(),
  results: z.array(libraryEntrySchema),
});

const manufacturersSchema = z.object({
  available: z.boolean(),
  hint: z.string().optional(),
  manufacturers: z.array(z.object({ name: z.string(), count: z.number().int() })),
});

const fixtureSchemaOut = z.object({
  key: z.string(),
  source: libraryEntrySchema.shape.source,
  profile: fixtureProfileSchema,
  license: z.object({ name: z.string(), attribution: z.string(), url: z.string() }).optional(),
});

const importQuery = z.object({
  filename: z.string().max(260).optional(),
  manufacturer: z.string().max(200).optional(),
});

const importResultSchema = z.object({
  profile: fixtureProfileSchema,
  warnings: z.array(z.string()),
  format: z.enum(['gdtf', 'qlcplus', 'ofl', 'native']),
  categories: z.array(z.string()),
});

/** Bytes of whatever the content-type parsers produced for the request body. */
function bodyBytes(body: unknown): Uint8Array {
  if (body instanceof Uint8Array) return body;
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body !== undefined && body !== null && typeof body === 'object') {
    return new TextEncoder().encode(JSON.stringify(body));
  }
  return new Uint8Array(0);
}

function baseName(name: string | undefined): string | undefined {
  const base = name?.split(/[\\/]/).pop()?.trim();
  return base ? base.slice(0, 120) : undefined;
}

/** Fixture library: bundled OFL snapshot, file import preview and the user library (SPEC §7). */
export function libraryRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const library = services.library;

  return [
    defineRoute({
      method: 'GET',
      path: '/library/status',
      summary: 'Fixture library status',
      description:
        'Whether the bundled Open Fixture Library is installed, and how many fixtures each source ' +
        'holds. When it is missing, `available` is false and `hint` says how to install it.',
      tags: ['Library'],
      auth: { permission: 'show.view' },
      response: statusSchema,
      handler: () => library.status(),
    }),
    defineRoute({
      method: 'GET',
      path: '/library/search',
      summary: 'Search the fixture library',
      description:
        'Search by manufacturer and model text (`q`), optionally restricted to a manufacturer, ' +
        'category or source (`source=user` lists only the user library). Includes fixtures saved ' +
        'in the user library (`source: "user"`).',
      tags: ['Library'],
      auth: { permission: 'show.view' },
      query: searchQuery,
      response: searchResultSchema,
      handler: async ({ query }) => {
        const status = await library.status();
        const results = await library.search(query.q, {
          limit: query.limit,
          ...(query.manufacturer ? { manufacturer: query.manufacturer } : {}),
          ...(query.category ? { category: query.category } : {}),
          ...(query.source ? { source: query.source } : {}),
        });
        return {
          available: status.available,
          ...(status.available ? {} : { hint: LIBRARY_HINT }),
          results,
        };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/library/manufacturers',
      summary: 'List manufacturers',
      description: 'Manufacturers with their fixture counts, sorted by name.',
      tags: ['Library'],
      auth: { permission: 'show.view' },
      response: manufacturersSchema,
      handler: async () => {
        const status = await library.status();
        return {
          available: status.available,
          ...(status.available ? {} : { hint: LIBRARY_HINT }),
          manufacturers: await library.manufacturers(),
        };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/library/fixtures/:key',
      summary: 'Get a library fixture',
      description:
        'The full profile for a library key such as `ofl/chauvet-dj/slim-par-64-rgba` (URL-encode ' +
        'the slashes). Add it to a venue with `profile.add`.',
      tags: ['Library'],
      auth: { permission: 'show.view' },
      params: keyParam,
      response: fixtureSchemaOut,
      handler: ({ params }) => library.get(params.key),
    }),
    defineRoute({
      method: 'POST',
      path: '/library/import',
      summary: 'Preview a fixture file import',
      description:
        'Upload a `.gdtf`, `.qxf`, Open Fixture Library `.json` or Beacon native `.json` file as ' +
        'the raw request body (`application/octet-stream`, or JSON for JSON files; up to 20 MB). ' +
        'The format is detected from the content. Returns the converted profile and any ' +
        'warnings **without saving anything**: show the preview, then call `profile.add` (venue) ' +
        'and/or `POST /library/user`. Pass `?filename=` for clearer errors and `?manufacturer=` ' +
        'for OFL files, which do not name their maker. For a GDTF the wheel pictures (gobo ' +
        'images, `WheelSlot.image`) are kept for 30 minutes and stored with the profile when ' +
        '`profile.add` adds it.',
      tags: ['Library'],
      auth: { permission: 'library.edit' },
      query: importQuery,
      rawBody: ['application/octet-stream', 'application/json'],
      response: importResultSchema,
      handler: ({ query, request }) => {
        const { imageFiles, ...imported } = importFixtureFile(bodyBytes(request.body), {
          filename: baseName(query.filename),
          manufacturer: query.manufacturer,
        });
        if (!imageFiles) return imported;
        // Keep the wheel pictures for `profile.add`, which stores them with the profile.
        const { profile, images } = keepProfileImages(imported.profile, imageFiles);
        if (images.length > 0) {
          services.uploads.profileResources.put(
            images,
            images.reduce((sum, i) => sum + i.bytes.length, 0),
            profile.id,
          );
        }
        return { ...imported, profile };
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/library/user',
      summary: 'Save a profile to your library',
      description:
        'Store a profile in the server-wide user library (`<data dir>/library/user`) so it can be ' +
        'added to any venue. A profile with the same manufacturer and model replaces the saved one.',
      tags: ['Library'],
      auth: { permission: 'library.edit' },
      body: z.object({ profile: fixtureProfileSchema }),
      response: z.object({ key: z.string(), created: z.boolean(), entry: libraryEntrySchema }),
      status: 201,
      handler: ({ actor, body }) =>
        audited(
          services,
          summarizeActor(actor as Actor),
          'library.user.save',
          { model: body.profile.model },
          () => library.saveUser(body.profile),
        ),
    }),
    defineRoute({
      method: 'DELETE',
      path: '/library/user/:key',
      summary: 'Remove a fixture from your library',
      description: 'Only fixtures in the user library (`user/...` keys) can be removed.',
      tags: ['Library'],
      auth: { permission: 'library.edit' },
      params: keyParam,
      response: z.object({ key: z.string(), deleted: z.literal(true) }),
      handler: async ({ actor, params }) => {
        if (!params.key.startsWith('user/')) {
          throw BeaconError.validation('Only fixtures in your own library can be removed');
        }
        await audited(
          services,
          summarizeActor(actor as Actor),
          'library.user.delete',
          { key: params.key },
          () => library.deleteUser(params.key),
        );
        return { key: params.key, deleted: true as const };
      },
    }),
  ];
}
