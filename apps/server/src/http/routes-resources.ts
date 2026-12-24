import {
  ALL_COMMAND_DEFINITIONS,
  BeaconError,
  ACTOR_VIA,
  AUDIT_LIMIT_FILTERS,
  auditEntrySchema,
  auditIdSchema,
  flattenArtnetNodes,
  isBlockedByShowLock,
  nameSchema,
  settingsPatchSchema,
  settingsSchema,
  showLockStateSchema,
  showPartsSchema,
  showCreate,
  showDuplicate,
  showIdSchema,
  showSchema,
  snapshotCreate,
  snapshotIdSchema,
  snapshotRestore,
  snapshotSchema,
  summarizeActor,
  timestampSchema,
  uiSettingsSchema,
  venueCreate,
  venueIdSchema,
  venueSchema,
} from '@beacon/core';
import type { Actor } from '@beacon/core';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { exportShow } from '../catalog/show-export.js';
import { importShow, readArchiveParts } from '../catalog/show-import.js';
import { listShowParts } from '../commands/handlers-parts.js';
import { openProgramReader } from '../commands/program-support.js';
import { AUDIT_DEFAULT_LIMIT, AUDIT_MAX_LIMIT } from '../system/audit-store.js';
import { audited, executeCommand } from './deps.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

const showIdParam = z.object({ id: showIdSchema });
const venueIdParam = z.object({ id: venueIdSchema });

const auditQuerySchema = z.object({
  /** Only entries at or after this time. */
  since: timestampSchema.optional(),
  /** Only entries before this time. */
  until: timestampSchema.optional(),
  /** Paging cursor: only entries older than this audit id (the `X-Next-Cursor` of the last page). */
  before: auditIdSchema.optional(),
  actor: z.string().min(1).max(200).optional(),
  command: z.string().min(1).max(100).optional(),
  /** A command category (`playback`, `admin`, `show`, ...) or a non-command source (`auth`). */
  category: z.string().min(1).max(50).optional(),
  via: z.enum(ACTOR_VIA).optional(),
  /** `true`: only successful calls; `false`: only failed or rejected ones. */
  ok: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
  /** Only what limits did: anything, held or not made, only listed, or done by an admin. */
  limits: z.enum(AUDIT_LIMIT_FILTERS).optional(),
  limit: z.coerce.number().int().min(1).max(AUDIT_MAX_LIMIT).default(AUDIT_DEFAULT_LIMIT),
});

/** Command names of a category (the audit log only stores names). */
function commandsInCategory(category: string): string[] {
  return ALL_COMMAND_DEFINITIONS.filter((def) => def.category === category).map((def) => def.name);
}

/** Content type of an uploaded `.beaconshow` file. */
export const SHOW_FILE_TYPE = 'application/x-beaconshow';
/** Largest show file accepted. */
const MAX_SHOW_FILE_BYTES = 512 * 1024 * 1024;

/** Let Fastify hand uploaded show files to the import route as a `Buffer`. */
export function registerShowBodies(app: FastifyInstance): void {
  app.addContentTypeParser(
    SHOW_FILE_TYPE,
    { parseAs: 'buffer', bodyLimit: MAX_SHOW_FILE_BYTES },
    (_request, body, done) => done(null, body),
  );
}

const snapshotsQuerySchema = z.object({ showId: showIdSchema.optional() });

const statusSchema = z.object({
  showLocked: z.boolean(),
  /** Who locked the show and when. */
  showLock: showLockStateSchema,
  currentShowId: showIdSchema.nullable(),
  serverTime: timestampSchema,
  engine: z.record(z.string(), z.unknown()),
});

function showLockState(deps: RouteDeps) {
  const { settings } = deps.services.system;
  const info = settings.get('showLockedBy');
  const locked = settings.showLocked;
  return { locked, by: locked ? (info?.by ?? null) : null, at: locked ? (info?.at ?? null) : null };
}

