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
  /**
   * MIDI Show Control: answer MSC SysEx on this surface's input as this device id (0..127;
   * 0x7F "all call" messages always match). Omitted = MSC is ignored. MIDI surfaces only.
   */
  mscDeviceId: z.number().int().min(0).max(127).optional(),
  /**
   * Follow MIDI clock (24 ppqn) received on this surface's input and drive the global tempo
   * (`tempo.set`) from it, but only while clock is arriving. Default off. MIDI surfaces only.
   */
  clockIn: z.boolean().optional(),
  /**
   * Read MIDI Time Code (quarter frames and full-frame SysEx) on this surface's input as a
   * timecode source for timecode-triggered cues (the source id is the surface id). Default off.
   * MIDI surfaces only.
   */
  mtcIn: z.boolean().optional(),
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
  'midi-note-off',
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
 * - `midi-note-off`: a note-off of note `number` (or a note-on with velocity 0) as a control of
 *   its own, firing every time it arrives: show software (ProPresenter) can send just that.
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
    const needsNumber =
      v.kind === 'midi-note' ||
      v.kind === 'midi-note-off' ||
      v.kind === 'midi-cc' ||
      v.kind === 'midi-program';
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
 * Feedback to the surface. For boolean sources `on`/`off` override the color or value the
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

// ---- API read models --------------------------------------------------------------------

/** Live connection state of a surface (`GET /surfaces`, the `surfaces` WebSocket topic). */
export const surfaceStatusSchema = z.object({
  /** MIDI: the input port is open. OSC: the UDP listen socket is bound. */
  connected: z.boolean(),
  /** When a control last moved on this surface (ISO), or null if nothing arrived yet. */
  lastInputAt: z.string().nullable(),
  /** Why it is not connected (port missing, UDP port in use, ...) or a non-fatal problem. */
  error: z.string().optional(),
  /** A learn session is armed on this surface (see `surface.learn`). */
  learning: z.boolean(),
});
export type SurfaceStatus = z.infer<typeof surfaceStatusSchema>;

/** A surface with its bindings and live status: what `GET /surfaces` returns. */
export const surfaceViewSchema = z.object({
  id: surfaceIdSchema,
  ...surfaceShape,
  bindings: z.array(bindingSchema),
  status: surfaceStatusSchema,
});
export type SurfaceView = z.infer<typeof surfaceViewSchema>;

/** `GET /surfaces/ports`: what the server machine offers to connect surfaces to. */
export const surfacePortsSchema = z.object({
  midi: z.object({
    /** False if MIDI cannot be used on this machine (no ALSA/CoreMIDI, driver failed to load). */
    available: z.boolean(),
    error: z.string().optional(),
    inputs: z.array(z.string()),
    outputs: z.array(z.string()),
    /** Which driver is in use: `real` hardware ports or the `fake` development ports. */
    driver: z.enum(['real', 'fake']),
  }),
  osc: z.object({
    available: z.boolean(),
    /** IPv4 addresses of this machine to point an OSC sender at (with a surface's listenPort). */
    addresses: z.array(z.string()),
    /** The UDP sockets the enabled OSC surfaces are listening on. */
    listening: z.array(
      z.object({
        surfaceId: surfaceIdSchema,
        port: z.number().int(),
        ok: z.boolean(),
        error: z.string().optional(),
      }),
    ),
  }),
  /**
   * Network MIDI (RTP-MIDI / AppleMIDI, SPEC §12.1): the session other computers connect to.
   * Each peer that joined is also a MIDI port ("Network: <name>") in `midi`.
   */
  networkMidi: z
    .object({
      enabled: z.boolean(),
      listening: z.boolean(),
      /** The control port; the data port is the next one. */
      port: z.number().int(),
      name: z.string(),
      error: z.string().optional(),
      /** While off: another program (the computer's own network MIDI, ...) holds the port. */
      portInUse: z.boolean().optional(),
      peers: z.array(z.object({ portName: z.string(), name: z.string(), address: z.string() })),
      /** Computers that tried to connect and are not in `midi.network.allowed`. */
      waiting: z.array(z.object({ name: z.string(), address: z.string() })),
    })
    .optional(),
});
export type SurfacePorts = z.infer<typeof surfacePortsSchema>;

/**
 * A MIDI device that is plugged in but belongs to no control surface yet: "pending console".
 * Its input and output ports are paired by name into one entry.
 */
export const pendingConsoleSchema = z.object({
  /** Stable key of the device (its port name without the numbers the OS renumbers on every plug). */
  id: z.string(),
  /** What to show: the port name without the OS numbering. */
  name: z.string(),
  inputName: z.string().optional(),
  outputName: z.string().optional(),
  /** The built-in template whose `portMatch` fits the port name, if any. */
  templateId: z.string().optional(),
  templateName: z.string().optional(),
  /** The user chose to ignore this device. */
  ignored: z.boolean(),
});
export type PendingConsole = z.infer<typeof pendingConsoleSchema>;

/** A device the user dismissed, kept by port name so it survives restarts. */
export const ignoredConsoleSchema = z.object({ id: z.string(), name: z.string() });
export type IgnoredConsole = z.infer<typeof ignoredConsoleSchema>;

/** `GET /surfaces/pending` and the `pending` event: what is waiting to be set up. */
export const pendingConsolesSchema = z.object({
  consoles: z.array(pendingConsoleSchema),
  /** Every dismissed device, present or not, so the Consoles page can take the dismissal back. */
  ignored: z.array(ignoredConsoleSchema),
});
export type PendingConsoles = z.infer<typeof pendingConsolesSchema>;

/** One control movement as shown in the activity monitor (`surfaces` topic, `input` event). */
export const surfaceInputActivitySchema = z.object({
  kind: bindingInputKindSchema,
  channel: z.number().int().optional(),
  number: z.number().int().optional(),
  address: z.string().optional(),
  /** 0..1 */
  value: z.number(),
  /** The unscaled value (velocity, CC value, 14-bit bend, OSC number). */
  raw: z.number(),
});
export type SurfaceInputActivity = z.infer<typeof surfaceInputActivitySchema>;

/** Payload of an event on the `surfaces` WebSocket topic. */
export const surfaceEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('status'),
    surfaceId: surfaceIdSchema,
    connected: z.boolean(),
    error: z.string().optional(),
    lastInputAt: z.string().nullable().optional(),
    learning: z.boolean().optional(),
  }),
  /** Learn mode armed, or ended without a binding (cancelled, timed out, or the surface went). */
  z.object({ type: z.literal('learning'), surfaceId: surfaceIdSchema, armed: z.boolean() }),
  /** A learn session produced this (already saved) binding. */
  z.object({ type: z.literal('learned'), surfaceId: surfaceIdSchema, binding: bindingSchema }),
  /** The devices waiting to be set up changed (plug, unplug, a surface added, a dismissal). */
  z.object({ type: z.literal('pending'), ...pendingConsolesSchema.shape }),
  /** Activity monitor: at most 20 per second per surface, only for subscribers with `surfaces.configure`. */
  z.object({
    type: z.literal('input'),
    surfaceId: surfaceIdSchema,
    event: surfaceInputActivitySchema,
    at: z.string(),
  }),
]);
export type SurfaceEvent = z.infer<typeof surfaceEventSchema>;
