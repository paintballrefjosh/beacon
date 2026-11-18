import { showLock, showUnlock } from '@beacon/core';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '../i18n/format.js';
import { queryKeys } from '../lib/changes.js';
import { useStatus } from './queries.js';
import { useCan } from './session.js';
import { useCommand } from './use-command.js';

export interface ShowLockControl {
  /** Is Show Lock on? `false` until the status has loaded. */
  locked: boolean;
  /** Who turned it on (display name), while locked. */
  lockedBy: string | null;
  /** When it was turned on (ISO timestamp), while locked. */
  lockedAt: string | null;
  /** "Locked by Sarah at 10:32", while locked; for tooltips and the Service panel. */
  lockedSummary: string | null;
  /** The status has not loaded yet. */
  loading: boolean;
  /** May this user toggle the lock (`show.lock`)? */
  canToggle: boolean;
  busy: boolean;
  toggle: () => void;
}

/**
 * Show Lock state and its toggle (SPEC §11.4), shared by the top bar and the Service panel.
 * The state follows `/status`, which `show.changes` events refetch, so it is live in every
 * window and says who locked and when.
 */
export function useShowLock(): ShowLockControl {
  const { t } = useTranslation();
  const can = useCan();
  const status = useStatus();
  const refresh = [queryKeys.status];
  const lock = useCommand(showLock, { invalidate: refresh });
  const unlock = useCommand(showUnlock, { invalidate: refresh });
  const locked = status.data?.showLocked ?? false;
  const info = locked ? status.data?.showLock : undefined;
  const lockedBy = info?.by?.displayName ?? null;
  const lockedAt = info?.at ?? null;
  const lockedSummary =
    lockedBy && lockedAt
      ? t('lock.lockedBy', { name: lockedBy, time: formatDateTime(lockedAt) })
      : lockedBy
        ? t('lock.lockedByName', { name: lockedBy })
        : null;
  return {
    locked,
    lockedBy,
    lockedAt,
    lockedSummary,
    loading: status.isPending,
    canToggle: can('show.lock'),
    busy: lock.isPending || unlock.isPending,
    toggle: () => (locked ? unlock.mutate({}) : lock.mutate({})),
  };
}
