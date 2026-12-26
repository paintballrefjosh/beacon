import { z } from 'zod';
import { defineCommand } from '../define.js';
import { cuelistIdSchema, cueIdSchema } from '../../ids.js';
import { cueNumberSchema } from '../../schemas/cuelist.js';
import { normalizedSchema } from '../../schemas/common.js';

/** Playback commands: run by Operators, never undoable, blocked by Show Lock for MCP only. */
const playback = {
  category: 'playback',
  permission: 'playback.run',
  undoable: false,
  liveOutput: true,
} as const;

/** The state of a cuelist after a transport command. */
export const cuelistStateOutput = z.object({
  cuelistId: cuelistIdSchema,
  activeCueId: cueIdSchema.nullable(),
  activeCueNumber: z.string().nullable(),
});

const cuelistRef = z.object({ cuelistId: cuelistIdSchema });

export const cuelistGo = defineCommand({
  ...playback,
  name: 'cuelist.go',
  title: 'GO',
  description: 'Advance a cuelist to its next cue (or start it at its first cue).',
  input: cuelistRef,
  output: cuelistStateOutput,
});

export const cuelistBack = defineCommand({
  ...playback,
  name: 'cuelist.back',
  title: 'Back',
  description:
    "Return a cuelist to its previous cue. On the first cue it follows the cuelist's " +
    '`backFromFirst` setting (or the general `playback.backFromFirst` default): stay on cue 1 ' +
    '(a cuelist that wraps goes to its last cue), release the cuelist, or go to the last cue.',
  input: cuelistRef,
  output: cuelistStateOutput,
});

export const cuelistPause = defineCommand({
  ...playback,
  name: 'cuelist.pause',
  title: 'Pause',
  description:
    "Pause or resume a cuelist's transition. Paused, the running fade (or release fade) and the " +
    'pending follow/wait timer stop where they are, so the output holds; resumed, they carry on ' +
    'from there. `paused: true` pauses, `false` resumes, omitted toggles. Pausing does nothing ' +
    'when nothing is moving. GO on a paused cuelist resumes it (it does not advance); Jump, ' +
    'Back and Release resume it first and then do their own thing. Returns the cuelist state ' +
    'and whether it is now paused.',
  input: z.object({ cuelistId: cuelistIdSchema, paused: z.boolean().optional() }),
  output: cuelistStateOutput.extend({ paused: z.boolean() }),
});

export const cuelistJump = defineCommand({
  ...playback,
  name: 'cuelist.jump',
  title: 'Jump to cue',
  description: 'Go directly to a cue, identified by cueId or by cue number (exactly one).',
  input: z
    .object({
      cuelistId: cuelistIdSchema,
      cueId: cueIdSchema.optional(),
      cueNumber: cueNumberSchema.optional(),
    })
    .refine((v) => (v.cueId === undefined) !== (v.cueNumber === undefined), {
      message: 'provide exactly one of cueId or cueNumber',
      path: ['cueId'],
    }),
  output: cuelistStateOutput,
});

export const cuelistRelease = defineCommand({
  ...playback,
  name: 'cuelist.release',
  idempotent: true,
  title: 'Release cuelist',
  description:
    'Fade a cuelist out over its release time (or releaseTimeSec) and restore lower layers.',
  input: z.object({
    cuelistId: cuelistIdSchema,
    releaseTimeSec: z.number().min(0).max(3600).optional(),
  }),
  output: cuelistStateOutput,
});

export const cuelistReleaseAll = defineCommand({
  ...playback,
  name: 'cuelist.releaseAll',
  idempotent: true,
  title: 'Release all cuelists',
  description: 'Release every active cuelist.',
  input: z.object({}),
  output: z.object({ released: z.number().int().min(0) }),
});

export const cuelistSetMaster = defineCommand({
  ...playback,
  name: 'cuelist.setMaster',
  idempotent: true,
  title: 'Set cuelist master',
  description: "Set a cuelist's master level (0..1), which scales its intensity contribution.",
  input: z.object({ cuelistId: cuelistIdSchema, level: normalizedSchema }),
  output: z.object({ cuelistId: cuelistIdSchema, level: normalizedSchema }),
});

export const masterGrandSet = defineCommand({
  ...playback,
  name: 'master.grand.set',
  idempotent: true,
  title: 'Set Grand Master',
  description: 'Set the Grand Master level (0..1), which scales all intensity.',
  input: z.object({ level: normalizedSchema }),
  output: z.object({ level: normalizedSchema }),
});

export const masterBlackoutToggle = defineCommand({
  ...playback,
  name: 'master.blackout.toggle',
  title: 'Toggle blackout',
  description:
    'Toggle blackout, or set it explicitly with `on`. Blackout forces all intensity to zero.',
  input: z.object({ on: z.boolean().optional() }),
  output: z.object({ blackout: z.boolean() }),
});

export const playbackRestoreHouseLook = defineCommand({
  ...playback,
  name: 'playback.restoreHouseLook',
  title: 'Restore house look',
  description:
    "The Operator's panic action (SPEC §10.3): release every cuelist (over the " +
    "`playback.restoreHouseReleaseSec` setting, default 1 s) and fire the venue's house look, " +
    'the cuelist/cue named by `venue.settings.houseLook`, with a jump. Fails with CONFLICT if no ' +
    'show is open, the venue has no house look or the open show has no such cuelist/cue. ' +
    'Allowed for every actor even while Show Lock is on.',
  showLockExempt: true,
  input: z.object({}),
  output: z.object({ cuelistId: cuelistIdSchema, cueId: cueIdSchema }),
});

/** What `tempo.set` accepts (a BPM entry field). */
const bpmSchema = z.number().min(20).max(300);
/** Tempo as the engine reports it: tapping can land outside the entry range (1..999). */
const reportedBpmSchema = z.number().min(1).max(999);

export const tempoTap = defineCommand({
  ...playback,
  name: 'tempo.tap',
  title: 'Tap tempo',
  description:
    'Register a tempo tap (SPEC §6). The tempo is the mean interval of the last taps (a gap ' +
    'over 3 seconds starts a new series; the first tap of a series leaves the BPM alone) and ' +
    'the tap becomes a downbeat, so tempo-locked effects land on it. The result is the tempo ' +
    'after the tap. The tempo is saved with the show.',
  input: z.object({}),
  output: z.object({ bpm: reportedBpmSchema }),
});

export const tempoSet = defineCommand({
  ...playback,
  name: 'tempo.set',
  idempotent: true,
  title: 'Set tempo',
  description:
    'Set the global tempo in beats per minute (20..300). Effects with a `tempo` rate follow it ' +
    'without jumping; it is saved with the show and restored when the show is opened.',
  input: z.object({ bpm: bpmSchema }),
  output: z.object({ bpm: bpmSchema }),
});

export const playbackCommands = [
  cuelistGo,
  cuelistBack,
  cuelistPause,
  cuelistJump,
  cuelistRelease,
  cuelistReleaseAll,
  cuelistSetMaster,
  playbackRestoreHouseLook,
  masterGrandSet,
  masterBlackoutToggle,
  tempoTap,
  tempoSet,
] as const;
