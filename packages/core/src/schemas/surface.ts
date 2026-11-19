import { z } from 'zod';
import { idSchema } from '../ids.js';
import type { Id } from '../ids.js';
import { jsonValueSchema, nameSchema } from './common.js';

// Control surfaces and their bindings (SPEC §12.1).
//
// Surfaces and bindings are MACHINE-LEVEL configuration: they describe the MIDI/OSC hardware
// plugged into (or talking to) THIS server, so they live in the system database next to users,
// tokens and settings, not in a venue or show. They survive show switches and are not part of
// show export/import. That is also why a binding refers to cuelists by their NUMBER
// (`args.cuelistNumber`) and never by `cuelistId`: the same mapping then works in every show.
// The dispatcher resolves the number against the open show right before running the command.

export type SurfaceId = Id<'Surface'>;
export type BindingId = Id<'Binding'>;
export const surfaceIdSchema = idSchema('Surface');
export const bindingIdSchema = idSchema('Binding');

export const SURFACE_KINDS = ['midi', 'osc'] as const;
export const surfaceKindSchema = z.enum(SURFACE_KINDS);
export type SurfaceKind = z.infer<typeof surfaceKindSchema>;

/** A control surface: one MIDI device (input and optional output port) or one OSC endpoint. */
export const surfaceShape = {
  name: nameSchema,
  kind: surfaceKindSchema,
  /** Id of a built-in template (`@beacon/surfaces`), if the surface was set up from one. */
  templateId: z.string().min(1).max(100).optional(),
  /** MIDI ports by name (as listed by the OS). Required for `kind: 'midi'`. */
  midi: z
    .object({
      inputName: z.string().min(1).max(300),
      outputName: z.string().min(1).max(300).optional(),
    })
    .optional(),
  /** UDP listen port and optional feedback target. Required for `kind: 'osc'`. */
  osc: z
    .object({
      listenPort: z.number().int().min(1).max(65535),
      feedbackHost: z.string().min(1).max(255).optional(),
      feedbackPort: z.number().int().min(1).max(65535).optional(),
    })
    .optional(),
  enabled: z.boolean(),
} as const;

function surfaceProblem(v: { kind: SurfaceKind; midi?: unknown; osc?: unknown }): string | null {
  if (v.kind === 'midi' && v.midi === undefined) return 'a MIDI surface needs midi.inputName';
  if (v.kind === 'osc' && v.osc === undefined) return 'an OSC surface needs osc.listenPort';
  return null;
}

/** What `surface.create` accepts (a surface without its id). */
export const surfaceDraftSchema = z.object(surfaceShape).superRefine((v, ctx) => {
  const problem = surfaceProblem(v);
  if (problem) ctx.addIssue({ code: 'custom', message: problem, path: [v.kind] });
});
export type SurfaceDraft = z.infer<typeof surfaceDraftSchema>;

export const surfaceSchema = z
  .object({ id: surfaceIdSchema, ...surfaceShape })
  .superRefine((v, ctx) => {
    const problem = surfaceProblem(v);
    if (problem) ctx.addIssue({ code: 'custom', message: problem, path: [v.kind] });
  });
export type Surface = z.infer<typeof surfaceSchema>;

/** The actor details of a surface (SPEC §3.1): what the audit log and events record. */
export const surfaceActorSchema = z.object({
  kind: z.literal('surface'),
  id: surfaceIdSchema,
  displayName: z.string().min(1),
  via: z.literal('surface'),
});
export type SurfaceActor = z.infer<typeof surfaceActorSchema>;

// ---- bindings ---------------------------------------------------------------------------

export const BINDING_INPUT_KINDS = [
  'midi-note',
  'midi-cc',
  'midi-pitchbend',
  'midi-program',
  'osc',
  'key',
] as const;
export const bindingInputKindSchema = z.enum(BINDING_INPUT_KINDS);
export type BindingInputKind = z.infer<typeof bindingInputKindSchema>;

