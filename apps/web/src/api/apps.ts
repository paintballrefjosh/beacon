import { appSetDirection, connectedAppSchema } from '@beacon/core';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { z } from 'zod';
import { queryKeys } from '../lib/changes.js';
import { useToast } from '../ui/toast.js';
import { useClient, useTopic } from './session.js';

export { appSetDirection };

/** Programs that offered macros (the slides app), connected or not. */
export function useApps() {
  const client = useClient();
  return useQuery({
    queryKey: queryKeys.apps,
    queryFn: () => client.request('GET', '/apps', { schema: z.array(connectedAppSchema) }),
  });
}

/** Keep the list of apps current, and say so when a cue's macros could not run. */
export function useAppNotices(): void {
  const { t } = useTranslation();
  const toast = useToast();
  const queryClient = useQueryClient();
  useTopic('apps', (event) => {
    if (event.type === 'changed') {
      void queryClient.invalidateQueries({ queryKey: queryKeys.apps });
      return;
    }
    toast.push({
      kind: 'warning',
      message: t('apps.missed', {
        app: event.app,
        macros: event.macros.join(', '),
        cue: [event.cueNumber, event.cueName].filter(Boolean).join(' '),
      }),
    });
  });
}
