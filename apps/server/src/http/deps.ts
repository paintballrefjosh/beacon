import type { Actor, ActorSummary, CommandRegistry } from '@beacon/core';
import { summarizeActor } from '@beacon/core';
import type { ErrorCode } from '@beacon/core';
import { BeaconError } from '@beacon/core';
import { recordAudit } from '../commands/audit.js';
import type { ServerContext, Services } from '../services.js';
import { createContext } from '../services.js';

/** What every route module needs. */
export interface RouteDeps {
  services: Services;
  registry: CommandRegistry<ServerContext>;
}

/** Run a command on behalf of an actor and return its output; failures throw `BeaconError`. */
export function executeCommand(
  deps: RouteDeps,
  actor: Actor,
  name: string,
  input: unknown,
  requestId?: string,
  undoGroup?: string,
): Promise<unknown> {
  return deps.registry.execute(
    name,
    input,
    createContext(deps.services, actor, requestId, undoGroup),
  );
}

/**
 * Run an administrative action that is not a registry command (users, tokens, settings), writing
 * an audit row for success and failure alike.
 */
export async function audited<T>(
  services: Services,
  actor: Actor | ActorSummary,
  command: string,
  input: unknown,
  action: () => Promise<T> | T,
): Promise<T> {
  const summary: ActorSummary = 'permissions' in actor ? summarizeActor(actor) : actor;
  const startedAt = services.now();
  try {
    const result = await action();
    recordAudit(services, {
      actor: summary,
      command,
      input,
      ok: true,
      showId: services.system.settings.currentShowId,
      durationMs: services.now() - startedAt,
    });
    return result;
  } catch (error) {
    const code: ErrorCode = BeaconError.is(error) ? error.code : 'INTERNAL';
    recordAudit(services, {
      actor: summary,
      command,
      input,
      ok: false,
      errorCode: code,
      showId: services.system.settings.currentShowId,
      durationMs: services.now() - startedAt,
    });
    throw error;
  }
}
