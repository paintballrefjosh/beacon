import { hasPermission } from '@beacon/core';
import type { Actor, Permission } from '@beacon/core';

/** Can this actor do `permission`? `null` permission means "any signed-in user". */
export function actorCan(
  actor: Pick<Actor, 'role' | 'permissions'>,
  permission: Permission | null,
): boolean {
  return permission === null || hasPermission(actor, permission);
}
