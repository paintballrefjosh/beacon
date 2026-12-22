import { z } from 'zod';
import { defineCommand } from '../define.js';
import { universeSchema } from '../../schemas/common.js';
import {
  artnetMappedNodeSchema,
  artnetOverrideSchema,
  artnetPortKeySchema,
} from '../../schemas/artnet-devices.js';

// Art-Net per-port universe overrides (SPEC §8.1.1). Part of the output configuration of this
// server: Admin commands (`output.configure`), undoable, UI-only while Show Lock is on, and not
// offered to MCP clients.

const artnetCommand = {
  category: 'output',
  permission: 'output.configure',
  undoable: true,
  showEdit: true,
  mcp: false,
} as const;

export const artnetSetOverride = defineCommand({
  ...artnetCommand,
  name: 'artnet.setOverride',
  idempotent: true,
  title: 'Override an Art-Net port universe',
  description:
    'Send Beacon universe `universe` to one output port of an Art-Net node, instead of the ' +
    'universe the port is set to on the node. Beacon unicasts it to the node as the ' +
    "Port-Address the port listens to; the node is not changed. The port is named by the node's " +
    'MAC address (`deviceId`, from the Art-Net device list), bind index and slot, so the ' +
    'override survives a change of IP address and restarts. Refused when another port of the ' +
    'node that listens to the same Port-Address has a different override.',
  input: artnetPortKeySchema.extend({ universe: universeSchema.max(32768) }),
  output: artnetOverrideSchema,
});

export const artnetClearOverride = defineCommand({
  ...artnetCommand,
  name: 'artnet.clearOverride',
  title: 'Clear an Art-Net port override',
  description:
    'Remove the universe override of one Art-Net output port: the port gets the universe it is ' +
    'set to on the node again.',
  input: artnetPortKeySchema,
  output: artnetPortKeySchema.extend({ cleared: z.literal(true) }),
});

const deviceInput = z.object({ deviceId: z.string().min(1).max(100) });

export const artnetMapNode = defineCommand({
  ...artnetCommand,
  name: 'artnet.mapNode',
  idempotent: true,
  title: 'Map an Art-Net node',
  description:
    'Let Beacon send Art-Net to a discovered node (`deviceId`: its MAC address, from the ' +
    'Art-Net device list): each output port of the node gets the universe it listens to, by ' +
    'unicast, also while the node is offline. A node that is not mapped gets nothing from ' +
    'Beacon. Refused for controllers, configuration tools and this computer.',
  input: deviceInput,
  output: artnetMappedNodeSchema,
});

export const artnetUnmapNode = defineCommand({
  ...artnetCommand,
  name: 'artnet.unmapNode',
  title: 'Unmap an Art-Net node',
  description:
    'Stop sending Art-Net to a node (`deviceId`: its MAC address). The node stays in the ' +
    'device list. Its port overrides are kept but do nothing until it is mapped again.',
  input: deviceInput,
  output: deviceInput.extend({ unmapped: z.literal(true) }),
});

export const artnetSetAlias = defineCommand({
  ...artnetCommand,
  name: 'artnet.setAlias',
  idempotent: true,
  title: 'Name an Art-Net node',
  description:
    'Give a node (`deviceId`: its MAC address) a name in Beacon, for nodes whose own name cannot ' +
    "be set. It is shown instead of the node's name. `alias` null (or empty) removes it. The " +
    'node itself is not changed.',
  input: deviceInput.extend({ alias: z.string().trim().max(60).nullable() }),
  output: deviceInput.extend({ alias: z.string().nullable() }),
});

export const artnetCommands = [
  artnetSetOverride,
  artnetClearOverride,
  artnetMapNode,
  artnetUnmapNode,
  artnetSetAlias,
] as const;
