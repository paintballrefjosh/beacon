import type { z } from 'zod';
import type { Permission } from '../permissions.js';

export const COMMAND_CATEGORIES = [
  'system',
  'show',
  'venue',
  'playback',
  'selection',
  'programmer',
  'recording',
  'patch',
  'rdm',
  'output',
  'admin',
  'layout',
] as const;
export type CommandCategory = (typeof COMMAND_CATEGORIES)[number];

/**
 * Command names are dot-namespaced camelCase segments: `cuelist.go`, `master.grand.set`.
 * The only bare names are the global `undo` and `redo`.
 */
export const COMMAND_NAME_PATTERN = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)*$/;

export interface CommandDefinitionInit<N extends string, I extends z.ZodType, O extends z.ZodType> {
  /** Unique, dot-namespaced, e.g. `cuelist.go`. */
  name: N;
  /** Short human title (UI menus, MCP tool title). */
  title: string;
  /** What it does; used verbatim for OpenAPI and MCP tool descriptions. */
  description: string;
  category: CommandCategory;
  /** The permission an actor needs. */
  permission: Permission;
  /** Whether the server records an inverse patch for undo/redo (data edits only). */
  undoable: boolean;
  input: I;
  output: O;
  /**
   * Affects live DMX output or playback state (GO, masters, programmer-live, channel tests).
   * Blocked by Show Lock for non-UI actors, except playback commands from API tokens and control
   * surfaces (see {@link isBlockedByShowLock}).
   * Default `false`.
   */
  liveOutput?: boolean;
  /**
   * Edits show/venue data or switches shows. Blocked by Show Lock for non-UI actors.
   * Defaults to the value of `undoable`; set explicitly for non-undoable edits such as
   * `show.delete`.
   */
  showEdit?: boolean;
  /**
   * Never blocked by Show Lock, for any actor (the Operator's panic action
   * `playback.restoreHouseLook`, and UI-preference commands). Default `false`.
   */
  showLockExempt?: boolean;
  /**
   * Top-level input fields that hold secrets (PINs, passwords). The audit log records them as
   * `[redacted]`, and they are never part of change events.
   */
  secretInputs?: readonly string[];
  /**
   * Top-level output fields that hold secrets shown once to the caller (a new API token's
   * `secret`). They are never audited or broadcast.
   */
  secretOutputs?: readonly string[];
  /**
   * Whether the command is offered to MCP clients as a generated tool (SPEC §11.2). Default
   * `true`. Set `false` for administration and secret-bearing commands (users, roles, tokens,
   * settings, layouts), for destructive show-level operations (`show.delete`,
   * `snapshot.restore`) and for commands an AI must never run (approving or rejecting its own
   * work). The command stays available over REST and WebSocket.
   */
  mcp?: boolean;
  /** MCP `readOnlyHint`: the command never changes anything. Default `false`. */
  readOnly?: boolean;
  /**
   * MCP `destructiveHint`: the command deletes data or overwrites it in a way that is hard to
   * see coming. Default `false`.
   */
  destructive?: boolean;
  /**
   * MCP `idempotentHint`: repeating the call with the same input has no further effect (set
   * and update commands). Default `false`.
   */
  idempotent?: boolean;
}

/** A command definition: pure data, no handler. Safe to import from the UI, MCP and docs. */
export interface CommandDefinition<
  N extends string = string,
  I extends z.ZodType = z.ZodType,
  O extends z.ZodType = z.ZodType,
> {
  readonly name: N;
  readonly title: string;
  readonly description: string;
  readonly category: CommandCategory;
  readonly permission: Permission;
  readonly undoable: boolean;
  readonly liveOutput: boolean;
  readonly showEdit: boolean;
  readonly showLockExempt: boolean;
  readonly secretInputs: readonly string[];
  readonly secretOutputs: readonly string[];
  readonly mcp: boolean;
  readonly readOnly: boolean;
  readonly destructive: boolean;
  readonly idempotent: boolean;
  readonly input: I;
  readonly output: O;
}

/** Any definition, whatever its schemas. */
export type AnyCommandDefinition = CommandDefinition;

export type CommandInput<D extends AnyCommandDefinition> = z.output<D['input']>;
export type CommandRawInput<D extends AnyCommandDefinition> = z.input<D['input']>;
export type CommandOutput<D extends AnyCommandDefinition> = z.output<D['output']>;

export function defineCommand<N extends string, I extends z.ZodType, O extends z.ZodType>(
  init: CommandDefinitionInit<N, I, O>,
): CommandDefinition<N, I, O> {
  if (!COMMAND_NAME_PATTERN.test(init.name)) {
    throw new Error(
      `Invalid command name "${init.name}": use dot-namespaced camelCase, e.g. "cuelist.go"`,
    );
  }
  return Object.freeze({
    name: init.name,
    title: init.title,
    description: init.description,
    category: init.category,
    permission: init.permission,
    undoable: init.undoable,
    liveOutput: init.liveOutput ?? false,
    showEdit: init.showEdit ?? init.undoable,
    showLockExempt: init.showLockExempt ?? false,
    secretInputs: Object.freeze([...(init.secretInputs ?? [])]),
    secretOutputs: Object.freeze([...(init.secretOutputs ?? [])]),
    mcp: init.mcp ?? true,
    readOnly: init.readOnly ?? false,
    destructive: init.destructive ?? false,
    idempotent: init.idempotent ?? false,
    input: init.input,
    output: init.output,
  });
}
