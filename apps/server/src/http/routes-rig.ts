import {
  BeaconError,
  dmxAddressSchema,
  fixtureAdd,
  fixtureIdSchema,
  fixtureProfileIdSchema,
  fixtureProfileSchema,
  fixtureSchema,
  findOverlaps,
  freeRanges,
  nextFree,
  profileAdd,
  profileChangesSchema,
  timestampSchema,
  universeSchema,
} from '@beacon/core';
import type { Actor, Fixture } from '@beacon/core';
import { z } from 'zod';
import { fixtureChangesShape } from '@beacon/core';
import {
  footprintOf,
  openRigReader,
  outputUniverses,
  profileMap,
  spansOf,
} from '../commands/rig-support.js';
import { executeCommand } from './deps.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

const profileIdParam = z.object({ id: fixtureProfileIdSchema });
const fixtureIdParam = z.object({ id: fixtureIdSchema });

const fixtureRefSchema = z.object({
  id: fixtureIdSchema,
  number: z.number().int(),
  name: z.string(),
});

const patchEntrySchema = fixtureRefSchema.extend({
  address: z.number().int(),
  footprint: z.number().int(),
  /** Last address occupied. */
  endAddress: z.number().int(),
  profileId: fixtureProfileIdSchema,
});

const patchMapSchema = z.object({
  universes: z.array(
    z.object({
      universe: z.number().int(),
      /** Patched fixtures in address order. */
      fixtures: z.array(patchEntrySchema),
      /** Addresses not occupied by any fixture. */
      free: z.array(z.object({ from: z.number().int(), to: z.number().int() })),
      /** Whether the output configuration sends this universe. */
      hasOutput: z.boolean(),
    }),
  ),
  unpatched: z.array(fixtureRefSchema),
  conflicts: z.array(
    z.object({
      universe: z.number().int(),
      from: z.number().int(),
      to: z.number().int(),
      fixtures: z.tuple([fixtureRefSchema, fixtureRefSchema]),
    }),
  ),
});

const nextFreeQuery = z.object({
  universe: z.coerce.number().pipe(universeSchema),
  footprint: z.coerce.number().int().min(1).max(512),
  count: z.coerce.number().int().min(1).max(512).default(1),
});

const nextFreeSchema = z.object({
  universe: z.number().int(),
  /** Channels needed: count × footprint. */
  length: z.number().int(),
  /** First start address in the asked universe where everything fits, or null. */
  address: dmxAddressSchema.nullable(),
  /** When `address` is null: where it would fit in a following universe. */
  suggestion: z.object({ universe: universeSchema, address: dmxAddressSchema }).nullable(),
  reason: z.string().optional(),
});

const historySchema = z.object({
  undo: z.array(z.object({ command: z.string(), summary: z.string(), at: timestampSchema })),
  redo: z.array(z.object({ command: z.string(), summary: z.string(), at: timestampSchema })),
});

