import {
  BeaconError,
  cueCreateBodySchema,
  cueRecordSchema,
  cueUpdateBodySchema,
  cuelistCreate,
  cuelistDuplicate,
  cuelistRecordSchema,
  cuelistUpdate,
  cuelistWithCuesSchema,
  effectCreate,
  effectIdSchema,
  effectPatchSchema,
  effectTemplateSchema,
  groupCreate,
  groupIdSchema,
  groupSchema,
  groupUpdate,
  presetCategoryIdSchema,
  presetCategorySchema,
  presetDelete,
  presetIdSchema,
  presetRecord,
  presetSchema,
  presetScopeSchema,
  presetUpdate,
} from '@beacon/core';
import type { Actor } from '@beacon/core';
import { z } from 'zod';
import { openProgramReader } from '../commands/program-support.js';
import { cueOf, cueParams, cuelistIdOf, cuelistParams } from './cuelist-refs.js';
import { executeCommand } from './deps.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

const effectIdParam = z.object({ id: effectIdSchema });
const groupIdParam = z.object({ id: groupIdSchema });
const presetIdParam = z.object({ id: presetIdSchema });

/** A cuelist in a listing: its settings and how many cues it has (cues on request). */
const cuelistListItemSchema = cuelistRecordSchema.extend({
  cueCount: z.number().int().min(0),
  cues: z.array(cueRecordSchema).optional(),
});

/** What `?fields=` can ask for: enough to choose a cue from a list. */
const LIST_FIELDS = ['id', 'number', 'name'] as const;
type ListField = (typeof LIST_FIELDS)[number];
const fieldsSchema = z
  .string()
  .transform((text) => text.split(','))
  .pipe(z.array(z.enum(LIST_FIELDS)).min(1))
  .describe('Only these fields of each cuelist and cue, separated by commas: id, number, name');

const only = <T extends Record<ListField, unknown>>(item: T, fields: readonly ListField[]) =>
  Object.fromEntries(LIST_FIELDS.filter((f) => fields.includes(f)).map((f) => [f, item[f]]));

/**
 * Groups, presets, cuelists and cues of the open show and its venue (SPEC §9.2). Reads come
 * straight from the databases; every mutation runs the matching command, so it is validated,
 * permission-checked, audited, undoable and announced in `show.changes`.
 */
