import {
  cuelistRecordSchema,
  cuelistWithCuesSchema,
  groupSchema,
  presetCategorySchema,
  presetSchema,
} from '@beacon/core';
import type { AnyCommandDefinition, CommandOutput, CommandRawInput } from '@beacon/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { cuelistKey, queryKeys } from '../lib/changes.js';
import { errorMessage } from '../lib/errors.js';
import { unlinkNote } from '../lib/unlink-note.js';
import { useToast } from '../ui/toast.js';
import { reviewedCueRecordSchema } from './review-model.js';
import { retry } from './rig-queries.js';
import { useClient } from './session.js';

// Read models of the programming routes (apps/server: routes-program).

/** A cuelist in the listing: its settings and how many cues it has. */
export const cuelistListItemSchema = cuelistRecordSchema.extend({
  cueCount: z.number().int().min(0),
});
export type CuelistListItem = z.infer<typeof cuelistListItemSchema>;

const cuelistWithCuesListSchema = cuelistListItemSchema.extend({
  cues: z.array(reviewedCueRecordSchema),
});

/** A cuelist with its cues, each with its AI review state when it has one. */
const cuelistWithReviewedCuesSchema = cuelistWithCuesSchema.extend({
  cues: z.array(reviewedCueRecordSchema),
});
export type CuelistListWithCues = z.infer<typeof cuelistWithCuesListSchema>;

/** Groups of the open show's venue, ordered by number. */
export function useGroups() {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.groups,
    queryFn: () => client.request('GET', '/groups', { schema: z.array(groupSchema) }),
    retry,
  });
}

/** Venue and show presets, ordered by category and number. */
export function usePresets() {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.presets,
    queryFn: () => client.request('GET', '/presets', { schema: z.array(presetSchema) }),
    retry,
  });
}

/** The open show's preset categories in display order. */
export function usePresetCategories() {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.presetCategories,
    queryFn: () =>
      client.request('GET', '/preset-categories', { schema: z.array(presetCategorySchema) }),
    retry,
  });
}

/** Cuelists of the open show with their cue counts. */
export function useCuelists() {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.cuelistList,
    queryFn: () => client.request('GET', '/cuelists', { schema: z.array(cuelistListItemSchema) }),
    retry,
  });
}

/** Every cuelist with its cues (used to count preset references before a delete). */
export function useCuelistsWithCues(enabled = true) {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.cuelistsWithCues,
    queryFn: () =>
      client.request('GET', '/cuelists', {
        query: { include: 'cues' },
        schema: z.array(cuelistWithCuesListSchema),
      }),
    enabled,
    retry,
  });
}

/** One cuelist with all its cues, ordered by cue number. */
export function useCuelist(cuelistId: string | null) {
  const client = useClient();
  return useQuery({
    queryKey: cuelistKey(cuelistId ?? ''),
    queryFn: () =>
      client.request('GET', `/cuelists/${encodeURIComponent(cuelistId ?? '')}`, {
        schema: cuelistWithReviewedCuesSchema,
      }),
    enabled: cuelistId !== null,
    retry,
  });
}

const PROGRAM_KEYS = [
  queryKeys.groups,
  queryKeys.presets,
  queryKeys.presetCategories,
  queryKeys.cuelists,
  queryKeys.history,
];

/**
 * Run a programming command (groups, presets, cuelists, cues, undo) and wait until the cached
 * lists have been refetched, so tables never flash a stale value after an edit. Errors propagate
 * to the caller, which shows them next to the control that caused them.
 */
export function useProgramRun() {
  const client = useClient();
  const queryClient = useQueryClient();
  const toast = useToast();
  const { t } = useTranslation();
  return useCallback(
    async <D extends AnyCommandDefinition>(
      def: D,
      input: CommandRawInput<D>,
    ): Promise<CommandOutput<D>> => {
      const output = await client.command(def, input);
      const note = unlinkNote(t, output);
      if (note) toast.push({ message: note });
      // The AI review list follows without holding the caller back.
      void queryClient.invalidateQueries({ queryKey: queryKeys.reviews });
      await Promise.all(
        PROGRAM_KEYS.map((key) => queryClient.invalidateQueries({ queryKey: key })),
      );
      return output;
    },
    [client, queryClient, toast, t],
  );
}

/** Like {@link useProgramRun} but failures become an error toast and resolve to `undefined`. */
export function useProgramAction() {
  const run = useProgramRun();
  const toast = useToast();
  const { t } = useTranslation();
  return useCallback(
    async <D extends AnyCommandDefinition>(
      def: D,
      input: CommandRawInput<D>,
    ): Promise<CommandOutput<D> | undefined> => {
      try {
        return await run(def, input);
      } catch (error) {
        toast.push({ kind: 'error', message: errorMessage(t, error) });
        return undefined;
      }
    },
    [run, toast, t],
  );
}
