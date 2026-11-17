import {
  dmxAddressSchema,
  fixtureIdSchema,
  fixtureProfileIdSchema,
  fixtureProfileSchema,
  fixtureSchema,
  timestampSchema,
  universeSchema,
} from '@beacon/core';
import type { FixtureProfile } from '@beacon/core';
import { libraryEntrySchema } from '@beacon/fixtures';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { queryKeys } from '../lib/changes.js';
import { useClient } from './session.js';

// Read models of the rig and library REST routes (apps/server: routes-rig, routes-library).

const fixtureRefSchema = z.object({
  id: fixtureIdSchema,
  number: z.number().int(),
  name: z.string(),
});

export const patchMapSchema = z.object({
  universes: z.array(
    z.object({
      universe: z.number().int(),
      fixtures: z.array(
        fixtureRefSchema.extend({
          address: z.number().int(),
          footprint: z.number().int(),
          endAddress: z.number().int(),
          profileId: fixtureProfileIdSchema,
        }),
      ),
      free: z.array(z.object({ from: z.number().int(), to: z.number().int() })),
      hasOutput: z.boolean(),
    }),
  ),
  unpatched: z.array(fixtureRefSchema),
  conflicts: z.array(
    z.object({
      universe: z.number().int(),
      from: z.number().int(),
      to: z.number().int(),
      fixtures: z.tuple([fixtureRefSchema, fixtureRefSchema]),
    }),
  ),
});
export type PatchMap = z.infer<typeof patchMapSchema>;
export type PatchConflict = PatchMap['conflicts'][number];

const historyEntrySchema = z.object({
  command: z.string(),
  summary: z.string(),
  at: timestampSchema,
});
export const historySchema = z.object({
  undo: z.array(historyEntrySchema),
  redo: z.array(historyEntrySchema),
});
export type History = z.infer<typeof historySchema>;

export const nextFreeSchema = z.object({
  universe: z.number().int(),
  length: z.number().int(),
  address: dmxAddressSchema.nullable(),
  suggestion: z.object({ universe: universeSchema, address: dmxAddressSchema }).nullable(),
  reason: z.string().optional(),
});
export type NextFree = z.infer<typeof nextFreeSchema>;

export const libraryStatusSchema = z.object({
  available: z.boolean(),
  hint: z.string().optional(),
  counts: z.object({ ofl: z.number().int(), user: z.number().int(), total: z.number().int() }),
  manufacturers: z.number().int(),
});
export type LibraryStatus = z.infer<typeof libraryStatusSchema>;

export const librarySearchSchema = z.object({
  available: z.boolean(),
  hint: z.string().optional(),
  results: z.array(libraryEntrySchema),
});
export type LibrarySearch = z.infer<typeof librarySearchSchema>;
export type LibraryEntry = z.infer<typeof libraryEntrySchema>;

export const libraryManufacturersSchema = z.object({
  available: z.boolean(),
  manufacturers: z.array(z.object({ name: z.string(), count: z.number().int() })),
});

export const libraryFixtureSchema = z.object({
  key: z.string(),
  source: libraryEntrySchema.shape.source,
  profile: fixtureProfileSchema,
  license: z.object({ name: z.string(), attribution: z.string(), url: z.string() }).optional(),
});
export type LibraryFixture = z.infer<typeof libraryFixtureSchema>;

export const importPreviewSchema = z.object({
  profile: fixtureProfileSchema,
  warnings: z.array(z.string()),
  format: z.enum(['gdtf', 'qlcplus', 'ofl', 'native']),
  categories: z.array(z.string()),
});
export type ImportPreview = z.infer<typeof importPreviewSchema>;

export const libraryKeys = {
  all: ['library'] as const,
  status: ['library', 'status'] as const,
  manufacturers: ['library', 'manufacturers'] as const,
  search: (q: string, manufacturer: string) => ['library', 'search', q, manufacturer] as const,
  fixture: (key: string) => ['library', 'fixture', key] as const,
};

export function useProfiles() {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.profiles,
    queryFn: () => client.request('GET', '/profiles', { schema: z.array(fixtureProfileSchema) }),
    retry: false,
  });
}

export function useFixtures() {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.fixtures,
    queryFn: () => client.request('GET', '/fixtures', { schema: z.array(fixtureSchema) }),
    retry: false,
  });
}

export function usePatchMap() {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.patch,
    queryFn: () => client.request('GET', '/patch', { schema: patchMapSchema }),
    retry: false,
  });
}

export function useHistory() {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.history,
    queryFn: () => client.request('GET', '/history', { schema: historySchema }),
    retry: false,
  });
}

export function useNextFree(
  params: { universe: number; footprint: number; count: number },
  enabled = true,
) {
  const client = useClient();
  return useQuery({
    queryKey: [...queryKeys.patch, 'next-free', params.universe, params.footprint, params.count],
    queryFn: () =>
      client.request('GET', '/patch/next-free', { query: params, schema: nextFreeSchema }),
    enabled: enabled && params.footprint >= 1 && params.count >= 1,
    retry: false,
    placeholderData: keepPreviousData,
  });
}

export function useLibraryStatus() {
  const client = useClient();
  return useQuery({
    queryKey: libraryKeys.status,
    queryFn: () => client.request('GET', '/library/status', { schema: libraryStatusSchema }),
    retry: false,
  });
}

export function useLibraryManufacturers() {
  const client = useClient();
  return useQuery({
    queryKey: libraryKeys.manufacturers,
    queryFn: () =>
      client.request('GET', '/library/manufacturers', { schema: libraryManufacturersSchema }),
    retry: false,
    staleTime: 60_000,
  });
}

export function useLibrarySearch(q: string, manufacturer: string, limit = 60) {
  const client = useClient();
  return useQuery({
    queryKey: libraryKeys.search(q, manufacturer),
    queryFn: () =>
      client.request('GET', '/library/search', {
        query: { q, manufacturer: manufacturer || undefined, limit },
        schema: librarySearchSchema,
      }),
    retry: false,
    placeholderData: keepPreviousData,
  });
}

export function useLibraryFixture(key: string | null) {
  const client = useClient();
  return useQuery({
    queryKey: libraryKeys.fixture(key ?? ''),
    queryFn: () =>
      client.request('GET', `/library/fixtures/${encodeURIComponent(key ?? '')}`, {
        schema: libraryFixtureSchema,
      }),
    enabled: key !== null,
    retry: false,
    staleTime: 5 * 60_000,
  });
}

/** Convert an uploaded fixture file to a profile on the server. Nothing is saved. */
export function previewImport(
  client: ReturnType<typeof useClient>,
  file: Blob,
  options: { filename: string; manufacturer?: string },
): Promise<ImportPreview> {
  return client.request('POST', '/library/import', {
    rawBody: file,
    contentType: 'application/octet-stream',
    query: { filename: options.filename, manufacturer: options.manufacturer },
    schema: importPreviewSchema,
    timeoutMs: 60_000,
  });
}

/** Save a profile to the server-wide user library. */
export function saveToUserLibrary(
  client: ReturnType<typeof useClient>,
  profile: FixtureProfile,
): Promise<{ key: string; created: boolean }> {
  return client.request('POST', '/library/user', {
    body: { profile },
    schema: z.object({ key: z.string(), created: z.boolean() }),
  });
}

export function deleteFromUserLibrary(
  client: ReturnType<typeof useClient>,
  key: string,
): Promise<void> {
  return client
    .request('DELETE', `/library/user/${encodeURIComponent(key)}`, { schema: z.unknown() })
    .then(() => undefined);
}
