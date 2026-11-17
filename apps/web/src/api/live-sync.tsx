import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useEffect } from 'react';
import type { EngineStatsEvent } from '@beacon/client';
import { describeEngineEvent, describeForeignChange, staleQueryKeys } from '../lib/changes.js';
import { syncRigCache } from '../lib/rig-cache.js';
import { useToast } from '../ui/toast.js';
import { useAuth, useMe, useTopic } from './session.js';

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

  useTopic('show.changes', (event) => {
    syncRigCache(queryClient, event);
    for (const key of staleQueryKeys(event)) void queryClient.invalidateQueries({ queryKey: key });
    if (event.entity === 'fixture' && event.op === 'update') {
      const now = Date.now();
      if (now - (lastFixtureToast.current.get(event.actor.id) ?? 0) < 10_000) return;
      lastFixtureToast.current.set(event.actor.id, now);
    }
    const message = describeForeignChange(event, selfId, t);
    if (message) toast.push({ kind: 'info', message });
  });

  useTopic('engine.events', (event) => {
    toast.push({ kind: 'warning', message: describeEngineEvent(event, t), durationMs: 10_000 });
  });

  // After a reconnect the server may have missed our events: refetch everything once.
  const { socket } = useAuth();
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
