import {
  BeaconError,
  auditEntrySchema,
  nameSchema,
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
  venueCreate,
  venueIdSchema,
  venueSchema,
} from '@beacon/core';
import type { Actor } from '@beacon/core';
import { z } from 'zod';
import { AUDIT_DEFAULT_LIMIT, AUDIT_MAX_LIMIT } from '../system/audit-store.js';
import { settingsPatchSchema, settingsSchema } from '../system/settings-store.js';
import type { SettingsPatch } from '../system/settings-store.js';
import { audited, executeCommand } from './deps.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

const showIdParam = z.object({ id: showIdSchema });
const venueIdParam = z.object({ id: venueIdSchema });

const auditQuerySchema = z.object({
  since: timestampSchema.optional(),
  actor: z.string().min(1).max(200).optional(),
  command: z.string().min(1).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(AUDIT_MAX_LIMIT).default(AUDIT_DEFAULT_LIMIT),
});

const snapshotsQuerySchema = z.object({ showId: showIdSchema.optional() });

const statusSchema = z.object({
  showLocked: z.boolean(),
  currentShowId: showIdSchema.nullable(),
  serverTime: timestampSchema,
  engine: z.record(z.string(), z.unknown()),
});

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
        currentShowId: system.settings.currentShowId,
        serverTime: new Date(services.now()).toISOString(),
        engine: { ...services.engine.stats() },
      }),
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
      description: 'Runs the `show.delete` command. The open show cannot be deleted.',
      tags: ['Shows'],
      auth: 'authenticated',
      params: showIdParam,
      response: z.object({ showId: showIdSchema, deleted: z.literal(true) }),
      handler: ({ actor, params, request }) =>
        run(actor, 'show.delete', { showId: params.id }, request.id),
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
        'Every command run through the registry (including rejected ones) and every account, ' +
        'token and settings change, newest first. PINs, passwords and token secrets are never ' +
        'recorded.',
      tags: ['Audit'],
      auth: { permission: 'users.manage' },
      query: auditQuerySchema,
      response: z.array(auditEntrySchema),
      handler: ({ query }) => system.audit.query(query),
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
      description: 'Send any subset of the writable settings; the full settings are returned.',
      tags: ['Settings'],
      auth: { permission: 'system.settings' },
      body: settingsPatchSchema,
      response: settingsSchema,
      async handler({ actor, body }) {
        const user = actor as Actor;
        await audited(services, user, 'settings.update', body, () => {
          for (const key of Object.keys(body) as (keyof SettingsPatch)[]) {
            const value = body[key];
            if (value === undefined) continue;
            system.settings.set(key, value);
            services.changes.emit({
              entity: 'settings',
              op: 'update',
              ids: [key],
              patch: [{ op: 'replace', path: '/value', value }],
              actor: summarizeActor(user),
            });
          }
        });
        return system.settings.all();
      },
    }),
  ];
}
