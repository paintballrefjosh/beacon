import {
  BeaconError,
  fixtureProfileSchema,
  fixtureSchema,
  roomObjectSchema,
  venuePlanSchema,
} from '@beacon/core';
import type { BeaconClient } from '@beacon/client';
import type { FixtureProfile, RoomObject, VenuePlan } from '@beacon/core';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { rigKeys } from '../lib/rig-cache.js';
import { useClient } from './session.js';

/** Do not retry "No show is open" (409) and permission errors: they will not fix themselves. */
export const retry = (count: number, error: unknown): boolean =>
  !(BeaconError.is(error) && ['CONFLICT', 'FORBIDDEN', 'UNAUTHORIZED'].includes(error.code)) &&
  count < 2;

/** The fixtures of the open show's venue, sorted by number. */
export function useFixtures() {
  const client = useClient();
  return useQuery({
    queryKey: rigKeys.fixtures,
    queryFn: () => client.request('GET', '/fixtures', { schema: z.array(fixtureSchema) }),
    retry,
  });
}

/** The fixture profiles embedded in the venue. */
export function useProfiles() {
  const client = useClient();
  return useQuery({
    queryKey: rigKeys.profiles,
    queryFn: () => client.request('GET', '/profiles', { schema: z.array(fixtureProfileSchema) }),
    retry,
  });
}

/** The venue's 2D plan settings (defaults when never changed). */
export function usePlan() {
  const client = useClient();
  return useQuery({
    queryKey: rigKeys.plan,
    queryFn: () => client.request('GET', '/plan', { schema: venuePlanSchema }),
    retry,
  });
}

/** The venue's room objects (set pieces), in drawing order; empty when there are none. */
export function useRoomObjects() {
  const client = useClient();
  return useQuery({
    queryKey: rigKeys.room,
    queryFn: async (): Promise<RoomObject[]> => {
      const objects = await client.request('GET', '/room-objects', {
        schema: z.array(roomObjectSchema),
      });
      return Array.isArray(objects) ? objects : [];
    },
    retry,
  });
}

/** The venue's 3D scene settings: room model, haze and floor (defaults when never set). */
export function useVenueScene() {
  const client = useClient();
  return useQuery({
    queryKey: rigKeys.scene,
    queryFn: () => client.venueScene(),
    retry,
  });
}

export function profileMap(profiles: readonly FixtureProfile[] | undefined) {
  return new Map((profiles ?? []).map((profile) => [profile.id, profile]));
}

/** URL of a stored plan background image (same origin, so the session cookie authenticates). */
export function planImageUrl(client: BeaconClient, imageId: string): string {
  return `${client.baseUrl}/api/v1/plan/background/${imageId}`;
}

/** Natural height / width of an image file, or `undefined` when the browser cannot tell. */
export async function imageAspect(file: Blob): Promise<number | undefined> {
  if (typeof Image === 'undefined' || typeof URL.createObjectURL !== 'function') return undefined;
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error('image'));
      image.src = url;
    });
    return image.naturalWidth > 0 && image.naturalHeight > 0
      ? image.naturalHeight / image.naturalWidth
      : undefined;
  } catch {
    return undefined;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Upload a background image (`POST /plan/background`, `patch.edit`); returns the new plan. */
export async function uploadPlanBackground(
  client: BeaconClient,
  file: File,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): Promise<VenuePlan> {
  const aspect = await imageAspect(file);
  const query = aspect ? `?aspect=${encodeURIComponent(String(aspect))}` : '';
  const headers: Record<string, string> = { 'content-type': file.type };
  if (client.token) headers['authorization'] = `Bearer ${client.token}`;
  const response = await fetchImpl(`${client.baseUrl}/api/v1/plan/background${query}`, {
    method: 'POST',
    headers,
    body: file,
    credentials: 'same-origin',
  });
  const text = await response.text();
  let body: unknown;
  try {
    body = text ? (JSON.parse(text) as unknown) : undefined;
  } catch {
    body = undefined;
  }
  if (!response.ok) {
    const shape = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
    const parsed = shape.safeParse(body);
    throw parsed.success
      ? new BeaconError(parsed.data.error.code as never, parsed.data.error.message)
      : BeaconError.internal(`Upload failed (HTTP ${response.status})`);
  }
  return venuePlanSchema.parse(body);
}
