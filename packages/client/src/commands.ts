import { BeaconError } from '@beacon/core';
import type {
  ALL_COMMAND_DEFINITIONS,
  AnyCommandDefinition,
  CommandName,
  CommandOutput,
  CommandRawInput,
} from '@beacon/core';

type AllDefinitions = (typeof ALL_COMMAND_DEFINITIONS)[number];

/** The built-in definition with the given name, e.g. `DefinitionFor<'show.create'>`. */
export type DefinitionFor<N extends CommandName> = Extract<AllDefinitions, { name: N }>;

/** What a caller passes for command `N` (before schema defaults are applied). */
export type InputFor<N extends CommandName> = CommandRawInput<DefinitionFor<N>>;

/** What command `N` returns. */
export type OutputFor<N extends CommandName> = CommandOutput<DefinitionFor<N>>;

/** Anything that can run a command by name and return its raw (unvalidated) output. */
export interface RawCommandRunner {
  rawCommand(name: string, input: unknown): Promise<unknown>;
}

/** Validate a command output against its definition; a mismatch is a server/client skew bug. */
export function parseOutput<D extends AnyCommandDefinition>(
  def: D,
  output: unknown,
): CommandOutput<D> {
  const parsed = def.output.safeParse(output);
  if (!parsed.success) {
    throw BeaconError.internal(`Unexpected response from "${def.name}"`, parsed.error);
  }
  return parsed.data as CommandOutput<D>;
}
