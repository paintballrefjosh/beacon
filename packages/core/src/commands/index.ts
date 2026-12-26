import { systemCommands } from './definitions/system.js';
import { showCommands } from './definitions/show.js';
import { venueCommands } from './definitions/venue.js';
import { roomCommands } from './definitions/room.js';
import { outputCommands } from './definitions/output.js';
import { playbackCommands } from './definitions/playback.js';
import { profileCommands } from './definitions/profile.js';
import { fixtureCommands } from './definitions/fixture.js';
import { groupCommands } from './definitions/group.js';
import { limitCommands } from './definitions/limit.js';
import { presetCommands } from './definitions/preset.js';
import { effectCommands } from './definitions/effect.js';
import { cuelistDataCommands } from './definitions/cuelist.js';
import { cueDataCommands } from './definitions/cue.js';
import { programmerCommands } from './definitions/programmer.js';
import { recordingCommands } from './definitions/recording.js';
import { reviewCommands } from './definitions/review.js';
import { adminCommands } from './definitions/admin.js';
import { layoutCommands } from './definitions/layout.js';
import { surfaceCommands } from './definitions/surface.js';
import { inputCommands } from './definitions/input.js';
import { artnetCommands } from './definitions/artnet.js';
import { rdmCommands } from './definitions/rdm.js';
import { pcoCommands } from './definitions/pco.js';
import { appCommands } from './definitions/app.js';
import { propresenterCommands } from './definitions/propresenter.js';
import { timecodeCommands } from './definitions/timecode.js';
import type { AnyCommandDefinition } from './define.js';

export * from './actor.js';
export * from './define.js';
export * from './json-schema.js';
export * from './registry.js';
export * from './show-lock.js';
export * from './definitions/system.js';
export * from './definitions/show.js';
export * from './definitions/venue.js';
export * from './definitions/room.js';
export * from './definitions/output.js';
export * from './definitions/playback.js';
export * from './definitions/profile.js';
export * from './definitions/fixture.js';
export * from './definitions/group.js';
export * from './definitions/limit.js';
export * from './definitions/preset.js';
export * from './definitions/effect.js';
export * from './definitions/cuelist.js';
export * from './definitions/cue.js';
export * from './definitions/programmer.js';
export * from './definitions/recording.js';
export * from './definitions/review.js';
export * from './definitions/admin.js';
export * from './definitions/layout.js';
export * from './definitions/surface.js';
export * from './definitions/input.js';
export * from './definitions/artnet.js';
export * from './definitions/rdm.js';
export * from './definitions/pco.js';
export * from './definitions/app.js';
export * from './definitions/propresenter.js';
export * from './definitions/timecode.js';
export * from './cue-numbering.js';
export * from './values-patch.js';

/** Every command definition shipped by `@beacon/core` (no handlers). */
export const ALL_COMMAND_DEFINITIONS = [
  ...systemCommands,
  ...showCommands,
  ...venueCommands,
  ...roomCommands,
  ...outputCommands,
  ...playbackCommands,
  ...profileCommands,
  ...fixtureCommands,
  ...groupCommands,
  ...limitCommands,
  ...presetCommands,
  ...effectCommands,
  ...cuelistDataCommands,
  ...cueDataCommands,
  ...programmerCommands,
  ...recordingCommands,
  ...reviewCommands,
  ...adminCommands,
  ...layoutCommands,
  ...surfaceCommands,
  ...inputCommands,
  ...artnetCommands,
  ...rdmCommands,
  ...pcoCommands,
  ...propresenterCommands,
  ...appCommands,
  ...timecodeCommands,
] as const;

export type CommandName = (typeof ALL_COMMAND_DEFINITIONS)[number]['name'];

const BY_NAME: ReadonlyMap<string, AnyCommandDefinition> = new Map(
  ALL_COMMAND_DEFINITIONS.map((def) => [def.name, def]),
);

/** Look up a built-in definition by name. */
export function getCommandDefinition(name: string): AnyCommandDefinition | undefined {
  return BY_NAME.get(name);
}
