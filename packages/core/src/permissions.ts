import { z } from 'zod';

/**
 * Permission keys (SPEC §2.1).
 *
 * `show.open` is the one addition to the spec table: the table gives the Editor role (`programmer`)
 * "show.manage (open only)", which we model as a separate key. `show.manage` implies
 * `show.open` (see {@link hasPermission}).
 *
 * `programmer.live` is a switch for API tokens only. A person who may edit (`program.edit`) may
 * edit Live and every cue; one who may not, may edit neither (see {@link effectivePermissions}).
 */
export const PERMISSIONS = [
  'show.view',
  'playback.run',
  'programmer.live',
  'program.edit',
  'layout.edit',
  'layout.publish',
  'patch.edit',
  'library.edit',
  'rdm.control',
  'rdm.view',
  'output.configure',
  'surfaces.configure',
  'show.open',
  'show.manage',
  'integrations.manage',
  'users.manage',
  'system.settings',
  'show.lock',
  'limits.manage',
] as const;
export type Permission = (typeof PERMISSIONS)[number];
export const permissionSchema = z.enum(PERMISSIONS);

export const PERMISSION_DESCRIPTIONS: Readonly<Record<Permission, string>> = {
  'show.view': 'View show data, cues and preview',
  'playback.run': 'GO/Back/Jump, release, masters, blackout, tempo tap',
  'programmer.live': 'Edit values on the live output (API tokens; people get it with program.edit)',
  'program.edit': 'Edit Live and record/edit cues, cuelists, presets, groups, effects',
  'layout.edit': 'Edit their own UI layouts',
  'layout.publish': 'Publish default layouts for a role',
  'patch.edit': 'Patch, fixture positions, venue edits',
  'library.edit': 'Import/create/edit fixture profiles',
  'rdm.control': 'RDM discovery, addressing, mode changes',
  'rdm.view': 'View RDM devices, status and sensors',
  'output.configure': 'Universes, protocols, interfaces',
  'surfaces.configure': 'MIDI/OSC/control surface mappings',
  'show.open': 'Open/switch shows (subset of show.manage)',
  'show.manage': 'Create/open/duplicate/delete/export shows and venues; manage preset categories',
  'integrations.manage': 'API tokens, MCP access, integrations',
  'users.manage': 'Users, roles, permissions',
  'system.settings': 'Server settings, network binding, updates',
  'show.lock': 'Toggle Show Lock',
  'limits.manage': 'Set limits on fixtures and masters, and see and fix what is past them',
};

export const ROLES = ['operator', 'programmer', 'admin'] as const;
export type Role = (typeof ROLES)[number];
export const roleSchema = z.enum(ROLES);

const OPERATOR: readonly Permission[] = [
  'show.view',
  'playback.run',
  'layout.edit',
  'rdm.view',
  'show.lock',
];

const PROGRAMMER: readonly Permission[] = [
  ...OPERATOR,
  'programmer.live',
  'program.edit',
  'library.edit',
  'surfaces.configure',
  'show.open', // "show.manage (open only)"
];

/** Default permissions per role, exactly as the SPEC §2.1 table. */
export const DEFAULT_ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  operator: OPERATOR,
  programmer: PROGRAMMER,
  admin: PERMISSIONS,
};

/**
 * Admin-configured per-role toggles. `true` grants a permission the role lacks by default,
 * `false` revokes one it has; anything not mentioned keeps its default.
 */
export const rolePermissionOverridesSchema = z.partialRecord(
  roleSchema,
  z.partialRecord(permissionSchema, z.boolean()),
);
export type RolePermissionOverrides = z.infer<typeof rolePermissionOverridesSchema>;

/** Permissions that the admin role can never lose, to prevent locking everyone out. */
export const ADMIN_LOCKOUT_PROTECTED: readonly Permission[] = ['users.manage', 'system.settings'];

/** Operators are who limits are for: they can never be given these. */
export const NEVER_FOR_OPERATORS: readonly Permission[] = ['limits.manage'];

/** The permissions an admin switches per role: all but the ones that only tokens have. */
export type RolePermission = Exclude<Permission, 'programmer.live'>;
export const ROLE_PERMISSIONS: readonly RolePermission[] = PERMISSIONS.filter(
  (p): p is RolePermission => p !== 'programmer.live',
);

/**
 * The effective permissions of a person with this role after applying admin overrides. Editing
 * is one permission for people: `programmer.live` always goes with `program.edit`.
 */
export function effectivePermissions(
  role: Role,
  overrides?: RolePermissionOverrides,
): Permission[] {
  const granted = new Set(tokenRolePermissions(role, overrides));
  if (granted.has('program.edit')) granted.add('programmer.live');
  else granted.delete('programmer.live');
  return PERMISSIONS.filter((p) => granted.has(p));
}

/**
 * The effective permissions of an API token with this role. Unlike for a person,
 * `programmer.live` is its own switch: a token that may edit cues does not get the lights with it.
 */
export function tokenRolePermissions(
  role: Role,
  overrides?: RolePermissionOverrides,
): Permission[] {
  const roleOverrides = overrides?.[role];
  const result = new Set<Permission>(DEFAULT_ROLE_PERMISSIONS[role]);
  if (roleOverrides) {
    for (const permission of PERMISSIONS) {
      const toggle = roleOverrides[permission];
      if (toggle === true) result.add(permission);
      else if (toggle === false) result.delete(permission);
    }
  }
  if (role === 'admin') for (const p of ADMIN_LOCKOUT_PROTECTED) result.add(p);
  if (role === 'operator') for (const p of NEVER_FOR_OPERATORS) result.delete(p);
  return PERMISSIONS.filter((p) => result.has(p));
}

/** Anything that can be checked for a permission: a user, token or actor. */
export interface PermissionSubject {
  role: Role | null;
  /**
   * An explicit, already-resolved permission list (e.g. a token's custom permission set, or an
   * actor resolved at login). When present it is used as-is and `overrides` are ignored.
   */
  permissions?: readonly Permission[] | undefined;
}

/**
 * Does `subject` hold `permission`?
 *
 * - With an explicit `permissions` list, that list decides.
 * - Otherwise the role's defaults decide, adjusted by admin `overrides`.
 * - `show.manage` implies `show.open`.
 */
export function hasPermission(
  subject: PermissionSubject,
  permission: Permission,
  overrides?: RolePermissionOverrides,
): boolean {
  const granted: readonly Permission[] =
    subject.permissions ?? (subject.role ? effectivePermissions(subject.role, overrides) : []);
  if (granted.includes(permission)) return true;
  return permission === 'show.open' && granted.includes('show.manage');
}
