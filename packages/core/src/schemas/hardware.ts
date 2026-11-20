import { z } from 'zod';
import { newId } from '../ids.js';
import { dmxAddressSchema, timestampSchema, universeSchema } from './common.js';

// Hardware-facing schemas (SPEC §8.2 input, §8.3 RDM): external DMX input sources, serial
// (USB DMX) devices and the RDM line/device views the API serves.

// ---- external DMX input (SPEC §8.2) -------------------------------------------------------

export const INPUT_KINDS = ['sacn', 'artnet', 'enttec'] as const;
export const inputKindSchema = z.enum(INPUT_KINDS);
export type InputKind = z.infer<typeof inputKindSchema>;

export const INPUT_MODES = ['htp', 'ltp', 'priority'] as const;
export const inputModeSchema = z.enum(INPUT_MODES);
export type InputMode = z.infer<typeof inputModeSchema>;

export const INPUT_MASTERS = ['none', 'intensity', 'all'] as const;
export const inputMastersSchema = z.enum(INPUT_MASTERS);
export type InputMasters = z.infer<typeof inputMastersSchema>;

/** Most universes one input source may cover. */
export const MAX_INPUT_UNIVERSES = 64;
/** Most triggers one input source may carry. */
export const MAX_INPUT_TRIGGERS = 64;

/**
 * A channel threshold that runs a command. The command runs as the input's own `surface` actor
 * (see `inputActor` in the server) with `show.view` + `playback.run` only, so it must be a
 * playback command (`cuelist.go`, `master.grand.set`, ...); under Show Lock such an actor can
 * still run them (trusted-surface rule), anything else is not allowed at all.
 */
export const inputTriggerSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(64)
      .default(() => newId()),
    /** The *source's* universe number (one of the input's `universes`). */
    universe: universeSchema,
    channel: dmxAddressSchema,
    /** `up`: fires when the value rises to this level or above. `down`: when it falls to it or below. */
    threshold: z.number().int().min(0).max(255),
    /**
     * Gap between firing and re-arming (default 16): an `up` trigger re-arms below
     * `threshold - hysteresis`, a `down` trigger above `threshold + hysteresis`.
     */
    hysteresis: z.number().int().min(1).max(254).optional(),
    direction: z.enum(['up', 'down']).default('up'),
    /** Registry command name, e.g. `cuelist.go`. */
    command: z.string().min(1).max(100),
    args: z.record(z.string(), z.json()).default({}),
  })
  .superRefine((t, ctx) => {
    if (t.direction === 'up' && t.threshold < 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['threshold'],
        message: 'an "up" trigger needs a threshold of at least 1',
      });
    }
    if (t.direction === 'down' && t.threshold > 254) {
      ctx.addIssue({
        code: 'custom',
        path: ['threshold'],
        message: 'a "down" trigger needs a threshold of at most 254',
      });
    }
  });
export type InputTrigger = z.infer<typeof inputTriggerSchema>;

export const inputSourceShape = {
  name: z.string().trim().min(1).max(100),
  kind: inputKindSchema,
  enabled: z.boolean().default(true),
  /**
   * Source universes. sACN: the sACN universe numbers (multicast groups are joined for them).
   * Art-Net: 1-based like Beacon's Art-Net output (universe N is port-address N-1). Enttec: the
   * widget has one input, `[1]`.
   */
  universes: z.array(universeSchema).min(1).max(MAX_INPUT_UNIVERSES),
  /**
   * The Beacon universe the first source universe feeds; the rest follow by offset
   * (`mapTo + (universe - universes[0])`).
   */
  mapTo: universeSchema.default(1),
  mode: inputModeSchema.default('htp'),
  /** 0-200 (sACN scale, default 100): compared with Beacon's own priority in `priority` mode. */
  priority: z.number().int().min(0).max(200).optional(),
  /** Whether Grand Master / Blackout scale the feed (default `none`: the console has its own). */
  applyMasters: inputMastersSchema.default('none'),
  /** Silence after which the source is released (seconds). */
  timeoutSec: z.number().min(0.5).max(3600).default(5),
  /** `enttec` sources: the id of the Enttec output (widget) the input is read from. */
  outputId: z.string().min(1).max(64).optional(),
  triggers: z.array(inputTriggerSchema).max(MAX_INPUT_TRIGGERS).default([]),
} as const;

interface InputLike {
  kind: InputKind;
  universes: number[];
  mapTo: number;
  outputId?: string | undefined;
  triggers?: { universe: number }[] | undefined;
}

