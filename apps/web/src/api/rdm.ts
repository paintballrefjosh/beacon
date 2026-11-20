import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useClient, useTopic } from './session.js';
import { parseRdmEvent, rdmDevicesSchema, rdmLinesSchema } from './rdm-contract.js';
import type { RdmDevice, RdmLine } from './rdm-contract.js';

export const rdmKeys = {
  all: ['rdm'] as const,
  lines: ['rdm', 'lines'] as const,
  devices: (lineId: string) => ['rdm', 'devices', lineId] as const,
};

/** The RDM lines of this server: Enttec ports, Art-Net universes, simulated lines. */
export function useRdmLines() {
  const client = useClient();
  return useQuery({
    queryKey: rdmKeys.lines,
    queryFn: () => client.request('GET', '/rdm/lines', { schema: rdmLinesSchema }),
  });
}

/** The devices a line has found so far. */
export function useRdmDevices(lineId: string | null) {
  const client = useClient();
  return useQuery({
    queryKey: rdmKeys.devices(lineId ?? ''),
    queryFn: () =>
      client.request('GET', `/rdm/lines/${encodeURIComponent(lineId ?? '')}/devices`, {
        schema: rdmDevicesSchema,
      }),
    enabled: lineId !== null,
  });
}

export interface DiscoveryProgress {
  lineId: string;
  found: number;
  done: boolean;
}

/** Add or replace a device in a cached list, keeping it sorted by address then UID. */
export function upsertDevice(list: readonly RdmDevice[], device: RdmDevice): RdmDevice[] {
  const next = list.filter((candidate) => candidate.uid !== device.uid);
  next.push(device);
  return next.sort((a, b) => a.startAddress - b.startAddress || a.uid.localeCompare(b.uid));
}

/**
 * Follow the `rdm` topic while mounted: devices that appear, change or vanish update the cached
 * lists at once, and discovery progress is returned (the latest per line).
 */
export function useRdmEvents(): ReadonlyMap<string, DiscoveryProgress> {
  const queryClient = useQueryClient();
  const [progress, setProgress] = useState<ReadonlyMap<string, DiscoveryProgress>>(new Map());
  useTopic('rdm', (data) => {
    const event = parseRdmEvent(data);
    if (!event) return;
    switch (event.type) {
      case 'progress':
        setProgress((current) =>
          new Map(current).set(event.lineId, {
            lineId: event.lineId,
            found: event.found,
            done: event.done,
          }),
        );
        if (event.done) {
          void queryClient.invalidateQueries({ queryKey: rdmKeys.lines });
        }
        break;
      case 'device':
        queryClient.setQueryData<RdmDevice[]>(rdmKeys.devices(event.lineId), (current) =>
          upsertDevice(current ?? [], event.device),
        );
        break;
      case 'lost':
        queryClient.setQueryData<RdmDevice[]>(rdmKeys.devices(event.lineId), (current) =>
          current?.filter((device) => device.uid !== event.uid),
        );
        break;
    }
  });
  return progress;
}

export function lineLabel(line: RdmLine): string {
  return line.name;
}
