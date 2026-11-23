import { fixtureAdd, fixturePatch } from '@beacon/core';
import type { FixtureProfile } from '@beacon/core';
import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { libraryFixtureSchema, useProfiles } from '../api/rig.js';
import { useClient } from '../api/session.js';
import { useRigRun } from '../api/use-rig-run.js';
import { defaultNameTemplate } from '../lib/add-fixtures.js';
import { describeError } from '../lib/command-errors.js';
import type { PatchDragPayload } from '../lib/patch-dnd.js';
import type { PatchRow } from '../lib/patch-rows.js';
import { clampStart } from '../lib/patch-universe.js';
import { fixtureSelection } from '../state/selection.js';
import { useToast } from '../ui/toast.js';
import { venueProfileFor } from './add-fixtures-run.js';

/**
 * Handle something dropped on an address of the universe grid: a Library type becomes one new
 * fixture patched there, an unpatched fixture is patched there. Resolves to a refusal message to
 * show, or `null` when it worked.
 */
export function usePatchDrop(rows: readonly PatchRow[]) {
  const { t } = useTranslation();
  const run = useRigRun();
  const client = useClient();
  const toast = useToast();
  const profiles = useProfiles();

  return useCallback(
    async (
      payload: PatchDragPayload,
      universe: number,
      address: number,
    ): Promise<string | null> => {
      try {
        if (payload.kind === 'fixture') {
          const row = rows.find((r) => r.id === payload.id);
          if (!row) return null;
          await run(fixturePatch, {
            assignments: [
              { id: row.id, universe, address: clampStart(address, Math.max(1, row.footprint)) },
            ],
            allowOverlap: false,
          });
          return null;
        }
        const fromLibrary = payload.choice.kind === 'library';
        let profile: FixtureProfile | undefined;
        if (payload.choice.kind === 'library') {
          const key = payload.choice.key;
          profile = (
            await client.request('GET', `/library/fixtures/${encodeURIComponent(key)}`, {
              schema: libraryFixtureSchema,
            })
          ).profile;
        } else {
          const id = payload.choice.profileId;
          profile = profiles.data?.find((p) => p.id === id);
        }
        if (!profile) return t('errors.loadFailed');
        const modeIndex = Math.min(payload.modeIndex, profile.modes.length - 1);
        const mode = profile.modes[modeIndex];
        if (!mode) return t('errors.loadFailed');
        const target = await venueProfileFor(run, profile, modeIndex, fromLibrary);
        const result = await run(fixtureAdd, {
          profileId: target.profileId,
          modeId: target.modeId,
          count: 1,
          name: defaultNameTemplate(profile.shortName),
          universe,
          startAddress: clampStart(address, mode.footprint),
          allowOverlap: false,
        });
        fixtureSelection.set(result.fixtures.map((f) => f.id));
        toast.push({ kind: 'success', message: t('addFixtures.added', { count: 1 }) });
        return null;
      } catch (error) {
        const described = describeError(t, error);
        return [described.message, ...described.details].join(' ');
      }
    },
    [client, profiles.data, rows, run, t, toast],
  );
}
