import { join } from 'node:path';
import {
  BeaconError,
  ALL_COMMAND_DEFINITIONS,
  CommandRegistry,
  outputSetChannelTest,
  showCreate,
  showDelete,
  showDuplicate,
  showLock,
  showOpen,
  showRename,
  showUnlock,
  snapshotCreate,
  snapshotDelete,
  snapshotRestore,
  summarizeActor,
  systemPing,
  venueCreate,
  venueDelete,
  venueRename,
  venueSetHouseLook,
} from '@beacon/core';
import type { AnyCommandDefinition, CommandRegistryOptions } from '@beacon/core';
import { seedShowHouseLook } from '../catalog/house-look.js';
import { snapshotSourceOf } from '../catalog/restore-points.js';
import type { ServerContext } from '../services.js';
import { registerAdminHandlers } from './handlers-admin.js';
import { registerCueHandlers } from './handlers-cues.js';
import { registerHardwareHandlers } from './handlers-hardware.js';
import { registerLimitHandlers } from './handlers-limits.js';
import { registerLayoutHandlers } from './handlers-layout.js';
import { registerPlanHandlers } from './handlers-plan.js';
import { registerRoomHandlers } from './handlers-room.js';
import { registerMvrHandlers } from './handlers-mvr.js';
import { registerPartsHandlers } from './handlers-parts.js';
import { registerSceneHandlers } from './handlers-scene.js';
import { registerPlaybackHandlers } from './handlers-playback.js';
import { registerRecordHandlers } from './handlers-record.js';
import { registerReviewHandlers } from './handlers-review.js';
import { registerProgramHandlers } from './handlers-program.js';
import { registerRigHandlers } from './handlers-rig.js';
import { registerUndoHandlers } from './handlers-undo.js';
import { registerSurfaceHandlers } from './handlers-surface.js';
import { registerPcoHandlers } from '../integrations/pco/handlers.js';
import { registerAppHandlers } from '../integrations/apps/apps-commands.js';
import { registerProPresenterHandlers } from '../integrations/propresenter/handlers.js';
import { registerTimecodeHandlers } from './handlers-timecode.js';

/** Bind every command the M1 server can actually perform. */
export function registerHandlers(registry: CommandRegistry<ServerContext>): void {
  registry.register(systemPing, (input, ctx) => ({
    pong: true as const,
    ...(input.echo !== undefined ? { echo: input.echo } : {}),
    serverTime: new Date(ctx.services.now()).toISOString(),
  }));

  registerRigHandlers(registry);
  registerPlanHandlers(registry);
  registerRoomHandlers(registry);
  registerSceneHandlers(registry);
  registerMvrHandlers(registry);
  registerPartsHandlers(registry);
  registerProgramHandlers(registry);
  registerLimitHandlers(registry);
  registerCueHandlers(registry);
  registerPlaybackHandlers(registry);
  registerRecordHandlers(registry);
  registerReviewHandlers(registry);
  registerUndoHandlers(registry);
  registerAdminHandlers(registry);
  registerLayoutHandlers(registry);
  registerHardwareHandlers(registry);
  registerSurfaceHandlers(registry);
  registerPcoHandlers(registry);
  registerProPresenterHandlers(registry);
  registerAppHandlers(registry);
  registerTimecodeHandlers(registry);

  // ---- venues ------------------------------------------------------------------------------

  registry.register(venueCreate, (input, { services }) =>
    services.catalog.venues.create({
      name: input.name,
      notes: input.notes,
      createHouseLook:
        input.createHouseLook ?? services.system.settings.get('venue.createHouseLook'),
      captions: input.captions,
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
    // The `settings` change this emits makes the program service compile the show for the engine.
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
    const open = services.system.settings.currentShowId === show.id;
    if (open) {
      if (!input.force) {
        throw BeaconError.conflict(
          'The open show cannot be deleted. Open another show first, or delete it with force: true ' +
            '(which releases playback and closes it).',
          { showId: show.id },
        );
      }
      // Close the show first: stop everything it is playing and unload its program (setting
      // `currentShowId` to null makes the program service compile the empty program; the
      // `show.changes` event for that is published by the changes middleware).
      services.engine.releaseAll(0);
      services.system.settings.set('currentShowId', null);
    }
    services.catalog.shows.delete(show.id);
    return { showId: show.id, deleted: true as const, ...(open ? { closed: true } : {}) };
  });

  registry.register(snapshotCreate, async (input, { services }) => {
    const showId = services.system.settings.currentShowId;
    if (!showId) throw BeaconError.conflict('No show is open');
    return services.catalog.snapshots.create(
      snapshotSourceOf(services.catalog, showId),
      input.name,
      'manual',
    );
  });

  registry.register(snapshotRestore, async (input, { services }) => {
    const { catalog } = services;
    const snapshot = catalog.snapshots.require(input.snapshotId);
    const show = catalog.shows.require(snapshot.showId);
    const source = join(catalog.snapshots.directory(snapshot.id), 'show.sqlite');
    // Safety net first: restoring can itself be reverted by restoring this snapshot.
    const safetySnapshot = await catalog.snapshots.create(
      snapshotSourceOf(catalog, show.id),
      `Before restoring "${snapshot.name}"`,
      'auto',
      'restore',
    );
    const restored = catalog.shows.restore(show.id, source);
    // Histories hold documents of the replaced data; they cannot be applied to the restored show.
    services.undo.clearShow(show.id);
    return { show: restored, snapshot, safetySnapshot };
  });

  registry.register(snapshotDelete, (input, { services }) => {
    const { snapshots } = services.catalog;
    const snapshotIds = [...new Set(input.snapshotIds)].filter((id) => snapshots.get(id));
    for (const id of snapshotIds) snapshots.delete(id);
    return { snapshotIds };
  });

  // ---- Show Lock ---------------------------------------------------------------------------

  registry.register(showLock, (_input, { actor, services }) => {
    const { settings } = services.system;
    // Turning Show Lock on is when a service starts: keep a restore point of how it began.
    if (!settings.get('showLock')) services.restorePoints.noteShowLock();
    // Locking an already locked show keeps the original "locked by".
    const info = settings.get('showLock')
      ? settings.get('showLockedBy')
      : { by: summarizeActor(actor), at: new Date(services.now()).toISOString() };
    settings.set('showLock', true);
    settings.set('showLockedBy', info);
    return { locked: true, lockedBy: info?.by ?? null, lockedAt: info?.at ?? null };
  });

  registry.register(showUnlock, (_input, { actor, services }) => {
    // An AI client must not be able to lift the lock that exists to restrain it.
    if (actor.via === 'mcp') {
      throw BeaconError.forbidden(
        'Show Lock cannot be released by an MCP client: unlock it from the UI, a control surface or the REST API',
      );
    }
    services.system.settings.set('showLock', false);
    services.system.settings.set('showLockedBy', null);
    return { locked: false, lockedBy: null, lockedAt: null };
  });

  // ---- output & masters --------------------------------------------------------------------

  registry.register(outputSetChannelTest, (input, { services }) => {
    services.engine.setChannel(input.universe, input.channel, input.value);
    return { universe: input.universe, channel: input.channel, value: input.value };
  });
}

/** Build a registry with every M1 handler bound. Middleware is added by the caller. */
export function createRegistry(
  options?: CommandRegistryOptions<ServerContext>,
): CommandRegistry<ServerContext> {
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
