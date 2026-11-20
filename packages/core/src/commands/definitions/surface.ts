import { z } from 'zod';
import { defineCommand } from '../define.js';
import {
  bindingDraftSchema,
  bindingFeedbackSchema,
  bindingIdSchema,
  bindingInputSchema,
  bindingOptionsSchema,
  bindingSchema,
  bindingShape,
  learnTargetSchema,
  surfaceDraftSchema,
  surfaceIdSchema,
  surfaceSchema,
  surfaceShape,
} from '../../schemas/surface.js';

// Control surface commands (SPEC §12.1). Surfaces and bindings are machine-level data in the
// system database (not venue or show), so these never touch a show. They are administration
// commands: they need `surfaces.configure` and, as `showEdit`, are UI-only while Show Lock is on
// (a token or an AI cannot remap the console mid-service). Not offered to MCP clients.
//
// HANDLERS: these are definition-only in `@beacon/core`. They are part of
// `ALL_COMMAND_DEFINITIONS` (the server logs unhandled definitions at debug level and does not
// fail), and `surfaceCommands` is also exported on its own so the server can bind handlers to
// exactly this list (M7 wave B).

const surfaceCommand = {
  category: 'admin',
  permission: 'surfaces.configure',
  showEdit: true,
  showLockExempt: false,
  mcp: false,
} as const;

const undoableEdit = { ...surfaceCommand, undoable: true } as const;
const liveConfig = { ...surfaceCommand, undoable: false } as const;

export const surfaceCreate = defineCommand({
  ...undoableEdit,
  name: 'surface.create',
  title: 'Add control surface',
  description:
    'Add a MIDI device (input and optional output port by name) or an OSC endpoint (UDP listen ' +
    'port and optional feedback target) as a control surface. `templateId` records which ' +
    'built-in template it uses (APC mini mk2, Launchpad, ...). `mscDeviceId` makes a MIDI ' +
    'surface answer MIDI Show Control (GO/GO_OFF/ALL_OFF) as that device id; `clockIn` makes it ' +
    'follow incoming MIDI clock for the tempo; `mtcIn` reads MIDI Time Code as a timecode source (id = the surface id) for timecode-triggered cues. Machine-level: not part of any show.',
  input: surfaceDraftSchema,
  output: surfaceSchema,
});

export const surfaceUpdate = defineCommand({
  ...undoableEdit,
  name: 'surface.update',
  idempotent: true,
  title: 'Update control surface',
  description:
    'Change a control surface: name, template, MIDI ports, OSC ports, MSC device id, MIDI ' +
    'clock input, MTC input or enabled. Only the given fields change (`templateId: null` and ' +
    '`mscDeviceId: null` clear them).',
  input: z.object({
    surfaceId: surfaceIdSchema,
    name: surfaceShape.name.optional(),
    templateId: surfaceShape.templateId.nullable().optional(),
    midi: surfaceShape.midi,
    osc: surfaceShape.osc,
    mscDeviceId: surfaceShape.mscDeviceId.nullable(),
    clockIn: surfaceShape.clockIn,
    mtcIn: surfaceShape.mtcIn,
    enabled: surfaceShape.enabled.optional(),
  }),
  output: surfaceSchema,
});

export const surfaceDelete = defineCommand({
  ...undoableEdit,
  name: 'surface.delete',
  destructive: true,
  title: 'Delete control surface',
  description: 'Remove a control surface and all of its bindings. Undo restores both.',
  input: z.object({ surfaceId: surfaceIdSchema }),
  output: z.object({
    surfaceId: surfaceIdSchema,
    deleted: z.literal(true),
    deletedBindings: z.number().int().min(0),
  }),
});

