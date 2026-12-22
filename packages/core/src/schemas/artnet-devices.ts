import { z } from 'zod';
import { universeSchema } from './common.js';

/**
 * Art-Net devices (SPEC §8.1.1): the live device list built from continuous ArtPoll / ArtPollReply
 * discovery, what Beacon sends each output port, per-port universe overrides, and the flags. `GET /outputs/artnet/devices` returns a snapshot; the `artnet` WebSocket topic pushes
 * a fresh one whenever it changes and about every poll.
 */

const portAddressSchema = z.number().int().min(0).max(32767);

/** The Beacon universe a node port listens to, or an override names (Art-Net: 1..32768). */
const artnetUniverseSchema = universeSchema.max(32768);
const bindIndexSchema = z.number().int().min(0).max(255);
const slotSchema = z.number().int().min(0).max(3);
const deviceIdSchema = z.string().min(1).max(100);

/** One output port of a node: the device (MAC, or IP when it reports none), bind and slot. */
export const artnetPortKeySchema = z.object({
  deviceId: deviceIdSchema,
  bindIndex: bindIndexSchema,
  /** Position in its ArtPollReply, 0-3. */
  slot: slotSchema,
});
export type ArtnetPortKey = z.infer<typeof artnetPortKeySchema>;

/** The id of the override of a port. */
export function artnetOverrideId(key: ArtnetPortKey): string {
  return `${key.deviceId}/${key.bindIndex}/${key.slot}`;
}

/**
 * A per-port universe override: Beacon sends `universe` to this port instead of the universe the
 * port is set to on the node. The node is never changed. Stored with the output configuration.
 */
export const artnetOverrideSchema = artnetPortKeySchema.extend({
  id: z.string().min(1).max(120),
  /** The Beacon universe the port receives instead. */
  universe: artnetUniverseSchema,
  /** The node's name and port number when the override was made (to show while it is away). */
  deviceName: z.string().max(100),
  port: z.number().int().min(1),
});
export type ArtnetOverride = z.infer<typeof artnetOverrideSchema>;

/**
 * A node an Admin has mapped: Beacon sends its output ports their universes by unicast, also while
 * the node is offline (at its last address). Nothing is sent to a node that is not mapped.
 */
export const artnetMappedNodeSchema = z.object({
  /** The node's id: its MAC address (IP address for a node that reports none). */
  id: deviceIdSchema,
  /** The node's name when it was mapped, to show while it is away. */
  deviceName: z.string().max(100),
  ip: z.string().max(45),
  /** The node as last heard (ports and names), kept so it can be sent to before it answers. */
  snapshot: z.record(z.string(), z.unknown()).nullable().default(null),
});
export type ArtnetMappedNode = z.infer<typeof artnetMappedNodeSchema>;

/**
 * A name an Admin gave a node in Beacon, for nodes whose own name cannot be set. Shown instead of
 * the node's name in the Art-Net devices window, the flags and the offline alert. The node itself
 * is never changed.
 */
export const artnetAliasSchema = z.object({
  /** The node's id: its MAC address (IP address for a node that reports none). */
  id: deviceIdSchema,
  alias: z.string().trim().min(1).max(60),
});
export type ArtnetAlias = z.infer<typeof artnetAliasSchema>;

export const ARTNET_FEED_KINDS = ['override', 'unicast', 'auto', 'broadcast'] as const;

/** Where Beacon sends a universe that reaches a port. */
export const artnetFeedSchema = z.object({
  /** The Beacon universe. */
  universe: universeSchema,
  /**
   * `override`: unicast because of the port's override. `unicast`: an Art-Net output of the
   * universe lists the device's IP address. `auto`: unicast because discovery found the port
   * listening. `broadcast`: broadcast to every node on the network.
   */
  via: z.enum(ARTNET_FEED_KINDS),
});
export type ArtnetFeed = z.infer<typeof artnetFeedSchema>;

