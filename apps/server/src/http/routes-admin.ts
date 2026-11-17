import {
  BeaconError,
  DEFAULT_ROLE_PERMISSIONS,
  ROLES,
  apiTokenSchema,
  jsonValueSchema,
  nameSchema,
  permissionSchema,
  roleSchema,
  rolePermissionOverridesSchema,
  summarizeActor,
  timestampSchema,
  tokenIdSchema,
  userSchema,
} from '@beacon/core';
import type { Actor, JsonValue, Permission, Role } from '@beacon/core';
import { z } from 'zod';
import {
  CREDENTIAL_MESSAGE,
  passwordSchema,
  pickCredential,
  pinSchema,
} from '../auth/passwords.js';
import { AUTH_CHANGED_TOPIC } from '../events/bus.js';
import { audited } from './deps.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

const idParam = z.object({ id: z.uuid() });

const createUserBody = z
  .object({
    name: nameSchema,
    role: roleSchema,
    pin: pinSchema.optional(),
    password: passwordSchema.optional(),
  })
  .refine((v) => (v.pin === undefined) !== (v.password === undefined), {
    message: CREDENTIAL_MESSAGE,
  });

const updateUserBody = z
  .object({
    name: nameSchema.optional(),
    role: roleSchema.optional(),
    disabled: z.boolean().optional(),
    pin: pinSchema.optional(),
    password: passwordSchema.optional(),
  })
  .refine((v) => v.pin === undefined || v.password === undefined, {
    message: CREDENTIAL_MESSAGE,
  });

const createTokenBody = z
  .object({
    name: nameSchema,
    /** The role whose permissions the token gets. Give this or `permissions`, not both. */
    role: roleSchema.optional(),
    /** A custom permission set (at least one). The token then has `role: null`. */
    permissions: z.array(permissionSchema).min(1).optional(),
    expiresAt: timestampSchema.optional(),
  })
  .refine((v) => (v.role === undefined) !== (v.permissions === undefined), {
    message: 'Give either a role or a custom permissions list',
  });

const rolePermissionsResponse = z.object({
  overrides: rolePermissionOverridesSchema,
  defaults: z.record(roleSchema, z.array(permissionSchema)),
  effective: z.record(roleSchema, z.array(permissionSchema)),
});

function toJson(value: unknown): JsonValue {
  return jsonValueSchema.parse(JSON.parse(JSON.stringify(value)));
}

