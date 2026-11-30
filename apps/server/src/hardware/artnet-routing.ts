import { artnetOverrideId } from '@beacon/core';
import type { ArtnetFeed, ArtnetOverride, OutputConfig } from '@beacon/core';
import { ipv4ToInt } from '@beacon/protocols';
import type { ArtNetDevice, ArtNetDevicePort } from '@beacon/protocols';
import { planOutputs } from '../engine/output-plan.js';
import type { ArtnetRouteTable, ArtnetTransportRouting } from '../engine/output-plan.js';

/**
 * Where Art-Net goes, given the output configuration, the discovered nodes and the per-port
 * overrides (SPEC §8.1.1). Pure: no sockets, no clock.
 *
 * The unit of routing is an (IP address, Port-Address) pair, because that is all an ArtDmx packet
 * can name: a node with two ports on one Port-Address gets the same data on both. Each pair gets
 * its data from one source, in this order:
 *
 * 1. an override of one of its ports (the lowest numbered one wins);
 * 2. the unicast outputs that list the address, exactly as configured;
 * 3. discovery: one universe whose `broadcast` (automatic) output uses that Port-Address.
 *
 * A `broadcast` output then sends to the nodes discovery gave it; with none, it stays silent when
 * a node it reaches takes its universe another way, or when a broadcast would fight what such a
 * node gets on that Port-Address; and otherwise it broadcasts, as configured.
 */

/** A local network interface, enough to tell whether a node is on its segment. */
export interface RouteInterface {
  name: string;
  address: string;
  netmask: string;
}

/** One universe of one Art-Net transport. */
export interface BeaconRoute {
  /** The transport (`ArtNetPlan.id`). */
  planId: string;
  /** The Beacon universe. */
  universe: number;
  /** The Art-Net Port-Address it is sent as (default: universe - 1). */
  portAddress: number;
  mode: 'broadcast' | 'unicast';
  /** Unicast destinations. */
  addresses: string[];
  /** The local interface the output is bound to, when it names one. */
  interfaceAddress: string | undefined;
  netmask: string | undefined;
  /** A custom unicast destination port. */
  port: number | undefined;
}

/** The Art-Net routes of the enabled universes of a configuration. */
export function beaconRoutes(
  config: OutputConfig,
  interfaces: readonly RouteInterface[],
): BeaconRoute[] {
  return planOutputs(config, { interfaces }).transports.flatMap((plan) => {
    if (plan.protocol !== 'artnet') return [];
    const nic = interfaces.find((i) => i.address === plan.interfaceAddress);
    return plan.routes.map((route) => ({
      planId: plan.id,
      universe: route.universe,
      portAddress: route.wireUniverse - 1,
      mode: plan.mode,
      addresses:
        plan.mode === 'unicast' ? [...(plan.unicastDestinations[route.wireUniverse] ?? [])] : [],
      interfaceAddress: plan.interfaceAddress,
      netmask: nic?.netmask,
      port: plan.port,
    }));
  });
}

function sameSubnet(a: string, b: string, netmask: string): boolean {
  const x = ipv4ToInt(a);
  const y = ipv4ToInt(b);
  const m = ipv4ToInt(netmask);
  if (x === null || y === null || m === null) return false;
  return (x & m) >>> 0 === (y & m) >>> 0;
}

/**
 * Is the node at `ip` on the network segment this output sends on? Without a named interface the
 * system chooses, which cannot be told from here: assume it is.
 */
export function routeReaches(route: BeaconRoute, ip: string): boolean {
  if (route.netmask === undefined || route.interfaceAddress === undefined) return true;
  return sameSubnet(route.interfaceAddress, ip, route.netmask);
}

/**
 * The Beacon universe a Port-Address stands for: the lowest universe whose Art-Net output sets
 * that `portAddress` itself, else the default mapping (Port-Address + 1).
 */
