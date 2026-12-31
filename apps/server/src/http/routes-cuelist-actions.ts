import {
  BeaconError,
  cuelistBack,
  cuelistGo,
  cuelistJump,
  cuelistPause,
  cuelistPlaybackStateSchema,
  cuelistRelease,
  cuelistReleaseAll,
  cuelistSetMaster,
} from '@beacon/core';
import type { Actor } from '@beacon/core';
import { z } from 'zod';
import { openProgramReader } from '../commands/program-support.js';
import { cueOf, cueParams, cuelistIdOf, cuelistParams } from './cuelist-refs.js';
import { executeCommand } from './deps.js';
import type { RouteDeps } from './deps.js';
import { defineRoute } from './route.js';
import type { RouteDef } from './route.js';

const tags = ['Playback'];
const auth = { permission: 'playback.run' } as const;

/** A GO that comes late is worse than one that does not come, so the sender can set a limit. */
const playQuery = z.object({
  expiresAt: z.coerce
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "Do nothing after this time (milliseconds since 1970 by Beacon's clock, which " +
        '`system.ping` tells) and answer 409 with `details.now`, the time it is.',
    ),
});

/**
 * Playing cuelists over REST (SPEC §9.2): plain addresses for the `cuelist.*` playback commands.
 * Pause and resume are apart, so a request that is sent twice does not undo itself.
 */
export function cuelistActionRoutes(deps: RouteDeps): RouteDef[] {
  const { services } = deps;
  const run = (actor: Actor | null, name: string, input: unknown, requestId: string) =>
    executeCommand(deps, actor as Actor, name, input, requestId);
  const idOf = (ref: string) => cuelistIdOf(openProgramReader(services).program, ref);
  const inTime = ({ expiresAt }: z.output<typeof playQuery>) => {
    const now = services.now();
    if (expiresAt === undefined || now <= expiresAt) return;
    throw BeaconError.conflict('This request came too late, so nothing was played', {
      expiresAt,
      now,
    });
  };

  return [
    defineRoute({
      method: 'GET',
      path: '/cuelists/:id/playback',
      summary: 'What a cuelist is playing',
      description:
        'The active and the next cue, fade progress, whether it is paused or releasing, and its ' +
        'master. `GET /playback` has every cuelist.',
      tags,
      auth: { permission: 'show.view' },
      params: cuelistParams,
      response: cuelistPlaybackStateSchema,
      handler: ({ params }) => {
        const id = idOf(params.id);
        services.program.ensureFresh();
        const state = services.playback.snapshot().cuelists.find((list) => list.cuelistId === id);
        if (!state) throw BeaconError.notFound('Cuelist not found', { cuelist: params.id });
        return state;
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/cuelists/:id/go',
      summary: 'Play the next cue',
      description:
        'GO: starts the cuelist on its first cue or goes on to the next one. A paused cuelist ' +
        'carries on instead. Runs the `cuelist.go` command.',
      tags,
      auth,
      params: cuelistParams,
      query: playQuery,
      response: cuelistGo.output,
      handler: ({ actor, params, query, request }) => {
        inTime(query);
        return run(actor, 'cuelist.go', { cuelistId: idOf(params.id) }, request.id);
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/cuelists/:id/back',
      summary: 'Go back to the previous cue',
      description: 'Runs the `cuelist.back` command.',
      tags,
      auth,
      params: cuelistParams,
      query: playQuery,
      response: cuelistBack.output,
      handler: ({ actor, params, query, request }) => {
        inTime(query);
        return run(actor, 'cuelist.back', { cuelistId: idOf(params.id) }, request.id);
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/cuelists/:id/pause',
      summary: 'Pause a cuelist',
      description:
        'Holds the running fade and the follow/wait timer where they are. Nothing happens when ' +
        'nothing is moving: `paused` in the answer says which. Runs the `cuelist.pause` command.',
      tags,
      auth,
      params: cuelistParams,
      query: playQuery,
      response: cuelistPause.output,
      handler: ({ actor, params, query, request }) => {
        inTime(query);
        return run(
          actor,
          'cuelist.pause',
          { cuelistId: idOf(params.id), paused: true },
          request.id,
        );
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/cuelists/:id/resume',
      summary: 'Resume a paused cuelist',
      description: 'Runs the `cuelist.pause` command with `paused: false`.',
      tags,
      auth,
      params: cuelistParams,
      query: playQuery,
      response: cuelistPause.output,
      handler: ({ actor, params, query, request }) => {
        inTime(query);
        return run(
          actor,
          'cuelist.pause',
          { cuelistId: idOf(params.id), paused: false },
          request.id,
        );
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/cuelists/:id/release',
      summary: 'Release a cuelist',
      description:
        'Fades the cuelist out, over its own release time or `releaseTimeSec`. Runs the ' +
        '`cuelist.release` command.',
      tags,
      auth,
      params: cuelistParams,
      query: playQuery,
      body: cuelistRelease.input.omit({ cuelistId: true }),
      response: cuelistRelease.output,
      handler: ({ actor, params, query, body, request }) => {
        inTime(query);
        return run(actor, 'cuelist.release', { cuelistId: idOf(params.id), ...body }, request.id);
      },
    }),
    defineRoute({
      method: 'PUT',
      path: '/cuelists/:id/master',
      summary: "Set a cuelist's master",
      description: '`level` is 0 to 1. Runs the `cuelist.setMaster` command.',
      tags,
      auth,
      params: cuelistParams,
      body: cuelistSetMaster.input.omit({ cuelistId: true }),
      response: cuelistSetMaster.output,
      handler: ({ actor, params, body, request }) =>
        run(actor, 'cuelist.setMaster', { cuelistId: idOf(params.id), ...body }, request.id),
    }),
    defineRoute({
      method: 'POST',
      path: '/cuelists/:id/cues/:cueId/go',
      summary: 'Play a cue',
      description: 'Goes straight to this cue. Runs the `cuelist.jump` command.',
      tags,
      auth,
      params: cueParams,
      query: playQuery,
      response: cuelistJump.output,
      handler: ({ actor, params, query, request }) => {
        inTime(query);
        const cue = cueOf(openProgramReader(services).program, params);
        return run(actor, 'cuelist.jump', { cuelistId: cue.cuelistId, cueId: cue.id }, request.id);
      },
    }),
    defineRoute({
      method: 'POST',
      path: '/playback/release-all',
      summary: 'Release every cuelist',
      description: 'Runs the `cuelist.releaseAll` command.',
      tags,
      auth,
      body: z.object({}),
      response: cuelistReleaseAll.output,
      handler: ({ actor, request }) => run(actor, 'cuelist.releaseAll', {}, request.id),
    }),
  ];
}