export const BINDING_BEHAVIORS = ['trigger', 'toggle', 'fader', 'relative'] as const;
export const bindingBehaviorSchema = z.enum(BINDING_BEHAVIORS);
export type BindingBehavior = z.infer<typeof bindingBehaviorSchema>;

/** MIDI channel, 1..16 (as printed on hardware, not the 0..15 wire value). */
export const midiChannelSchema = z.number().int().min(1).max(16);
/** MIDI note / controller / program number. */
export const midiNumberSchema = z.number().int().min(0).max(127);

/**
 * The control a binding listens to.
 *
 * - `midi-note`, `midi-cc`: `number` is required; `channel` omitted means any channel.
 * - `midi-pitchbend`: only `channel` matters (omitted = any).
 * - `midi-program`: `number` is the program number (a momentary trigger; no release).
 * - `osc`: `address` is the OSC address of the control, e.g. `/1/fader3`.
 * - `key`: `address` is a keyboard key name (`KeyG`, `F5`) from the web UI.
 */
export const bindingInputSchema = z
  .object({
    kind: bindingInputKindSchema,
    channel: midiChannelSchema.optional(),
    number: midiNumberSchema.optional(),
    address: z.string().min(1).max(300).optional(),
  })
  .superRefine((v, ctx) => {
    const needsNumber = v.kind === 'midi-note' || v.kind === 'midi-cc' || v.kind === 'midi-program';
    if (needsNumber && v.number === undefined) {
      ctx.addIssue({ code: 'custom', message: `${v.kind} needs a number`, path: ['number'] });
    }
    if ((v.kind === 'osc' || v.kind === 'key') && v.address === undefined) {
      ctx.addIssue({ code: 'custom', message: `${v.kind} needs an address`, path: ['address'] });
    }
  });
export type BindingInput = z.infer<typeof bindingInputSchema>;

const cuelistNumberSchema = z.number().int().min(1).max(999_999);

/**
 * What a feedback LED / motor fader / OSC output shows. Cuelists are referenced by number
 * (see the module comment).
 *
 * - `cuelist.active`: the cuelist has an active cue (on/off).
 * - `cuelist.running`: the cuelist is fading (a cue transition is in progress, on/off).
 * - `cuelist.master`: the cuelist master level (0..1, for motor faders and OSC faders).
 * - `master.grand`: the Grand Master level (0..1).
 * - `master.blackout`: blackout is on (on/off).
 * - `tempo.beat`: pulses on the beat (on during the first quarter of each beat).
 * - `programmer.blind`: the programmer is in blind mode (on/off).
 */
export const feedbackSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cuelist.active'), cuelistNumber: cuelistNumberSchema }),
  z.object({ kind: z.literal('cuelist.running'), cuelistNumber: cuelistNumberSchema }),
  z.object({ kind: z.literal('cuelist.master'), cuelistNumber: cuelistNumberSchema }),
  z.object({ kind: z.literal('master.grand') }),
  z.object({ kind: z.literal('master.blackout') }),
  z.object({ kind: z.literal('tempo.beat') }),
  z.object({ kind: z.literal('programmer.blind') }),
]);
export type FeedbackSource = z.infer<typeof feedbackSourceSchema>;
export type FeedbackSourceKind = FeedbackSource['kind'];

export const FEEDBACK_KINDS = ['midi-note', 'midi-cc', 'midi-pitchbend', 'osc'] as const;
export const feedbackKindSchema = z.enum(FEEDBACK_KINDS);
export type FeedbackKind = z.infer<typeof feedbackKindSchema>;

/** A MIDI value (velocity / CC value) and optionally the channel it is sent on. */
export const feedbackLevelSchema = z.object({
  value: z.number().int().min(0).max(127),
  channel: midiChannelSchema.optional(),
});
export type FeedbackLevel = z.infer<typeof feedbackLevelSchema>;

