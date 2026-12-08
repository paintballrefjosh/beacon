import { useQuery, useQueryClient } from '@tanstack/react-query';
import { createContext, useContext, useSyncExternalStore } from 'react';
import { z } from 'zod';
import type { SurfaceActivity } from '../lib/surface-activity.js';
import type { ControlActivity } from '../lib/surface-activity.js';
import { useClient, useTopic } from './session.js';
import {
  parseSurfaceEvent,
  surfacePortsSchema,
  surfaceTemplatesSchema,
  surfaceViewSchema,
} from './surfaces-contract.js';
import type { SurfaceEvent, SurfaceView } from './surfaces-contract.js';

export const surfaceKeys = {
  all: ['surfaces'] as const,
  list: ['surfaces', 'list'] as const,
  ports: ['surfaces', 'ports'] as const,
  templates: ['surfaces', 'templates'] as const,
};

/** Surfaces with their bindings and status (`GET /surfaces`). */
export function useSurfaces() {
  const client = useClient();
  return useQuery({
    queryKey: surfaceKeys.list,
    queryFn: () => client.request('GET', '/surfaces', { schema: z.array(surfaceViewSchema) }),
  });
}

/** The MIDI ports and OSC availability of the server machine (`GET /surfaces/ports`). */
export function useSurfacePorts() {
  const client = useClient();
  return useQuery({
    queryKey: surfaceKeys.ports,
    queryFn: () => client.request('GET', '/surfaces/ports', { schema: surfacePortsSchema }),
    // While Network MIDI is on, computers connect at any time: keep their ports current. While
    // it is off, check now and then whether another program took (or freed) its port.
    refetchInterval: (query) => {
      const network = query.state.data?.networkMidi;
      if (!network) return false;
      return network.enabled ? 3000 : 10_000;
    },
  });
}

/** The built-in hardware templates the server knows (`GET /surfaces/templates`). */
export function useSurfaceTemplates() {
  const client = useClient();
  return useQuery({
    queryKey: surfaceKeys.templates,
    queryFn: () => client.request('GET', '/surfaces/templates', { schema: surfaceTemplatesSchema }),
    staleTime: 5 * 60_000,
  });
}

/** Where the panel's live input events go; children read single controls from it. */
export const SurfaceActivityContext = createContext<SurfaceActivity | null>(null);

function useActivityStore(): SurfaceActivity {
  const store = useContext(SurfaceActivityContext);
  if (!store) throw new Error('SurfaceActivityContext is missing');
  return store;
}

/** The stamp of a surface's latest input (changes on every event; 0 before the first). */
export function useSurfaceStamp(surfaceId: string): number {
  const store = useActivityStore();
  return useSyncExternalStore(store.subscribe, () => store.surface(surfaceId));
}

/** The latest event of one control of a surface. */
export function useControlActivity(surfaceId: string, key: string): ControlActivity | undefined {
  const store = useActivityStore();
  return useSyncExternalStore(store.subscribe, () => store.control(surfaceId, key));
}

/**
 * Follow the `surfaces` topic while mounted: input events feed `activity`; status changes
 * patch the cached surface list at once; `onLearned` is told about new learned bindings.
 */
export function useSurfaceEvents(
  activity: SurfaceActivity,
  onLearned: (event: Extract<SurfaceEvent, { type: 'learned' }>) => void,
): void {
  const queryClient = useQueryClient();
  useTopic('surfaces', (data) => {
    const event = parseSurfaceEvent(data);
    if (!event) return;
    switch (event.type) {
      case 'input':
        activity.record(event.surfaceId, event.event);
        break;
      case 'status':
        queryClient.setQueryData<SurfaceView[]>(surfaceKeys.list, (current) =>
          current?.map((surface) =>
            surface.id === event.surfaceId
              ? {
                  ...surface,
                  status: {
                    lastInputAt: surface.status.lastInputAt,
                    connected: event.connected,
                    ...(event.error !== undefined ? { error: event.error } : {}),
                  },
                }
              : surface,
          ),
        );
        break;
      case 'learned':
        void queryClient.invalidateQueries({ queryKey: surfaceKeys.list });
        onLearned(event);
        break;
    }
  });
}
