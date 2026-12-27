import type { EngineEvent, JsonValue, ShowChangeEvent } from '@beacon/core';
import type { T } from '../i18n/index.js';
import { formatFixed } from '../i18n/format.js';

/** Query keys used across the app. */
export const queryKeys = {
  status: ['status'] as const,
  shows: ['shows'] as const,
  venues: ['venues'] as const,
  snapshots: ['snapshots'] as const,
  outputs: ['outputs'] as const,
  /** Prefix of every settings query (`GET /settings`, `GET /settings/ui`). */
  settings: ['settings'] as const,
  uiSettings: ['settings', 'ui'] as const,
  tls: ['tls'] as const,
  backups: ['backups'] as const,
  adminSettings: ['settings', 'admin'] as const,
  users: ['admin', 'users'] as const,
  tokens: ['admin', 'tokens'] as const,
  rolePermissions: ['admin', 'roles'] as const,
  audit: ['admin', 'audit'] as const,
  layouts: ['layouts'] as const,
  interfaces: ['outputs', 'interfaces'] as const,
  profiles: ['profiles'] as const,
  fixtures: ['fixtures'] as const,
  patch: ['patch'] as const,
  history: ['history'] as const,
  limits: ['limits'] as const,
  compliance: ['compliance'] as const,
  limitActivity: ['limitActivity'] as const,
  groups: ['groups'] as const,
  presets: ['presets'] as const,
  /** The open show's preset categories (`GET /preset-categories`). */
  presetCategories: ['preset-categories'] as const,
  /** The effect library (`GET /effects`). */
  effects: ['effects'] as const,
  /** Prefix of every cuelist query (list, one cuelist with cues, all cuelists with cues). */
  cuelists: ['cuelists'] as const,
  cuelistList: ['cuelists', 'list'] as const,
  cuelistsWithCues: ['cuelists', 'all-with-cues'] as const,
  /** Pending AI changes (`GET /reviews`). */
  reviews: ['reviews'] as const,
  /** ProPresenter connections (with live status) and the open show's trigger rules. */
  proPresenter: ['propresenter'] as const,
  /** Connected apps, their macros and direction. */
  apps: ['apps'] as const,
  proPresenterConnections: ['propresenter', 'connections'] as const,
  proPresenterTriggers: ['propresenter', 'triggers'] as const,
};

/** Query key of one cuelist with its cues. */
export function cuelistKey(cuelistId: string): readonly string[] {
  return ['cuelists', 'detail', cuelistId];
}

/** The entities of the programming data model (groups, presets, cuelists, cues). */
export const PROGRAM_ENTITIES: ReadonlySet<string> = new Set([
  'group',
  'preset',
  'presetCategory',
  'cuelist',
  'cue',
]);

/**
 * What a change toast needs to name things the event itself does not carry: the cue number
 * behind a cue id, the name behind a cuelist, group or preset id. Read from cached queries
 * (before they are refetched), so a deleted cue can still be named.
 */
export interface ChangeLookup {
  cueNumber(cueId: string, cuelistId: string | undefined): string | null;
  /** The display name of a group, preset or cuelist. */
  entityName(entity: 'group' | 'preset' | 'cuelist', id: string): string | null;
}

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
  lookup?: ChangeLookup,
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
  const count = event.ids.length;
  const verb = t(`changes.verb.${event.op}`);

  if (event.entity === 'cue') {
    // "Sarah updated Cue 5 in Worship Set" (SPEC §9.6).
    const cuelist = event.parentId ? lookup?.entityName('cuelist', event.parentId) : null;
    const numbers = event.ids.map((id) => lookup?.cueNumber(id, event.parentId) ?? null);
    const first = numbers[0];
    if (count === 1 && first && cuelist) {
      return t('changes.cueIn', { actor, verb, number: first, cuelist });
    }
    if (count === 1 && first) return t('changes.cue', { actor, verb, number: first });
    if (count > 1 && cuelist) return t('changes.cuesIn', { actor, verb, count, cuelist });
  }
  const name =
    nameFromPatch(event) ??
    (lookup && (event.entity === 'group' || event.entity === 'preset' || event.entity === 'cuelist')
      ? lookup.entityName(event.entity, event.ids[0] ?? '')
      : null);
  if (name) return t('changes.named', { actor, verb, entity, name });
  if (count > 1) return t('changes.many', { actor, verb, entity, count });
  return t('changes.plain', { actor, verb, entity });
}

/** The cue number a cue event's patch carries (a created cue, or a renumber), when it does. */
function cueNumberFromPatch(event: ShowChangeEvent): string | null {
  for (const op of event.patch) {
    if (op.op === 'add' && op.path === '') {
      const number = asRecord(op.value)?.['number'];
      if (typeof number === 'string') return number;
    }
    if ((op.op === 'replace' || op.op === 'add') && op.path === '/number') {
      if (typeof op.value === 'string') return op.value;
    }
  }
  return null;
}