export function adminRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const { auth, changes } = services;
  const authChanged = () => services.bus.publish({ topic: AUTH_CHANGED_TOPIC, data: null });

  const emitUser = (
    actor: Actor,
    op: 'create' | 'update' | 'delete',
    id: string,
    value?: unknown,
  ) =>
    changes.emit({
      entity: 'user',
      op,
      ids: [id],
      patch:
        op === 'create'
          ? [{ op: 'add', path: '', value: toJson(value) }]
          : op === 'update'
            ? [{ op: 'replace', path: '', value: toJson(value) }]
            : [],
      actor: summarizeActor(actor),
    });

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
      tags: ['Users'],
      auth: { permission: 'users.manage' },
      body: createUserBody,
      response: userSchema,
      status: 201,
      responses: { 409: 'A user with that name exists' },
      async handler({ actor, body }) {
        const user = actor as Actor;
        const credential = pickCredential(body);
        if (!credential) throw BeaconError.validation(CREDENTIAL_MESSAGE);
        const created = await audited(
          services,
          user,
          'users.create',
          { name: body.name, role: body.role },
          () => auth.createUser({ name: body.name, role: body.role, credential }),
        );
        emitUser(user, 'create', created.id, created);
        return created;
      },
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
        'Rename, change role, disable/enable, or set a new PIN/password (which signs the user ' +
        'out everywhere). The last enabled Admin cannot be demoted or disabled.',
      tags: ['Users'],
      auth: { permission: 'users.manage' },
      params: idParam,
      body: updateUserBody,
      response: userSchema,
      async handler({ actor, params, body }) {
        const user = actor as Actor;
        const credential = pickCredential(body);
        const updated = await audited(
          services,
          user,
          'users.update',
          { id: params.id, ...body },
          () =>
            auth.updateUser(params.id, {
              ...(body.name !== undefined ? { name: body.name } : {}),
              ...(body.role !== undefined ? { role: body.role } : {}),
              ...(body.disabled !== undefined ? { disabled: body.disabled } : {}),
              ...(credential ? { credential } : {}),
            }),
        );
        emitUser(user, 'update', updated.id, updated);
        authChanged();
        return updated;
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/users/:id',
      summary: 'Delete a user',
      description: 'You cannot delete yourself or the last enabled Admin.',
      tags: ['Users'],
      auth: { permission: 'users.manage' },
      params: idParam,
      status: 204,
      async handler({ actor, params }) {
        const user = actor as Actor;
        await audited(services, user, 'users.delete', { id: params.id }, () => {
          if (params.id === user.id)
            throw BeaconError.conflict('You cannot delete your own account');
          auth.deleteUser(params.id);
        });
        emitUser(user, 'delete', params.id);
        authChanged();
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
      response: rolePermissionsResponse,
      handler: () => describeRoles(deps),
    }),

    defineRoute({
      method: 'PUT',
      path: '/roles/permissions',
      summary: 'Replace role permission overrides',
      description:
        '`true` grants a permission the role lacks by default, `false` revokes one it has. ' +
        'Admins always keep `users.manage` and `system.settings`.',
      tags: ['Users'],
      auth: { permission: 'users.manage' },
      body: rolePermissionOverridesSchema,
      response: rolePermissionsResponse,
      async handler({ actor, body }) {
        const user = actor as Actor;
        await audited(services, user, 'roles.setPermissions', body, () =>
          auth.setRoleOverrides(body),
        );
        changes.emit({
          entity: 'settings',
          op: 'update',
          ids: ['rolePermissions'],
          patch: [{ op: 'replace', path: '/value', value: toJson(auth.roleOverrides()) }],
          actor: summarizeActor(user),
        });
        authChanged();
        return describeRoles(deps);
      },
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
        'The response is the only time the `secret` is returned; store it now. Send it as ' +
        "`Authorization: Bearer <secret>`. Give either a `role` (the token gets that role's " +
        'permissions) or a custom `permissions` list (the token then has `role: null`). You ' +
        'can only grant permissions you hold.',
      tags: ['Tokens'],
      auth: { permission: 'integrations.manage' },
      body: createTokenBody,
      response: z.object({ token: apiTokenSchema, secret: z.string() }),
      status: 201,
      async handler({ actor, body }) {
        const user = actor as Actor;
        const created = await audited(
          services,
          user,
          'tokens.create',
          { name: body.name, role: body.role, permissions: body.permissions },
          () => auth.createToken(user, body),
        );
        changes.emit({
          entity: 'token',
          op: 'create',
          ids: [created.token.id],
          patch: [{ op: 'add', path: '', value: toJson(created.token) }],
          actor: summarizeActor(user),
        });
        return created;
      },
    }),

    defineRoute({
      method: 'DELETE',
      path: '/tokens/:id',
      summary: 'Revoke an API token',
      description: 'Takes effect immediately, including for open WebSocket sessions.',
      tags: ['Tokens'],
      auth: { permission: 'integrations.manage' },
      params: z.object({ id: tokenIdSchema }),
      response: apiTokenSchema,
      async handler({ actor, params }) {
        const user = actor as Actor;
        const revoked = await audited(services, user, 'tokens.revoke', { id: params.id }, () =>
          auth.revokeToken(params.id),
        );
        changes.emit({
          entity: 'token',
          op: 'update',
          ids: [revoked.id],
          patch: [{ op: 'replace', path: '/revokedAt', value: revoked.revokedAt ?? null }],
          actor: summarizeActor(user),
        });
        authChanged();
        return revoked;
      },
    }),
  ];
}

function describeRoles(deps: RouteDeps) {
  const { auth } = deps.services;
  const defaults: Partial<Record<Role, readonly Permission[]>> = {};
  const effective: Partial<Record<Role, Permission[]>> = {};
  for (const role of ROLES) {
    defaults[role] = DEFAULT_ROLE_PERMISSIONS[role];
    effective[role] = auth.permissionsForRole(role);
  }
  return { overrides: auth.roleOverrides(), defaults, effective };
}