/** Profile, fixture and patch resources of the open show's venue (SPEC §9.2) and undo history. */
export function rigRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const run = (actor: Actor | null, name: string, input: unknown, requestId: string) =>
    executeCommand(deps, actor as Actor, name, input, requestId);

  return [
    // ---- profiles -------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/profiles',
      summary: "List the venue's fixture profiles",
      description: 'The profiles embedded in the venue of the open show (409 if no show is open).',
      tags: ['Profiles'],
      auth: { permission: 'show.view' },
      response: z.array(fixtureProfileSchema),
      handler: () => openRigReader(services).rig.profiles(),
    }),
    defineRoute({
      method: 'GET',
      path: '/profiles/:id',
      summary: 'Get a fixture profile',
      tags: ['Profiles'],
      auth: { permission: 'show.view' },
      params: profileIdParam,
      response: fixtureProfileSchema,
      handler: ({ params }) => {
        const profile = openRigReader(services).rig.profile(params.id);
        if (!profile) throw BeaconError.notFound('Profile not found', { profileId: params.id });
        return profile;
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/profiles',
      summary: 'Add a fixture profile to the venue',
      description: 'Runs the `profile.add` command.',
      tags: ['Profiles'],
      auth: 'authenticated',
      body: profileAdd.input,
      response: profileAdd.output,
      status: 201,
      handler: ({ actor, body, request }) => run(actor, 'profile.add', body, request.id),
    }),
    defineRoute({
      method: 'PATCH',
      path: '/profiles/:id',
      summary: 'Update a fixture profile',
      description: 'Runs the `profile.update` command.',
      tags: ['Profiles'],
      auth: 'authenticated',
      params: profileIdParam,
      body: profileChangesSchema,
      handler: ({ actor, params, body, request }) =>
        run(actor, 'profile.update', { profileId: params.id, changes: body }, request.id),
    }),
    defineRoute({
      method: 'DELETE',
      path: '/profiles/:id',
      summary: 'Delete a fixture profile',
      description: 'Runs the `profile.delete` command. Fails (409) while fixtures use it.',
      tags: ['Profiles'],
      auth: 'authenticated',
      params: profileIdParam,
      handler: ({ actor, params, request }) =>
        run(actor, 'profile.delete', { profileId: params.id }, request.id),
    }),

    // ---- fixtures -------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/fixtures',
      summary: 'List fixtures',
      description:
        "Fixtures of the open show's venue sorted by number; `?universe=` keeps only those patched on that universe.",
      tags: ['Fixtures'],
      auth: { permission: 'show.view' },
      query: z.object({ universe: z.coerce.number().pipe(universeSchema).optional() }),
      response: z.array(fixtureSchema),
      handler: ({ query }) => openRigReader(services).rig.fixtures(query.universe),
    }),
    defineRoute({
      method: 'GET',
      path: '/fixtures/:id',
      summary: 'Get a fixture',
      tags: ['Fixtures'],
      auth: { permission: 'show.view' },
      params: fixtureIdParam,
      response: fixtureSchema,
      handler: ({ params }) => {
        const fixture = openRigReader(services).rig.fixture(params.id);
        if (!fixture) throw BeaconError.notFound('Fixture not found', { fixtureId: params.id });
        return fixture;
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/fixtures',
      summary: 'Add fixtures',
      description: 'Runs the `fixture.add` command.',
      tags: ['Fixtures'],
      auth: 'authenticated',
      body: fixtureAdd.input,
      response: fixtureAdd.output,
      status: 201,
      handler: ({ actor, body, request }) => run(actor, 'fixture.add', body, request.id),
    }),
    defineRoute({
      method: 'PATCH',
      path: '/fixtures/:id',
      summary: 'Update a fixture',
      description:
        'Runs the `fixture.update` command for one fixture. Use the command for bulk edits.',
      tags: ['Fixtures'],
      auth: 'authenticated',
      params: fixtureIdParam,
      body: z.object(fixtureChangesShape).extend({ allowOverlap: z.boolean().default(false) }),
      handler: async ({ actor, params, body, request }) => {
        const { allowOverlap, ...changes } = body;
        const result = (await run(
          actor,
          'fixture.update',
          { updates: [{ id: params.id, ...changes }], allowOverlap },
          request.id,
        )) as { fixtures: unknown[]; warnings: string[] };
        return { fixture: result.fixtures[0], warnings: result.warnings };
      },
    }),
    defineRoute({
      method: 'DELETE',
      path: '/fixtures/:id',
      summary: 'Delete a fixture',
      description: 'Runs the `fixture.delete` command for one fixture.',
      tags: ['Fixtures'],
      auth: 'authenticated',
      params: fixtureIdParam,
      handler: ({ actor, params, request }) =>
        run(actor, 'fixture.delete', { ids: [params.id] }, request.id),
    }),

    // ---- patch ----------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/patch',
      summary: 'Patch map',
      description:
        'Per universe, the patched fixtures in address order with their footprints and the free ' +
        'address ranges; the unpatched fixtures; and every overlapping pair.',
      tags: ['Patch'],
      auth: { permission: 'show.view' },
      response: patchMapSchema,
      handler: () => {
        const { rig } = openRigReader(services);
        const fixtures = rig.fixtures();
        const profiles = profileMap(rig.profiles());
        const byId = new Map<string, Fixture>(fixtures.map((f) => [f.id, f]));
        const ref = (id: string) => {
          const f = byId.get(id);
          return { id: id as never, number: f?.number ?? 0, name: f?.name ?? '' };
        };
        const spans = spansOf(fixtures, profiles);
        const outputs = outputUniverses(services);
        const universes = [...new Set(spans.map((s) => s.universe))]
          .sort((a, b) => a - b)
          .map((universe) => {
            const inUniverse = spans.filter((s) => s.universe === universe);
            return {
              universe,
              fixtures: [...inUniverse]
                .sort(
                  (a, b) =>
                    a.address - b.address ||
                    (byId.get(a.id)?.number ?? 0) - (byId.get(b.id)?.number ?? 0),
                )
                .map((s) => ({
                  ...ref(s.id),
                  profileId: byId.get(s.id)?.profileId as never,
                  address: s.address,
                  footprint: s.footprint,
                  endAddress: s.address + s.footprint - 1,
                })),
              free: freeRanges(inUniverse),
              hasOutput: outputs.has(universe),
            };
          });
        return {
          universes,
          unpatched: fixtures
            .filter((f) => !f.patch || footprintOf(f, profiles) === undefined)
            .map((f) => ref(f.id)),
          conflicts: findOverlaps(spans).map((o) => ({
            universe: o.universe,
            from: o.from,
            to: o.to,
            fixtures: [ref(o.a), ref(o.b)] as [ReturnType<typeof ref>, ReturnType<typeof ref>],
          })),
        };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/patch/next-free',
      summary: 'Next free address range',
      description:
        'The first address in `universe` where `count` fixtures of `footprint` channels fit ' +
        'contiguously. When the universe has no room, `suggestion` names the first later universe ' +
        'and address that does.',
      tags: ['Patch'],
      auth: { permission: 'show.view' },
      query: nextFreeQuery,
      response: nextFreeSchema,
      handler: ({ query }) => {
        const { rig } = openRigReader(services);
        const spans = spansOf(rig.fixtures(), profileMap(rig.profiles()));
        return nextFree(spans, query);
      },
    }),

    // ---- history --------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/history',
      summary: 'Your undo/redo history',
      description:
        "The caller's own undo and redo stacks for the open show (newest first). Each user and " +
        'each API token has its own history.',
      tags: ['History'],
      auth: { permission: 'show.view' },
      response: historySchema,
      handler: ({ actor }) => {
        const showId = services.system.settings.currentShowId;
        if (!showId) throw BeaconError.conflict('No show is open');
        return services.undo.list(actor as Actor, showId);
      },
    }),
  ];
}
