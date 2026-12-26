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
 *     - control surfaces (`via === 'surface'`) and API tokens (`via === 'api'`, including
 *       Companion) running **playback** commands only: the lock protects the show, it does not
 *       stop the service from being played. AI assistants (`via === 'mcp'`) stay blocked.
 *
 * Commands that are neither `liveOutput` nor `showEdit` (reads, `show.lock`, `show.unlock`,
 * `snapshot.create`, `system.ping`, `app.announce` (an app reconnecting mid-service), the `layout.*` UI-preference commands) are never blocked, so
 * the lock can always be released. Commands flagged `showLockExempt` are never blocked either:
 * `playback.restoreHouseLook`, the Operator's panic action, works for every actor.
 *
 * Administration commands (`user.*`, `role.*`, `token.*`, `settings.update`) are `showEdit`:
 * while the lock is on they are UI-only, so a token (or an AI) cannot create tokens or users
 * mid-service. (Show Lock is enforced for the commands; reading data is never blocked.)
 *
 * Everything else — MCP, and API tokens and surfaces running non-playback commands — is blocked
 * with `SHOW_LOCKED`.
 */
export function isBlockedByShowLock(
  def: Pick<CommandDefinition, 'liveOutput' | 'showEdit' | 'showLockExempt' | 'category'>,
  actor: Pick<Actor, 'kind' | 'via'>,
  showLocked: boolean,
): boolean {
  if (!showLocked) return false;
  if (def.showLockExempt) return false;
  if (!def.liveOutput && !def.showEdit) return false;
  if (actor.kind === 'system') return false;
  if (actor.via === 'ui') return false;
  return actor.via === 'mcp' || def.category !== 'playback';
}
