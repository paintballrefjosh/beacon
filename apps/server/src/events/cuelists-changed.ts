import type { CuelistsChangedEvent, ShowChangeEvent } from '@beacon/core';
import type { EventBus } from './bus.js';

export const CUELISTS_CHANGED_TOPIC = 'cuelists.changed';

/** The parts of a cuelist or cue that a list to choose from shows, or that say what a cue runs. */
const LISTED = /^\/(?:number|name|macros)(?:\/|$)/;

/** The cuelists a change is about; null for all of them, undefined when lists stay as they are. */
function affected(change: ShowChangeEvent): string[] | null | undefined {
  const { entity, op, patch } = change;
  if (entity === 'settings') return change.ids.includes('currentShowId') ? null : undefined;
  // An empty patch means "read it again", such as after restoring a snapshot.
  if (entity === 'show') return op === 'update' && patch.length === 0 ? null : undefined;
  if (entity !== 'cue' && entity !== 'cuelist') return undefined;
  if (
    op === 'update' &&
    patch.length > 0 &&
    !patch.some(({ path }) => LISTED.test(path || '/name'))
  )
    return undefined;
  if (entity === 'cuelist') return change.ids;
  return change.parentId ? [change.parentId] : null;
}

/**
 * Publishes `cuelists.changed` for programs that let people choose a cue: far less than
 * `show.changes`, which also has every light that changes. One command gives one event.
 */
export function announceCuelistChanges(bus: EventBus, currentShowId: () => string | null): void {
  let waiting: Set<string> | null | undefined;
  bus.subscribe((event) => {
    if (event.topic !== 'show.changes') return;
    const ids = affected(event.data as ShowChangeEvent);
    if (ids === undefined) return;
    if (waiting === undefined) {
      queueMicrotask(() => {
        const cuelistIds = waiting ? [...waiting] : null;
        waiting = undefined;
        const data = { showId: currentShowId(), cuelistIds } as CuelistsChangedEvent;
        bus.publish({ topic: CUELISTS_CHANGED_TOPIC, data });
      });
      waiting = new Set();
    }
    if (ids === null) waiting = null;
    else if (waiting) for (const id of ids) waiting.add(id);
  });
}
