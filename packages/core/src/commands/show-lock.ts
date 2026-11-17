import type { Actor } from './actor.js';
import type { CommandDefinition } from './define.js';

/**
 * Show Lock rule (SPEC §3.1, §11.4). A command is blocked iff ALL of:
 *
 *  1. Show Lock is on, and
 *  2. the command touches live output (`liveOutput`) or edits show/venue data (`showEdit`), and
 *  3. the actor is not exempt. Exempt actors are:
 *     - the web UI (`via === 'ui'`; the user's permissions still apply),
 *     - the server itself (`kind === 'system'`),
 *     - trusted control surfaces (`via === 'surface'`) running **playback** commands only
 *       ("Playback from trusted surfaces still works").
 *
 * Commands that are neither `liveOutput` nor `showEdit` (reads, `show.lock`, `show.unlock`,
 * `snapshot.create`, `system.ping`) are never blocked, so the lock can always be released.
 *
 * Everything else — REST/WS clients with API tokens (including Companion), MCP, and surfaces
 * running non-playback commands — is blocked with `SHOW_LOCKED`.
 */
export function isBlockedByShowLock(
  def: Pick<CommandDefinition, 'liveOutput' | 'showEdit' | 'category'>,
  actor: Pick<Actor, 'kind' | 'via'>,
  showLocked: boolean,
): boolean {
  if (!showLocked) return false;
  if (!def.liveOutput && !def.showEdit) return false;
  if (actor.kind === 'system') return false;
  if (actor.via === 'ui') return false;
  if (actor.via === 'surface' && def.category === 'playback') return false;
  return true;
}
