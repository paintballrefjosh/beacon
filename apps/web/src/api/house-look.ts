import { playbackRestoreHouseLook } from '@beacon/core';
import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../lib/errors.js';
import { BRIEF_TOAST_MS, useToast } from '../ui/toast.js';
import { useClient } from './session.js';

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
