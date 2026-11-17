import { join } from 'node:path';
import {
  BeaconError,
  ALL_COMMAND_DEFINITIONS,
  CommandRegistry,
  masterBlackoutToggle,
  masterGrandSet,
  outputSetChannelTest,
  showCreate,
  showDelete,
  showDuplicate,
  showLock,
  showOpen,
  showRename,
  showUnlock,
  snapshotCreate,
  snapshotRestore,
  systemPing,
  venueCreate,
  venueDelete,
  venueRename,
  venueSetHouseLook,
} from '@beacon/core';
import type { AnyCommandDefinition, CommandRegistryOptions } from '@beacon/core';
import { seedShowHouseLook } from '../catalog/house-look.js';
import type { ServerContext } from '../services.js';
import { registerCueHandlers } from './handlers-cues.js';
import { registerPlanHandlers } from './handlers-plan.js';
import { registerProgramHandlers } from './handlers-program.js';
import { registerRigHandlers } from './handlers-rig.js';
import { registerUndoHandlers } from './handlers-undo.js';

/** Bind every command the M1 server can actually perform. */
export function registerHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(systemPing, (input, ctx) => ({
    pong: true as const,
    ...(input.echo !== undefined ? { echo: input.echo } : {}),
    serverTime: new Date(ctx.services.now()).toISOString(),
  }));

  registerRigHandlers(registry);
  registerPlanHandlers(registry);
  registerProgramHandlers(registry);
  registerCueHandlers(registry);
  registerUndoHandlers(registry);

  // ---- venues ------------------------------------------------------------------------------

  registry.register(venueCreate, (input, { services }) =>
    services.catalog.venues.create({
      name: input.name,
      notes: input.notes,
      createHouseLook:
        input.createHouseLook ?? services.system.settings.get('venue.createHouseLook'),
    }),
  );

  registry.register(venueRename, (input, { services }) =>
    services.catalog.venues.rename(input.venueId, input.name),
  );

  registry.register(venueSetHouseLook, (input, { services }) =>
    services.catalog.venues.setHouseLook(input.venueId, input.houseLook),
  );

  registry.register(venueDelete, (input, { services }) => {
    const venue = services.catalog.venues.require(input.venueId);
    const users = services.catalog.shows.listForVenue(venue.id);
    if (users.length > 0) {
      throw BeaconError.conflict(
        `Venue "${venue.name}" is still used by ${users.length} show${users.length === 1 ? '' : 's'}`,
        { showIds: users.map((show) => show.id) },
      );
    }
    services.catalog.venues.delete(venue.id);
    return { venueId: venue.id, deleted: true as const };
  });

  // ---- shows -------------------------------------------------------------------------------

  registry.register(showCreate, (input, { services }) => {
    const venue = services.catalog.venues.require(input.venueId);
    const show = services.catalog.shows.create({
      name: input.name,
      venueId: input.venueId,
      description: input.description,
    });
    seedShowHouseLook(
      services.catalog.venues.handle(venue.id),
      services.catalog.shows.handle(show.id),
      venue,
    );
    return show;
  });

  registry.register(showOpen, (input, { services }) => {
    const show = services.catalog.shows.require(input.showId);
    if (!services.catalog.venues.exists(show.venueId)) {
      throw BeaconError.conflict(`The venue for show "${show.name}" is missing`, {
        venueId: show.venueId,
      });
    }
    // M1 only records which show is open; loading it into the engine arrives with the engine.
    services.system.settings.set('currentShowId', show.id);
    return show;
  });

  registry.register(showRename, (input, { services }) =>
    services.catalog.shows.rename(input.showId, input.name),
  );

  registry.register(showDuplicate, async (input, { services }) => {
    const source = services.catalog.shows.require(input.showId);
    return services.catalog.shows.duplicate(source.id, input.name ?? `${source.name} (copy)`);
  });

  registry.register(showDelete, (input, { services }) => {
    const show = services.catalog.shows.require(input.showId);
    if (services.system.settings.currentShowId === show.id) {
      throw BeaconError.conflict('The open show cannot be deleted. Open another show first.', {
        showId: show.id,
      });
    }
    services.catalog.shows.delete(show.id);
    return { showId: show.id, deleted: true as const };
  });

  registry.register(snapshotCreate, async (input, { services }) => {
    const showId = services.system.settings.currentShowId;
    if (!showId) throw BeaconError.conflict('No show is open');
    const show = services.catalog.shows.require(showId);
    const venue = services.catalog.venues.require(show.venueId);
    return services.catalog.snapshots.create(
      {
        show: {
          id: show.id,
          name: show.name,
          venueId: venue.id,
          db: services.catalog.shows.handle(show.id),
        },
        venue: { id: venue.id, name: venue.name, db: services.catalog.venues.handle(venue.id) },
      },
      input.name,
      'manual',
    );
  });

  registry.register(snapshotRestore, async (input, { services }) => {
    const { catalog } = services;
    const snapshot = catalog.snapshots.require(input.snapshotId);
    const show = catalog.shows.require(snapshot.showId);
    const venue = catalog.venues.require(show.venueId);
    const source = join(catalog.snapshots.directory(snapshot.id), 'show.sqlite');
    // Safety net first: restoring can itself be reverted by restoring this snapshot.
    const safetySnapshot = await catalog.snapshots.create(
      {
        show: {
          id: show.id,
          name: show.name,
          venueId: venue.id,
          db: catalog.shows.handle(show.id),
        },
        venue: { id: venue.id, name: venue.name, db: catalog.venues.handle(venue.id) },
      },
      `Before restoring "${snapshot.name}"`,
      'auto',
    );
    const restored = catalog.shows.restore(show.id, source);
    // Histories hold documents of the replaced data; they cannot be applied to the restored show.
    services.undo.clearShow(show.id);
    return { show: restored, snapshot, safetySnapshot };
  });

  // ---- Show Lock ---------------------------------------------------------------------------

  registry.register(showLock, (_input, { services }) => {
    services.system.settings.set('showLock', true);
    return { locked: true };
  });

  registry.register(showUnlock, (_input, { services }) => {
    services.system.settings.set('showLock', false);
    return { locked: false };
  });

  // ---- output & masters --------------------------------------------------------------------

  registry.register(outputSetChannelTest, (input, { services }) => {
    services.engine.setChannel(input.universe, input.channel, input.value);
    return { universe: input.universe, channel: input.channel, value: input.value };
  });

  registry.register(masterGrandSet, (input, { services }) => {
    services.engine.setGrandMaster(input.level);
    services.live.grandMaster = input.level;
    return { level: input.level };
  });

  registry.register(masterBlackoutToggle, (input, { services }) => {
    const on = input.on ?? !services.live.blackout;
    services.engine.setBlackout(on);
    services.live.blackout = on;
    return { blackout: on };
  });
}

/** Build a registry with every M1 handler bound. Middleware is added by the caller. */
export function createRegistry(options?: CommandRegistryOptions): CommandRegistry<ServerContext> {
  const registry = new CommandRegistry<ServerContext>(options);
  registerHandlers(registry);
  return registry;
}

/** Core definitions that have no handler yet (logged at startup). */
export function missingDefinitions(
  registry: CommandRegistry<ServerContext>,
): AnyCommandDefinition[] {
  return registry.missing(ALL_COMMAND_DEFINITIONS);
}
