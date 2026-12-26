import { BeaconError, appAnnounce, appSetDirection, connectedAppSchema } from '@beacon/core';
import type { CommandMiddleware, CommandRegistry } from '@beacon/core';
import { z } from 'zod';
import type { RouteDeps } from '../../http/deps.js';
import { defineRoute } from '../../http/route.js';
import type { RouteDef } from '../../http/route.js';
import type { ServerContext } from '../../services.js';

export function registerAppHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(appAnnounce, (input, { actor, services }) =>
    services.apps.announce(actor, input.macros),
  );
  registry.register(appSetDirection, (input, { services }) =>
    services.apps.setDirection(input.appId, input.direction),
  );
}

/** Refuses playback from an app that Beacon is set not to receive from. */
export function appsMiddleware(): CommandMiddleware<ServerContext> {
  return {
    name: 'apps',
    before({ def, ctx }) {
      if (def.category !== 'playback' || ctx.services.apps.mayPlay(ctx.actor)) return;
      throw BeaconError.forbidden(
        `Beacon is set not to receive from "${ctx.actor.displayName}" (Setup, Integrations, Apps)`,
      );
    },
  };
}

export function appRoutes({ services }: RouteDeps): RouteDef[] {
  return [
    defineRoute({
      method: 'GET',
      path: '/apps',
      summary: 'Connected apps',
      description:
        'Programs that offered macros with `app.announce`, whether they are connected, and which ' +
        'way Beacon works with them (`app.setDirection`). Changes are pushed on the `apps` ' +
        'WebSocket topic.',
      tags: ['Integrations'],
      auth: { permission: 'show.view' },
      response: z.array(connectedAppSchema),
      handler: () => services.apps.list(),
    }),
  ];
}