export function programRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const run = (actor: Actor | null, name: string, input: unknown, requestId: string) =>
    executeCommand(deps, actor as Actor, name, input, requestId);

  const cuelistId = (ref: string) => cuelistIdOf(openProgramReader(services).program, ref);

  return [
    // ---- groups ---------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/groups',
      summary: 'List groups',
      description: "Groups of the open show's venue, ordered by number.",
      tags: ['Groups'],
      auth: { permission: 'show.view' },
      response: z.array(groupSchema),
      handler: () => openProgramReader(services).program.groups(),
    }),
    defineRoute({
      method: 'GET',
      path: '/groups/:id',
      summary: 'Get a group',
      tags: ['Groups'],
      auth: { permission: 'show.view' },
      params: groupIdParam,
      response: groupSchema,
      handler: ({ params }) => {
        const group = openProgramReader(services).program.group(params.id);
        if (!group) throw BeaconError.notFound('Group not found', { groupId: params.id });
        return group;
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/groups',
      summary: 'Create a group',
      description: 'Runs the `group.create` command.',
      tags: ['Groups'],
      auth: 'authenticated',
      body: groupCreate.input,
      response: groupSchema,
      status: 201,
      handler: ({ actor, body, request }) => run(actor, 'group.create', body, request.id),
    }),
    defineRoute({
      method: 'PATCH',
      path: '/groups/:id',
      summary: 'Update a group',
      description: 'Runs the `group.update` command.',
      tags: ['Groups'],
      auth: 'authenticated',
      params: groupIdParam,
      body: groupUpdate.input.omit({ groupId: true }),
      response: groupSchema,
      handler: ({ actor, params, body, request }) =>
        run(actor, 'group.update', { groupId: params.id, ...body }, request.id),
    }),
    defineRoute({
      method: 'DELETE',
      path: '/groups/:id',
      summary: 'Delete a group',
      description: 'Runs the `group.delete` command.',
      tags: ['Groups'],
      auth: 'authenticated',
      params: groupIdParam,
      handler: ({ actor, params, request }) =>
        run(actor, 'group.delete', { groupId: params.id }, request.id),
    }),

    // ---- presets --------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/preset-categories',
      summary: 'List preset categories',
      description:
        'The preset categories (pools) of the open show in display order, each with the value ' +
        'families a record into it captures by default. Manage them with the ' +
        '`presetCategory.*` commands (`POST /commands/{name}`).',
      tags: ['Presets'],
      auth: { permission: 'show.view' },
      response: z.array(presetCategorySchema),
      handler: () => openProgramReader(services).program.presetCategories(),
    }),
    defineRoute({
      method: 'GET',
      path: '/presets',
      summary: 'List presets',
      description:
        'Venue presets and show presets of the open show, each ordered by category and number. ' +
        '`?scope=` and `?category=` filter them.',
      tags: ['Presets'],
      auth: { permission: 'show.view' },
      query: z.object({
        scope: presetScopeSchema.optional(),
        category: presetCategoryIdSchema.optional(),
      }),
      response: z.array(presetSchema),
      handler: ({ query }) => openProgramReader(services).program.presets(query),
    }),
    defineRoute({
      method: 'GET',
      path: '/presets/:id',
      summary: 'Get a preset',
      tags: ['Presets'],
      auth: { permission: 'show.view' },
      params: presetIdParam,
      response: presetSchema,
      handler: ({ params }) => {
        const preset = openProgramReader(services).program.preset(params.id);
        if (!preset) throw BeaconError.notFound('Preset not found', { presetId: params.id });
        return preset;
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/presets',
      summary: 'Record a preset',
      description:
        'Runs the `preset.record` command: creates a preset, or overwrites the one with the same ' +
        'number in the category and scope.',
      tags: ['Presets'],
      auth: 'authenticated',
      body: presetRecord.input,
      response: presetRecord.output,
      status: 201,
      handler: ({ actor, body, request }) => run(actor, 'preset.record', body, request.id),
    }),
    defineRoute({
      method: 'PATCH',
      path: '/presets/:id',
      summary: 'Update a preset',
      description: 'Runs the `preset.update` command.',
      tags: ['Presets'],
      auth: 'authenticated',
      params: presetIdParam,
      body: presetUpdate.input.omit({ presetId: true }),
      response: presetSchema,
      handler: ({ actor, params, body, request }) =>
        run(actor, 'preset.update', { presetId: params.id, ...body }, request.id),
    }),
    defineRoute({
      method: 'DELETE',
      path: '/presets/:id',
      summary: 'Delete a preset',
      description:
        'Runs the `preset.delete` command. `?mode=unlink` replaces references in cues by values; ' +
        'the response counts the cues that referenced the preset.',
      tags: ['Presets'],
      auth: 'authenticated',
      params: presetIdParam,
      query: z.object({ mode: presetDelete.input.shape.mode.optional() }),
      response: presetDelete.output,
      handler: ({ actor, params, query, request }) =>
        run(actor, 'preset.delete', { presetId: params.id, ...query }, request.id),
    }),

    // ---- effects --------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/effects',
      summary: 'List effect templates',
      description:
        'The effect library of the open show (SPEC §9.2): effect templates ordered by name. A ' +
        "template's `targets` may be empty; applying it (`programmer.setEffect`) fills them from " +
        'the selection.',
      tags: ['Effects'],
      auth: { permission: 'show.view' },
      response: z.array(effectTemplateSchema),
      handler: () => openProgramReader(services).program.effects(),
    }),
    defineRoute({
      method: 'GET',
      path: '/effects/:id',
      summary: 'Get an effect template',
      tags: ['Effects'],
      auth: { permission: 'show.view' },
      params: effectIdParam,
      response: effectTemplateSchema,
      handler: ({ params }) => {
        const effect = openProgramReader(services).program.effect(params.id);
        if (!effect) throw BeaconError.notFound('Effect not found', { effectId: params.id });
        return effect;
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/effects',
      summary: 'Create an effect template',
      description: 'Runs the `effect.create` command.',
      tags: ['Effects'],
      auth: 'authenticated',
      body: effectCreate.input,
      response: effectTemplateSchema,
      status: 201,
      handler: ({ actor, body, request }) => run(actor, 'effect.create', body, request.id),
    }),
    defineRoute({
      method: 'PATCH',
      path: '/effects/:id',
      summary: 'Update an effect template',
      description: 'Runs the `effect.update` command; the body is the patch.',
      tags: ['Effects'],
      auth: 'authenticated',
      params: effectIdParam,
      body: effectPatchSchema,
      response: effectTemplateSchema,
      handler: ({ actor, params, body, request }) =>
        run(actor, 'effect.update', { effectId: params.id, patch: body }, request.id),
    }),
    defineRoute({
      method: 'DELETE',
      path: '/effects/:id',
      summary: 'Delete an effect template',
      description: 'Runs the `effect.delete` command.',
      tags: ['Effects'],
      auth: 'authenticated',
      params: effectIdParam,
      handler: ({ actor, params, request }) =>
        run(actor, 'effect.delete', { effectId: params.id }, request.id),
    }),

    // ---- cuelists -------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/cuelists',
      summary: 'List cuelists',
      description:
        'Cuelists of the open show ordered by number, each with its cue count. ' +
        '`?include=cues` adds the cues, ordered by cue number. `?fields=id,number,name` leaves ' +
        'everything else out of both, for a program that only shows a list to choose from.',
      tags: ['Cuelists'],
      auth: { permission: 'show.view' },
      query: z.object({
        include: z.enum(['cues']).optional(),
        fields: fieldsSchema.optional(),
      }),
      response: z.array(cuelistListItemSchema),
      handler: ({ query }) => {
        const { program } = openProgramReader(services);
        return program.cuelists().map((list) => {
          const cues = program.cues(list.id);
          const { fields } = query;
          if (fields) {
            return {
              ...only(list, fields),
              ...(query.include === 'cues' ? { cues: cues.map((cue) => only(cue, fields)) } : {}),
            };
          }
          return {
            ...list,
            cueCount: cues.length,
            ...(query.include === 'cues' ? { cues } : {}),
          };
        });
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/cuelists/:id',
      summary: 'Get a cuelist with its cues',
      description: 'The cuelist and its cues ordered by cue number.',
      tags: ['Cuelists'],
      auth: { permission: 'show.view' },
      params: cuelistParams,
      response: cuelistWithCuesSchema,
      handler: ({ params }) => {
        const { program } = openProgramReader(services);
        return program.cuelistWithCues(cuelistIdOf(program, params.id));
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/cuelists',
      summary: 'Create a cuelist',
      description: 'Runs the `cuelist.create` command.',
      tags: ['Cuelists'],
      auth: 'authenticated',
      body: cuelistCreate.input,
      response: cuelistRecordSchema,
      status: 201,
      handler: ({ actor, body, request }) => run(actor, 'cuelist.create', body, request.id),
    }),
    defineRoute({
      method: 'PATCH',
      path: '/cuelists/:id',
      summary: 'Update a cuelist',
      description: 'Runs the `cuelist.update` command.',
      tags: ['Cuelists'],
      auth: 'authenticated',
      params: cuelistParams,
      body: cuelistUpdate.input.omit({ cuelistId: true }),
      response: cuelistRecordSchema,
      handler: ({ actor, params, body, request }) =>
        run(actor, 'cuelist.update', { cuelistId: cuelistId(params.id), ...body }, request.id),
    }),
    defineRoute({
      method: 'DELETE',
      path: '/cuelists/:id',
      summary: 'Delete a cuelist',
      description: 'Runs the `cuelist.delete` command. Its cues are deleted with it.',
      tags: ['Cuelists'],
      auth: 'authenticated',
      params: cuelistParams,
      handler: ({ actor, params, request }) =>
        run(actor, 'cuelist.delete', { cuelistId: cuelistId(params.id) }, request.id),
    }),
    defineRoute({
      method: 'POST',
      path: '/cuelists/:id/duplicate',
      summary: 'Duplicate a cuelist',
      description: 'Runs the `cuelist.duplicate` command.',
      tags: ['Cuelists'],
      auth: 'authenticated',
      params: cuelistParams,
      body: cuelistDuplicate.input.omit({ cuelistId: true }),
      response: cuelistWithCuesSchema,
      status: 201,
      handler: ({ actor, params, body, request }) =>
        run(actor, 'cuelist.duplicate', { cuelistId: cuelistId(params.id), ...body }, request.id),
    }),

    // ---- cues -----------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/cuelists/:id/cues',
      summary: 'List the cues of a cuelist',
      description: 'Ordered by cue number.',
      tags: ['Cues'],
      auth: { permission: 'show.view' },
      params: cuelistParams,
      response: z.array(cueRecordSchema),
      handler: ({ params }) => {
        const { program } = openProgramReader(services);
        return program.cues(cuelistIdOf(program, params.id));
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/cuelists/:id/cues',
      summary: 'Create a cue',
      description: 'Runs the `cue.create` command.',
      tags: ['Cues'],
      auth: 'authenticated',
      params: cuelistParams,
      body: cueCreateBodySchema,
      response: cueRecordSchema,
      status: 201,
      handler: ({ actor, params, body, request }) =>
        run(actor, 'cue.create', { cuelistId: cuelistId(params.id), ...body }, request.id),
    }),
    defineRoute({
      method: 'GET',
      path: '/cuelists/:id/cues/:cueId',
      summary: 'Get a cue',
      tags: ['Cues'],
      auth: { permission: 'show.view' },
      params: cueParams,
      response: cueRecordSchema,
      handler: ({ params }) => cueOf(openProgramReader(services).program, params),
    }),
    defineRoute({
      method: 'PATCH',
      path: '/cuelists/:id/cues/:cueId',
      summary: 'Update a cue',
      description: 'Runs the `cue.update` command.',
      tags: ['Cues'],
      auth: 'authenticated',
      params: cueParams,
      body: cueUpdateBodySchema,
      response: cueRecordSchema,
      handler: ({ actor, params, body, request }) => {
        const { id: cueId } = cueOf(openProgramReader(services).program, params);
        return run(actor, 'cue.update', { cueId, ...body }, request.id);
      },
    }),
    defineRoute({
      method: 'DELETE',
      path: '/cuelists/:id/cues/:cueId',
      summary: 'Delete a cue',
      description: 'Runs the `cue.delete` command.',
      tags: ['Cues'],
      auth: 'authenticated',
      params: cueParams,
      handler: ({ actor, params, request }) => {
        const { id: cueId } = cueOf(openProgramReader(services).program, params);
        return run(actor, 'cue.delete', { cueIds: [cueId] }, request.id);
      },
    }),
  ];
}
