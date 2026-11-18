import {
  apiTokenSchema,
  nameSchema,
  passwordSchema,
  pinSchema,
  roleSchema,
  rolePermissionOverridesSchema,
  rolePermissionsSchema,
  tokenCreate,
  tokenIdSchema,
  userCreate,
  userSchema,
} from '@beacon/core';
import type { Actor } from '@beacon/core';
import { z } from 'zod';
import { CREDENTIAL_MESSAGE } from '../auth/passwords.js';
import { describeRoles } from '../commands/handlers-admin.js';
import { executeCommand } from './deps.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

const idParam = z.object({ id: z.uuid() });

/** Body of `PATCH /users/{id}` (the fields of `user.update` besides the id). */
const updateUserBody = z
  .object({
    name: nameSchema.optional(),
    role: roleSchema.optional(),
    disabled: z.boolean().optional(),
    layoutLocked: z.boolean().optional(),
    pin: pinSchema.optional(),
    password: passwordSchema.optional(),
  })
  .refine((v) => v.pin === undefined || v.password === undefined, {
    message: CREDENTIAL_MESSAGE,
  });

/**
 * Users, roles and API tokens. Every change runs the matching registry command (`user.*`,
 * `role.setPermissions`, `token.*`), so it is permission-checked, audited, rate-limited, blocked
 * by Show Lock for non-UI callers and announced on `show.changes` like any other command.
 */
export function adminRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const { auth } = services;
  const run = (actor: Actor | null, name: string, input: unknown, requestId: string) =>
    executeCommand(deps, actor as Actor, name, input, requestId);

  return [
    // ---- users ----------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/users',
      summary: 'List users',
      tags: ['Users'],
      auth: { permission: 'users.manage' },
      response: z.array(userSchema),
      handler: () => auth.listUsers(),
    }),

    defineRoute({
      method: 'POST',
      path: '/users',
      summary: 'Create a user',
      description: 'Runs the `user.create` command.',
      tags: ['Users'],
      auth: { permission: 'users.manage' },
      body: userCreate.input,
      response: userSchema,
      status: 201,
      responses: { 409: 'A user with that name exists' },
      handler: ({ actor, body, request }) => run(actor, 'user.create', body, request.id),
    }),

    defineRoute({
      method: 'GET',
      path: '/users/:id',
      summary: 'Get a user',
      tags: ['Users'],
      auth: { permission: 'users.manage' },
      params: idParam,
      response: userSchema,
      handler: ({ params }) => auth.getUser(params.id),
    }),

    defineRoute({
      method: 'PATCH',
      path: '/users/:id',
      summary: 'Update a user',
      description:
        "Runs the `user.update` command: rename, change role, disable/enable, lock the user's " +
        'layout (`layoutLocked`), or set a new PIN/password (which signs the user out ' +
        'everywhere). The last enabled Admin cannot be demoted or disabled.',
      tags: ['Users'],
      auth: { permission: 'users.manage' },
      params: idParam,
      body: updateUserBody,
      response: userSchema,
      handler: ({ actor, params, body, request }) =>
        run(actor, 'user.update', { userId: params.id, ...body }, request.id),
    }),

    defineRoute({
      method: 'PUT',
      path: '/users/:id/pin',
      summary: "Set a user's PIN",
      description: 'Runs the `user.setPin` command. Signs the user out everywhere.',
      tags: ['Users'],
      auth: { permission: 'users.manage' },
      params: idParam,
      body: z.object({ pin: pinSchema }),
      response: userSchema,
      handler: ({ actor, params, body, request }) =>
        run(actor, 'user.setPin', { userId: params.id, pin: body.pin }, request.id),
    }),

    defineRoute({
      method: 'DELETE',
      path: '/users/:id',
      summary: 'Delete a user',
      description:
        'Runs the `user.delete` command. You cannot delete yourself or the last enabled Admin.',
      tags: ['Users'],
      auth: { permission: 'users.manage' },
      params: idParam,
      status: 204,
      async handler({ actor, params, request }) {
        await run(actor, 'user.delete', { userId: params.id }, request.id);
      },
    }),

    // ---- role permissions -----------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/roles/permissions',
      summary: 'Role permission overrides',
      description: "The admin overrides plus each role's defaults and effective permissions.",
      tags: ['Users'],
      auth: { permission: 'users.manage' },
      response: rolePermissionsSchema,
      handler: () => describeRoles(services),
    }),

    defineRoute({
      method: 'PUT',
      path: '/roles/permissions',
      summary: 'Replace role permission overrides',
      description:
        'Runs the `role.setPermissions` command. `true` grants a permission the role lacks by ' +
        'default, `false` revokes one it has. Admins always keep `users.manage` and ' +
        '`system.settings`.',
      tags: ['Users'],
      auth: { permission: 'users.manage' },
      body: rolePermissionOverridesSchema,
      response: rolePermissionsSchema,
      handler: ({ actor, body, request }) =>
        run(actor, 'role.setPermissions', { overrides: body }, request.id),
    }),

    // ---- tokens ---------------------------------------------------------------------------
    defineRoute({
      method: 'GET',
      path: '/tokens',
      summary: 'List API tokens',
      description: 'Metadata only: token secrets are shown once, when created.',
      tags: ['Tokens'],
      auth: { permission: 'integrations.manage' },
      response: z.array(apiTokenSchema),
      handler: () => auth.listTokens(),
    }),

    defineRoute({
      method: 'POST',
      path: '/tokens',
      summary: 'Create an API token',
      description:
        'Runs the `token.create` command. The response is the only time the `secret` is ' +
        'returned; store it now. Send it as `Authorization: Bearer <secret>`. Give either a ' +
        "`role` (the token gets that role's permissions) or a custom `permissions` list (the " +
        'token then has `role: null`). You can only grant permissions you hold.',
      tags: ['Tokens'],
      auth: { permission: 'integrations.manage' },
      body: tokenCreate.input,
      response: tokenCreate.output,
      status: 201,
      handler: ({ actor, body, request }) => run(actor, 'token.create', body, request.id),
    }),

    defineRoute({
      method: 'DELETE',
      path: '/tokens/:id',
      summary: 'Revoke an API token',
      description:
        'Runs the `token.revoke` command. Takes effect immediately, including for open ' +
        'WebSocket sessions.',
      tags: ['Tokens'],
      auth: { permission: 'integrations.manage' },
      params: z.object({ id: tokenIdSchema }),
      response: apiTokenSchema,
      handler: ({ actor, params, request }) =>
        run(actor, 'token.revoke', { tokenId: params.id }, request.id),
    }),
  ];
}
