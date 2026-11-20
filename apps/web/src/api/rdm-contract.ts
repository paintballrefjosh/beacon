import { defineCommand } from '@beacon/core';
import { z } from 'zod';

/**
 * The web's view of the RDM contract (SPEC §8.3, M7). The server side is built in parallel, so
 * the REST read models, the `rdm` WebSocket topic and the `rdm.*` commands are described here,
 * in one file, to be replaced by the shared definitions after the merge.
 *
 *   GET /rdm/lines                    -> RdmLine[]
 *   GET /rdm/lines/{lineId}/devices   -> RdmDevice[]
 *   WS topic `rdm`                    -> RdmEvent
 *   commands (permission `patch.edit`): rdm.discover / identify / setAddress / setPersonality /
 *   setLabel / refresh / patch
 */

/** Optional text that may arrive as `null`. */
const optionalText = z
  .string()
  .nullish()
  .transform((value) => value ?? undefined);
const optionalNumber = z
  .number()
  .nullish()
  .transform((value) => value ?? undefined);

export const RDM_LINE_KINDS = ['enttec', 'artnet', 'simulated'] as const;
export const RDM_LINE_STATUSES = ['idle', 'discovering', 'error'] as const;

export const rdmLineSchema = z.object({
  id: z.string(),
  kind: z.enum(RDM_LINE_KINDS),
  name: z.string(),
  universe: z.number().int(),
  status: z.enum(RDM_LINE_STATUSES),
  error: optionalText,
});
export type RdmLine = z.infer<typeof rdmLineSchema>;

export const rdmDeviceSchema = z.object({
  uid: z.string(),
  manufacturerId: z.number().int(),
  modelId: z.number().int(),
  manufacturer: optionalText,
  model: optionalText,
  label: optionalText,
  softwareVersion: optionalText,
  startAddress: z.number().int(),
  footprint: z.number().int(),
  personality: z.object({
    current: z.number().int(),
    count: z.number().int(),
    descriptions: z
      .array(z.string())
      .nullish()
      .transform((value) => value ?? undefined),
  }),
  lampHours: optionalNumber,
  sensors: z
    .array(z.object({ name: z.string(), value: z.number(), unit: optionalText }))
    .nullish()
    .transform((value) => value ?? undefined),
  status: z
    .array(z.object({ type: z.string(), text: z.string() }))
    .nullish()
    .transform((value) => value ?? undefined),
  match: z
    .object({
      profileId: z.string(),
      modeId: optionalText,
      confidence: z.string(),
      name: z.string(),
    })
    .nullish()
    .transform((value) => value ?? undefined),
  fixtureId: optionalText,
  conflict: z
    .boolean()
    .nullish()
    .transform((value) => value ?? false),
});
export type RdmDevice = z.infer<typeof rdmDeviceSchema>;

export const rdmLinesSchema = z.array(rdmLineSchema);
export const rdmDevicesSchema = z.array(rdmDeviceSchema);

export const rdmEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('progress'),
    lineId: z.string(),
    found: z.number(),
    done: z.boolean(),
  }),
  z.object({ type: z.literal('device'), lineId: z.string(), device: rdmDeviceSchema }),
  z.object({ type: z.literal('lost'), lineId: z.string(), uid: z.string() }),
]);
export type RdmEvent = z.infer<typeof rdmEventSchema>;

/** Parse a raw `rdm` event; `null` for anything this UI does not understand. */
export function parseRdmEvent(data: unknown): RdmEvent | null {
  const parsed = rdmEventSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}

// ---- commands ------------------------------------------------------------------------------

const rdmCommand = {
  category: 'rdm',
  permission: 'patch.edit',
  undoable: false,
  showEdit: false,
  mcp: false,
} as const;

const lineId = z.string().min(1);
const uid = z.string().min(1);

export const rdmDiscover = defineCommand({
  ...rdmCommand,
  name: 'rdm.discover',
  title: 'Discover RDM devices',
  description:
    'Search an RDM line for devices. `full` forces a full discovery instead of a quick check.',
  input: z.object({ lineId, full: z.boolean().optional() }),
  output: z.object({
    devices: z.array(rdmDeviceSchema),
    added: z.unknown().optional(),
    lost: z.unknown().optional(),
  }),
});

export const rdmIdentify = defineCommand({
  ...rdmCommand,
  name: 'rdm.identify',
  title: 'Identify RDM device',
  description: 'Switch the identify mode of a device on or off.',
  input: z.object({ lineId, uid, on: z.boolean() }),
  output: z.unknown(),
});

export const rdmSetAddress = defineCommand({
  ...rdmCommand,
  name: 'rdm.setAddress',
  title: 'Set RDM start address',
  description: 'Change the DMX start address of a device.',
  input: z.object({ lineId, uid, address: z.number().int().min(1).max(512) }),
  output: z.unknown(),
});

export const rdmSetPersonality = defineCommand({
  ...rdmCommand,
  name: 'rdm.setPersonality',
  title: 'Set RDM personality',
  description: 'Change the personality (mode) of a device.',
  input: z.object({ lineId, uid, personality: z.number().int().min(1) }),
  output: z.unknown(),
});

export const rdmSetLabel = defineCommand({
  ...rdmCommand,
  name: 'rdm.setLabel',
  title: 'Set RDM label',
  description: 'Change the label a device carries.',
  input: z.object({ lineId, uid, label: z.string().max(32) }),
  output: z.unknown(),
});

export const rdmRefresh = defineCommand({
  ...rdmCommand,
  name: 'rdm.refresh',
  title: 'Refresh RDM device',
  description: 'Read a device again: sensors, status messages, lamp hours and software version.',
  input: z.object({ lineId, uid }),
  output: z.unknown(),
});

export const RDM_PATCH_MODES = ['create', 'readdress'] as const;
export type RdmPatchMode = (typeof RDM_PATCH_MODES)[number];

export const rdmPatch = defineCommand({
  ...rdmCommand,
  name: 'rdm.patch',
  title: 'Patch from RDM',
  description:
    'Create fixtures from discovered devices at their current addresses (`create`), or ' +
    're-address devices to match the patch (`readdress`).',
  input: z.object({ lineId, uids: z.array(uid).min(1), mode: z.enum(RDM_PATCH_MODES) }),
  output: z.unknown(),
});

/** How many items a discovery result lists (`added`/`lost` may be a list or a count). */
export function countOf(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  return typeof value === 'number' ? value : 0;
}
