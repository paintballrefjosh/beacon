import type { EngineEvent, JsonValue, ShowChangeEvent } from '@beacon/core';
import type { T } from '../i18n/index.js';

/** Query keys used across the app. */
export const queryKeys = {
  status: ['status'] as const,
  shows: ['shows'] as const,
  venues: ['venues'] as const,
  snapshots: ['snapshots'] as const,
  outputs: ['outputs'] as const,
  interfaces: ['outputs', 'interfaces'] as const,
  profiles: ['profiles'] as const,
  fixtures: ['fixtures'] as const,
  patch: ['patch'] as const,
  history: ['history'] as const,
};

/** Was this change made by somebody other than the signed-in actor? */
export function isForeignChange(event: ShowChangeEvent, selfActorId: string): boolean {
  return event.actor.id !== selfActorId;
}

function asRecord(value: JsonValue | undefined): Record<string, JsonValue> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : null;
}

/** The entity's display name, when the patch carries it (a created entity or a rename). */
export function nameFromPatch(event: ShowChangeEvent): string | null {
  for (const op of event.patch) {
    if (op.op === 'add' && op.path === '') {
      const name = asRecord(op.value)?.['name'];
      if (typeof name === 'string') return name;
    }
    if ((op.op === 'replace' || op.op === 'add') && op.path === '/name') {
      if (typeof op.value === 'string') return op.value;
    }
  }
  return null;
}

function settingValue(event: ShowChangeEvent): JsonValue | undefined {
  const op = event.patch.find((p) => p.op === 'replace' && p.path === '/value');
  return op && 'value' in op ? op.value : undefined;
}

/**
 * The toast text for a change made by another actor (SPEC §9.6), or `null` when the change was
 * made by `selfActorId` (you do not need a toast for your own edit).
 *
 * "Sarah updated show Sunday Service", "AI assistant created venue Main Sanctuary".
 */
export function describeForeignChange(
  event: ShowChangeEvent,
  selfActorId: string,
  t: T,
): string | null {
  if (!isForeignChange(event, selfActorId)) return null;
  const actor = event.actor.displayName;

  if (event.entity === 'settings') {
    const key = event.ids[0];
    if (key === 'showLock') {
      return settingValue(event) === true
        ? t('changes.showLocked', { actor })
        : t('changes.showUnlocked', { actor });
    }
    if (key === 'currentShowId') return t('changes.showOpened', { actor });
    if (key === 'outputs') return t('changes.outputsChanged', { actor });
    return t('changes.settingsChanged', { actor });
  }

  const entity = t(`entities.${event.entity}`);
  const name = nameFromPatch(event);
  const count = event.ids.length;
  const verb = t(`changes.verb.${event.op}`);
  if (name) return t('changes.named', { actor, verb, entity, name });
  if (count > 1) return t('changes.many', { actor, verb, entity, count });
  return t('changes.plain', { actor, verb, entity });
}

/** The toast text for an engine event (always a warning). */
export function describeEngineEvent(event: EngineEvent, t: T): string {
  if (event.type === 'error') {
    return event.fatal
      ? t('engine.fatal', { message: event.message })
      : t('engine.error', { message: event.message });
  }
  return t('engine.restarted', { reason: event.reason, seconds: (event.downMs / 1000).toFixed(1) });
}

/** Which cached queries a change makes stale. */
export function staleQueryKeys(event: ShowChangeEvent): (readonly string[])[] {
  switch (event.entity) {
    case 'show':
      return [queryKeys.shows, queryKeys.status];
    case 'venue':
      return [queryKeys.venues, queryKeys.shows];
    case 'snapshot':
      return [queryKeys.snapshots];
    case 'settings':
      return event.ids[0] === 'outputs' ? [queryKeys.outputs] : [queryKeys.status, queryKeys.shows];
    // Bulk edits send a "refetch" hint (`patch: []`, many ids); refetching whole lists is
    // always correct, so no per-entity patching is attempted.
    case 'profile':
      return [queryKeys.profiles, queryKeys.fixtures, queryKeys.patch, queryKeys.history];
    case 'fixture':
      return [queryKeys.fixtures, queryKeys.patch, queryKeys.history];
    default:
      return [];
  }
}
