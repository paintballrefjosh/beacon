import { cueRemoveEffect, cueSetEffect } from '@beacon/core';
import type {
  EffectInstance,
  EffectTemplateDraft,
  FixtureId,
  effectTemplateSchema,
} from '@beacon/core';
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
import type { EditTarget } from './edit-target.js';
import { useProgramAction } from './program.js';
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

/** How an effect is changed: which one that plays, and for which of its fixtures. */
export interface EffectEdit {
  /** The id of the playing effect to change (`presetId:effectId` for one a preset gives). */
  replaces?: string | undefined;
  /** Change it for these fixtures only; the rest keep it as it was. */
  fixtureIds?: readonly string[] | undefined;
}

/**
 * Change the effects of the edit target (SPEC §5.4): Live, or the one selected cue, which does
 * not have to be running. Failures toast; `set` resolves to the effect as stored.
 */
export function useTargetEffectActions(target: Pick<EditTarget, 'kind' | 'cueId'>) {
  const live = useLiveCommand();
  const program = useProgramAction();
  const queryClient = useQueryClient();
  const cueId = target.kind === 'cue' ? target.cueId : null;
  const isLive = target.kind === 'live';
  const set = useCallback(
    async (effect: EffectInstance, edit: EffectEdit = {}): Promise<EffectInstance | undefined> => {
      const how = {
        ...(edit.replaces !== undefined ? { replaces: edit.replaces } : {}),
        ...(edit.fixtureIds ? { fixtureIds: edit.fixtureIds as FixtureId[] } : {}),
      };
      if (cueId !== null) return (await program(cueSetEffect, { cueId, effect, ...how }))?.effect;
      if (!isLive) return undefined;
      const result = await live(programmerSetEffect, { effect, ...how });
      await queryClient.invalidateQueries({ queryKey: liveKeys.programmer });
      return result?.effect;
    },
    [cueId, isLive, live, program, queryClient],
  );
  const remove = useCallback(
    async (effectId: string, fixtureIds?: readonly string[]): Promise<boolean> => {
      const how = fixtureIds ? { fixtureIds: fixtureIds as FixtureId[] } : {};
      if (cueId !== null) {
        return (await program(cueRemoveEffect, { cueId, effectId, ...how })) !== undefined;
      }
      if (!isLive) return false;
      const result = await live(programmerRemoveEffect, { effectId, ...how });
      await queryClient.invalidateQueries({ queryKey: liveKeys.programmer });
      return result !== undefined;
    },
    [cueId, isLive, live, program, queryClient],
  );
  return { set, remove };
}
