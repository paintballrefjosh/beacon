import {
  BeaconError,
  fixtureValuesSchema,
  playbackStateSchema,
  previewMergeSchema,
  programDiagnosticsSchema,
  programmerStateSchema,
  serializeProgramEffect,
  reviewListSchema,
  statePreviewSchema,
  venueIdSchema,
} from '@beacon/core';
import type { Actor } from '@beacon/core';
import { z } from 'zod';
import { listReviews } from '../commands/handlers-review.js';
import { computeCueState, computeProgrammerPreview } from '../playback/cue-state.js';
import { openProgramReader } from '../commands/program-support.js';
import { cueOf, cueParams } from './cuelist-refs.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

const previewQuery = z.object({ merged: previewMergeSchema.default('none') });

const MERGED_DOC =
  '`merged=live` lays the look over what is live now (approximate: the look values over the ' +
  'current slot values); the default shows unset slots at their defaults.';

/**
 * Live state of the programmer, playback and the compiled program (SPEC §9.3, §9.4). Changes
 * go through commands (`programmer.*`, `selection.*`, `cue.record`, `cuelist.go`, ...); these
 * are the reads and previews, none of which touch the output.
 */
export function playbackRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;

  return [
    defineRoute({
      method: 'GET',
      path: '/programmer',
      summary: "The caller's programmer",
      description:
        "The calling actor's own programmer: selection, programmed values (preset references " +
        'included), effects, mode (`live`, or `blind` for API tokens) and highlight. ' +
        '`programEffects` are the effects the programmer layer is running on the output right now ' +
        '(all live programmers merged, compiled for the running program; see ' +
        '`SerializedProgramEffect`). The buffer part is also pushed on the `programmer` ' +
        'WebSocket topic.',
      tags: ['Programmer'],
      auth: 'authenticated',
      response: programmerStateSchema,
      handler: ({ actor }) => {
        const view = services.programmer.view(actor as Actor);
        const compiled = services.program.current();
        const programEffects = compiled
          ? services.programmer
              .liveProgramEffects(compiled)
              .map((fx) => serializeProgramEffect(fx, compiled.program.slots))
          : [];
        return { ...view, programEffects };
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/preview/programmer',
      summary: 'Preview the programmer',
      description:
        "The visual result of the caller's programmer without touching the output: applied over " +
        `the look of the blind target cue when one is set. ${MERGED_DOC} The \`look\` marks the ` +
        "programmer's values with source `programmer`. `effects` / `programEffects` include the " +
        "programmer's effects (source `programmer`), whatever its mode.",
      tags: ['Programmer'],
      auth: 'authenticated',
      query: previewQuery,
      response: statePreviewSchema,
      handler: ({ actor, query }) =>
        computeProgrammerPreview(services, actor as Actor, query.merged),
    }),
    defineRoute({
      method: 'GET',
      path: '/playback',
      summary: 'Playback state',
      description:
        'Every cuelist of the open show with its active and next cue (number, name), progress, ' +
        'master and pending follow/wait trigger, plus the Grand Master, blackout and the global ' +
        '`tempo` (`bpm` and the `beatPhase` inside the current beat). Also pushed on the ' +
        '`playback` WebSocket topic (tempo events: `{ type: "tempo", tempo }`).',
      tags: ['Playback'],
      auth: { permission: 'show.view' },
      response: playbackStateSchema,
      handler: () => services.playback.snapshot(),
    }),
    defineRoute({
      method: 'GET',
      path: '/program/diagnostics',
      summary: 'Program diagnostics',
      description:
        'The result of the latest compile of the open show for the engine: its version, how ' +
        'long it took, slot and cuelist counts, a compile error (the previous program keeps ' +
        'running) and the warnings the compiler produced (unknown fixtures, missing presets, ...).',
      tags: ['Playback'],
      auth: { permission: 'show.view' },
      response: programDiagnosticsSchema,
      handler: () => {
        services.program.ensureFresh();
        return services.program.diagnostics();
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/cuelists/:id/cues/:cueId/state',
      summary: 'Resolved state of a cue',
      description:
        'What the cue looks like when played, without playing it: the resolved look with the ' +
        'source of every value (`recorded` here or `tracked` from an earlier cue), fixtures it ' +
        'releases or holds, the slot values, and a per-fixture visual summary (intensity, ' +
        'color, pan/tilt), the `effects` running in the cue (with their source: recorded, ' +
        'tracked or from an FX preset) and the same compiled as `programEffects` (JSON form of ' +
        `the engine's effects, evaluable with fx-eval). ${MERGED_DOC}`,
      tags: ['Cuelists'],
      auth: { permission: 'show.view' },
      params: cueParams,
      query: previewQuery,
      response: statePreviewSchema,
      handler: ({ params, query }) => {
        const cue = cueOf(openProgramReader(services).program, params);
        return computeCueState(services, cue.cuelistId, cue.id, query.merged);
      },
    }),
    defineRoute({
      method: 'GET',
      path: '/reviews',
      summary: 'Cues waiting for review',
      description:
        'Cues of the open show that an AI (MCP) client recorded or changed and a person has ' +
        "not yet approved (`cue.approve`) or rejected (`cue.reject`), newest first. Each item's " +
        '`review.previous` is the cue as it was before the first pending change (null for a new ' +
        'cue). Pending cues play normally; the review is informational. Changes are also pushed ' +
        'as `show.changes` cue events that carry `review`.',
      tags: ['Cuelists'],
      auth: { permission: 'show.view' },
      response: reviewListSchema,
      handler: () => listReviews(services),
    }),
    defineRoute({
      method: 'GET',
      path: '/parked',
      summary: 'Parked values',
      description:
        "The open show's venue's parked values (`fixture.park` / `fixture.unpark`): pinned on " +
        'the output above cuelists and the programmer.',
      tags: ['Programmer'],
      auth: { permission: 'show.view' },
      response: z.object({ venueId: venueIdSchema, parked: fixtureValuesSchema }),
      handler: () => {
        const compiled = services.program.ensureFresh();
        if (!compiled?.venueId) throw BeaconError.conflict('No show is open');
        const venue = services.catalog.venues.require(compiled.venueId);
        return { venueId: compiled.venueId, parked: venue.settings.parked };
      },
    }),
  ];
}
