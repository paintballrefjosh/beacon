import type { EffectTemplateDraft, effectTemplateSchema } from '@beacon/core';
import type { z } from 'zod';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';
import { queryKeys } from '../lib/changes.js';
import {
  effectCreate,
  effectDelete,
  effectLibrarySchema,
  effectUpdate,
  programmerClearEffects,
  programmerRemoveEffect,
  programmerSetEffect,
} from './effects-contract.js';
import type { EffectLibraryEntry } from './effects-contract.js';
import { useCommand } from './use-command.js';
import { liveKeys } from './live-feed.js';
import { useLiveCommand } from './live-command.js';
import { retry } from './rig-queries.js';
import { useClient } from './session.js';

/** The effect library (`GET /effects`): saved effects to apply to any selection. */
export function useEffectLibrary() {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.effects,
    queryFn: () => client.request('GET', '/effects', { schema: effectLibrarySchema }),
    retry,
  });
}

/** Save, rename and delete library effects. Failures toast; the library list refetches. */
/** An effect as the programmer accepts it (targets may be empty: the selection). */
export type EffectTemplateInput = z.input<typeof effectTemplateSchema>;

export function useEffectLibraryActions() {
  const options = { invalidate: [queryKeys.effects, queryKeys.history] } as const;
  const create = useCommand(effectCreate, options);
  const update = useCommand(effectUpdate, options);
  const remove = useCommand(effectDelete, options);
  return {
    create: (name: string, effect: EffectTemplateDraft) => create.mutateAsync({ name, effect }),
    rename: (entry: EffectLibraryEntry, name: string) =>
      update.mutateAsync({ effectId: entry.id, patch: { name } }),
    remove: (entry: EffectLibraryEntry) => remove.mutateAsync({ effectId: entry.id }),
    busy: create.isPending || update.isPending || remove.isPending,
  };
}

/**
 * The programmer's effects (`programmer.setEffect` / `removeEffect` / `clearEffects`). Each
 * resolves to whether the server accepted it (failures are toasted) and refreshes the cached
 * programmer buffer, so the list is right even before the `programmer` event arrives.
 */
export function useProgrammerEffectActions() {
  const run = useLiveCommand();
  const queryClient = useQueryClient();
  const refresh = useCallback(
    () => queryClient.invalidateQueries({ queryKey: liveKeys.programmer }),
    [queryClient],
  );
  const apply = useCallback(
    async (effect: EffectTemplateInput): Promise<boolean> => {
      const result = await run(programmerSetEffect, { effect });
      await refresh();
      return result !== undefined;
    },
    [run, refresh],
  );
  const remove = useCallback(
    async (effectId: string): Promise<boolean> => {
      const result = await run(programmerRemoveEffect, { effectId });
      await refresh();
      return result !== undefined;
    },
    [run, refresh],
  );
  const clear = useCallback(async (): Promise<boolean> => {
    const result = await run(programmerClearEffects, {});
    await refresh();
    return result !== undefined;
  }, [run, refresh]);
  return { apply, remove, clear };
}
