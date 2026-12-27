import { backupStatusSchema } from '@beacon/core';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '../i18n/format.js';
import { queryKeys } from '../lib/changes.js';
import { useToast } from '../ui/toast.js';
import { useCan, useClient } from './session.js';

const RUNNING_MS = 1000;
const IDLE_MS = 5 * 60_000;

/** The last and next backup, and what is in the backup folder (`system.settings`). */
export function useBackupStatus(enabled = true) {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.backups,
    queryFn: () => client.request('GET', '/backups', { schema: backupStatusSchema }),
    enabled,
    refetchInterval: (query) => (query.state.data?.running ? RUNNING_MS : IDLE_MS),
  });
}

/** Tell an Admin, once, that a scheduled backup failed: nobody looks at the settings for it. */
export function useBackupNotices(): void {
  const { t } = useTranslation();
  const toast = useToast();
  const status = useBackupStatus(useCan()('system.settings')).data;
  const told = useRef<string | null>(null);
  const failure = status?.nextAt ? status.failure : null;
  useEffect(() => {
    if (!failure || told.current === failure.at) return;
    told.current = failure.at;
    toast.push({
      kind: 'warning',
      message: t('backups.failedToast', {
        when: formatDateTime(failure.at),
        problem: t(`backups.problem.${failure.problem}`),
      }),
    });
  }, [failure, t, toast]);
}
