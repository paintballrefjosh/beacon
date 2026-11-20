import { z } from 'zod';
import { defineCommand } from '../define.js';
import {
  proPresenterActionSchema,
  proPresenterConnectionDraftSchema,
  proPresenterConnectionIdSchema,
  proPresenterConnectionSchema,
  proPresenterConnectionShape,
  proPresenterMatchSchema,
  proPresenterTriggerDraftSchema,
  proPresenterTriggerIdSchema,
  proPresenterTriggerSchema,
  proPresenterTriggerShape,
} from '../../schemas/propresenter.js';

// ProPresenter integration commands (SPEC §12.2).
//
// Connections are machine-level data in the system database (like control surfaces): they need
// `surfaces.configure` and, as `showEdit`, are UI-only while Show Lock is on. Triggers are
// show-level data (they refer to the open show's cuelists): `program.edit`, undoable. None of
// them is offered to MCP clients: integrations are configuration, not something an AI should
// rewire mid-service.
//
// HANDLERS: `apps/server/src/integrations/propresenter/handlers.ts`.

const connectionCommand = {
  category: 'admin',
  permission: 'surfaces.configure',
  showEdit: true,
  showLockExempt: false,
  undoable: true,
  mcp: false,
} as const;

const triggerCommand = {
  category: 'recording',
  permission: 'program.edit',
  undoable: true,
  mcp: false,
} as const;

export const propresenterCreate = defineCommand({
  ...connectionCommand,
  name: 'propresenter.create',
  title: 'Add ProPresenter connection',
  description:
    'Add a ProPresenter 7 machine (host and the network API port set in ProPresenter > ' +
    "Settings > Network). Beacon follows its active presentation and slide and runs the show's " +
    '`propresenterTrigger` rules when they change. `pollFallback` (default on) polls when the ' +
    'update stream is unavailable; `fireOnConnect` (default off) also evaluates the rules for ' +
    'the state found on connecting. Machine-level: not part of any show.',
  input: proPresenterConnectionDraftSchema,
  output: proPresenterConnectionSchema,
});

export const propresenterUpdate = defineCommand({
  ...connectionCommand,
  name: 'propresenter.update',
  idempotent: true,
  title: 'Update ProPresenter connection',
  description:
    'Change a ProPresenter connection: name, host, port, enabled, pollFallback or ' +
    'fireOnConnect. Only the given fields change.',
  input: z.object({
    connectionId: proPresenterConnectionIdSchema,
    name: proPresenterConnectionShape.name.optional(),
    host: proPresenterConnectionShape.host.optional(),
    port: proPresenterConnectionShape.port.optional(),
    enabled: z.boolean().optional(),
    pollFallback: z.boolean().optional(),
    fireOnConnect: z.boolean().optional(),
  }),
  output: proPresenterConnectionSchema,
});

export const propresenterDelete = defineCommand({
  ...connectionCommand,
  name: 'propresenter.delete',
  destructive: true,
  title: 'Delete ProPresenter connection',
  description:
    'Remove a ProPresenter connection. Trigger rules that were limited to it stop matching ' +
    '(they are kept). Undo restores it.',
  input: z.object({ connectionId: proPresenterConnectionIdSchema }),
  output: z.object({ connectionId: proPresenterConnectionIdSchema, deleted: z.literal(true) }),
});

export const propresenterTriggerCreate = defineCommand({
  ...triggerCommand,
  name: 'propresenterTrigger.create',
  title: 'Add ProPresenter trigger',
  description:
    'Add a rule to the open show: when ProPresenter changes slide (`match.event: "slide"`) or ' +
    'presentation (`"presentation"`) and the `match` fits, run `action`. `match.presentation` ' +
    '(uuid, nameEquals, nameContains) and `match.slide` (0-based index, labelEquals, ' +
    'groupEquals, textContains) narrow it down; all given fields must match, text comparisons ' +
    'ignore case. `action` is `{ kind: "command", command, args }` (use `cuelistNumber` in ' +
    '`args`; runs as a control surface, so only playback commands work) or `{ kind: ' +
    '"goCueByIndex", cuelistNumber, offset? }`: slide N jumps that cuelist to the cue numbered ' +
    'N + offset. Rules run in `order` (default: last); the first match wins unless it has ' +
    '`continue: true`. `connectionId` limits it to one ProPresenter machine.',
  input: proPresenterTriggerDraftSchema,
  output: proPresenterTriggerSchema,
});

export const propresenterTriggerUpdate = defineCommand({
  ...triggerCommand,
  name: 'propresenterTrigger.update',
  idempotent: true,
  title: 'Update ProPresenter trigger',
  description:
    'Change a ProPresenter trigger rule. Only the given fields change; `match` and `action` ' +
    'replace the whole object, `name`, `connectionId` and `continue` are cleared with `null`. ' +
    'Use `propresenterTrigger.reorder` to change the order.',
  input: z.object({
    triggerId: proPresenterTriggerIdSchema,
    name: proPresenterTriggerShape.name.unwrap().nullable().optional(),
    connectionId: proPresenterConnectionIdSchema.nullable().optional(),
    match: proPresenterMatchSchema.optional(),
    action: proPresenterActionSchema.optional(),
    enabled: z.boolean().optional(),
    continue: z.boolean().nullable().optional(),
  }),
  output: proPresenterTriggerSchema,
});

export const propresenterTriggerDelete = defineCommand({
  ...triggerCommand,
  name: 'propresenterTrigger.delete',
  destructive: true,
  title: 'Delete ProPresenter trigger',
  description: 'Remove a ProPresenter trigger rule from the open show.',
  input: z.object({ triggerId: proPresenterTriggerIdSchema }),
  output: z.object({ triggerId: proPresenterTriggerIdSchema, deleted: z.literal(true) }),
});

export const propresenterTriggerReorder = defineCommand({
  ...triggerCommand,
  name: 'propresenterTrigger.reorder',
  idempotent: true,
  title: 'Reorder ProPresenter triggers',
  description:
    "Set the evaluation order of the open show's ProPresenter triggers. `triggerIds` must list " +
    'every trigger exactly once, first rule first.',
  input: z.object({ triggerIds: z.array(proPresenterTriggerIdSchema).max(1000) }),
  output: z.array(proPresenterTriggerSchema),
});

export const propresenterCommands = [
  propresenterCreate,
  propresenterUpdate,
  propresenterDelete,
  propresenterTriggerCreate,
  propresenterTriggerUpdate,
  propresenterTriggerDelete,
  propresenterTriggerReorder,
] as const;
