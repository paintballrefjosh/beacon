import {
  propresenterCreate,
  propresenterDelete,
  propresenterTriggerCreate,
  propresenterTriggerDelete,
  propresenterTriggerReorder,
  propresenterTriggerUpdate,
  propresenterUpdate,
  proPresenterConnectionViewSchema,
  proPresenterEventPayloadSchema,
  proPresenterPresentationViewSchema,
  proPresenterTriggerSchema,
} from '@beacon/core';
import type {
  ProPresenterConnectionView,
  ProPresenterEventPayload,
  ProPresenterStatus,
} from '@beacon/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { queryKeys } from '../lib/changes.js';
import { proPresenterFeed } from '../state/propresenter-feed.js';
import type { ProPresenterFeedState } from '../state/propresenter-feed.js';
import { useToast } from '../ui/toast.js';
import { useClient, useTopic } from './session.js';

export {
  propresenterCreate,
  propresenterDelete,
  propresenterTriggerCreate,
  propresenterTriggerDelete,
  propresenterTriggerReorder,
  propresenterTriggerUpdate,
  propresenterUpdate,
};

/** Query keys of the ProPresenter integration (`/integrations/propresenter...`). */
export const proPresenterKeys = {
  all: queryKeys.proPresenter,
  connections: queryKeys.proPresenterConnections,
  triggers: queryKeys.proPresenterTriggers,
};

/** ProPresenter connections with their live status. */
export function useProPresenterConnections() {
  const client = useClient();
  return useQuery({
    queryKey: proPresenterKeys.connections,
    queryFn: () =>
      client.request('GET', '/integrations/propresenter', {
        schema: z.array(proPresenterConnectionViewSchema),
      }),
  });
}

/** The open show's ProPresenter trigger rules, in evaluation order. */
export function useProPresenterTriggers() {
  const client = useClient();
  return useQuery({
    queryKey: proPresenterKeys.triggers,
    queryFn: () =>
      client.request('GET', '/integrations/propresenter/triggers', {
        schema: z.array(proPresenterTriggerSchema),
      }),
  });
}

/**
 * The slides of a connection's current presentation (to build a rule by picking one). Reads
 * again when the presentation changes (`presentationUuid`). A 409 means "not connected / nothing
 * active": the query is in error, the editor shows a hint.
 */
export function useProPresenterPresentation(
  connectionId: string | undefined,
  presentationUuid: string | undefined,
) {
  const client = useClient();
  return useQuery({
    queryKey: [...proPresenterKeys.all, 'presentation', connectionId ?? '', presentationUuid ?? ''],
    queryFn: () =>
      client.request('GET', `/integrations/propresenter/${connectionId ?? ''}/presentation`, {
        schema: proPresenterPresentationViewSchema,
      }),
    enabled: connectionId !== undefined,
    retry: false,
  });
}

export type { FiredInfo, LiveSlide, ProPresenterFeedState } from '../state/propresenter-feed.js';

/** Parse a raw `propresenter` event; `null` for anything this UI does not understand. */
export function parseProPresenterEvent(data: unknown): ProPresenterEventPayload | null {
  const parsed = proPresenterEventPayloadSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

function statusOf(
  event: Extract<ProPresenterEventPayload, { type: 'status' }>,
): ProPresenterStatus {
  const { type: _type, connectionId: _id, ...status } = event;
  return status;
}

/**
 * Apply an event of the `propresenter` topic: status events patch the cached connection list at
 * once (a connection the list does not know yet refetches it); slides and firings go to the
 * feed store.
 */
function useApplyEvent(): (data: unknown) => void {
  const queryClient = useQueryClient();
  return (data) => {
    const event = parseProPresenterEvent(data);
    if (!event) return;
    proPresenterFeed.record(event);
    if (event.type !== 'status') return;
    const cached = queryClient.getQueryData<ProPresenterConnectionView[]>(
      proPresenterKeys.connections,
    );
    if (cached && !cached.some((connection) => connection.id === event.connectionId)) {
      void queryClient.invalidateQueries({ queryKey: proPresenterKeys.connections });
      return;
    }
    queryClient.setQueryData<ProPresenterConnectionView[]>(
      proPresenterKeys.connections,
      (current) =>
        current?.map((connection) =>
          connection.id === event.connectionId
            ? { ...connection, status: statusOf(event) }
            : connection,
        ),
    );
  };
}

/**
 * Follow the `propresenter` topic while mounted and return the latest slides and firings. The
 * workspace also runs {@link useProPresenterRecorder}, so they survive the panel being hidden.
 */
export function useProPresenterFeed(): ProPresenterFeedState {
  const apply = useApplyEvent();
  useTopic('propresenter', apply);
  return useSyncExternalStore(proPresenterFeed.subscribe, proPresenterFeed.getSnapshot);
}

/** Keep the feed store (and the cached connection status) current while no panel is open. */
export function useProPresenterRecorder(): void {
  const apply = useApplyEvent();
  useTopic('propresenter', apply);
  useConnectionAlerts();
}

/**
 * Say so when a connection that worked is lost, and when it is back: the triggers do nothing in
 * between. A connection that never worked is not news.
 */
function useConnectionAlerts(): void {
  const { t } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  const state = useRef(new Map<string, 'connected' | 'lost'>());
  useTopic('propresenter', (data) => {
    const event = parseProPresenterEvent(data);
    if (event?.type !== 'status') return;
    const was = state.current.get(event.connectionId);
    const name =
      queryClient
        .getQueryData<ProPresenterConnectionView[]>(proPresenterKeys.connections)
        ?.find((connection) => connection.id === event.connectionId)?.name ?? 'ProPresenter';
    if (event.state === 'connected') {
      state.current.set(event.connectionId, 'connected');
      if (was === 'lost') {
        toast.push({ kind: 'success', message: t('propresenter.status.back', { name }) });
      }
    } else if (event.state === 'error' && was === 'connected') {
      state.current.set(event.connectionId, 'lost');
      toast.push({ kind: 'error', message: t('propresenter.status.lost', { name }) });
    } else if (event.state === 'disabled') {
      state.current.delete(event.connectionId);
    }
  });
}
