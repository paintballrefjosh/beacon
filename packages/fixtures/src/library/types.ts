import { PROFILE_SOURCES } from '@beacon/core';
import { z } from 'zod';

export const libraryEntrySchema = z.object({
  /** Globally unique, e.g. `ofl/chauvet-dj/rogue-r2-wash`. */
  key: z.string().min(1),
  source: z.enum(PROFILE_SOURCES),
  manufacturer: z.string().min(1),
  model: z.string().min(1),
  shortName: z.string().optional(),
  categories: z.array(z.string()),
  modes: z.array(
    z.object({
      name: z.string(),
      footprint: z.number().int().min(1),
      /** RDM personality number that selects this mode, when the source data says (OFL). */
      rdmPersonality: z.number().int().min(0).optional(),
    }),
  ),
  rdm: z
    .object({
      manufacturerId: z.number().int().min(0),
      modelId: z.number().int().min(0),
    })
    .optional(),
  /** Where the loader finds the profile (a bundle file path relative to the library root). */
  file: z.string().optional(),
});
export type LibraryIndexEntry = z.infer<typeof libraryEntrySchema>;

export const LIBRARY_INDEX_FORMAT = 'beacon-fixture-index';
export const LIBRARY_BUNDLE_FORMAT = 'beacon-fixture-bundle';

/** `index.json` of a library directory. */
export const libraryIndexFileSchema = z.object({
  format: z.literal(LIBRARY_INDEX_FORMAT),
  version: z.literal(1),
  source: z.enum(PROFILE_SOURCES),
  /** Provenance of the data (upstream repository, pinned commit, ...). */
  upstream: z.record(z.string(), z.string()).optional(),
  entries: z.array(libraryEntrySchema),
});
export type LibraryIndexFile = z.infer<typeof libraryIndexFileSchema>;

/** `profiles/<manufacturer>.json`: all converted profiles of one manufacturer, by library key. */
export const libraryBundleSchema = z.object({
  format: z.literal(LIBRARY_BUNDLE_FORMAT),
  version: z.literal(1),
  profiles: z.record(z.string(), z.unknown()),
});
export type LibraryBundle = z.infer<typeof libraryBundleSchema>;

export interface SearchOptions {
  /** Restrict to a manufacturer (display name, case/diacritics-insensitive). */
  manufacturer?: string;
  /** Restrict to a category such as `Moving Head` (case-insensitive). */
  category?: string;
  /** Restrict to one source: `user` for the saved/imported profiles, `ofl` for the bundled data. */
  source?: 'user' | 'ofl';
  /** Maximum number of results (default 50). */
  limit?: number;
}

export interface ManufacturerInfo {
  name: string;
  count: number;
}
