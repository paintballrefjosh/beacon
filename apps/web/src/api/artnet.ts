import type { ArtnetAssign, ArtnetSnapshot } from '@beacon/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { setPushedData } from './query-client.js';
import { useClient, useTopic } from './session.js';

export const artnetKeys = {
  devices: ['artnet', 'devices'] as const,
};

/**
 * The Art-Net device list. The first snapshot comes from `GET /outputs/artnet/devices`; the
 * `artnet` topic then pushes a fresh one on every change and about every poll, and that is also
 * what makes the server poll: nothing goes on the network while no panel watches. `receivedAt`
 * is when the latest snapshot arrived, so a "last seen" can keep counting between pushes.
 */
export function useArtnetDevices() {
  const client = useClient();
  const queryClient = useQueryClient();
  const receivedAt = useRef(Date.now());
  const query = useQuery({
    queryKey: artnetKeys.devices,
    queryFn: () => {
      receivedAt.current = Date.now();
      return client.artnetDevices();
    },
  });
  useTopic('artnet', (snapshot) => {
    receivedAt.current = Date.now();
    setPushedData<ArtnetSnapshot>(queryClient, artnetKeys.devices, snapshot);
  });
  return { ...query, receivedAt: receivedAt.current };
}

/** Poll now (the server answers with the snapshot a second later). */
export function useArtnetPoll() {
  const client = useClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => client.artnetPoll(),
    onSuccess: (snapshot) => queryClient.setQueryData(artnetKeys.devices, snapshot),
  });
}

/** Assign a universe: configure Beacon's output, or program the node. */
export function useArtnetAssign() {
  const client = useClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ArtnetAssign) => client.artnetAssign(body),
    onSettled: () => queryClient.invalidateQueries({ queryKey: artnetKeys.devices }),
    // The output configuration changed: other views of it are stale.
    onSuccess: (_result, body) => {
      if (body.mode !== 'node') void queryClient.invalidateQueries({ queryKey: ['outputs'] });
    },
  });
}

/** Forget a device that is gone for good. */
export function useArtnetForget() {
  const client = useClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (deviceId: string) => client.artnetForget(deviceId),
    onSuccess: (snapshot) => queryClient.setQueryData(artnetKeys.devices, snapshot),
  });
}
