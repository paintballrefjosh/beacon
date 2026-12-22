import {
  artnetClearOverride,
  artnetMapNode,
  artnetSetAlias,
  artnetSetOverride,
  artnetUnmapNode,
} from '@beacon/core';
import type { ArtnetAssign, ArtnetPortKey, ArtnetSnapshot } from '@beacon/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef } from 'react';
import { queryKeys } from '../lib/changes.js';
import { setPushedData } from './query-client.js';
import { useClient, useTopic } from './session.js';

export const artnetKeys = {
  devices: ['artnet', 'devices'] as const,
};

/**
 * The Art-Net device list. The first snapshot comes from `GET /outputs/artnet/devices`; the
 * `artnet` topic then pushes a fresh one on every change and about every poll. The server polls
 * while Art-Net output is in use, and while a panel watches. `receivedAt` is when the latest
 * snapshot arrived, so a "last seen" can keep counting between pushes.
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

/** A one-click change of Beacon's output configuration. */
export function useArtnetAssign() {
  const client = useClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ArtnetAssign) => client.artnetAssign(body),
    onSettled: () => queryClient.invalidateQueries({ queryKey: artnetKeys.devices }),
    // The output configuration changed: other views of it are stale.
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: queryKeys.outputs }),
  });
}

/**
 * Set (`universe`) or clear (`universe: null`) the override of one output port. With
 * `addOutput`, the universe first gets an Art-Net output, so the override has something to send.
 */
export function useArtnetOverride() {
  const client = useClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: ArtnetPortKey & { universe: number | null; addOutput?: boolean }) => {
      const { deviceId, bindIndex, slot, universe } = input;
      const key = { deviceId, bindIndex, slot };
      if (universe === null) {
        await client.command(artnetClearOverride, key);
        return;
      }
      if (input.addOutput) await client.artnetAssign({ mode: 'add-output', universe });
      await client.command(artnetSetOverride, { ...key, universe });
    },
    onSettled: (_data, _error, input) => {
      void queryClient.invalidateQueries({ queryKey: artnetKeys.devices });
      if (input.addOutput) void queryClient.invalidateQueries({ queryKey: queryKeys.outputs });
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

/** Give a node a name in Beacon (`null` goes back to the node's own name). */
export function useArtnetAlias() {
  const client = useClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: { deviceId: string; alias: string | null }) =>
      client.command(artnetSetAlias, input),
    onSettled: () => queryClient.invalidateQueries({ queryKey: artnetKeys.devices }),
  });
}

/** Map a node (Beacon sends it its universes) or unmap it (Beacon sends it nothing). */
export function useArtnetMapping() {
  const client = useClient();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (input: { deviceId: string; mapped: boolean }) => {
      if (input.mapped) await client.command(artnetMapNode, { deviceId: input.deviceId });
      else await client.command(artnetUnmapNode, { deviceId: input.deviceId });
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: artnetKeys.devices }),
  });
}
