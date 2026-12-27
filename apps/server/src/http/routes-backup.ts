import { backupStatusSchema } from '@beacon/core';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

export function backupRoutes({ services }: RouteDeps): RouteDef[] {
  return [
    defineRoute({
      method: 'GET',
      path: '/backups',
      summary: 'Scheduled backups',
      description:
        'The last and next backup, what is wrong with the backup folder, and the backups in it. ' +
        'Set them up with the `backup.*` settings; the `backup.run` command makes one now.',
      tags: ['System'],
      auth: { permission: 'system.settings' },
      response: backupStatusSchema,
      handler: () => services.backups.status(),
    }),
  ];
}