export function universeOfAddress(routes: readonly BeaconRoute[], portAddress: number): number {
  let explicit: number | undefined;
  for (const route of routes) {
    if (route.portAddress !== portAddress || route.universe === portAddress + 1) continue;
    if (explicit === undefined || route.universe < explicit) explicit = route.universe;
  }
  return explicit ?? portAddress + 1;
}

/** StController and StConfig: they run or set up Art-Net, they do not take DMX from us. */
const EXCLUDED_STYLES: ReadonlySet<number> = new Set([1, 5]);

/** Never send to this device by itself: a controller, a configuration tool or this computer. */
export function isExcluded(device: ArtNetDevice, localAddresses: ReadonlySet<string>): boolean {
  return EXCLUDED_STYLES.has(device.style) || localAddresses.has(device.ip);
}

/** Does the port put Art-Net data out as DMX? */
export function isDmxOutput(port: ArtNetDevicePort): boolean {
  return port.direction === 'output' && port.protocol === 'dmx' && !port.sacn;
}

export function portKey(device: Pick<ArtNetDevice, 'id'>, port: ArtNetDevicePort): string {
  return artnetOverrideId({ deviceId: device.id, bindIndex: port.bindIndex, slot: port.slot });
}

export interface PortRef {
  device: ArtNetDevice;
  port: ArtNetDevicePort;
}

/**
 * - `active`: the port gets the override universe;
 * - `shadowed`: a lower numbered port on the same Port-Address has a different override;
 * - `no-output`: the universe has no enabled Art-Net output;
 * - `unreachable`: its outputs are bound to interfaces that do not reach the node;
 * - `absent`: no online node reports this as a DMX output port (or the node is excluded);
 * - `off`: discovery routing is switched off.
 */
export type OverrideStatus = 'active' | 'shadowed' | 'no-output' | 'unreachable' | 'absent' | 'off';

/** One (IP address, Port-Address) pair of the discovered nodes and what it gets. */
export interface Target {
  ip: string;
  portAddress: number;
  /** The ports that listen there, by port number. */
  ports: PortRef[];
  /** The override that decides, if any. */
  override: { override: ArtnetOverride; ref: PortRef } | null;
  /** The universes it is sent, with how. Empty: nothing by unicast. */
  feeds: ArtnetFeed[];
  /** Unicast universes the override took the place of. */
  replaced: number[];
}

/** A broadcast output that is kept silent because it would fight another universe. */
export interface HeldUniverse {
  universe: number;
  /** A port that listens to the Port-Address but gets something else. */
  ref: PortRef;
  instead: number;
}

export interface Routing {
  /** Discovery routes Art-Net output (`artnetDiscovery`). */
  enabled: boolean;
  routes: BeaconRoute[];
  /** What the engine's sinks need to change. */
  table: ArtnetRouteTable;
  /** The universes that reach each output port, by {@link portKey}. */
  feeds: Map<string, ArtnetFeed[]>;
  /** By override id. */
  overrides: Map<string, OverrideStatus>;
  /** Targets of the online, not excluded nodes. Empty while discovery routing is off. */
  targets: Target[];
  held: HeldUniverse[];
}

export interface RoutingInput {
  config: OutputConfig;
  interfaces: readonly RouteInterface[];
  devices: readonly ArtNetDevice[];
  overrides: readonly ArtnetOverride[];
  /** UDP port of discovered destinations (tests). Default: the transport's (6454). */
  nodePort?: number | undefined;
}

const targetKey = (ip: string, portAddress: number): string => `${ip}|${portAddress}`;

