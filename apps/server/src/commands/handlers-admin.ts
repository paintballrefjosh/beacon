import {
  BeaconError,
  DEFAULT_ROLE_PERMISSIONS,
  ROLES,
  roleSetPermissions,
  backupRun,
  settingsUpdate,
  tokenCreate,
  tokenRevoke,
  userCreate,
  userDelete,
  userSetPin,
  userUpdate,
} from '@beacon/core';
import type { CommandRegistry, Permission, Role, RolePermissions } from '@beacon/core';
import { pickCredential } from '../auth/passwords.js';
import { AUTH_CHANGED_TOPIC } from '../events/bus.js';
import type { ServerContext, Services } from '../services.js';
import type { SettingsPatch } from '../system/settings-store.js';

/** The role overrides with each role's defaults and effective permissions. */
export function describeRoles(services: Services): RolePermissions {
  const defaults: Partial<Record<Role, readonly Permission[]>> = {};
  const effective: Partial<Record<Role, Permission[]>> = {};
  for (const role of ROLES) {
    defaults[role] = DEFAULT_ROLE_PERMISSIONS[role];
    effective[role] = services.auth.permissionsForRole(role);
  }
  return {
    overrides: services.auth.roleOverrides(),
    defaults: defaults as RolePermissions['defaults'],
    effective: effective as RolePermissions['effective'],
  };
}

/**
 * Bind the administration commands (users, roles, tokens, settings). Open WebSockets are
 * re-checked (`AUTH_CHANGED_TOPIC`) whenever credentials, roles or token state change.
 */
export function registerAdminHandlers(registry: CommandRegistry<ServerContext>): void {
  const authChanged = (services: Services): void =>
    services.bus.publish({ topic: AUTH_CHANGED_TOPIC, data: null });

  registry.register(userCreate, async (input, { services }) => {
    const credential = pickCredential(input);
    if (!credential) throw BeaconError.validation('provide exactly one of "pin" or "password"');
    return services.auth.createUser({
      name: input.name,
      role: input.role,
      credential,
      layoutLocked: input.layoutLocked,
    });
  });

  registry.register(userUpdate, async (input, { services }) => {
    const credential = pickCredential(input);
    const updated = await services.auth.updateUser(input.userId, {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.disabled !== undefined ? { disabled: input.disabled } : {}),
      ...(input.layoutLocked !== undefined ? { layoutLocked: input.layoutLocked } : {}),
      ...(credential ? { credential } : {}),
    });
    authChanged(services);
    return updated;
  });

  registry.register(userSetPin, async (input, { services }) => {
    const updated = await services.auth.updateUser(input.userId, {
      credential: { kind: 'pin', secret: input.pin },
    });
    authChanged(services);
    return updated;
  });

  registry.register(userDelete, (input, { actor, services }) => {
    if (input.userId === actor.id) {
      throw BeaconError.conflict('You cannot delete your own account');
    }
    services.auth.deleteUser(input.userId);
    authChanged(services);
    return { userId: input.userId, deleted: true as const };
  });

  registry.register(roleSetPermissions, (input, { services }) => {
    services.auth.setRoleOverrides(input.overrides);
    authChanged(services);
    return describeRoles(services);
  });

  registry.register(tokenCreate, (input, { actor, services }) =>
    services.auth.createToken(actor, input),
  );

  registry.register(tokenRevoke, (input, { services }) => {
    const revoked = services.auth.revokeToken(input.tokenId);
    authChanged(services);
    return revoked;
  });

  registry.register(settingsUpdate, (input, { services }) => {
    const { settings } = services.system;
    for (const key of Object.keys(input) as (keyof SettingsPatch)[]) {
      const value = input[key];
      if (value !== undefined) settings.set(key, value);
    }
    return settings.all();
  });

  registry.register(backupRun, (_input, { services }) => services.backups.runNow());
}
