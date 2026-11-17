import { systemCommands } from './definitions/system.js';
import { showCommands } from './definitions/show.js';
import { venueCommands } from './definitions/venue.js';
import { outputCommands } from './definitions/output.js';
import { playbackCommands } from './definitions/playback.js';
import { profileCommands } from './definitions/profile.js';
import { fixtureCommands } from './definitions/fixture.js';
import type { AnyCommandDefinition } from './define.js';

export * from './actor.js';
export * from './define.js';
export * from './json-schema.js';
export * from './registry.js';
export * from './show-lock.js';
export * from './definitions/system.js';
export * from './definitions/show.js';
export * from './definitions/venue.js';
export * from './definitions/output.js';
export * from './definitions/playback.js';
export * from './definitions/profile.js';
export * from './definitions/fixture.js';

/** Every command definition shipped by `@beacon/core` (no handlers). */
export const ALL_COMMAND_DEFINITIONS = [
  ...systemCommands,
  ...showCommands,
  ...venueCommands,
  ...outputCommands,
  ...playbackCommands,
  ...profileCommands,
  ...fixtureCommands,
] as const;

export type CommandName = (typeof ALL_COMMAND_DEFINITIONS)[number]['name'];

const BY_NAME: ReadonlyMap<string, AnyCommandDefinition> = new Map(
  ALL_COMMAND_DEFINITIONS.map((def) => [def.name, def]),
);

/** Look up a built-in definition by name. */
export function getCommandDefinition(name: string): AnyCommandDefinition | undefined {
  return BY_NAME.get(name);
}
