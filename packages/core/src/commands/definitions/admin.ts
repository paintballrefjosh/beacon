import { z } from 'zod';
import { defineCommand } from '../define.js';
import { tokenIdSchema, userIdSchema } from '../../ids.js';
import { permissionSchema, roleSchema, rolePermissionOverridesSchema } from '../../permissions.js';
import { nameSchema, timestampSchema } from '../../schemas/common.js';
import { backupStatusSchema } from '../../schemas/backup.js';
import { settingsPatchSchema, settingsSchema } from '../../schemas/settings.js';
import { apiTokenSchema, passwordSchema, pinSchema, userSchema } from '../../schemas/user.js';

// Administration through the registry (SPEC §2.1, §9.2): users, roles, tokens and server
// settings. They are audited and rate-limited like every command, and carry `showEdit` so Show
// Lock makes them UI-only while it is on (an API token or an AI cannot mint tokens or change
// accounts in the middle of a service). Credentials are declared in `secretInputs` /
// `secretOutputs`: they are redacted from the audit log and never appear in change events.

const admin = {
  category: 'admin',
  undoable: false,
  showEdit: true,
  /** Never offered to MCP clients: accounts, credentials and settings are for humans. */
  mcp: false,
} as const;

export const CREDENTIAL_MESSAGE = 'provide exactly one of "pin" or "password"';

/** `true` when exactly one of `pin` / `password` is present. */
export function exactlyOneCredential(input: {
  pin?: string | undefined;
  password?: string | undefined;
}): boolean {
  return (input.pin === undefined) !== (input.password === undefined);
}

export const userCreate = defineCommand({
  ...admin,
  name: 'user.create',
  title: 'Create user',
  description:
    'Create a user with a name, a role and exactly one credential (a PIN or a password). ' +
    '`layoutLocked` stops the user from changing their own layouts.',
  permission: 'users.manage',
  secretInputs: ['pin', 'password'],
  input: z
    .object({
      name: nameSchema,
      role: roleSchema,
      pin: pinSchema.optional(),
      password: passwordSchema.optional(),
      layoutLocked: z.boolean().optional(),
    })
    .refine(exactlyOneCredential, { message: CREDENTIAL_MESSAGE }),
  output: userSchema,
});

export const userUpdate = defineCommand({
  ...admin,
  name: 'user.update',
  title: 'Update user',
  description:
    'Rename a user, change their role, disable/enable them, lock their layout (`layoutLocked`) ' +
    'or set a new PIN/password (which signs them out everywhere). The last enabled Admin cannot ' +
    'be demoted or disabled.',
  permission: 'users.manage',
  secretInputs: ['pin', 'password'],
  input: z
    .object({
      userId: userIdSchema,
      name: nameSchema.optional(),
      role: roleSchema.optional(),
      disabled: z.boolean().optional(),
      layoutLocked: z.boolean().optional(),
      pin: pinSchema.optional(),
      password: passwordSchema.optional(),
    })
    .refine((v) => v.pin === undefined || v.password === undefined, {
      message: CREDENTIAL_MESSAGE,
    }),
  output: userSchema,
});

export const userDelete = defineCommand({
  ...admin,
  name: 'user.delete',
  destructive: true,
  title: 'Delete user',
  description:
    'Delete a user, their sessions and their layouts. You cannot delete yourself or the last ' +
    'enabled Admin.',
  permission: 'users.manage',
  input: z.object({ userId: userIdSchema }),
  output: z.object({ userId: userIdSchema, deleted: z.literal(true) }),
});

export const userSetPin = defineCommand({
  ...admin,
  name: 'user.setPin',
  title: 'Set user PIN',
  description: "Set a user's PIN (replacing their PIN or password). Signs the user out everywhere.",
  permission: 'users.manage',
  secretInputs: ['pin'],
  input: z.object({ userId: userIdSchema, pin: pinSchema }),
  output: userSchema,
});

/** `role.setPermissions` output (and `GET /roles/permissions`). */
export const rolePermissionsSchema = z.object({
  overrides: rolePermissionOverridesSchema,
  defaults: z.record(roleSchema, z.array(permissionSchema)),
  effective: z.record(roleSchema, z.array(permissionSchema)),
});
export type RolePermissions = z.infer<typeof rolePermissionsSchema>;

export const roleSetPermissions = defineCommand({
  ...admin,
  name: 'role.setPermissions',
  title: 'Set role permissions',
  description:
    'Replace the per-role permission overrides: `true` grants a permission the role lacks by ' +
    'default, `false` revokes one it has. Admins always keep `users.manage` and `system.settings`.',
  permission: 'users.manage',
  input: z.object({ overrides: rolePermissionOverridesSchema }),
  output: rolePermissionsSchema,
});

export const tokenCreate = defineCommand({
  ...admin,
  name: 'token.create',
  title: 'Create API token',
  description:
    'Create an API/MCP token with a role or a custom permission list. The output is the only ' +
    'time the `secret` is returned; send it as `Authorization: Bearer <secret>`. You can only ' +
    'grant permissions you hold, and only a signed-in user (not another token) can create tokens.',
  permission: 'integrations.manage',
  secretOutputs: ['secret'],
  input: z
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
    }),
  output: z.object({ token: apiTokenSchema, secret: z.string() }),
});

export const tokenRevoke = defineCommand({
  ...admin,
  name: 'token.revoke',
  destructive: true,
  title: 'Revoke API token',
  description: 'Revoke a token. Takes effect immediately, including for open WebSocket sessions.',
  permission: 'integrations.manage',
  input: z.object({ tokenId: tokenIdSchema }),
  output: apiTokenSchema,
});

export const settingsUpdate = defineCommand({
  ...admin,
  name: 'settings.update',
  title: 'Update settings',
  description:
    'Change server settings: send any subset of the writable settings; the full settings are ' +
    'returned. `network.*` changes apply after a restart. Show Lock and the open show are ' +
    'changed with their own commands.',
  permission: 'system.settings',
  input: settingsPatchSchema,
  output: settingsSchema,
});

export const backupRun = defineCommand({
  ...admin,
  name: 'backup.run',
  title: 'Back up now',
  description:
    'Start a backup of everything to the `backup.folder` setting. It is made in the background: ' +
    '`GET /backups` tells when it is done.',
  permission: 'system.settings',
  input: z.object({}),
  output: backupStatusSchema,
});

export const adminCommands = [
  userCreate,
  userUpdate,
  userDelete,
  userSetPin,
  roleSetPermissions,
  tokenCreate,
  tokenRevoke,
  settingsUpdate,
  backupRun,
] as const;