export function computeRouting(input: RoutingInput): Routing {
  const routes = beaconRoutes(input.config, input.interfaces);
  const local = new Set(input.interfaces.map((i) => i.address));
  const enabled = input.config.artnetDiscovery;
  const overrides = new Map<string, OverrideStatus>(
    input.overrides.map((o) => [o.id, enabled ? 'absent' : 'off']),
  );
  const byId = new Map(input.overrides.map((o) => [o.id, o]));

  const targets = new Map<string, Target>();
  if (enabled) {
    for (const device of input.devices) {
      if (!device.online || isExcluded(device, local)) continue;
      for (const port of device.ports) {
        if (!isDmxOutput(port) || local.has(port.ip)) continue;
        const key = targetKey(port.ip, port.portAddress);
        const target = targets.get(key) ?? {
          ip: port.ip,
          portAddress: port.portAddress,
          ports: [],
          override: null,
          feeds: [],
          replaced: [],
        };
        target.ports.push({ device, port });
        targets.set(key, target);
      }
    }
  }

  /** Changed unicast destinations, by route. */
  const destinations = new Map<BeaconRoute, string[]>();
  const remaps = new Map<string, ArtnetTransportRouting['remaps']>();

  // 1. Overrides.
  for (const target of targets.values()) {
    target.ports.sort((a, b) => a.port.number - b.port.number);
    for (const ref of target.ports) {
      const override = byId.get(portKey(ref.device, ref.port));
      if (!override) continue;
      if (!target.override) target.override = { override, ref };
      else if (override.universe !== target.override.override.universe) {
        overrides.set(override.id, 'shadowed');
        continue;
      }
      overrides.set(override.id, 'active');
    }
    if (!target.override) continue;
    const { universe, id } = target.override.override;
    const own = routes.filter((r) => r.universe === universe);
    // A unicast output that already sends it there as this Port-Address does the job as it is.
    const manual = own.some(
      (r) =>
        r.mode === 'unicast' &&
        r.portAddress === target.portAddress &&
        r.addresses.includes(target.ip),
    );
    if (!manual) {
      const host = own
        .filter((r) => routeReaches(r, target.ip))
        .sort((a, b) => hostRank(a) - hostRank(b))[0];
      if (!host) {
        const status = own.length === 0 ? 'no-output' : 'unreachable';
        for (const ref of target.ports) {
          const other = byId.get(portKey(ref.device, ref.port));
          if (other?.universe === universe) overrides.set(other.id, status);
        }
        overrides.set(id, status);
        continue;
      }
      const list = remaps.get(host.planId) ?? [];
      remaps.set(host.planId, list);
      let remap = list.find((r) => r.universe === universe && r.portAddress === target.portAddress);
      if (!remap) {
        remap = {
          universe,
          portAddress: target.portAddress,
          addresses: [],
          ...(input.nodePort !== undefined ? { port: input.nodePort } : {}),
        };
        list.push(remap);
      }
      remap.addresses.push(target.ip);
    }
    target.feeds.push({ universe, via: 'override' });
  }

  // 2. Unicast outputs, as configured, except where an override took over.
  for (const route of routes) {
    if (route.mode !== 'unicast') continue;
    const kept = route.addresses.filter((address) => {
      const target = targets.get(targetKey(address, route.portAddress));
      if (!target) return true;
      if (target.override) {
        if (route.universe === target.override.override.universe) return true;
        if (!target.replaced.includes(route.universe)) target.replaced.push(route.universe);
        return false;
      }
      if (!target.feeds.some((f) => f.universe === route.universe)) {
        target.feeds.push({ universe: route.universe, via: 'unicast' });
      }
      return true;
    });
    if (kept.length !== route.addresses.length) destinations.set(route, kept);
  }

  // 3. Discovery: the rest gets one of the universes with an automatic output.
  const automatic = enabled ? routes.filter((r) => r.mode === 'broadcast') : [];
  const found = new Map<BeaconRoute, string[]>();
  for (const target of targets.values()) {
    if (target.override || target.feeds.length > 0) continue;
    const route = automatic
      .filter((r) => r.portAddress === target.portAddress && routeReaches(r, target.ip))
      .sort((a, b) => autoRank(a) - autoRank(b))[0];
    if (!route) continue;
    target.feeds.push({ universe: route.universe, via: 'auto' });
    const list = found.get(route) ?? [];
    list.push(target.ip);
    found.set(route, list);
  }

  // What is left for each automatic output: its nodes, silence, or the configured broadcast.
  const held: HeldUniverse[] = [];
  const silenced = new Set<BeaconRoute>();
  for (const route of automatic) {
    if (found.has(route)) continue;
    let delivered = false;
    let contested: Target | undefined;
    for (const target of targets.values()) {
      if (!routeReaches(route, target.ip)) continue;
      if (target.feeds.some((f) => f.universe === route.universe)) delivered = true;
      else if (
        target.portAddress === route.portAddress &&
        (target.override || target.feeds.length > 0)
      ) {
        contested ??= target;
      }
    }
    if (!delivered && !contested) continue; // nobody takes it: broadcast
    silenced.add(route);
    if (delivered || !contested) continue;
    const ref = contested.override?.ref ?? contested.ports[0]!;
    const instead = contested.override?.override.universe ?? contested.feeds[0]?.universe;
    if (instead !== undefined && !held.some((h) => h.universe === route.universe)) {
      held.push({ universe: route.universe, ref, instead });
    }
  }

  const table: ArtnetRouteTable = {};
  const entry = (planId: string): ArtnetTransportRouting =>
    (table[planId] ??= { destinations: {}, remaps: [] });
  for (const route of routes) {
    const unicast = destinations.get(route);
    if (unicast) entry(route.planId).destinations[route.portAddress + 1] = { addresses: unicast };
    const nodes = found.get(route);
    if (nodes || silenced.has(route)) {
      entry(route.planId).destinations[route.portAddress + 1] = {
        addresses: [...(nodes ?? [])].sort(),
        ...(input.nodePort !== undefined ? { port: input.nodePort } : {}),
      };
    }
  }
  for (const [planId, list] of remaps) {
    for (const remap of list) remap.addresses.sort();
    entry(planId).remaps = list.sort(
      (a, b) => a.universe - b.universe || a.portAddress - b.portAddress,
    );
  }

  // What each port gets.
  const feeds = new Map<string, ArtnetFeed[]>();
  for (const device of input.devices) {
    for (const port of device.ports) {
      if (!isDmxOutput(port)) continue;
      const target = targets.get(targetKey(port.ip, port.portAddress));
      const mine = target && target.ports.some((r) => r.device.id === device.id) ? target : null;
      let list: ArtnetFeed[];
      if (mine && (mine.override || mine.feeds.length > 0)) list = [...mine.feeds];
      else {
        const direct = new Map<number, ArtnetFeed>();
        for (const route of routes) {
          if (route.portAddress !== port.portAddress) continue;
          if (route.mode === 'unicast') {
            if (route.addresses.includes(port.ip)) {
              direct.set(route.universe, { universe: route.universe, via: 'unicast' });
            }
          } else if (
            !silenced.has(route) &&
            !found.has(route) &&
            routeReaches(route, port.ip) &&
            !direct.has(route.universe)
          ) {
            direct.set(route.universe, { universe: route.universe, via: 'broadcast' });
          }
        }
        list = [...direct.values()];
      }
      feeds.set(
        portKey(device, port),
        list.sort((a, b) => a.universe - b.universe),
      );
    }
  }

  return { enabled, routes, table, feeds, overrides, targets: [...targets.values()], held };
}

/** Which output carries an override: an automatic one first, then one without a custom port. */
function hostRank(route: BeaconRoute): number {
  return (route.mode === 'broadcast' ? 0 : 2) + (route.port === undefined ? 0 : 1);
}

/**
 * Which universe discovery picks when several share a Port-Address: one that sets that
 * `portAddress` itself before the default mapping, then the lowest universe, and for one universe
 * the output bound to an interface.
 */
function autoRank(route: BeaconRoute): number {
  const byDefault = route.universe === route.portAddress + 1 ? 1 : 0;
  return byDefault * 1_000_000 + route.universe * 2 + (route.interfaceAddress ? 0 : 1);
}
