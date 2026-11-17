import { z } from 'zod';
import { defineCommand } from '../define.js';
import { timestampSchema } from '../../schemas/common.js';

export const systemPing = defineCommand({
  name: 'system.ping',
  title: 'Ping',
  description: 'Check that the server is reachable and responding. Optionally echoes a string.',
  category: 'system',
  permission: 'show.view',
  undoable: false,
  input: z.object({ echo: z.string().max(256).optional() }),
  output: z.object({
    pong: z.literal(true),
    echo: z.string().optional(),
    serverTime: timestampSchema,
  }),
});

export const undo = defineCommand({
  name: 'undo',
  title: 'Undo',
  description:
    "Undo the calling user's (or token's) most recent undoable change in the open show. " +
    'Only reverses changes made by the same actor.',
  category: 'system',
  // You can only undo your own changes, which were already permission-checked when made.
  permission: 'show.view',
  undoable: false,
  showEdit: true,
  input: z.object({ steps: z.number().int().min(1).max(50).default(1) }),
  output: z.object({
    applied: z.number().int().min(0),
    /** e.g. "Cue 5 was changed by someone else since; the inverse was applied to its current value". */
    warnings: z.array(z.string()),
  }),
});

export const redo = defineCommand({
  name: 'redo',
  title: 'Redo',
  description: "Redo the calling user's (or token's) most recently undone change in the open show.",
  category: 'system',
  permission: 'show.view',
  undoable: false,
  showEdit: true,
  input: z.object({ steps: z.number().int().min(1).max(50).default(1) }),
  output: z.object({
    applied: z.number().int().min(0),
    warnings: z.array(z.string()),
  }),
});

const lockOutput = z.object({ locked: z.boolean() });

export const showLock = defineCommand({
  name: 'show.lock',
  title: 'Lock show',
  description:
    'Turn Show Lock on. While locked, API/MCP/other non-UI actors cannot change live output or ' +
    'edit the show; the UI and trusted control surfaces can still run playback.',
  category: 'system',
  permission: 'show.lock',
  undoable: false,
  input: z.object({}),
  output: lockOutput,
});

export const showUnlock = defineCommand({
  name: 'show.unlock',
  title: 'Unlock show',
  description: 'Turn Show Lock off.',
  category: 'system',
  permission: 'show.lock',
  undoable: false,
  input: z.object({}),
  output: lockOutput,
});

export const systemCommands = [systemPing, undo, redo, showLock, showUnlock] as const;
