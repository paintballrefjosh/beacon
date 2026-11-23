import type { ShowChangeEvent } from '@beacon/core';
import { useEffect } from 'react';

/**
 * What the open panels are showing, so a change made by somebody else only becomes a toast when
 * it touches data somebody is looking at (SPEC §9.6): a Cue Sheet on cuelist A does not toast
 * about cues of cuelist B. Query invalidation does not depend on this; it always happens.
 *
 * Panels register a filter while mounted. Like the other workspace stores this is module-level,
 * so pop-out windows count too.
 */
export type WatchFilter =
  | { entity: 'group' | 'preset' | 'presetCategory' }
  /** `id: null` watches every cuelist. */
  | { entity: 'cuelist'; id: string | null }
  /** `cuelistId: null` watches the cues of every cuelist. */
  | { entity: 'cue'; cuelistId: string | null };

const watchers = new Set<WatchFilter>();

function matches(filter: WatchFilter, event: ShowChangeEvent): boolean {
  if (filter.entity !== event.entity) return false;
  if (filter.entity === 'cuelist') return filter.id === null || event.ids.includes(filter.id);
  if (filter.entity === 'cue') {
    return filter.cuelistId === null || !event.parentId || event.parentId === filter.cuelistId;
  }
  return true;
}

export const changeWatch = {
  /** Start watching; call the returned function to stop. */
  watch(filter: WatchFilter): () => void {
    // A fresh object per registration, so two panels with the same filter count twice.
    const entry: WatchFilter = { ...filter };
    watchers.add(entry);
    return () => watchers.delete(entry);
  },
  /** Is some open panel showing what this event changed? */
  isWatched(event: ShowChangeEvent): boolean {
    for (const filter of watchers) if (matches(filter, event)) return true;
    return false;
  },
  /** Number of registered watchers (tests). */
  size: (): number => watchers.size,
};

/** Watch an entity while the calling panel is mounted (`null` watches nothing). */
export function useWatchChanges(filter: WatchFilter | null): void {
  const entity = filter?.entity ?? null;
  const scope =
    filter === null
      ? null
      : filter.entity === 'cuelist'
        ? filter.id
        : filter.entity === 'cue'
          ? filter.cuelistId
          : null;
  useEffect(() => {
    if (entity === null) return;
    const next: WatchFilter =
      entity === 'cuelist'
        ? { entity, id: scope }
        : entity === 'cue'
          ? { entity, cuelistId: scope }
          : { entity };
    return changeWatch.watch(next);
  }, [entity, scope]);
}
