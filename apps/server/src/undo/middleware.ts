import type { CommandMiddleware, ShowId, VenueId } from '@beacon/core';
import type { ChangeInput } from '../events/bus.js';
import type { ServerContext } from '../services.js';
import { diffDocs } from './doc-json.js';
import type { EntityChange } from './recorder.js';
import { SYSTEM_HISTORY } from './undo-service.js';

/** How long after its last call an undo group still takes more calls (ms). */
export const UNDO_GROUP_WINDOW_MS = 10_000;

/** `call.scratch` key under which the call's `ChangeRecorder` is available to middleware. */
export const CHANGES_SCRATCH_KEY = 'changes';

/**
 * Turns successful undoable calls into undo history entries (SPEC §9.5). Handlers do not talk to
 * the history: they write through an `EntityWriter`, which fills the call's recorder (also
 * reachable as `call.scratch.get('changes')`); this middleware reads it once the call has
 * succeeded. Calls that fail record nothing, and a call that changed nothing leaves no entry.
 */
export function undoMiddleware(): CommandMiddleware<ServerContext> {
  return {
    name: 'undo',
    before(call) {
      call.scratch.set(CHANGES_SCRATCH_KEY, call.ctx.recorder);
    },
    after(call, outcome) {
      if (!outcome.ok) return;
      const { recorder, services, actor, showId } = call.ctx;
      if (call.def.name === 'show.delete') {
        const { showId: deleted } = outcome.output as { showId: string };
        services.undo.clearShow(deleted);
        return;
      }
      if (!call.def.undoable || recorder.isEmpty) return;
      // Machine-level edits (control surfaces) are kept with the open show's history, like venue
      // edits; with no show open they go to the shared `system` bucket.
      services.undo.record(actor, showId ?? SYSTEM_HISTORY, {
        command: call.def.name,
        summary: recorder.summary ?? call.def.title,
        changes: recorder.changes,
        // One gesture's calls share the caller's undo group: they merge into one entry.
        coalesce: call.ctx.undoGroup
          ? { key: `group:${call.ctx.undoGroup}`, windowMs: UNDO_GROUP_WINDOW_MS }
          : recorder.coalesce,
        ...(call.ctx.undoGroup ? { group: true } : {}),
      });
    },
  };
}

/** Beyond this many distinct events in one call, send one refetch hint per entity and op. */
export const MAX_EVENTS_PER_CALL = 100;

/**
 * Describe recorded changes as `show.changes` events (SPEC §9.4). Per entity:
 *  - create: one `add` op at path `""` with the whole document;
 *  - update: the JSON patch between before and after (so a drag sends `replace /position/x`);
 *  - delete: an empty patch.
 * Entities with an identical event (same entity, op, parent and patch) share one event with
 * several `ids`, e.g. deleting 40 fixtures, or setting `invertPan` on a selection. When a call
 * would need more than {@link MAX_EVENTS_PER_CALL} events, it sends one event per entity and op
 * with an **empty patch** and all ids: clients refetch those entities.
 */
export function eventsFromChanges(
  changes: readonly EntityChange[],
  showId: ShowId | null | undefined,
): Omit<ChangeInput, 'actor'>[] {
  const grouped = new Map<string, Omit<ChangeInput, 'actor'>>();
  const add = (
    change: EntityChange,
    op: 'create' | 'update' | 'delete',
    patch: ChangeInput['patch'],
  ) => {
    const key = [
      change.scope,
      change.scopeId,
      change.entity,
      op,
      change.parentId ?? '',
      JSON.stringify(patch),
    ].join('|');
    const existing = grouped.get(key);
    if (existing) {
      existing.ids.push(change.id);
      return;
    }
    grouped.set(key, {
      entity: change.entity,
      op,
      ids: [change.id],
      ...(change.parentId ? { parentId: change.parentId } : {}),
      ...(change.scope === 'system'
        ? {}
        : change.scope === 'venue'
          ? { venueId: change.scopeId as VenueId, showId: showId ?? null }
          : { showId: change.scopeId as ShowId }),
      patch,
    });
  };
  // A surface's bindings are part of its read model (`GET /surfaces/{id}`): binding changes are
  // reported as one `surface` update with an empty patch (refetch it), not as an entity of
  // their own, unless the surface itself is gone.
  const bindingSurfaces = new Map<string, EntityChange>();
  for (const change of changes) {
    if (change.scope === 'system' && change.table === 'bindings') {
      if (change.parentId) bindingSurfaces.set(change.parentId, change);
      continue;
    }
    if (change.after === null) add(change, 'delete', []);
    else if (change.before === null)
      add(change, 'create', [{ op: 'add', path: '', value: change.after }]);
    else add(change, 'update', diffDocs(change.before, change.after));
  }
  for (const [surfaceId, change] of bindingSurfaces) {
    const deleted = changes.some(
      (c) =>
        c.scope === 'system' && c.table === 'surfaces' && c.id === surfaceId && c.after === null,
    );
    if (!deleted) {
      add({ ...change, table: 'surfaces', id: surfaceId, parentId: undefined }, 'update', []);
    }
  }
  const events = [...grouped.values()];
  if (events.length <= MAX_EVENTS_PER_CALL) return events;

  const collapsed = new Map<string, Omit<ChangeInput, 'actor'>>();
  for (const event of events) {
    const key = [
      event.entity,
      event.op,
      event.parentId ?? '',
      event.venueId ?? '',
      event.showId ?? '',
    ].join('|');
    const existing = collapsed.get(key);
    if (existing) existing.ids.push(...event.ids);
    else collapsed.set(key, { ...event, ids: [...event.ids], patch: [] });
  }
  return [...collapsed.values()];
}
