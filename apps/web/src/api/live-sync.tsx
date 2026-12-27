import { useQueryClient } from '@tanstack/react-query';
import type { QueryClient } from '@tanstack/react-query';
import { useCallback, useContext, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useEffect } from 'react';
import type { EngineStatsEvent } from '@beacon/client';
import type { CuelistWithCues, Group, Preset } from '@beacon/core';
import {
  PROGRAM_ENTITIES,
  cuelistKey,
  describeAiCueChange,
  describeEngineEvent,
  describeForeignChange,
  queryKeys,
  staleQueryKeys,
} from '../lib/changes.js';
import type { ChangeLookup } from '../lib/changes.js';
import { syncRigCache } from '../lib/rig-cache.js';
import { PanelOpenerContext } from '../panels/open-panel.js';
import { changeWatch } from '../state/change-watch.js';
import { useToast } from '../ui/toast.js';
import type { CuelistListItem, CuelistListWithCues } from './program.js';
import { useLimitNotices } from './limits.js';
import { useAppNotices } from './apps.js';
import { useBackupNotices } from './backups.js';
import { useProPresenterRecorder } from './propresenter.js';
import { useAuth, useCan, useMe, useTopic } from './session.js';

const AI_TOAST_WINDOW_MS = 4000;

/** Names for change toasts, read from the cached queries (SPEC §9.6: "updated Cue 5 in Worship Set"). */
function cacheLookup(queryClient: QueryClient): ChangeLookup {
  return {
    cueNumber(cueId, cuelistId) {
      const lists: (readonly { id: string; cues?: readonly { id: string; number: string }[] }[])[] =
        [];
      if (cuelistId) {
        const one = queryClient.getQueryData<CuelistWithCues>(cuelistKey(cuelistId));
        if (one) lists.push([one]);
      }
      lists.push(queryClient.getQueryData<CuelistListWithCues[]>(queryKeys.cuelistsWithCues) ?? []);
      for (const list of lists) {
        for (const l of list) {
          const cue = l.cues?.find((c) => c.id === cueId);
          if (cue) return cue.number;
        }
      }
      return null;
    },
    entityName(entity, id) {
      if (entity === 'group') {
        return (
          queryClient.getQueryData<Group[]>(queryKeys.groups)?.find((g) => g.id === id)?.name ??
          null
        );
      }
      if (entity === 'preset') {
        return (
          queryClient.getQueryData<Preset[]>(queryKeys.presets)?.find((p) => p.id === id)?.name ??
          null
        );
      }
      return (
        queryClient.getQueryData<CuelistListItem[]>(queryKeys.cuelistList)?.find((l) => l.id === id)
          ?.name ??
        queryClient.getQueryData<CuelistWithCues>(cuelistKey(id))?.name ??
        null
      );
    },
  };
}

/**
 * Keeps cached queries in step with `show.changes`, toasts changes made by other actors
 * (SPEC §9.6) and warns about engine errors and restarts. Renders nothing.
 */
export function LiveSync() {
  const { t } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const me = useMe();
  const selfId = me.actor.id;
  // Dragging fixtures sends ~20 updates a second: toast other people's fixture edits sparingly.
  const lastFixtureToast = useRef(new Map<string, number>());
  // The same cue changed again and again by an AI (many edits in a row) toasts once per window.
  const lastAiToast = useRef(new Map<string, number>());
  const can = useCan();
  const openPanel = useContext(PanelOpenerContext);

  const { socket, refreshMe } = useAuth();
  useProPresenterRecorder();
  useAppNotices();
  useBackupNotices();
  useLimitNotices();
  useTopic('show.changes', (event) => {
    // An Admin changed this account (role, layout lock) or the role permissions: follow at once.
    if (
      (event.entity === 'user' && event.op === 'update' && event.ids.includes(selfId)) ||
      (event.entity === 'settings' && event.ids[0] === 'rolePermissions')
    ) {
      void refreshMe();
    }
    syncRigCache(queryClient, event);
    for (const key of staleQueryKeys(event)) void queryClient.invalidateQueries({ queryKey: key });
    if (event.entity === 'fixture' && event.op === 'update') {
      const now = Date.now();
      if (now - (lastFixtureToast.current.get(event.actor.id) ?? 0) < 10_000) return;
      lastFixtureToast.current.set(event.actor.id, now);
    }
    // A cue an AI recorded or changed waits for review: say so, with a way to open the review.
    if (can('program.edit')) {
      const aiMessage = describeAiCueChange(event, selfId, t, cacheLookup(queryClient));
      if (aiMessage) {
        const key = `${event.parentId ?? ''}:${event.ids.join(',')}`;
        const now = Date.now();
        if (now - (lastAiToast.current.get(key) ?? 0) < AI_TOAST_WINDOW_MS) return;
        lastAiToast.current.set(key, now);
        toast.push({
          kind: 'info',
          message: aiMessage,
          durationMs: 10_000,
          ...(openPanel
            ? { action: { label: t('aiReview.toastAction'), onClick: () => openPanel('aiReview') } }
            : {}),
        });
        return;
      }
    }
    // Groups, presets, cuelists and cues only toast while an open panel shows them (SPEC §9.6).
    if (PROGRAM_ENTITIES.has(event.entity) && !changeWatch.isWatched(event)) return;
    const message = describeForeignChange(event, selfId, t, cacheLookup(queryClient));
    if (message) toast.push({ kind: 'info', message });
  });

  useTopic('engine.events', (event) => {
    toast.push({ kind: 'warning', message: describeEngineEvent(event, t), durationMs: 10_000 });
  });

  // After a reconnect the server may have missed our events: refetch everything once.
  useEffect(() => {
    if (!socket) return;
    let wasOpen = socket.state === 'open';
    return socket.onState((state) => {
      if (state === 'open' && !wasOpen) void queryClient.invalidateQueries();
      wasOpen = state === 'open';
    });
  }, [socket, queryClient]);

  return null;
}

/** Latest `engine.stats` payload (about 1 Hz), or `null` before the first one arrives. */
export function useEngineStats(): EngineStatsEvent | null {
  const [stats, setStats] = useState<EngineStatsEvent | null>(null);
  const onStats = useCallback((data: EngineStatsEvent) => setStats(data), []);
  useTopic('engine.stats', onStats);
  return stats;
}