/** Cross-field rules shared by the stored source and the create/update drafts. */
function refineInput(input: InputLike, ctx: z.RefinementCtx): void {
  const issue = (path: (string | number)[], message: string): void => {
    ctx.addIssue({ code: 'custom', path, message });
  };
  if (new Set(input.universes).size !== input.universes.length) {
    issue(['universes'], 'a universe is listed twice');
  }
  const first = input.universes[0] ?? 1;
  for (const u of input.universes) {
    const mapped = input.mapTo + (u - first);
    if (mapped < 1 || mapped > 63999) {
      issue(['mapTo'], `universe ${u} would map to Beacon universe ${mapped}, outside 1-63999`);
      break;
    }
  }
  if (input.kind === 'artnet') {
    for (const u of input.universes) {
      if (u > 32768) {
        issue(['universes'], 'Art-Net universes only go up to 32768 (port-address 32767)');
        break;
      }
    }
  }
  if (input.kind === 'enttec') {
    if (input.universes.length !== 1) issue(['universes'], 'an Enttec input has one universe');
    if (!input.outputId) issue(['outputId'], 'an Enttec input names the Enttec output to read');
  } else if (input.outputId !== undefined) {
    issue(['outputId'], 'only Enttec inputs use an output');
  }
  input.triggers?.forEach((trigger, i) => {
    if (!input.universes.includes(trigger.universe)) {
      issue(['triggers', i, 'universe'], 'the trigger universe must be one of the input universes');
    }
  });
}

/** What `input.create` takes (an input source without its id). */
export const inputDraftSchema = z.object(inputSourceShape).superRefine(refineInput);
export type InputDraft = z.input<typeof inputDraftSchema>;

/** A configured external DMX input source (the `inputs` setting). */
export const inputSourceSchema = z
  .object({ id: z.string().min(1).max(64), ...inputSourceShape })
  .superRefine(refineInput);
export type InputSource = z.infer<typeof inputSourceSchema>;

/** Fields `input.update` can change (the merged result is validated as a whole). */
export const inputChangesSchema = z.object({
  name: inputSourceShape.name.optional(),
  enabled: z.boolean().optional(),
  universes: inputSourceShape.universes.optional(),
  mapTo: universeSchema.optional(),
  mode: inputModeSchema.optional(),
  /** `null` clears the priority (default 100). */
  priority: z.number().int().min(0).max(200).nullable().optional(),
  applyMasters: inputMastersSchema.optional(),
  timeoutSec: z.number().min(0.5).max(3600).optional(),
  outputId: z.string().min(1).max(64).nullable().optional(),
  /** Replaces the whole trigger list. */
  triggers: z.array(inputTriggerSchema).max(MAX_INPUT_TRIGGERS).optional(),
});
export type InputChanges = z.infer<typeof inputChangesSchema>;

export const inputSourceInfoSchema = z.object({
  name: z.string(),
  ip: z.string().optional(),
  priority: z.number().int().optional(),
});

export const inputStatusSchema = z.object({
  /** Data arrived recently (within the input's timeout). */
  active: z.boolean(),
  /** The external sources currently sending (sACN source names, Art-Net sender addresses). */
  sources: z.array(inputSourceInfoSchema),
  /** When the last frame arrived; null before the first. */
  lastFrameAt: timestampSchema.nullable(),
  /** Why the input cannot listen (port in use, widget missing, ...). */
  error: z.string().optional(),
  /** Something works only partly (e.g. multicast groups could not be joined, unicast still works). */
  warning: z.string().optional(),
});
export type InputStatus = z.infer<typeof inputStatusSchema>;

/** `GET /inputs` rows: the source and its live status. */
export const inputViewSchema = z.object({
  ...inputSourceShape,
  id: z.string(),
  status: inputStatusSchema,
});
export type InputView = z.infer<typeof inputViewSchema>;

export const inputValuesSchema = z.object({
  inputId: z.string(),
  /** The source universe the values belong to. */
  universe: universeSchema,
  /** The Beacon universe they feed. */
  beaconUniverse: universeSchema,
  at: timestampSchema,
  /** Whether the source is delivering this universe right now (else all zeros). */
  active: z.boolean(),
  /** 512 slot values, 0-255 (slot 1 is index 0). */
  values: z.array(z.number().int().min(0).max(255)).length(512),
});
export type InputValues = z.infer<typeof inputValuesSchema>;

// ---- serial (USB DMX) devices ---------------------------------------------------------------

