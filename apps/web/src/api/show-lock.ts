import { showLock, showUnlock } from '@beacon/core';
import { queryKeys } from '../lib/changes.js';
import { useStatus } from './queries.js';
import { useCan } from './session.js';
import { useCommand } from './use-command.js';

export interface ShowLockControl {
  /** Is Show Lock on? `false` until the status has loaded. */
  locked: boolean;
  /** The status has not loaded yet. */
  loading: boolean;
  /** May this user toggle the lock (`show.lock`)? */
  canToggle: boolean;
  busy: boolean;
  toggle: () => void;
}

/** Show Lock state and its toggle (SPEC §11.4), shared by the top bar and the Service panel. */
export function useShowLock(): ShowLockControl {
  const can = useCan();
  const status = useStatus();
  const refresh = [queryKeys.status];
  const lock = useCommand(showLock, { invalidate: refresh });
  const unlock = useCommand(showUnlock, { invalidate: refresh });
  const locked = status.data?.showLocked ?? false;
  return {
    locked,
    loading: status.isPending,
    canToggle: can('show.lock'),
    busy: lock.isPending || unlock.isPending,
    toggle: () => (locked ? unlock.mutate({}) : lock.mutate({})),
  };
}