export function resourceRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const { catalog, system } = services;
  const run = (actor: Actor | null, name: string, input: unknown, requestId: string) =>
    executeCommand(deps, actor as Actor, name, input, requestId);

  return [
    defineRoute({
      method: 'GET',
      path: '/status',
      summary: 'Server status',
      description: 'Show Lock, the open show and engine counters. Readable by any viewer.',
      tags: ['System'],
      auth: { permission: 'show.view' },
      response: statusSchema,
      handler: () => ({
        showLocked: system.settings.showLocked,
        showLock: showLockState(deps),
        currentShowId: system.settings.currentShowId,
        serverTime: new Date(services.now()).toISOString(),
        engine: {
          ...services.engine.stats(),
          ...flattenArtnetNodes(services.artnetDevices.nodeStats()),
        },
      }),
    }),

    defineRoute({
      method: 'GET',
      path: '/show-lock',
      summary: 'Show Lock state',
      description:
        'Whether Show Lock is on, who turned it on and when. Change it with the `show.lock` and ' +
        '`show.unlock` commands; changes are pushed as `show.changes` events (entity `settings`, ' +
        'ids `showLock` and `showLockedBy`). While locked, non-UI callers cannot change live ' +
        'output or edit the show (SPEC §11.4).',
      tags: ['System'],
      auth: { permission: 'show.view' },
      response: showLockStateSchema,
      handler: () => showLockState(deps),
    }),

    // ---- shows ----------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/shows',
      summary: 'List shows',
      tags: ['Shows'],
      auth: { permission: 'show.view' },
      response: z.array(showSchema),
      handler: () => catalog.shows.list(),
    }),
    defineRoute({
      method: 'GET',
      path: '/shows/:id',
      summary: 'Get a show',
      tags: ['Shows'],
      auth: { permission: 'show.view' },
      params: showIdParam,
      response: showSchema,
      handler: ({ params }) => catalog.shows.require(params.id),
    }),
    defineRoute({
      method: 'POST',
      path: '/shows',
      summary: 'Create a show',
      description: 'Runs the `show.create` command.',
      tags: ['Shows'],
      auth: 'authenticated',
      body: showCreate.input,
      response: showSchema,
      status: 201,
      handler: ({ actor, body, request }) => run(actor, 'show.create', body, request.id),
    }),
    defineRoute({
      method: 'PATCH',
      path: '/shows/:id',
      summary: 'Rename a show',
      description: 'Runs the `show.rename` command.',
      tags: ['Shows'],
      auth: 'authenticated',
      params: showIdParam,
      body: z.object({ name: nameSchema }),
      response: showSchema,
      handler: ({ actor, params, body, request }) =>
        run(actor, 'show.rename', { showId: params.id, name: body.name }, request.id),
    }),
    defineRoute({
      method: 'DELETE',
      path: '/shows/:id',
      summary: 'Delete a show',
      description:
        'Runs the `show.delete` command. The open show is only deleted with `?force=true`: it is ' +
        'closed first (playback released, program unloaded); otherwise 409.',
      tags: ['Shows'],
      auth: 'authenticated',
      params: showIdParam,
      query: z.object({ force: z.enum(['true', 'false']).optional() }),
      response: z.object({
        showId: showIdSchema,
        deleted: z.literal(true),
        closed: z.boolean().optional(),
      }),
      handler: ({ actor, params, query, request }) =>
        run(
          actor,
          'show.delete',
          { showId: params.id, ...(query.force === 'true' ? { force: true } : {}) },
          request.id,
        ),
    }),
    defineRoute({
      method: 'POST',
      path: '/shows/:id/open',
      summary: 'Open a show',
      description: 'Runs the `show.open` command.',
      tags: ['Shows'],
      auth: 'authenticated',
      params: showIdParam,
      response: showSchema,
      handler: ({ actor, params, request }) =>
        run(actor, 'show.open', { showId: params.id }, request.id),
    }),
    defineRoute({
      method: 'POST',
      path: '/shows/:id/duplicate',
      summary: 'Duplicate a show',
      description: 'Runs the `show.duplicate` command.',
      tags: ['Shows'],
      auth: 'authenticated',
      params: showIdParam,
      body: showDuplicate.input.omit({ showId: true }),
      response: showSchema,
      status: 201,
      handler: ({ actor, params, body, request }) =>
        run(actor, 'show.duplicate', { showId: params.id, ...body }, request.id),
    }),
    defineRoute({
      method: 'GET',
      path: '/shows/:id/export',
      summary: 'Export a show',
      description:
        'Downloads a copy of the show and its venue as a `.beaconshow` file: a zip archive with ' +
        '`show.sqlite`, `venue.sqlite` and `manifest.json`. The open show can be exported while ' +
        'it is in use.',
      tags: ['Shows'],
      auth: { permission: 'show.manage' },
      params: showIdParam,
      responses: { 200: 'The archive (`application/zip`).' },
      handler: async ({ params, reply }) => {
        const exported = await exportShow(catalog, params.id);
        void reply.header('content-type', 'application/zip');
        void reply.header(
          'content-disposition',
          `attachment; filename="show.beaconshow"; filename*=UTF-8''${encodeURIComponent(exported.fileName)}`,
        );
        return exported.data;
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/shows/import',
      summary: 'Import a show',
      description:
        'The request body is a `.beaconshow` file from `GET /shows/{id}/export` ' +
        `(\`Content-Type: ${SHOW_FILE_TYPE}\`). It is added as a new show and never replaces ` +
        'one; a name that is taken gets "(imported)" added. By default its venue is added as a ' +
        'new venue too; with `?venue=existing` the show uses the venue it was exported with, which ' +
        'must still be on this server (409 otherwise). The show is not opened.',
      tags: ['Shows'],
      auth: { permission: 'show.manage' },
      query: z.object({ venue: z.enum(['copy', 'existing']).optional() }),
      rawBody: [SHOW_FILE_TYPE],
      response: z.object({ show: showSchema, venue: venueSchema, venueImported: z.boolean() }),
      status: 201,
      responses: { 400: 'Not a usable show file', 409: 'The venue is not here', 413: 'Too large' },
      handler: ({ actor, query, request }) => {
        const user = actor as Actor;
        return audited(services, user, 'show.import', { venue: query.venue ?? 'copy' }, () => {
          if (isBlockedByShowLock(showCreate, user, system.settings.showLocked)) {
            throw BeaconError.showLocked();
          }
          if (!Buffer.isBuffer(request.body)) {
            throw BeaconError.validation(`Send the show file as ${SHOW_FILE_TYPE}`);
          }
          const result = importShow(catalog, request.body, {
            venue: query.venue,
            now: () => services.now(),
          });
          const { show, venue } = result;
          const by = summarizeActor(user);
          if (result.venueImported) {
            services.changes.emit({
              entity: 'venue',
              op: 'create',
              ids: [venue.id],
              venueId: venue.id,
              patch: [],
              actor: by,
            });
          }
          services.changes.emit({
            entity: 'show',
            op: 'create',
            ids: [show.id],
            showId: show.id,
            venueId: venue.id,
            patch: [],
            actor: by,
          });
          return result;
        });
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/shows/:id/parts',
      summary: 'List what can be imported from a show',
      description:
        'The groups, presets and cuelists of another show on this server, and which of its lights ' +
        "have no counterpart in the open show's venue. Pass the returned `source` to " +
        '`show.importParts`.',
      tags: ['Shows'],
      auth: { permission: 'program.edit' },
      params: showIdParam,
      response: showPartsSchema,
      handler: ({ params }) => listShowParts(services, { showId: params.id }),
    }),
    defineRoute({
      method: 'POST',
      path: '/shows/parts',
      summary: 'Upload a show file to import parts of it',
      description:
        'The request body is a `.beaconshow` file from `GET /shows/{id}/export` ' +
        `(\`Content-Type: ${SHOW_FILE_TYPE}\`). Nothing is added: the response lists what the file ` +
        'holds, like `GET /shows/{id}/parts`. Its `source` works with `show.importParts` for ' +
        'about 30 minutes.',
      tags: ['Shows'],
      auth: { permission: 'program.edit' },
      rawBody: [SHOW_FILE_TYPE],
      response: showPartsSchema,
      status: 201,
      responses: { 400: 'Not a usable show file', 413: 'Too large' },
      handler: ({ request }) => {
        if (!Buffer.isBuffer(request.body)) {
          throw BeaconError.validation(`Send the show file as ${SHOW_FILE_TYPE}`);
        }
        // Checked first, so a file is not read for nothing.
        openProgramReader(services);
        const uploadId = services.uploads.showParts.put(
          readArchiveParts(request.body),
          request.body.length,
        );
        return listShowParts(services, { uploadId });
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/shows/:id/snapshots',
      summary: "List a show's snapshots",
      tags: ['Snapshots'],
      auth: { permission: 'show.view' },
      params: showIdParam,
      response: z.array(snapshotSchema),
      handler: ({ params }) => {
        catalog.shows.require(params.id);
        return catalog.snapshots.list(params.id);
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/shows/:id/snapshots/:sid/restore',
      summary: 'Restore a snapshot',
      description:
        'Runs the `snapshot.restore` command (Admin): takes an automatic safety snapshot, then ' +
        "replaces the show's data with the snapshot's. The show's undo history is cleared.",
      tags: ['Snapshots'],
      auth: 'authenticated',
      params: z.object({ id: showIdSchema, sid: snapshotIdSchema }),
      response: snapshotRestore.output,
      handler: ({ actor, params, request }) => {
        const snapshot = catalog.snapshots.require(params.sid);
        if (snapshot.showId !== params.id) {
          throw BeaconError.notFound('Snapshot not found for this show', {
            showId: params.id,
            snapshotId: params.sid,
          });
        }
        return run(actor, 'snapshot.restore', { snapshotId: params.sid }, request.id);
      },
    }),

    // ---- venues ---------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/venues',
      summary: 'List venues',
      tags: ['Venues'],
      auth: { permission: 'show.view' },
      response: z.array(venueSchema),
      handler: () => catalog.venues.list(),
    }),
    defineRoute({
      method: 'GET',
      path: '/venues/:id',
      summary: 'Get a venue',
      tags: ['Venues'],
      auth: { permission: 'show.view' },
      params: venueIdParam,
      response: venueSchema,
      handler: ({ params }) => catalog.venues.require(params.id),
    }),
    defineRoute({
      method: 'POST',
      path: '/venues',
      summary: 'Create a venue',
      description: 'Runs the `venue.create` command.',
      tags: ['Venues'],
      auth: 'authenticated',
      body: venueCreate.input,
      response: venueSchema,
      status: 201,
      handler: ({ actor, body, request }) => run(actor, 'venue.create', body, request.id),
    }),
    defineRoute({
      method: 'PATCH',
      path: '/venues/:id',
      summary: 'Rename a venue',
      description: 'Runs the `venue.rename` command.',
      tags: ['Venues'],
      auth: 'authenticated',
      params: venueIdParam,
      body: z.object({ name: nameSchema }),
      response: venueSchema,
      handler: ({ actor, params, body, request }) =>
        run(actor, 'venue.rename', { venueId: params.id, name: body.name }, request.id),
    }),
    defineRoute({
      method: 'DELETE',
      path: '/venues/:id',
      summary: 'Delete a venue',
      description: 'Runs the `venue.delete` command. Fails (409) while a show uses the venue.',
      tags: ['Venues'],
      auth: 'authenticated',
      params: venueIdParam,
      response: z.object({ venueId: venueIdSchema, deleted: z.literal(true) }),
      handler: ({ actor, params, request }) =>
        run(actor, 'venue.delete', { venueId: params.id }, request.id),
    }),

    // ---- snapshots ------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/snapshots',
      summary: 'List snapshots',
      tags: ['Snapshots'],
      auth: { permission: 'show.view' },
      query: snapshotsQuerySchema,
      response: z.array(snapshotSchema),
      handler: ({ query }) => catalog.snapshots.list(query.showId),
    }),
    defineRoute({
      method: 'POST',
      path: '/snapshots',
      summary: 'Snapshot the open show',
      description: 'Runs the `snapshot.create` command.',
      tags: ['Snapshots'],
      auth: 'authenticated',
      body: snapshotCreate.input,
      response: snapshotSchema,
      status: 201,
      handler: ({ actor, body, request }) => run(actor, 'snapshot.create', body, request.id),
    }),
    defineRoute({
      method: 'GET',
      path: '/snapshots/:id',
      summary: 'Get a snapshot',
      tags: ['Snapshots'],
      auth: { permission: 'show.view' },
      params: z.object({ id: snapshotIdSchema }),
      response: snapshotSchema,
      handler: ({ params }) => catalog.snapshots.require(params.id),
    }),

    // ---- audit ----------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/audit',
      summary: 'Audit log',
      description:
        'Every command run through the registry (including rejected ones and calls to unknown ' +
        'commands) and every login and output change, newest first. Needs `users.manage` ' +
        '(Admins; there is no separate audit permission). PINs, passwords and token secrets ' +
        'are never recorded. Filter with `since`/`until`, `actor` (id or name), `command`, ' +
        '`category`, `via` (`ui`, `api`, `mcp`, `surface`), `ok` and `limits` (what limits did: ' +
        '`any`, `held`, `reported`, or `override` for an admin). Page with `limit` and ' +
        '`before`: when a page is full the `X-Next-Cursor` response header holds the value to ' +
        'pass as `before` for the next (older) page.',
      tags: ['Audit'],
      auth: { permission: 'users.manage' },
      query: auditQuerySchema,
      response: z.array(auditEntrySchema),
      handler: ({ query, reply }) => {
        const { category, ...rest } = query;
        const rows = system.audit.query({
          ...rest,
          ...(category
            ? { category: { commands: commandsInCategory(category), prefix: `${category}.` } }
            : {}),
        });
        const last = rows[rows.length - 1];
        if (last && rows.length === query.limit) void reply.header('x-next-cursor', last.id);
        return rows;
      },
    }),

    // ---- settings -------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/settings',
      summary: 'Server settings',
      description:
        '`network.*` changes apply after a restart. `showLock` and `currentShowId` are read-only ' +
        'here: change them with the `show.lock`, `show.unlock` and `show.open` commands.',
      tags: ['Settings'],
      auth: { permission: 'system.settings' },
      response: settingsSchema,
      handler: () => system.settings.all(),
    }),
    defineRoute({
      method: 'PUT',
      path: '/settings',
      summary: 'Update server settings',
      description:
        'Runs the `settings.update` command: send any subset of the writable settings; the ' +
        'full settings are returned.',
      tags: ['Settings'],
      auth: { permission: 'system.settings' },
      body: settingsPatchSchema,
      response: settingsSchema,
      handler: ({ actor, body, request }) => run(actor, 'settings.update', body, request.id),
    }),
    defineRoute({
      method: 'GET',
      path: '/settings/ui',
      summary: 'Settings the UI needs',
      description:
        "The playback settings every signed-in user's UI respects: whether to confirm " +
        '"Release All" (`playback.confirmReleaseAll`, default true) and "Restore House Look" ' +
        '(`playback.confirmRestoreHouse`, default false), the house-look release time, back ' +
        'time and snap point. Change them with `settings.update` (Admin).',
      tags: ['Settings'],
      auth: { permission: 'show.view' },
      response: uiSettingsSchema,
      handler: () => {
        const all = system.settings.all();
        return uiSettingsSchema.parse(all);
      },
    }),
  ];
}
