import { z } from 'zod';
import { defineCommand } from '../define.js';
import { dmxAddressSchema, universeSchema } from '../../schemas/common.js';

export const outputSetChannelTest = defineCommand({
  name: 'output.setChannelTest',
  mcp: false,
  title: 'Set test channel',
  description:
    'Admin debug tool: force a raw DMX channel on a universe to a value (0-255), overriding ' +
    'everything else, or pass value null to release that channel. Used to verify wiring and ' +
    'output (e.g. watching sACNView).',
  category: 'output',
  permission: 'output.configure',
  undoable: false,
  liveOutput: true,
  input: z.object({
    universe: universeSchema,
    channel: dmxAddressSchema,
    value: z.number().int().min(0).max(255).nullable(),
  }),
  output: z.object({
    universe: universeSchema,
    channel: dmxAddressSchema,
    value: z.number().int().min(0).max(255).nullable(),
  }),
});

export const outputCommands = [outputSetChannelTest] as const;
