import { DEFAULT_OUTPUT_UNIVERSE_COUNT } from '@beacon/core';
import type { OutputConfig } from '@beacon/core';

/**
 * Turns a validated {@link OutputConfig} into a plan of network transports. Pure: no sockets, so
 * it is used both inside the engine worker (to build the sinks) and by the API (to reject
 * configurations the output layer cannot run before they are saved).
 *
 * NOTE: this file is loaded inside the engine worker in source mode, where Node strips types
 * natively. Keep it to erasable TypeScript syntax (no enums, namespaces or constructor parameter
 * properties).
 */

/** sACN sync universe used when an output enables `sync` without naming one. */
export const DEFAULT_SACN_SYNC_UNIVERSE = 63999;
/** Source name when an sACN output does not set one. */
export const DEFAULT_SACN_SOURCE_NAME = 'Beacon';

/** A local IPv4 interface (the subset of `Ipv4Interface` the plan needs). */
export interface InterfaceInfo {
  name: string;
  address: string;
}

/** Where one Beacon universe goes on a transport. */
export interface PlannedRoute {
  /** 1-based Beacon universe. */
  universe: number;
  /** sACN universe number, or Art-Net port-address + 1 (the transport's universe argument). */
  wireUniverse: number;
}

export interface SacnPlan {
  protocol: 'sacn';
  mode: 'multicast' | 'unicast';
  sourceName: string;
  priority: number;
  interfaceAddress: string | undefined;
  preview: boolean;
  syncUniverse: number | undefined;
  /** Destination port; undefined = the protocol's standard port. */
  port: number | undefined;
  /** Destinations per wire universe (unicast mode). */
  unicastDestinations: Record<number, string[]>;
  routes: PlannedRoute[];
}

export interface ArtNetPlan {
  protocol: 'artnet';
  /** Stable for one configuration; keys this transport in an {@link ArtnetRouteTable}. */
  id: string;
  mode: 'broadcast' | 'unicast';
  /** Automatic mode: also broadcast (an Admin's choice); otherwise only mapped nodes get data. */
  broadcast: boolean;
  interfaceAddress: string | undefined;
  sync: boolean;
  /** Destination port; undefined = the protocol's standard port. */
  port: number | undefined;
  unicastDestinations: Record<number, string[]>;
  routes: PlannedRoute[];
}

export type TransportPlan = SacnPlan | ArtNetPlan;

/** Unicast destinations that replace the configured ones for a wire universe of a transport. */
export interface ArtnetDestinations {
  /** May be empty: the universe is then not sent by this transport. */
  addresses: string[];
  /** Destination UDP port; undefined = the transport's. */
  port?: number | undefined;
}

/** A Beacon universe sent to a node port that listens to another Port-Address (an override). */
export interface ArtnetRemapRoute {
  /** The Beacon universe whose values are sent. */
  universe: number;
  /** The Port-Address the packet carries: the one the node's port listens to. */
  portAddress: number;
  addresses: string[];
  port?: number | undefined;
}

export interface ArtnetTransportRouting {
  /** By wire universe (Port-Address + 1). Absent: the configured destinations. */
  destinations: Record<number, ArtnetDestinations>;
  remaps: ArtnetRemapRoute[];
}

/**
 * Where discovery and per-port overrides change Art-Net output (SPEC §8.1.1), by
 * {@link ArtNetPlan.id}. A transport without an entry sends as configured.
 */
export type ArtnetRouteTable = Record<string, ArtnetTransportRouting>;

/** One Enttec USB DMX widget and the universe it sends (port 1). */
export interface EnttecPlan {
  /** The output's `id`, or `enttec-<universe>` (`-2`, `-3` for more on the same universe). */
  id: string;
  universe: number;
  serialNumber: string | undefined;
  path: string | undefined;
  breakUs: number | undefined;
  mabUs: number | undefined;
  rateHz: number | undefined;
}

export interface OutputPlan {
  transports: TransportPlan[];
  /** Enttec widgets (each is its own sink, see `sinks.ts`). */
  enttec: EnttecPlan[];
  /** Why the configuration cannot run. Empty means it can. */
  problems: string[];
}