export const SERIAL_DEVICE_KINDS = ['enttec-pro', 'enttec-pro-mk2', 'dmxking', 'unknown'] as const;

export const serialDeviceSchema = z.object({
  path: z.string(),
  serialNumber: z.string().optional(),
  manufacturer: z.string().optional(),
  kind: z.enum(SERIAL_DEVICE_KINDS),
});
export type SerialDevice = z.infer<typeof serialDeviceSchema>;

/** `GET /hardware/serial` */
export const serialDevicesSchema = z.object({
  /** False when the serial port library cannot be loaded on this machine. */
  available: z.boolean(),
  error: z.string().optional(),
  devices: z.array(serialDeviceSchema),
});
export type SerialDevices = z.infer<typeof serialDevicesSchema>;

/** Connection status of one Enttec output (`GET /outputs/status`). */
export const enttecOutputStatusSchema = z.object({
  id: z.string(),
  universe: universeSchema,
  connected: z.boolean(),
  path: z.string().nullable(),
  serialNumber: z.string().nullable(),
  error: z.string().nullable(),
});
export type EnttecOutputStatus = z.infer<typeof enttecOutputStatusSchema>;

// ---- RDM (SPEC §8.3) ----------------------------------------------------------------------

export const RDM_LINE_KINDS = ['enttec', 'artnet', 'simulated'] as const;
export const RDM_LINE_STATUSES = ['idle', 'discovering', 'error'] as const;

/** One DMX line RDM can run on (an Enttec output, an Art-Net node port, the simulator). */
export const rdmLineSchema = z.object({
  id: z.string(),
  kind: z.enum(RDM_LINE_KINDS),
  name: z.string(),
  /** The Beacon universe the line carries. */
  universe: universeSchema,
  status: z.enum(RDM_LINE_STATUSES),
  error: z.string().optional(),
});
export type RdmLine = z.infer<typeof rdmLineSchema>;

/** `ESTA manufacturer:device` in lower-case hex, e.g. `4d4d:0000002a`. */
export const rdmUidSchema = z.string().regex(/^[0-9a-f]{4}:[0-9a-f]{8}$/i, 'expected a RDM UID');

export const rdmMatchSchema = z.object({
  /** The venue profile id when the profile is already in the venue, else the library key. */
  profileId: z.string(),
  inVenue: z.boolean(),
  /** Key in the fixture library (absent for a profile that only exists in the venue). */
  libraryKey: z.string().optional(),
  /** The mode that corresponds to the device's current personality, when it can be told. */
  modeId: z.string().optional(),
  modeName: z.string().optional(),
  /** `name`, `personality-index`, `footprint`, `only-mode`, or `unknown-mode` (profile only). */
  confidence: z.string(),
  matchedBy: z.enum(['rdm-id', 'name']),
  name: z.string(),
});
export type RdmMatch = z.infer<typeof rdmMatchSchema>;

export const rdmDeviceViewSchema = z.object({
  uid: rdmUidSchema,
  manufacturerId: z.number().int(),
  modelId: z.number().int(),
  manufacturer: z.string().optional(),
  model: z.string().optional(),
  label: z.string().optional(),
  softwareVersion: z.string().optional(),
  startAddress: z.number().int().min(0).max(512),
  footprint: z.number().int().min(0),
  personality: z.object({
    /** 1-based. */
    current: z.number().int(),
    count: z.number().int(),
    descriptions: z.array(z.string()).optional(),
  }),
  lampHours: z.number().optional(),
  sensors: z
    .array(z.object({ name: z.string(), value: z.number(), unit: z.string().optional() }))
    .optional(),
  status: z.array(z.object({ type: z.string(), text: z.string() })).optional(),
  match: rdmMatchSchema.optional(),
  /** The fixture patched at this line's universe and the device's start address. */
  fixtureId: z.string().optional(),
  /** The device's DMX range overlaps another patched fixture or device on the same line. */
  conflict: z.boolean().optional(),
});
export type RdmDeviceView = z.infer<typeof rdmDeviceViewSchema>;

/** Events of the `rdm` WebSocket topic. */
export const rdmEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('progress'),
    lineId: z.string(),
    found: z.number().int(),
    done: z.boolean(),
  }),
  z.object({ type: z.literal('device'), lineId: z.string(), device: rdmDeviceViewSchema }),
  z.object({ type: z.literal('lost'), lineId: z.string(), uid: rdmUidSchema }),
]);
export type RdmEvent = z.infer<typeof rdmEventSchema>;
