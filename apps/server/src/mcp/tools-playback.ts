import { BeaconError } from '@beacon/core';
import { z } from 'zod';
import { openProgramReader } from '../commands/program-support.js';
import { cuelistRef, defineTool, findCue, findCuelist } from './tool-kit.js';
import type { McpTool, ToolEnv } from './types.js';

interface TransportOut {
  cuelistId: string;
  activeCueId: string | null;
  activeCueNumber: string | null;
}

const transportOut = z.object({
  cuelist: z.object({ number: z.number().int(), name: z.string() }),
  activeCue: z
    .string()
    .nullable()
    .describe('The cue now playing, null when the cuelist is released.'),
  activeCueName: z.string().nullable(),
  cuePendingReview: z.boolean(),
  message: z.string(),
});

const CAUTION =
  'This changes what the audience sees: use it only when the user explicitly asked you to run playback. Needs the "playback.run" permission and is refused while Show Lock is on.';

async function describeTransport(
  env: ToolEnv,
  verb: string,
  list: { number: number; name: string },
  out: TransportOut,
): Promise<{ text: string; data: z.input<typeof transportOut> }> {
  let name: string | null = null;
  let pending = false;
  if (out.activeCueId) {
    const cue = openProgramReader(env.services).program.cue(out.activeCueId);
    name = cue?.name ? cue.name : null;
    pending = cue?.review?.status === 'pending';
  }
  const message = out.activeCueNumber
    ? `${verb}: cuelist ${list.number} "${list.name}" is now on cue ${out.activeCueNumber}${name ? ` "${name}"` : ''}.${pending ? ' (This cue is still pending human review.)' : ''}`
    : `${verb}: cuelist ${list.number} "${list.name}" is released (not playing).`;
  await Promise.resolve();
  return {
    text: message,
    data: {
      cuelist: { number: list.number, name: list.name },
      activeCue: out.activeCueNumber,
      activeCueName: name,
      cuePendingReview: pending,
      message,
    },
  };
}

const go = defineTool({
  name: 'go',
  title: 'GO: play the next cue',
  description: `Advance a cuelist to its next cue (or start it at the first cue). Pass "cue" to play a specific cue instead. ${CAUTION}`,
  requires: ['playback.run'],
  input: z.object({
    cuelist: cuelistRef,
    cue: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe('Play this cue number instead of the next one.'),
  }),
  output: transportOut,
  async run(input, env) {
    const list = findCuelist(env, input.cuelist);
    if (input.cue !== undefined) {
      const cue = findCue(env, list, input.cue);
      const out = await env.run<TransportOut>('cuelist.jump', {
        cuelistId: list.id,
        cueId: cue.id,
      });
      return describeTransport(env, 'GO', list, out);
    }
    const out = await env.run<TransportOut>('cuelist.go', { cuelistId: list.id });
    return describeTransport(env, 'GO', list, out);
  },
});

const back = defineTool({
  name: 'back',
  title: 'Back: play the previous cue',
  description: `Return a cuelist to its previous cue. On the first cue it follows the cuelist's "backFromFirst" setting (or the general default): stay, release the cuelist, or go to the last cue. ${CAUTION}`,
  requires: ['playback.run'],
  input: z.object({ cuelist: cuelistRef }),
  output: transportOut,
  async run(input, env) {
    const list = findCuelist(env, input.cuelist);
    const out = await env.run<TransportOut>('cuelist.back', { cuelistId: list.id });
    return describeTransport(env, 'Back', list, out);
  },
});

const pause = defineTool({
  name: 'pause',
  title: 'Pause or resume a cuelist',
  description: `Pause a cuelist: its running fade and its follow/wait timer freeze where they are and the output holds. Call it again (or pass "paused": false) to resume from there. Does nothing while nothing is fading. GO on a paused cuelist also resumes it. ${CAUTION}`,
  requires: ['playback.run'],
  input: z.object({
    cuelist: cuelistRef,
    paused: z.boolean().optional().describe('true pauses, false resumes; leave out to toggle.'),
  }),
  output: z.object({
    cuelist: z.object({ number: z.number().int(), name: z.string() }),
    paused: z.boolean(),
    message: z.string(),
  }),
  async run(input, env) {
    const list = findCuelist(env, input.cuelist);
    const out = await env.run<{ paused: boolean }>('cuelist.pause', {
      cuelistId: list.id,
      ...(input.paused !== undefined ? { paused: input.paused } : {}),
    });
    const message = out.paused
      ? `Paused cuelist ${list.number} "${list.name}".`
      : `Cuelist ${list.number} "${list.name}" is not paused.`;
    return {
      text: message,
      data: { cuelist: { number: list.number, name: list.name }, paused: out.paused, message },
    };
  },
});

const jump = defineTool({
  name: 'jump',
  title: 'Jump to a cue',
  description: `Go directly to a cue of a cuelist. ${CAUTION}`,
  requires: ['playback.run'],
  hints: { idempotent: true },
  input: z.object({
    cuelist: cuelistRef,
    cue: z.string().min(1).max(100).describe('The cue number (e.g. "5"), name or id.'),
  }),
  output: transportOut,
  async run(input, env) {
    const list = findCuelist(env, input.cuelist);
    const cue = findCue(env, list, input.cue);
    const out = await env.run<TransportOut>('cuelist.jump', { cuelistId: list.id, cueId: cue.id });
    return describeTransport(env, 'Jump', list, out);
  },
});

const release = defineTool({
  name: 'release',
  title: 'Release a cuelist',
  description: `Fade a cuelist out over its release time and restore what was underneath. With "all": true every playing cuelist is released. ${CAUTION}`,
  requires: ['playback.run'],
  hints: { idempotent: true },
  input: z.object({
    cuelist: cuelistRef.optional(),
    all: z.boolean().default(false).describe('Release every cuelist.'),
    releaseTimeSec: z
      .number()
      .min(0)
      .max(3600)
      .optional()
      .describe('Override the cuelist release time (seconds).'),
  }),
  output: z.object({ released: z.number().int(), message: z.string() }),
  async run(input, env) {
    if (input.all) {
      const out = await env.run<{ released: number }>('cuelist.releaseAll', {});
      const message = `Released ${out.released} playing cuelist${out.released === 1 ? '' : 's'}.`;
      return { text: message, data: { released: out.released, message } };
    }
    if (input.cuelist === undefined) {
      throw BeaconError.validation('Give a "cuelist" to release, or "all": true', [
        { path: ['cuelist'], message: 'required unless all is true' },
      ]);
    }
    const list = findCuelist(env, input.cuelist);
    await env.run('cuelist.release', {
      cuelistId: list.id,
      ...(input.releaseTimeSec !== undefined ? { releaseTimeSec: input.releaseTimeSec } : {}),
    });
    const message = `Released cuelist ${list.number} "${list.name}".`;
    return { text: message, data: { released: 1, message } };
  },
});

export const playbackTools: McpTool[] = [go, back, pause, jump, release];