/**
 * The toast for a cue an AI assistant recorded or changed through MCP ("AI assistant recorded
 * Cue 5 - review"), or `null` when the event is not that. These changes wait for a person's
 * approval, so the toast names the actor and offers a "Review" action (SPEC §9.6, §11.4).
 */
export function describeAiCueChange(
  event: ShowChangeEvent,
  selfActorId: string,
  t: T,
  lookup?: ChangeLookup,
): string | null {
  if (event.entity !== 'cue' || event.actor.via !== 'mcp' || !isForeignChange(event, selfActorId)) {
    return null;
  }
  if (event.op !== 'create' && event.op !== 'update') return null;
  const actor = event.actor.displayName;
  const verb = t(event.op === 'create' ? 'changes.aiRecorded' : 'changes.aiChanged');
  if (event.ids.length > 1) return t('changes.aiMany', { actor, verb, count: event.ids.length });
  const number =
    lookup?.cueNumber(event.ids[0] ?? '', event.parentId) ?? cueNumberFromPatch(event) ?? null;
  return number
    ? t('changes.aiCue', { actor, verb, number })
    : t('changes.aiCueUnnamed', { actor, verb });
}

/** The toast text for an engine event (always a warning). */
export function describeEngineEvent(event: EngineEvent, t: T): string {
  if (event.type === 'error') {
    return event.fatal
      ? t('engine.fatal', { message: event.message })
      : t('engine.error', { message: event.message });
  }
  return t('engine.restarted', {
    reason: event.reason,
    seconds: formatFixed(event.downMs / 1000, 1),
  });
}

/** Which cached queries a change makes stale. */
export function staleQueryKeys(event: ShowChangeEvent): (readonly string[])[] {
  const keys = staleKeysOf(event);
  // What is past a limit depends on all of these.
  return CHECKED_BY_LIMITS.has(event.entity) ? [...keys, queryKeys.compliance] : keys;
}

const CHECKED_BY_LIMITS: ReadonlySet<string> = new Set([
  'limitRule',
  'masterLimit',
  'complianceAccepted',
  'cue',
  'cuelist',
  'preset',
  'group',
  'fixture',
]);

function staleKeysOf(event: ShowChangeEvent): (readonly string[])[] {
  switch (event.entity) {
    case 'show':
      return [queryKeys.shows, queryKeys.status];
    case 'venue':
      return [queryKeys.venues, queryKeys.shows];
    case 'snapshot':
      return [queryKeys.snapshots];
    case 'user':
      return [queryKeys.users];
    case 'token':
      return [queryKeys.tokens];
    case 'settings':
      if (event.ids[0] === 'outputs') return [queryKeys.outputs];
      if (event.ids[0] === 'rolePermissions') return [queryKeys.rolePermissions];
      // Another show's groups, presets and cuelists are different data.
      return event.ids[0] === 'currentShowId'
        ? [
            queryKeys.status,
            queryKeys.shows,
            queryKeys.groups,
            queryKeys.presets,
            queryKeys.presetCategories,
            queryKeys.cuelists,
            queryKeys.reviews,
            queryKeys.proPresenterTriggers,
            queryKeys.limits,
            queryKeys.compliance,
          ]
        : [queryKeys.status, queryKeys.shows, queryKeys.settings];
    // Bulk edits send a "refetch" hint (`patch: []`, many ids); refetching whole lists is
    // always correct, so no per-entity patching is attempted.
    case 'profile':
      return [queryKeys.profiles, queryKeys.fixtures, queryKeys.patch, queryKeys.history];
    case 'fixture':
      return [queryKeys.fixtures, queryKeys.patch, queryKeys.history];
    case 'roomObject':
      // The plan's room-object cache is patched by `syncRigCache`; only the history list lives here.
      return [queryKeys.history];
    case 'complianceAccepted':
      return [queryKeys.history];
    case 'limitRule':
    case 'masterLimit':
      return [queryKeys.limits, queryKeys.history];
    case 'group':
      return [queryKeys.groups, queryKeys.history];
    case 'preset':
      return [queryKeys.presets, queryKeys.history];
    case 'presetCategory':
      return [queryKeys.presetCategories, queryKeys.presets, queryKeys.history];
    case 'effect':
      return [queryKeys.effects, queryKeys.history];
    case 'propresenter':
      return [queryKeys.proPresenterConnections];
    case 'artnetOverride':
    case 'artnetMapped':
    case 'artnetAlias':
      // The device list itself arrives on the `artnet` topic.
      return [queryKeys.history];
    case 'propresenterTrigger':
      return [queryKeys.proPresenterTriggers, queryKeys.history];
    case 'cuelist':
      return [queryKeys.cuelists, queryKeys.history, queryKeys.reviews];
    case 'cue':
      // A cue change only touches its own cuelist (and the cue counts in the list).
      return event.parentId
        ? [
            queryKeys.cuelistList,
            queryKeys.cuelistsWithCues,
            cuelistKey(event.parentId),
            queryKeys.history,
            queryKeys.reviews,
          ]
        : [queryKeys.cuelists, queryKeys.history, queryKeys.reviews];
    default:
      return [];
  }
}
