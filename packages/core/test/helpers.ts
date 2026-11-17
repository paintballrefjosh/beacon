import type { Actor, CommandContext, Permission, Role } from '../src/index.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../src/index.js';

export function makeActor(overrides: Partial<Actor> & { role?: Role | null } = {}): Actor {
  const role = overrides.role === undefined ? 'admin' : overrides.role;
  return {
    kind: 'user',
    id: 'user-1',
    displayName: 'Test User',
    role,
    permissions: role ? DEFAULT_ROLE_PERMISSIONS[role] : [],
    via: 'ui',
    ...overrides,
  };
}

export function makeCtx(
  actorOverrides: Partial<Actor> & { role?: Role | null } = {},
  extra: Partial<CommandContext> = {},
): CommandContext {
  return { actor: makeActor(actorOverrides), showLocked: false, ...extra };
}

export function actorWith(permissions: Permission[], via: Actor['via'] = 'api'): Actor {
  return makeActor({ role: null, permissions, via, kind: 'token', id: 'token-1' });
}
