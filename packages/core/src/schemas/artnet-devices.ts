import { z } from 'zod';
import { universeSchema } from './common.js';

/**
 * Art-Net devices (SPEC §8.1.1): the live device list built from continuous ArtPoll / ArtPollReply
 * discovery, how each output port lines up with what Beacon sends, and the mismatches between
 * the two. `GET /outputs/artnet/devices` returns a snapshot; the `artnet` WebSocket topic pushes
 * a fresh one whenever it changes and about every poll.
 */

const portAddressSchema = z.number().int().min(0).max(32767);

/** Where Beacon sends a universe that reaches a port. */
export const artnetFeedSchema = z.object({
  /** The Beacon universe. */
  universe: universeSchema,
  /** `unicast` to the device's IP address, or `broadcast` (every node on the network). */
  via: z.enum(['unicast', 'broadcast']),
});
export type ArtnetFeed = z.infer<typeof artnetFeedSchema>;

export const artnetPortViewSchema = z.object({
  /** The port's number on the device, from 1 (both directions of one connector share it). */
  number: z.number().int(),
  /** Position in its ArtPollReply, 0-3 (what ArtAddress addresses). */
  slot: z.number().int().min(0).max(3),
  bindIndex: z.number().int().min(0).max(255),
  /** `output`: the node outputs what it receives. `input`: it reads its connector and sends. */
  direction: z.enum(['output', 'input']),
  protocol: z.string(),
  /** 15-bit Port-Address (net:sub-net:universe). */
  portAddress: portAddressSchema,
  /** The Port-Address as `net:sub-net:universe`. */
  address: z.string(),
  /** The Beacon universe number of that Port-Address under the default mapping (address + 1). */
  universe: z.number().int().min(1),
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
  /**
   * Whether the node's Port-Addresses can be programmed over the network (ArtAddress):
   * `network`, `panel` (set on the device) or `unknown` (the node does not say).
   */
  remoteConfig: z.enum(['network', 'panel', 'unknown']),
  rdmCapable: z.boolean(),
  supports15Bit: z.boolean(),
  webConfig: z.boolean(),
  dhcp: z.boolean(),
  bindIndexes: z.array(z.number().int()),
  ports: z.array(artnetPortViewSchema),
  /** Beacon sends at least one universe to this IP address by unicast. */
  configuredInBeacon: z.boolean(),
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
  /** Program the node: ArtAddress sets this port to `portAddress`. Needs confirmation. */
  z.object({
    kind: z.literal('node-program'),
    deviceId: z.string(),
    bindIndex: z.number().int().min(0).max(255),
    slot: z.number().int().min(0).max(3),
    port: z.number().int(),
    portAddress: portAddressSchema,
    /** The Beacon universe the port then receives. */
    universe: universeSchema,
  }),
  /** Configure Beacon: stop sending `universe` (every universe when omitted) to `address`. */
  z.object({
    kind: z.literal('beacon-remove'),
    universe: universeSchema.optional(),
    address: z.string(),
  }),
]);
export type ArtnetFix = z.infer<typeof artnetFixSchema>;

export const ARTNET_FLAG_KINDS = [
  'universe-mismatch',
  'port-unfed',
  'route-unheard',
  'duplicate-output',
  'node-offline',
] as const;

export const artnetFlagSchema = z.object({
  /** Stable while the problem lasts. */
  id: z.string(),
  kind: z.enum(ARTNET_FLAG_KINDS),
  /** `warning`: the output probably does not work as set up. `notice`: may be intended. */
  severity: z.enum(['warning', 'notice']),
  /** A short sentence, e.g. "Port 2 is set to universe 5 on the device; Beacon sends universe 3 to it". */
  message: z.string(),
  deviceId: z.string().nullable(),
  /** The device's IP, or the address Beacon sends to when no device answers there. */
  address: z.string().nullable(),
  port: z.number().int().nullable(),
  fixes: z.array(artnetFixSchema),
  /** Why no fix is offered, or what to check on the device. */
  hint: z.string().optional(),
});
export type ArtnetFlag = z.infer<typeof artnetFlagSchema>;

/** A unicast address in Beacon's output configuration that no device has answered from. */
export const artnetMissingSchema = z.object({
  address: z.string(),
  universes: z.array(universeSchema),
});

export const artnetSnapshotSchema = z.object({
  at: z.string(),
  /** The server is polling (someone is watching). */
  polling: z.boolean(),
  pollIntervalMs: z.number().int(),
  offlineAfterMissedPolls: z.number().int(),
  pollsSent: z.number().int(),
  /** The broadcast addresses ArtPoll goes to. */
  targets: z.array(z.string()),
  /** Why polling cannot run (the Art-Net port is taken, for example). */
  error: z.string().nullable(),
  devices: z.array(artnetDeviceViewSchema),
  flags: z.array(artnetFlagSchema),
  /** Unicast destinations of the output configuration with no device behind them. */
  missing: z.array(artnetMissingSchema),
});
export type ArtnetSnapshot = z.infer<typeof artnetSnapshotSchema>;

/** `POST /outputs/artnet/assign`. */
export const artnetAssignSchema = z.discriminatedUnion('mode', [
  /**
   * Configure Beacon's output: send `universe` to `address` by unicast as Art-Net Port-Address
   * `portAddress` (default: universe - 1). That replaces any other way `universe` reached
   * `address`, and any other universe sent there as the same Port-Address.
   */
  z.object({
    mode: z.literal('beacon'),
    universe: universeSchema,
    address: z.ipv4(),
    portAddress: portAddressSchema.optional(),
  }),
  /** Configure Beacon's output: stop sending `universe` (every universe when omitted) to `address`. */
  z.object({
    mode: z.literal('beacon-remove'),
    universe: universeSchema.optional(),
    address: z.ipv4(),
  }),
  /** Program the node with ArtAddress. Changes the device: `confirm` must be true. */
  z.object({
    mode: z.literal('node'),
    deviceId: z.string().min(1).max(100),
    bindIndex: z.number().int().min(0).max(255),
    slot: z.number().int().min(0).max(3),
    portAddress: portAddressSchema,
    confirm: z.literal(true),
  }),
]);
export type ArtnetAssign = z.infer<typeof artnetAssignSchema>;

export const artnetAssignResultSchema = z.object({
  mode: z.enum(['beacon', 'beacon-remove', 'node']),
  /** `node` mode: the node reported the new address within a moment. `null` for the other modes. */
  verified: z.boolean().nullable(),
});
export type ArtnetAssignResult = z.infer<typeof artnetAssignResultSchema>;
