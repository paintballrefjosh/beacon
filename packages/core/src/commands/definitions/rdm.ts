import { z } from 'zod';
import { defineCommand } from '../define.js';
import { fixtureSchema } from '../../schemas/fixture.js';
import { dmxAddressSchema } from '../../schemas/common.js';
import { rdmDeviceViewSchema, rdmUidSchema } from '../../schemas/hardware.js';

// RDM commands (SPEC §8.3). The permission is `patch.edit` (Admin by default): SPEC §17 decision 8
// keeps patching Admin-only, and re-addressing a device is patching. Writes to a device cannot
// be undone. `rdm.discover` and `rdm.refresh` are the only ones offered to MCP clients.
//
// Show Lock: `rdm.discover` and `rdm.identify` touch the live DMX line (`liveOutput`); the
// writes (`setAddress`, `setPersonality`, `setLabel`, `patch`) are `showEdit`. Non-UI callers are
// blocked from all of them while the lock is on; `rdm.refresh` only reads.

const lineId = z.string().min(1).max(200);
const uid = rdmUidSchema;

const deviceWrite = {
  category: 'rdm',
  permission: 'patch.edit',
  undoable: false,
  showEdit: true,
  mcp: false,
} as const;

export const rdmDiscover = defineCommand({
  name: 'rdm.discover',
  category: 'rdm',
  permission: 'patch.edit',
  undoable: false,
  liveOutput: true,
  idempotent: true,
  title: 'Discover RDM devices',
  description:
    'Find the RDM devices on a line (see `GET /rdm/lines`): an Enttec USB DMX output, an Art-Net ' +
    'node port or the simulator. Incremental by default (known devices are verified, new ones ' +
    'found); `full: true` searches the whole UID space again. One discovery runs per line at a ' +
    'time (CONFLICT otherwise); progress is pushed on the `rdm` WebSocket topic. Each device ' +
    'comes with its best fixture-library match and the patched fixture at its address, if any.',
  input: z.object({ lineId, full: z.boolean().default(false) }),
  output: z.object({
    devices: z.array(rdmDeviceViewSchema),
    /** UIDs seen for the first time. */
    added: z.array(uid),
    /** UIDs that were known but did not answer any more. */
    lost: z.array(uid),
  }),
});

export const rdmIdentify = defineCommand({
  ...deviceWrite,
  name: 'rdm.identify',
  showEdit: false,
  liveOutput: true,
  idempotent: true,
  title: 'Identify RDM device',
  description: "Turn a device's identify mode (it flashes or lights up) on or off.",
  input: z.object({ lineId, uid, on: z.boolean() }),
  output: z.object({ uid, on: z.boolean() }),
});

export const rdmSetAddress = defineCommand({
  ...deviceWrite,
  name: 'rdm.setAddress',
  idempotent: true,
  title: 'Set RDM start address',
  description:
    "Set a device's DMX start address (1-512) and return the device with the address read back. " +
    'It does not change the patch: use `rdm.patch` with mode `create` to patch what the devices ' +
    'report, or `readdress` to move the devices to the patch.',
  input: z.object({ lineId, uid, address: dmxAddressSchema }),
  output: rdmDeviceViewSchema,
});

export const rdmSetPersonality = defineCommand({
  ...deviceWrite,
  name: 'rdm.setPersonality',
  idempotent: true,
  title: 'Set RDM personality',
  description:
    "Change a device's personality (mode, 1-based). The footprint and start address may " +
    'change; the refreshed device is returned.',
  input: z.object({ lineId, uid, personality: z.number().int().min(1).max(255) }),
  output: rdmDeviceViewSchema,
});

export const rdmSetLabel = defineCommand({
  ...deviceWrite,
  name: 'rdm.setLabel',
  idempotent: true,
  title: 'Set RDM device label',
  description: "Set a device's label (up to 32 characters) and return the device.",
  input: z.object({ lineId, uid, label: z.string().max(32) }),
  output: rdmDeviceViewSchema,
});

export const rdmRefresh = defineCommand({
  name: 'rdm.refresh',
  category: 'rdm',
  permission: 'patch.edit',
  undoable: false,
  readOnly: true,
  // Reads, but puts RDM traffic on the DMX line: not while the show is locked.
  showEdit: true,
  idempotent: true,
  title: 'Refresh RDM device',
  description:
    'Read a device again: labels, software version, lamp hours, sensors and status messages.',
  input: z.object({ lineId, uid }),
  output: rdmDeviceViewSchema,
});

export const rdmPatch = defineCommand({
  ...deviceWrite,
  undoable: true,
  name: 'rdm.patch',
  title: 'Patch from RDM',
  description:
    '`create`: add a fixture for each device at the universe and start address it reports, using ' +
    'its matched library profile and mode (the profile is imported into the venue if needed; ' +
    'devices without a match are skipped). The fixture is tagged `rdm:<uid>` so it stays linked ' +
    'to its device. Undoable like `fixture.add`. `readdress`: set each ' +
    "device's start address to the address of its fixture: the one tagged `rdm:<uid>`, else (when " +
    "there are as many untagged fixtures of the same profile in the line's universe as devices " +
    'to place) the fixtures in address order. Devices without a fixture are skipped. Device ' +
    'writes cannot be undone.',
  input: z.object({
    lineId,
    uids: z.array(uid).min(1).max(512),
    mode: z.enum(['create', 'readdress']),
  }),
  output: z.object({
    mode: z.enum(['create', 'readdress']),
    /** `create`: the new fixtures. */
    fixtures: z.array(fixtureSchema),
    /** `readdress`: the addresses the devices now report. */
    readdressed: z.array(z.object({ uid, address: z.number().int(), from: z.number().int() })),
    skipped: z.array(z.object({ uid, reason: z.string() })),
    warnings: z.array(z.string()),
  }),
});

export const rdmCommands = [
  rdmDiscover,
  rdmIdentify,
  rdmSetAddress,
  rdmSetPersonality,
  rdmSetLabel,
  rdmRefresh,
  rdmPatch,
] as const;