export const artnetPortViewSchema = z.object({
  /** The port's number on the device, from 1 (both directions of one connector share it). */
  number: z.number().int(),
  /** Position in its ArtPollReply, 0-3. */
  slot: slotSchema,
  bindIndex: bindIndexSchema,
  /** `output`: the node outputs what it receives. `input`: it reads its connector and sends. */
  direction: z.enum(['output', 'input']),
  protocol: z.string(),
  /** 15-bit Port-Address (net:sub-net:universe) the port is set to on the node. */
  portAddress: portAddressSchema,
  /** The Port-Address as `net:sub-net:universe`. */
  address: z.string(),
  /**
   * The node's universe: the Beacon universe its Port-Address stands for (the universe whose
   * Art-Net output uses that `portAddress`, else the Port-Address plus one).
   */
  universe: z.number().int().min(1),
  /** The universe override of this port, if any. */
  override: z.object({ universe: universeSchema }).nullable(),
  /** Output: transmitting. Input: receiving. */
  active: z.boolean(),
  merging: z.boolean(),
  shortCircuit: z.boolean(),
  mergeMode: z.enum(['htp', 'ltp']),
  /** The port is switched to sACN: Art-Net universes do not apply. */
  sacn: z.boolean(),
  disabled: z.boolean(),
  receiveErrors: z.boolean(),
  /** Output ports: the Beacon universes that reach this port. Empty: Beacon sends it nothing. */
  feeds: z.array(artnetFeedSchema),
});
export type ArtnetPortView = z.infer<typeof artnetPortViewSchema>;

export const artnetDeviceViewSchema = z.object({
  /** The MAC address, or the IP address for a node that reports no MAC. */
  id: z.string(),
  ip: z.string(),
  mac: z.string(),
  shortName: z.string(),
  longName: z.string(),
  /** The name an Admin gave the node in Beacon, if any. */
  alias: z.string().nullable(),
  nodeReport: z.string(),
  /** Firmware revision as `major.minor`. */
  firmware: z.string(),
  oem: z.number().int(),
  estaManufacturer: z.number().int(),
  /** The manufacturer when the ESTA code is a known one. */
  manufacturer: z.string().nullable(),
  /** `node`, `controller`, `media`, `route`, `backup`, `config`, `visual` or `unknown`. */
  style: z.string(),
  online: z.boolean(),
  /** When the latest reply arrived. */
  lastSeenAt: z.string(),
  /** Milliseconds since then, at the time of the snapshot. */
  ageMs: z.number().int().min(0),
  /** ArtPolls since the latest reply. */
  missedPolls: z.number().int().min(0),
  rdmCapable: z.boolean(),
  supports15Bit: z.boolean(),
  webConfig: z.boolean(),
  dhcp: z.boolean(),
  bindIndexes: z.array(z.number().int()),
  ports: z.array(artnetPortViewSchema),
  /** Beacon never sends to it by itself: a controller, a configuration tool or this computer. */
  excluded: z.boolean(),
  /** An Admin mapped it: Beacon sends it its universes. A node that is not mapped gets nothing. */
  mapped: z.boolean(),
  /** Beacon sends at least one universe to this IP address by unicast. */
  receivesUnicast: z.boolean(),
});
export type ArtnetDeviceView = z.infer<typeof artnetDeviceViewSchema>;

/** One click that resolves a flag. */
export const artnetFixSchema = z.discriminatedUnion('kind', [
  /**
   * Configure Beacon: send `universe` to `address` by unicast as Art-Net Port-Address
   * `portAddress` (default: universe - 1), replacing what that universe and that Port-Address
   * were sent to that address as before.
   */
  z.object({
    kind: z.literal('beacon-send'),
    universe: universeSchema,
    address: z.string(),
    portAddress: portAddressSchema.optional(),
  }),
  /** Configure Beacon: stop sending `universe` (every universe when omitted) to `address`. */
  z.object({
    kind: z.literal('beacon-remove'),
    universe: universeSchema.optional(),
    address: z.string(),
  }),
  /** Configure Beacon: add an Art-Net output (automatic / broadcast mode) for `universe`. */
  z.object({ kind: z.literal('add-output'), universe: universeSchema }),
  /** Clear a port's universe override. */
  artnetPortKeySchema.extend({ kind: z.literal('override-clear'), port: z.number().int() }),
]);
export type ArtnetFix = z.infer<typeof artnetFixSchema>;

