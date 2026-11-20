import { z } from 'zod';
import { defineCommand } from '../define.js';
import { inputChangesSchema, inputDraftSchema, inputSourceSchema } from '../../schemas/hardware.js';

// External DMX input commands (SPEC §8.2). Input sources are machine-level settings (not part
// of a venue or show). They are Admin commands (`output.configure`, like the outputs they
// mirror), `showEdit` so they are UI-only while Show Lock is on, and not offered to MCP clients.

const inputCommand = {
  category: 'output',
  permission: 'output.configure',
  undoable: false,
  showEdit: true,
  mcp: false,
} as const;

const inputId = z.string().min(1).max(64);

export const inputCreate = defineCommand({
  ...inputCommand,
  name: 'input.create',
  title: 'Add DMX input',
  description:
    'Add an external DMX input source: an sACN or Art-Net feed (e.g. a lighting console) or the ' +
    'input of an Enttec USB DMX widget (`outputId`). It is merged into the Beacon universe ' +
    '`mapTo` (HTP, LTP or by priority) and can carry channel-threshold triggers that run ' +
    'playback commands. Returns the source with its generated id.',
  input: inputDraftSchema,
  output: inputSourceSchema,
});

export const inputUpdate = defineCommand({
  ...inputCommand,
  name: 'input.update',
  idempotent: true,
  title: 'Update DMX input',
  description:
    'Change a DMX input source: only the given fields change (`triggers` replaces the whole ' +
    'trigger list, `priority: null` clears the priority). The merged source is validated as a whole.',
  input: z.object({ inputId, changes: inputChangesSchema }),
  output: inputSourceSchema,
});

export const inputDelete = defineCommand({
  ...inputCommand,
  name: 'input.delete',
  destructive: true,
  title: 'Delete DMX input',
  description: 'Remove a DMX input source. Its merged channels are released immediately.',
  input: z.object({ inputId }),
  output: z.object({ inputId, deleted: z.literal(true) }),
});

export const inputCommands = [inputCreate, inputUpdate, inputDelete] as const;
