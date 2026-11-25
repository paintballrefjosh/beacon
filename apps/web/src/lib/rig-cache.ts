import { fixtureSchema } from '@beacon/core';
import type { Fixture, JsonPatchOp, ShowChangeEvent } from '@beacon/core';
import type { QueryClient } from '@tanstack/react-query';

/** Query keys of the venue rig: fixtures, profiles and the 2D plan. */
export const rigKeys = {
  fixtures: ['fixtures'] as const,
  profiles: ['profiles'] as const,
  plan: ['plan'] as const,
  room: ['room-objects'] as const,
  scene: ['venue', 'scene'] as const,
};

const unescape = (token: string): string => token.replaceAll('~1', '/').replaceAll('~0', '~');

/**
 * Apply `add`, `replace` and `remove` operations to a copy of `doc`. Returns `null` when an
 * operation is of another kind or points somewhere that does not exist, which means the
 * caller should refetch instead.
 */
export function applyPatchOps<T>(doc: T, ops: readonly JsonPatchOp[]): T | null {
  let root: unknown = structuredClone(doc);
  for (const op of ops) {
    if (op.op !== 'add' && op.op !== 'replace' && op.op !== 'remove') return null;
    if (op.path === '') {
      if (op.op === 'remove') return null;
      root = structuredClone(op.value);
      continue;
    }
    const tokens = op.path.slice(1).split('/').map(unescape);
    const last = tokens.pop() as string;
    let target: unknown = root;
    for (const token of tokens) {
      if (typeof target !== 'object' || target === null) return null;
      target = (target as Record<string, unknown>)[token];
    }
    if (typeof target !== 'object' || target === null) return null;
    if (Array.isArray(target)) {
      const index = last === '-' ? target.length : Number(last);
      if (!Number.isInteger(index) || index < 0) return null;
      if (op.op === 'remove') target.splice(index, 1);
      else if (op.op === 'add') target.splice(index, 0, op.value);
      else target[index] = op.value;
    } else {
      const record = target as Record<string, unknown>;
      if (op.op === 'remove') delete record[last];
      else record[last] = op.value;
    }
  }
  return root as T;
}

/**
 * The fixture list after a `show.changes` event for fixtures, or `null` when the event cannot
 * be applied locally (an empty patch on an update means "refetch", and so does a patch that
 * does not apply).
 */
export function applyFixtureChange(
  fixtures: readonly Fixture[],
  event: Pick<ShowChangeEvent, 'op' | 'ids' | 'patch'>,
): Fixture[] | null {
  const ids = new Set(event.ids);
  if (event.op === 'delete') return fixtures.filter((f) => !ids.has(f.id));
  if (event.patch.length === 0) return null;
  if (event.op === 'create') {
    const op = event.patch[0];
    if (event.ids.length !== 1 || event.patch.length !== 1 || op?.op !== 'add' || op.path !== '') {
      return null;
    }
    const parsed = fixtureSchema.safeParse(op.value);
    if (!parsed.success) return null;
    return [...fixtures.filter((f) => f.id !== parsed.data.id), parsed.data].sort(
      (a, b) => a.number - b.number,
    );
  }
  let changed = false;
  const next: Fixture[] = [];
  for (const fixture of fixtures) {
    if (!ids.has(fixture.id)) {
      next.push(fixture);
      continue;
    }
    const patched = applyPatchOps(fixture, event.patch);
    if (!patched) return null;
    changed = true;
    next.push(patched);
  }
  if (!changed) return null;
  // A number change (or a swap) reorders the list.
  return next.sort((a, b) => a.number - b.number);
}

/** Fixtures with `fixture.move` entries applied (partial vectors merge into the old ones). */
export function applyMovesToFixtures(
  fixtures: readonly Fixture[],
  moves: readonly {
    id: string;
    position?: { x?: number; y?: number; z?: number };
    rotation?: { x?: number; y?: number; z?: number };
  }[],
): Fixture[] {
  const byId = new Map(moves.map((move) => [move.id, move]));
  return fixtures.map((fixture) => {
    const move = byId.get(fixture.id);
    if (!move) return fixture;
    return {
      ...fixture,
      position: { ...fixture.position, ...definedOnly(move.position) },
      rotation: { ...fixture.rotation, ...definedOnly(move.rotation) },
    };
  });
}

function definedOnly(vec: { x?: number; y?: number; z?: number } | undefined) {
  const out: { x?: number; y?: number; z?: number } = {};
  if (vec?.x !== undefined) out.x = vec.x;
  if (vec?.y !== undefined) out.y = vec.y;
  if (vec?.z !== undefined) out.z = vec.z;
  return out;
}

/**
 * Keep the cached rig in step with a `show.changes` event: fixture edits (drags arrive as
 * `replace /position/x`) are applied to the cache directly; anything that cannot be applied,
 * and every profile or plan change, refetches the query.
 */
export function syncRigCache(queryClient: QueryClient, event: ShowChangeEvent): void {
  if (event.entity === 'fixture') {
    const current = queryClient.getQueryData<Fixture[]>(rigKeys.fixtures);
    if (!current) return;
    const next = applyFixtureChange(current, event);
    if (next) queryClient.setQueryData(rigKeys.fixtures, next);
    else void queryClient.invalidateQueries({ queryKey: rigKeys.fixtures });
  } else if (event.entity === 'profile') {
    void queryClient.invalidateQueries({ queryKey: rigKeys.profiles });
  } else if (event.entity === 'plan') {
    void queryClient.invalidateQueries({ queryKey: rigKeys.plan });
  } else if (event.entity === 'roomObject') {
    void queryClient.invalidateQueries({ queryKey: rigKeys.room });
  } else if (event.entity === 'scene') {
    void queryClient.invalidateQueries({ queryKey: rigKeys.scene });
  } else if (event.entity === 'settings' && event.ids[0] === 'currentShowId') {
    void queryClient.invalidateQueries({ queryKey: rigKeys.fixtures });
    void queryClient.invalidateQueries({ queryKey: rigKeys.profiles });
    void queryClient.invalidateQueries({ queryKey: rigKeys.plan });
    void queryClient.invalidateQueries({ queryKey: rigKeys.room });
    void queryClient.invalidateQueries({ queryKey: rigKeys.scene });
  }
}