export const ARTNET_FLAG_KINDS = [
  'port-unfed',
  'route-unheard',
  'duplicate-output',
  'node-offline',
  'override-no-output',
  'override-unreachable',
  'override-conflict',
  'override-shared',
  'override-replaces-unicast',
] as const;
export type ArtnetFlagKind = (typeof ARTNET_FLAG_KINDS)[number];

export const artnetFlagSchema = z.object({
  /** Stable while the problem lasts. */
  id: z.string(),
  kind: z.enum(ARTNET_FLAG_KINDS),
  /** `warning`: the output probably does not work as set up. `notice`: may be intended. */
  severity: z.enum(['warning', 'notice']),
  /** A short English sentence. The web UI words it itself from `kind`, `variant` and `params`. */
  message: z.string(),
  /** Which wording of the kind applies, when there are several. */
  variant: z.string().optional(),
  /** The values of the sentence: names, universe numbers, port numbers. */
  params: z.record(z.string(), z.union([z.string(), z.number()])),
  deviceId: z.string().nullable(),
  /** The device's IP, or the address Beacon sends to when no device answers there. */
  address: z.string().nullable(),
  port: z.number().int().nullable(),
  fixes: z.array(artnetFixSchema),
});
export type ArtnetFlag = z.infer<typeof artnetFlagSchema>;

/** A unicast address in Beacon's output configuration that no device has answered from. */
export const artnetMissingSchema = z.object({
  address: z.string(),
  universes: z.array(universeSchema),
});

export const artnetSnapshotSchema = z.object({
  at: z.string(),
  /** The server is polling: Art-Net output is in use, or someone is watching. */
  polling: z.boolean(),
  /** Discovery routes Art-Net output (`artnetDiscovery` of the output configuration). */
  routing: z.boolean(),
  pollIntervalMs: z.number().int(),
  offlineAfterMissedPolls: z.number().int(),
  pollsSent: z.number().int(),
  /** The broadcast addresses ArtPoll goes to. */
  targets: z.array(z.string()),
  /** Why polling cannot run (the Art-Net port is taken, for example). */
  error: z.string().nullable(),
  /** The Beacon universes that have an enabled Art-Net output. */
  universes: z.array(universeSchema),
  devices: z.array(artnetDeviceViewSchema),
  /** Every stored override, with whether its port is among the devices. */
  overrides: z.array(artnetOverrideSchema.extend({ present: z.boolean() })),
  flags: z.array(artnetFlagSchema),
  /** Discovered nodes (not controllers or this computer) that are not mapped. */
  unmapped: z.number().int().min(0),
  /** Unicast destinations of the output configuration with no device behind them. */
  missing: z.array(artnetMissingSchema),
});
export type ArtnetSnapshot = z.infer<typeof artnetSnapshotSchema>;

/** `POST /outputs/artnet/assign`: one-click changes of Beacon's output configuration. */
export const artnetAssignSchema = z.discriminatedUnion('mode', [
  /**
   * Send `universe` to `address` by unicast as Art-Net Port-Address `portAddress` (default:
   * universe - 1). That replaces any other way `universe` reached `address`, and any other
   * universe sent there as the same Port-Address.
   */
  z.object({
    mode: z.literal('beacon'),
    universe: universeSchema,
    address: z.ipv4(),
    portAddress: portAddressSchema.optional(),
  }),
  /** Stop sending `universe` (every universe when omitted) to `address`. */
  z.object({
    mode: z.literal('beacon-remove'),
    universe: universeSchema.optional(),
    address: z.ipv4(),
  }),
  /**
   * Give `universe` an Art-Net output in broadcast (automatic) mode and enable the universe.
   * Nothing changes when it already has an enabled Art-Net output.
   */
  z.object({ mode: z.literal('add-output'), universe: artnetUniverseSchema }),
]);
export type ArtnetAssign = z.infer<typeof artnetAssignSchema>;

export const artnetAssignResultSchema = z.object({
  mode: z.enum(['beacon', 'beacon-remove', 'add-output']),
});
export type ArtnetAssignResult = z.infer<typeof artnetAssignResultSchema>;
