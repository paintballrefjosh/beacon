import type { Actor, CommandContext } from '@beacon/core';
import type { ArtNetNode, DiscoverArtNetOptions, Ipv4Interface } from '@beacon/protocols';
import type { FastifyBaseLogger } from 'fastify';
import type { AuthService } from './auth/auth-service.js';
import type { Catalog } from './catalog/catalog.js';
import type { EngineFacade } from './engine/facade.js';
import type { ChangeEmitter, EventBus } from './events/bus.js';
import type { SystemDb } from './system/system-db.js';

/** Live master state the engine facade does not expose back (it is write-only). */
export interface LiveState {
  grandMaster: number;
  blackout: boolean;
}

/**
 * Host network access, injectable so tests never touch the real network (Art-Net discovery
 * broadcasts) and the output API can be exercised with known interfaces.
 */
export interface NetworkServices {
  listInterfaces(): Ipv4Interface[];
  discoverArtNetNodes(options: DiscoverArtNetOptions): Promise<ArtNetNode[]>;
}

/** Everything handlers, routes and the WebSocket hub share. */
export interface Services {
  dataDir: string;
  system: SystemDb;
  catalog: Catalog;
  auth: AuthService;
  engine: EngineFacade;
  network: NetworkServices;
  bus: EventBus;
  changes: ChangeEmitter;
  live: LiveState;
  logger: FastifyBaseLogger;
  now: () => number;
}

/** The registry's per-call context (`CommandRegistry<ServerContext>`). */
export interface ServerContext extends CommandContext {
  services: Services;
}

/** Build the context for one command call: reads Show Lock and the open show once, up front. */
export function createContext(services: Services, actor: Actor, requestId?: string): ServerContext {
  const ctx: ServerContext = {
    actor,
    services,
    showLocked: services.system.settings.showLocked,
    showId: services.system.settings.currentShowId,
  };
  if (requestId !== undefined) ctx.requestId = requestId;
  return ctx;
}
