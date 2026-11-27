import type { CommandCall, CommandMiddleware } from '@beacon/core';
import type { ServerContext } from '../services.js';

/**
 * Edits that change the open show or its venue without going through the change recorder (their
 * `show.changes` events come from `CHANGE_MAPPERS`). Each is checked against the open show below.
 */
const UNRECORDED_EDITS: ReadonlySet<string> = new Set([
  'show.rename',
  'venue.rename',
  'venue.setHouseLook',
  'fixture.park',
  'fixture.unpark',
  'snapshot.restore',
]);

/** Whether this successful call edited the open show or its venue (one call is one change). */
export function editedOpenShow(call: CommandCall<ServerContext>): boolean {
  const { services, recorder, showId } = call.ctx;
  if (!showId) return false;
  const venueId = services.catalog.shows.get(showId)?.venueId;
  // Everything undoable (cues, cuelists, presets, groups, effects, fixtures, patch, positions, room,
  // plan, playback setup stored in the show, undo/redo) writes through the recorder.
  if (
    recorder.changes.some(
      (change) =>
        (change.scope === 'show' && change.scopeId === showId) ||
        (change.scope === 'venue' && change.scopeId === venueId),
    )
  ) {
    return true;
  }
  if (call.ctx.countsAsEdit) return true;
  if (!UNRECORDED_EDITS.has(call.def.name)) return false;
  const input = call.input as { showId?: string; venueId?: string } | undefined;
  if (call.def.name === 'show.rename') return input?.showId === showId;
  if (call.def.name === 'venue.rename' || call.def.name === 'venue.setHouseLook') {
    return input?.venueId === venueId;
  }
  return true;
}

/**
 * Feeds Auto-save (SPEC §13): after every successful command, one change is counted when it
 * edited the open show or its venue; a show being opened and the Auto-save settings being changed
 * are passed on so the counters and the timer follow. Playback (GO, Back, masters), Live and
 * programmer values, selection, personal layouts, reads, sign-in and user administration are not
 * edits and count for nothing.
 */
export function autoSaveMiddleware(): CommandMiddleware<ServerContext> {
  return {
    name: 'autoSave',
    after(call, outcome) {
      if (!outcome.ok) return;
      const { autoSave } = call.ctx.services;
      switch (call.def.name) {
        case 'show.open':
          autoSave.reset();
          return;
        case 'settings.update':
          autoSave.reload();
          return;
        default:
          if (editedOpenShow(call)) autoSave.noteChange();
      }
    },
  };
}