export const bindingCreate = defineCommand({
  ...undoableEdit,
  name: 'binding.create',
  title: 'Add binding',
  description:
    'Map a control on a surface (MIDI note/CC/pitch bend/program, OSC address, key) to a ' +
    'registry command. `behavior`: `trigger` (fire on press), `toggle` (alternate between the ' +
    'command with `args` and `options.offArgs`), `fader` (the 0..1 position becomes the ' +
    '`options.levelArg` argument, default `level`) or `relative` (encoder ticks become a ' +
    'delta). Reference cuelists by number: put `cuelistNumber` in `args` instead of ' +
    '`cuelistId`; it is resolved against the open show when the binding fires. `feedback` ' +
    'lights the surface (LED, motor fader, OSC) from playback state.',
  input: bindingDraftSchema,
  output: bindingSchema,
});

export const bindingUpdate = defineCommand({
  ...undoableEdit,
  name: 'binding.update',
  idempotent: true,
  title: 'Update binding',
  description:
    'Change a binding: input, command, args, behavior, options or feedback. Only the given ' +
    'fields change (`feedback: null` and `options: null` remove them).',
  input: z.object({
    bindingId: bindingIdSchema,
    input: bindingInputSchema.optional(),
    command: bindingShape.command.optional(),
    args: bindingShape.args.optional(),
    behavior: bindingShape.behavior.optional(),
    options: bindingOptionsSchema.nullable().optional(),
    feedback: bindingFeedbackSchema.nullable().optional(),
  }),
  output: bindingSchema,
});

export const bindingDelete = defineCommand({
  ...undoableEdit,
  name: 'binding.delete',
  destructive: true,
  title: 'Delete binding',
  description: 'Remove a binding.',
  input: z.object({ bindingId: bindingIdSchema }),
  output: z.object({ bindingId: bindingIdSchema, deleted: z.literal(true) }),
});

export const bindingApplyTemplate = defineCommand({
  ...undoableEdit,
  name: 'binding.applyTemplate',
  title: 'Apply surface template',
  description:
    "Create the bindings of one of a built-in template's presets (for example the APC mini mk2 " +
    '"Cuelist playback" preset: faders to cuelist masters, pads to GO/Back/Release with LED ' +
    'feedback) on a surface. `presetId` defaults to the first preset; `options` sets the ' +
    "preset's numeric variables (such as `firstCuelist`). With `replace` the surface's existing " +
    'bindings are deleted first. Also records `templateId` on the surface.',
  input: z.object({
    surfaceId: surfaceIdSchema,
    templateId: z.string().min(1).max(100),
    presetId: z.string().min(1).max(100).optional(),
    options: z.record(z.string(), z.number()).optional(),
    replace: z.boolean().default(false),
  }),
  output: z.object({ surfaceId: surfaceIdSchema, bindings: z.array(bindingSchema) }),
});

export const surfaceLearn = defineCommand({
  ...liveConfig,
  name: 'surface.learn',
  title: 'Learn control',
  description:
    'Arm learn on a surface: the next control the operator moves or presses becomes a binding ' +
    'for `target` (the command, its args and the behavior). Returns at once with ' +
    '`armed: true`; the new binding arrives as a `binding` create change event. Arming again ' +
    'replaces the previous target; one target per surface.',
  input: z.object({ surfaceId: surfaceIdSchema, target: learnTargetSchema }),
  output: z.object({ surfaceId: surfaceIdSchema, armed: z.literal(true) }),
});

export const surfaceCancelLearn = defineCommand({
  ...liveConfig,
  name: 'surface.cancelLearn',
  idempotent: true,
  title: 'Cancel learn',
  description: 'Disarm learn on a surface. `wasArmed` is false if it was not armed.',
  input: z.object({ surfaceId: surfaceIdSchema }),
  output: z.object({ surfaceId: surfaceIdSchema, armed: z.literal(false), wasArmed: z.boolean() }),
});

/** Every surface command; the server binds handlers to this list in M7 wave B. */
export const surfaceCommands = [
  surfaceCreate,
  surfaceUpdate,
  surfaceDelete,
  bindingCreate,
  bindingUpdate,
  bindingDelete,
  bindingApplyTemplate,
  surfaceLearn,
  surfaceCancelLearn,
] as const;