/**
 * Feedback to the surface. For boolean sources `on`/`off` override the colour or value the
 * surface template (or the 127/0 default) would send; numeric sources (`cuelist.master`,
 * `master.grand`) send their level scaled to 0..127 (14-bit for `midi-pitchbend`, a float
 * 0..1 for `osc`). `channel` and `number` default to the binding's input (feedback on a control with no
 * number, such as an OSC input, needs its own); `address` is required for `osc`.
 */
export const bindingFeedbackSchema = z
  .object({
    kind: feedbackKindSchema,
    channel: midiChannelSchema.optional(),
    number: midiNumberSchema.optional(),
    address: z.string().min(1).max(300).optional(),
    source: feedbackSourceSchema,
    on: feedbackLevelSchema.optional(),
    off: feedbackLevelSchema.optional(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === 'osc' && v.address === undefined) {
      ctx.addIssue({ code: 'custom', message: 'osc feedback needs an address', path: ['address'] });
    }
  });
export type BindingFeedback = z.infer<typeof bindingFeedbackSchema>;

export const RELATIVE_MODES = ['twos-complement', 'sign-bit', 'binary-offset'] as const;
export const relativeModeSchema = z.enum(RELATIVE_MODES);
export type RelativeMode = z.infer<typeof relativeModeSchema>;

/** Command arguments of a binding: plain JSON, with `cuelistNumber` in place of `cuelistId`. */
export const bindingArgsSchema = z.record(z.string(), jsonValueSchema);
export type BindingArgs = z.infer<typeof bindingArgsSchema>;

/**
 * Behaviour tuning (all optional).
 *
 * - `levelArg`: which argument receives the fader level / relative delta. A dotted path
 *   reaches nested values (`value.delta`). Default `level` for faders, `delta` for relative.
 * - `min`/`max`/`invert`: the fader maps 0..1 to `min..max` (default 0..1, `invert` flips it).
 * - `pickup`: soft takeover for faders (ignore the fader until it crosses the current value).
 * - `relativeMode`: how encoder bytes encode a delta (default `twos-complement`).
 * - `sensitivity`: relative: change per encoder tick, in command units (default 0.01).
 * - `offCommand`/`offArgs`: `toggle`: what to run on the "off" press (see `BindingEngine`).
 */
export const bindingOptionsSchema = z.object({
  levelArg: z.string().min(1).max(100).optional(),
  min: z.number().optional(),
  max: z.number().optional(),
  invert: z.boolean().optional(),
  pickup: z.boolean().optional(),
  relativeMode: relativeModeSchema.optional(),
  sensitivity: z.number().positive().max(1000).optional(),
  offCommand: z.string().min(1).max(100).optional(),
  offArgs: bindingArgsSchema.optional(),
});
export type BindingOptions = z.infer<typeof bindingOptionsSchema>;

/** A binding without its id (what `binding.create` accepts, what MIDI learn produces). */
export const bindingShape = {
  surfaceId: surfaceIdSchema,
  input: bindingInputSchema,
  /** Any registry command. */
  command: z
    .string()
    .min(1)
    .max(100)
    .regex(/^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)*$/, 'expected a command name'),
  args: bindingArgsSchema,
  behavior: z.enum(BINDING_BEHAVIORS),
  options: bindingOptionsSchema.optional(),
  feedback: bindingFeedbackSchema.optional(),
} as const;

export const bindingDraftSchema = z.object(bindingShape);
export type BindingDraft = z.infer<typeof bindingDraftSchema>;

export const bindingSchema = z.object({ id: bindingIdSchema, ...bindingShape });
export type Binding = z.infer<typeof bindingSchema>;

/** What a learn session will turn the next input into. */
export const learnTargetSchema = z.object({
  command: bindingShape.command,
  args: bindingArgsSchema,
  behavior: bindingBehaviorSchema,
  options: bindingOptionsSchema.optional(),
});
export type LearnTarget = z.infer<typeof learnTargetSchema>;
