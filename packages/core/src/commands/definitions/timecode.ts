import { z } from 'zod';
import { defineCommand } from '../define.js';
import { timecodeRateSchema, timecodeSourceStatusSchema } from '../../schemas/timecode.js';

// The internal timecode generator (M8-A1): a software timecode source for rehearsal, tests and
// shows without MTC hardware. Cuelists with timecode enabled and `source: 'internal'` follow it.
// Run by Operators like other playback commands: never undoable, blocked by Show Lock for
// MCP callers only (the cues it fires are live playback).

const timecodeCommand = {
  category: 'playback',
  permission: 'playback.run',
  undoable: false,
  liveOutput: true,
} as const;

const frameSchema = z.string().min(1).max(32);

export const timecodeInternalStart = defineCommand({
  ...timecodeCommand,
  name: 'timecode.internal.start',
  title: 'Start internal timecode',
  description:
    'Start the internal timecode generator. `frame` (HH:MM:SS:FF, `;` before FF for drop-frame) ' +
    'sets the start position (default: where it was stopped, else 00:00:00:00); `rate` (24, 25, ' +
    '29.97 drop-frame, 30) sets the frame rate (default: the current one, else 30). Cuelists ' +
    'with timecode enabled on source "internal" then fire their timecode cues. Returns the ' +
    'source status.',
  input: z.object({ frame: frameSchema.optional(), rate: timecodeRateSchema.optional() }),
  output: timecodeSourceStatusSchema,
});

export const timecodeInternalStop = defineCommand({
  ...timecodeCommand,
  name: 'timecode.internal.stop',
  idempotent: true,
  title: 'Stop internal timecode',
  description: 'Stop the internal timecode generator (it keeps its position). Fires nothing.',
  input: z.object({}),
  output: timecodeSourceStatusSchema,
});

export const timecodeInternalLocate = defineCommand({
  ...timecodeCommand,
  name: 'timecode.internal.locate',
  idempotent: true,
  title: 'Locate internal timecode',
  description:
    'Move the internal timecode generator to `frame` (HH:MM:SS:FF, `;` before FF for ' +
    'drop-frame), running or stopped. Cuelists in chase mode snap to the last cue at or before ' +
    'it; trigger mode fires nothing for the jump itself. Returns the source status.',
  input: z.object({ frame: frameSchema }),
  output: timecodeSourceStatusSchema,
});

export const timecodeCommands = [
  timecodeInternalStart,
  timecodeInternalStop,
  timecodeInternalLocate,
] as const;
