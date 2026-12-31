import { z } from 'zod';
import { defineCommand } from '../define.js';
import { tokenIdSchema } from '../../ids.js';
import { appDirectionSchema, appMacroSchema, connectedAppSchema } from '../../schemas/app.js';

// Connected apps (SPEC §12.2). HANDLERS: `apps/server/src/integrations/apps/`.

export const appAnnounce = defineCommand({
  category: 'system',
  permission: 'show.view',
  undoable: false,
  mcp: false,
  name: 'app.announce',
  idempotent: true,
  title: 'Offer macros',
  description:
    'For a program with an API token: tell Beacon which macros it can run, each time it connects ' +
    'and when they change (the list replaces the previous one). Cues can then run them: ' +
    'subscribe to the `macros` WebSocket topic to be told when. Beacon remembers the list while ' +
    'the program is away. `group`, `description`, `image` and `available` only help people ' +
    'choose; the list keeps its order. Works while Show Lock is on.',
  input: z.object({ macros: z.array(appMacroSchema).max(1000) }),
  output: connectedAppSchema,
});

export const appSetDirection = defineCommand({
  category: 'admin',
  permission: 'surfaces.configure',
  showEdit: true,
  undoable: false,
  mcp: false,
  name: 'app.setDirection',
  idempotent: true,
  title: 'Set app direction',
  description:
    'Which way Beacon works with a connected app: `send` (Beacon tells it about cues and runs its ' +
    'macros), `receive` (it may run playback commands), `both` or `off`.',
  input: z.object({ appId: tokenIdSchema, direction: appDirectionSchema }),
  output: connectedAppSchema,
});

export const appCommands = [appAnnounce, appSetDirection] as const;
