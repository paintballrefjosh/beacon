import { z } from 'zod';
import { permissionSchema, roleSchema } from '../permissions.js';
import type { Permission, Role } from '../permissions.js';

export const ACTOR_KINDS = ['user', 'token', 'surface', 'system'] as const;
/** The channel a command arrived through. */
export const ACTOR_VIA = ['ui', 'api', 'mcp', 'surface'] as const;

/**
 * Who is running a command.
 *
 * - `kind`: what authenticated — a logged-in `user`, an API/MCP `token`, a configured control
 *   `surface` (MIDI/OSC/DMX-in binding), or the server itself (`system`: scheduled snapshots,
 *   startup restore).
 * - `via`: the entry point. `ui` is the Beacon web UI (a `user` session); `api` is REST/WS with
 *   a token or session from a non-UI client (Companion, scripts); `mcp` is an AI client;
 *   `surface` is hardware/OSC bindings.
 * - `permissions`: the **effective** permission list, resolved once by the server at
 *   authentication time (role defaults + admin overrides, or a token's custom set). The
 *   registry trusts this list; it never re-derives it.
 * - `role`: informational (and used for undo/audit grouping); `null` for system actors and
 *   tokens with a purely custom permission set.
 *
 * Undo and audit are keyed by `id` (per user, per token).
 */
export interface Actor {
  kind: (typeof ACTOR_KINDS)[number];
  id: string;
  displayName: string;
  role: Role | null;
  permissions: readonly Permission[];
  via: (typeof ACTOR_VIA)[number];
}

export const actorSchema = z.object({
  kind: z.enum(ACTOR_KINDS),
  id: z.string().min(1),
  displayName: z.string().min(1),
  role: roleSchema.nullable(),
  permissions: z.array(permissionSchema),
  via: z.enum(ACTOR_VIA),
});

/** The public part of an actor, safe to broadcast in events and store in the audit log. */
export const actorSummarySchema = z.object({
  kind: z.enum(ACTOR_KINDS),
  id: z.string().min(1),
  displayName: z.string().min(1),
  via: z.enum(ACTOR_VIA),
});
export type ActorSummary = z.infer<typeof actorSummarySchema>;

export function summarizeActor(actor: Actor): ActorSummary {
  return { kind: actor.kind, id: actor.id, displayName: actor.displayName, via: actor.via };
}