/**
 * Universes the engine must provide for a configuration: at least the v1 supported count
 * (16), or the highest configured universe if that is larger (engine universes are dense 1..N).
 */
export function outputUniverseCount(config: OutputConfig): number {
  let max = DEFAULT_OUTPUT_UNIVERSE_COUNT;
  for (const u of config.universes) if (u.universe > max) max = u.universe;
  return max;
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * Resolve an interface setting (an address, or an interface name) to a local IPv4 address.
 * An unknown literal address is passed through (it may belong to a NIC that is not up yet and
 * the OS will report the bind error); an unknown name is a problem.
 */
export function resolveInterface(
  setting: string | undefined,
  interfaces: readonly InterfaceInfo[],
): { address: string | undefined; problem?: string } {
  if (setting === undefined || setting === '') return { address: undefined };
  const byAddress = interfaces.find((i) => i.address === setting);
  if (byAddress) return { address: byAddress.address };
  const byName = interfaces.find((i) => i.name === setting);
  if (byName) return { address: byName.address };
  if (IPV4.test(setting)) return { address: setting };
  return { address: undefined, problem: `network interface "${setting}" was not found` };
}

function isIpv4(address: string): boolean {
  return IPV4.test(address);
}

interface Group<P extends TransportPlan> {
  plan: P;
  /** wire universe -> Beacon universes using it in this transport. */
  wireOwners: Map<number, Set<number>>;
}

function addRoute<P extends TransportPlan>(
  groups: Group<P>[],
  make: () => P,
  universe: number,
  wireUniverse: number,
  destinations: readonly string[],
): void {
  // A transport holds one packet buffer per wire universe, so two different Beacon universes
  // cannot share a wire universe inside one transport: open another transport for those.
  let group = groups.find((g) => {
    const owners = g.wireOwners.get(wireUniverse);
    return owners === undefined || (owners.size === 1 && owners.has(universe));
  });
  if (!group) {
    group = { plan: make(), wireOwners: new Map() };
    groups.push(group);
  }
  const owners = group.wireOwners.get(wireUniverse) ?? new Set<number>();
  owners.add(universe);
  group.wireOwners.set(wireUniverse, owners);
  const { plan } = group;
  if (!plan.routes.some((r) => r.universe === universe && r.wireUniverse === wireUniverse)) {
    plan.routes.push({ universe, wireUniverse });
  }
  if (destinations.length > 0) {
    const list = (plan.unicastDestinations[wireUniverse] ??= []);
    for (const d of destinations) if (!list.includes(d)) list.push(d);
  }
}

/**
 * Build the transport plan for `config`. Outputs that share everything a transport cannot vary
 * per universe (protocol, mode, interface, source name, priority, preview flag, sync) share one
 * transport.
 */
export function planOutputs(
  config: OutputConfig,
  options: { universeCount?: number; interfaces?: readonly InterfaceInfo[] } = {},
): OutputPlan {
  const universeCount = options.universeCount ?? outputUniverseCount(config);
  const interfaces = options.interfaces ?? [];
  const problems: string[] = [];
  const sacn = new Map<string, Group<SacnPlan>[]>();
  const artnet = new Map<string, Group<ArtNetPlan>[]>();
  const order: Group<TransportPlan>[] = [];
  const enttec: EnttecPlan[] = [];

  for (const entry of config.universes) {
    let enttecOnUniverse = 0;
    if (!entry.enabled) continue;
    const where = `universe ${entry.universe}`;
    if (entry.universe > universeCount) {
      problems.push(`${where} is beyond the engine's ${universeCount} universes`);
      continue;
    }
    for (const output of entry.outputs) {
      if (output.protocol === 'enttec') {
        enttecOnUniverse++;
        if (output.port !== 1) {
          problems.push(`${where}: only port 1 of an Enttec widget is driven`);
          continue;
        }
        enttec.push({
          id:
            output.id ??
            (enttecOnUniverse === 1
              ? `enttec-${entry.universe}`
              : `enttec-${entry.universe}-${enttecOnUniverse}`),
          universe: entry.universe,
          serialNumber: output.serialNumber,
          path: output.path ?? (output.devicePath === '' ? undefined : output.devicePath),
          breakUs: output.breakUs,
          mabUs: output.mabUs,
          rateHz: output.rateHz,
        });
        continue;
      }

      const nic = resolveInterface(output.interface, interfaces);
      if (nic.problem) {
        problems.push(`${where}: ${nic.problem}`);
        continue;
      }
      const addresses: string[] = [];
      let usable = true;
      if (output.mode === 'unicast') {
        for (const address of output.unicastAddresses) {
          if (isIpv4(address)) addresses.push(address);
          else {
            problems.push(`${where}: only IPv4 unicast addresses are supported (${address})`);
            usable = false;
          }
        }
      }
      if (!usable) continue;

      if (output.protocol === 'sacn') {
        const wire = output.sacnUniverse ?? entry.universe;
        const priority = output.priority;
        const sourceName = output.sourceName ?? DEFAULT_SACN_SOURCE_NAME;
        const syncUniverse = output.sync
          ? (output.syncUniverse ?? DEFAULT_SACN_SYNC_UNIVERSE)
          : undefined;
        if (syncUniverse === wire) {
          problems.push(`${where}: the sACN sync universe must differ from the data universe`);
          continue;
        }
        const port = output.mode === 'unicast' ? output.port : undefined;
        const key = JSON.stringify([
          output.mode,
          nic.address,
          sourceName,
          priority,
          output.previewData,
          syncUniverse,
          port,
        ]);
        const groups = sacn.get(key) ?? [];
        sacn.set(key, groups);
        const before = groups.length;
        addRoute(
          groups,
          () => ({
            protocol: 'sacn',
            mode: output.mode,
            sourceName,
            priority,
            interfaceAddress: nic.address,
            preview: output.previewData,
            syncUniverse,
            port,
            unicastDestinations: {},
            routes: [],
          }),
          entry.universe,
          wire,
          addresses,
        );
        if (groups.length > before) order.push(groups[groups.length - 1] as Group<SacnPlan>);
      } else {
        const wire = (output.portAddress ?? entry.universe - 1) + 1;
        if (wire > 32768) {
          problems.push(`${where}: Art-Net port-addresses only go up to 32767`);
          continue;
        }
        const port = output.mode === 'unicast' ? output.port : undefined;
        const broadcast = output.mode === 'broadcast' && output.broadcast;
        const key = JSON.stringify([output.mode, nic.address, output.sync, port, broadcast]);
        const groups = artnet.get(key) ?? [];
        artnet.set(key, groups);
        const before = groups.length;
        addRoute(
          groups,
          () => ({
            protocol: 'artnet',
            id: `${key}#${groups.length}`,
            mode: output.mode,
            broadcast,
            interfaceAddress: nic.address,
            sync: output.sync,
            port,
            unicastDestinations: {},
            routes: [],
          }),
          entry.universe,
          wire,
          addresses,
        );
        if (groups.length > before) order.push(groups[groups.length - 1] as Group<ArtNetPlan>);
      }
    }
  }

  for (const { plan } of order) {
    if (plan.mode === 'unicast' && Object.keys(plan.unicastDestinations).length === 0) {
      problems.push(`a ${plan.protocol} unicast output has no destination address`);
    }
  }
  problems.push(...enttecProblems(enttec));
  return { transports: order.map((g) => g.plan), enttec, problems };
}

/** Two outputs cannot share an id or a widget; with no selector only one widget can be meant. */
function enttecProblems(plans: readonly EnttecPlan[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  const devices = new Set<string>();
  let unselected = 0;
  for (const plan of plans) {
    if (ids.has(plan.id)) problems.push(`Enttec output id "${plan.id}" is used twice`);
    ids.add(plan.id);
    const device = plan.serialNumber ?? plan.path;
    if (device === undefined) {
      unselected++;
      continue;
    }
    if (devices.has(device)) problems.push(`Enttec widget "${device}" is used by two outputs`);
    devices.add(device);
  }
  if (unselected > 1) {
    problems.push('Several Enttec outputs need a serial number or device path to tell them apart');
  }
  return problems;
}

/** Problems that make `config` unusable (empty when it can run). */
export function validateOutputConfig(
  config: OutputConfig,
  interfaces: readonly InterfaceInfo[] = [],
): string[] {
  return planOutputs(config, { interfaces }).problems;
}
