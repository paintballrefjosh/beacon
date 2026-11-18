import { defineCommand } from '@beacon/core';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { errorMessage } from '../lib/errors.js';
import { BRIEF_TOAST_MS, useToast } from '../ui/toast.js';
import { useClient } from './session.js';

/**
 * `playback.restoreHouseLook`: release every cuelist and fire the venue's house cue (SPEC
 * §10.3 "Restore House Look"). It is a playback command, so it is allowed under Show Lock.
 * Defined here until `@beacon/core` exports it; the name, input and output are the server's.
 */
export const playbackRestoreHouseLook = defineCommand({
  name: 'playback.restoreHouseLook',
  title: 'Restore House Look',
  description: 'Release all cuelists and fire the venue house look.',
  category: 'playback',
  permission: 'playback.run',
  undoable: false,
  liveOutput: true,
  input: z.object({}),
  output: z.object({ cuelistId: z.string(), cueId: z.string() }),
});

export interface HouseLookControl {
  restore: () => Promise<boolean>;
  busy: boolean;
}

/** Run Restore House Look; failures (including a server without the command) become a toast. */
export function useRestoreHouseLook(): HouseLookControl {
  const client = useClient();
  const toast = useToast();
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const restore = useCallback(async () => {
    setBusy(true);
    try {
      await client.command(playbackRestoreHouseLook, {});
      toast.push({
        kind: 'success',
        message: t('service.houseRestored'),
        durationMs: BRIEF_TOAST_MS,
      });
      return true;
    } catch (error) {
      toast.push({ kind: 'error', message: errorMessage(t, error) });
      return false;
    } finally {
      setBusy(false);
    }
  }, [client, toast, t]);
  return { restore, busy };
}
