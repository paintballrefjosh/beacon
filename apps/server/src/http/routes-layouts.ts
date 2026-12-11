import {
  BeaconError,
  layoutIdSchema,
  layoutPayloadSchema,
  layoutSaveShape,
  layoutSaveProblem,
  layoutSchema,
  nameSchema,
  roleSchema,
} from '@beacon/core';
import type { Actor, Layout } from '@beacon/core';
import { z } from 'zod';
import { canManageAllLayouts, canReadLayout } from '../commands/handlers-layout.js';
import { executeCommand } from './deps.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

const idParam = z.object({ id: layoutIdSchema });

/** Body of `POST /layouts`: a named layout, or the working layout with `current: true`. */
const createBody = z
  .object({
    name: layoutSaveShape.name,
    current: layoutSaveShape.current,
    computerId: layoutSaveShape.computerId,
    shared: layoutSaveShape.shared,
    payload: layoutPayloadSchema.optional(),
  })
  .superRefine((v, ctx) => {
    const problem = layoutSaveProblem(v);
    if (problem) ctx.addIssue({ code: 'custom', message: problem, path: [] });
  });

const patchBody = z
  .object({ name: nameSchema.optional(), payload: layoutPayloadSchema.optional() })
  .refine((v) => v.name !== undefined || v.payload !== undefined, {
    message: 'give a name and/or a payload to change',
  });

const listQuery = z.object({
  /** Admins (`layout.publish`): every layout of every user, not just mine. */
  all: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
});
const roleQuery = z.object({
  /** Default: the caller's own role. Reading another role's default needs `layout.publish`. */
  role: roleSchema.optional(),
});

/**
 * Workspace layouts (SPEC §10.1, §9.2). Writes run the `layout.*` commands; reads are scoped here:
 * a user sees their own layouts and the published default of their role (Admins can see all).
 */
export function layoutRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const { layouts } = services.system;
  const run = (actor: Actor | null, name: string, input: unknown, requestId: string) =>
    executeCommand(deps, actor as Actor, name, input, requestId);

  /** A layout the caller may read; anything else is reported as missing (no existence leak). */
  const readable = (actor: Actor, id: string): Layout => {
    const layout = layouts.get(id);
    if (!layout || !canReadLayout(actor, layout)) throw BeaconError.notFound('Layout not found');
    return layout;
  };

  return [
    defineRoute({
      method: 'GET',
      path: '/layouts',
      summary: 'List layouts',
      description:
        "The caller's own layouts (their working layouts `current: true` first, one per " +
        'computer, then the named ones), the shared layouts everyone can load, and the ' +
        "published default of the caller's role. With `?all=true` and " +
        '`layout.publish` (Admins): every layout of every user and role.',
      tags: ['Layouts'],
      auth: 'authenticated',
      query: listQuery,
      response: z.array(layoutSchema),
      handler: ({ actor, query }) => {
        const me = actor as Actor;
        if (query.all) {
          if (!canManageAllLayouts(me)) {
            throw BeaconError.forbidden('Missing permission "layout.publish" to list all layouts');
          }
          return layouts.listAll();
        }
        return [
          ...(me.kind === 'user' ? layouts.listForUser(me.id) : []),
          ...layouts.listShared(),
          ...(me.role ? layouts.listRoleDefaults(me.role) : []),
        ];
      },
    }),

    defineRoute({
      method: 'GET',
      path: '/layouts/default',
      summary: "A role's published default layout",
      description:
        "The layout an Admin published for `role` (default: the caller's own role). 404 when " +
        'there is none. Operators with a locked layout, or without one of their own, use it.',
      tags: ['Layouts'],
      auth: 'authenticated',
      query: roleQuery,
      response: layoutSchema,
      responses: { 404: 'No default layout is published for that role' },
      handler: ({ actor, query }) => {
        const me = actor as Actor;
        const role = query.role ?? me.role;
        if (!role) throw BeaconError.validation('Give a role: this caller has none');
        if (role !== me.role && !canManageAllLayouts(me)) {
          throw BeaconError.forbidden(
            'Missing permission "layout.publish" to read another role\'s default',
          );
        }
        const layout = layouts.roleDefault(role);
        if (!layout) throw BeaconError.notFound(`No default layout is published for ${role}`);
        return layout;
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/layouts/default',
      summary: "Unpublish a role's default layout",
      description: 'Runs the `layout.unpublish` command (`layout.publish`).',
      tags: ['Layouts'],
      auth: { permission: 'layout.publish' },
      query: z.object({ role: roleSchema }),
      response: z.object({ role: roleSchema, removed: z.boolean() }),
      handler: ({ actor, query, request }) =>
        run(actor, 'layout.unpublish', { role: query.role }, request.id),
    }),

    defineRoute({
      method: 'POST',
      path: '/layouts',
      summary: 'Save a new layout',
      description:
        'Runs the `layout.save` command: create a named layout (`name` + `payload`, 409 if the ' +
        'name is taken) or, with `current: true`, save the working layout (created on first use, ' +
        'replaced afterwards). Payload: any JSON, at most 512 KB. 403 when an Admin locked the ' +
        "user's layout.",
      tags: ['Layouts'],
      auth: 'authenticated',
      body: createBody,
      response: layoutSchema,
      status: 201,
      responses: { 409: 'You already have a layout with that name' },
      handler: ({ actor, body, request }) => run(actor, 'layout.save', body, request.id),
    }),

    defineRoute({
      method: 'GET',
      path: '/layouts/:id',
      summary: 'Get a layout',
      description: "One of the caller's own layouts or their role's default (404 otherwise).",
      tags: ['Layouts'],
      auth: 'authenticated',
      params: idParam,
      response: layoutSchema,
      handler: ({ actor, params }) => readable(actor as Actor, params.id),
    }),

    defineRoute({
      method: 'PATCH',
      path: '/layouts/:id',
      summary: 'Update a layout',
      description:
        'Runs the `layout.save` command with `layoutId`: rename and/or replace the payload. ' +
        'Role defaults need `layout.publish`.',
      tags: ['Layouts'],
      auth: 'authenticated',
      params: idParam,
      body: patchBody,
      response: layoutSchema,
      handler: ({ actor, params, body, request }) => {
        readable(actor as Actor, params.id);
        return run(actor, 'layout.save', { layoutId: params.id, ...body }, request.id);
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/layouts/:id',
      summary: 'Delete a layout',
      description:
        "Runs the `layout.delete` command: one of the caller's own layouts (not when an Admin " +
        'locked them), or a role default with `layout.publish`.',
      tags: ['Layouts'],
      auth: 'authenticated',
      params: idParam,
      response: z.object({ layoutId: layoutIdSchema, deleted: z.literal(true) }),
      handler: ({ actor, params, request }) => {
        readable(actor as Actor, params.id);
        return run(actor, 'layout.delete', { layoutId: params.id }, request.id);
      },
    }),

    defineRoute({
      method: 'POST',
      path: '/layouts/:id/publish',
      summary: 'Publish a layout as a role default',
      description:
        'Runs the `layout.publish` command (`layout.publish`): a copy of this layout becomes the ' +
        "default layout of `role`, replacing the role's previous default.",
      tags: ['Layouts'],
      auth: { permission: 'layout.publish' },
      params: idParam,
      body: z.object({ role: roleSchema, name: nameSchema.optional() }),
      response: layoutSchema,
      handler: ({ actor, params, body, request }) =>
        run(actor, 'layout.publish', { layoutId: params.id, ...body }, request.id),
    }),
  ];
}
