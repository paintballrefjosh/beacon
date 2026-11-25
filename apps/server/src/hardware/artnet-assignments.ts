import { outputConfigSchema, outputTargetSchema } from '@beacon/core';
import type {
  ArtnetAssign,
  ArtnetFix,
  ArtnetFlag,
  ArtnetFeed,
  ArtnetPortView,
  OutputConfig,
} from '@beacon/core';
import { ipv4ToInt, splitPortAddress } from '@beacon/protocols';
import type { ArtNetDevice, ArtNetDevicePort } from '@beacon/protocols';
import { resolveInterface } from '../engine/output-plan.js';

/**
 * The Art-Net device list laid against Beacon's output configuration: which Beacon universe each
 * output port receives, and the mismatches (SPEC §8.1.1). Pure: no sockets, no clock.
 */

/** A local network interface, enough to tell whether a broadcast reaches a node. */
export interface RouteInterface {
  name: string;
  address: string;
  netmask: string;
}

/** Where one Beacon universe goes over Art-Net. */
export interface BeaconRoute {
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
}

/** The Art-Net routes of the enabled universes of a configuration. */
export function beaconRoutes(
  config: OutputConfig,
  interfaces: readonly RouteInterface[],
): BeaconRoute[] {
  const routes: BeaconRoute[] = [];
  for (const entry of config.universes) {
    if (!entry.enabled) continue;
    for (const output of entry.outputs) {
      if (output.protocol !== 'artnet') continue;
      const nic = resolveInterface(output.interface, interfaces);
      const matched = interfaces.find((i) => i.address === nic.address);
      routes.push({
        universe: entry.universe,
        portAddress: output.portAddress ?? entry.universe - 1,
        mode: output.mode,
        addresses: output.mode === 'unicast' ? [...output.unicastAddresses] : [],
        interfaceAddress: nic.address,
        netmask: matched?.netmask,
      });
    }
  }
  return routes;
}

function sameSubnet(a: string, b: string, netmask: string): boolean {
  const x = ipv4ToInt(a);
  const y = ipv4ToInt(b);
  const m = ipv4ToInt(netmask);
  if (x === null || y === null || m === null) return false;
  return (x & m) >>> 0 === (y & m) >>> 0;
}

/** Does Beacon's send of `route` arrive at the node at `ip`? */
export function routeReaches(route: BeaconRoute, ip: string): 'unicast' | 'broadcast' | null {
  if (route.mode === 'unicast') return route.addresses.includes(ip) ? 'unicast' : null;
  // A broadcast reaches the nodes on the segment of the interface it leaves by; without a named
  // interface the system chooses, which cannot be told from here: assume it reaches.
  if (route.netmask === undefined || route.interfaceAddress === undefined) return 'broadcast';
  return sameSubnet(route.interfaceAddress, ip, route.netmask) ? 'broadcast' : null;
}

/** Beacon universes that reach `ip` as `portAddress`. */
export function feedsOf(
  routes: readonly BeaconRoute[],
  ip: string,
  portAddress: number,
): ArtnetFeed[] {
  const feeds = new Map<number, ArtnetFeed>();
  for (const route of routes) {
    if (route.portAddress !== portAddress) continue;
    const via = routeReaches(route, ip);
    if (!via) continue;
    const known = feeds.get(route.universe);
    // A unicast send is the stronger statement when both are configured.
    if (!known || via === 'unicast') feeds.set(route.universe, { universe: route.universe, via });
  }
  return [...feeds.values()].sort((a, b) => a.universe - b.universe);
}

/** `net:sub-net:universe` of a Port-Address. */
export function formatPortAddress(portAddress: number): string {
  const { net, subNet, universe } = splitPortAddress(portAddress);
  return `${net}:${subNet}:${universe}`;
}

/** A device port as the API shows it, with the Beacon universes that feed it. */
export function portView(
  port: ArtNetDevicePort,
  routes: readonly BeaconRoute[],
  ip: string,
): ArtnetPortView {
  return {
    number: port.number,
    slot: port.slot,
    bindIndex: port.bindIndex,
    direction: port.direction,
    protocol: port.protocol,
    portAddress: port.portAddress,
    address: formatPortAddress(port.portAddress),
    universe: port.portAddress + 1,
    active: port.active,
    merging: port.merging,
    shortCircuit: port.shortCircuit,
    mergeMode: port.mergeMode,
    sacn: port.sacn,
    disabled: port.disabled,
    receiveErrors: port.receiveErrors,
    feeds: port.direction === 'output' && !port.sacn ? feedsOf(routes, ip, port.portAddress) : [],
  };
}

function deviceName(device: ArtNetDevice): string {
  return device.shortName || device.longName || device.ip;
}

function list(numbers: readonly number[]): string {
  return numbers.join(', ');
}

/** "universe 3", or "universe 3 (Art-Net 0:0:7)" when Beacon sends it as another Port-Address. */
function beaconUniverseText(route: BeaconRoute): string {
  return route.portAddress === route.universe - 1
    ? `universe ${route.universe}`
    : `universe ${route.universe} (Art-Net ${formatPortAddress(route.portAddress)})`;
}

export interface AnalysisInput {
  devices: readonly ArtNetDevice[];
  routes: readonly BeaconRoute[];
  /** Polls sent so far: nobody is "missing" before every device has had a fair chance to answer. */
  pollsSent: number;
  offlineAfterMissedPolls: number;
}

export interface Analysis {
  flags: ArtnetFlag[];
  /** Unicast addresses in the configuration that no device answers from. */
  missing: { address: string; universes: number[] }[];
}

const NOT_OUTPUT_STYLES = new Set([1, 5, 6]); // controller, config, visual

/**
 * Compare the devices with the routes. Rules:
 * - an online node's output port that no Beacon universe reaches, paired with a unicast send to
 *   the same node that none of its ports listens to, is one `universe-mismatch`;
 * - the leftovers are `port-unfed` (the port listens to a universe Beacon does not send) and
 *   `route-unheard` (Beacon sends a universe to the node that none of its ports listens to);
 * - two ports on the network that output the same Port-Address Beacon sends is a `duplicate-output`
 *   notice (it may be intended);
 * - a node Beacon sends to by unicast that is offline, or that never answered, is `node-offline`.
 * Ports switched to sACN, nodes that are controllers, and universes of disabled outputs are left out.
 */
export function analyze(input: AnalysisInput): Analysis {
  const { devices, routes } = input;
  const flags: ArtnetFlag[] = [];
  const byAddress = new Map(devices.map((d) => [d.ip, d]));

  for (const device of devices) {
    const unicast = routes.filter((r) => r.mode === 'unicast' && r.addresses.includes(device.ip));
    if (!device.online) {
      if (unicast.length === 0) continue;
      const universes = [...new Set(unicast.map((r) => r.universe))].sort((a, b) => a - b);
      flags.push({
        id: `offline:${device.id}`,
        kind: 'node-offline',
        severity: 'warning',
        message: `${deviceName(device)} (${device.ip}) is offline; Beacon sends universe ${list(universes)} to it`,
        deviceId: device.id,
        address: device.ip,
        port: null,
        fixes: [{ kind: 'beacon-remove', address: device.ip }],
      });
      continue;
    }
    if (NOT_OUTPUT_STYLES.has(device.style)) continue;

    const outputs = device.ports.filter((p) => p.direction === 'output' && !p.sacn);
    const heard = new Set(outputs.map((p) => p.portAddress));
    const unfed = outputs
      .filter((p) => feedsOf(routes, device.ip, p.portAddress).length === 0)
      .sort((a, b) => a.number - b.number);
    const unheard = unicast
      .filter((r) => !heard.has(r.portAddress))
      .sort((a, b) => a.universe - b.universe);
    const programmable = device.programmingAuthority === 'network';
    const hint = programmable ? undefined : noRemoteHint(device);

    const pairs = Math.min(unfed.length, unheard.length);
    for (let i = 0; i < pairs; i++) {
      const port = unfed[i] as ArtNetDevicePort;
      const route = unheard[i] as BeaconRoute;
      const fixes: ArtnetFix[] = [];
      if (programmable) {
        fixes.push({
          kind: 'node-program',
          deviceId: device.id,
          bindIndex: port.bindIndex,
          slot: port.slot,
          port: port.number,
          portAddress: route.portAddress,
          universe: route.universe,
        });
      }
      // Keep the universe the show uses and send it as the Port-Address the device listens to.
      fixes.push({
        kind: 'beacon-send',
        universe: route.universe,
        address: device.ip,
        portAddress: port.portAddress,
      });
      flags.push({
        id: `mismatch:${device.id}:${port.bindIndex}:${port.slot}`,
        kind: 'universe-mismatch',
        severity: 'warning',
        message: `Port ${port.number} is set to universe ${port.portAddress + 1} on the device; Beacon sends ${beaconUniverseText(route)} to it`,
        deviceId: device.id,
        address: device.ip,
        port: port.number,
        fixes,
        ...(hint ? { hint } : {}),
      });
    }
    for (const port of unfed.slice(pairs)) {
      flags.push({
        id: `unfed:${device.id}:${port.bindIndex}:${port.slot}`,
        kind: 'port-unfed',
        severity: 'warning',
        message: `Port ${port.number} listens to universe ${port.portAddress + 1}; Beacon does not send it to this node`,
        deviceId: device.id,
        address: device.ip,
        port: port.number,
        fixes: [{ kind: 'beacon-send', universe: port.portAddress + 1, address: device.ip }],
      });
    }
    for (const route of unheard.slice(pairs)) {
      flags.push({
        id: `unheard:${device.id}:${route.universe}`,
        kind: 'route-unheard',
        severity: 'warning',
        message: `Beacon sends ${beaconUniverseText(route)} to ${deviceName(device)}, but none of its ports listens to it`,
        deviceId: device.id,
        address: device.ip,
        port: null,
        fixes: [{ kind: 'beacon-remove', universe: route.universe, address: device.ip }],
      });
    }
  }

  // Two ports outputting the same Port-Address, when Beacon sends it to at least one of them.
  const byPortAddress = new Map<number, { device: ArtNetDevice; port: ArtNetDevicePort }[]>();
  for (const device of devices) {
    if (!device.online || NOT_OUTPUT_STYLES.has(device.style)) continue;
    for (const port of device.ports) {
      if (port.direction !== 'output' || port.sacn) continue;
      const group = byPortAddress.get(port.portAddress) ?? [];
      group.push({ device, port });
      byPortAddress.set(port.portAddress, group);
    }
  }
  for (const [portAddress, group] of byPortAddress) {
    if (group.length < 2) continue;
    if (!group.some(({ device }) => feedsOf(routes, device.ip, portAddress).length > 0)) continue;
    const names = group.map(({ device, port }) => `${deviceName(device)} port ${port.number}`);
    flags.push({
      id: `duplicate:${portAddress}`,
      kind: 'duplicate-output',
      severity: 'notice',
      message: `Universe ${portAddress + 1} is output by ${names.join(' and ')}`,
      deviceId: null,
      address: null,
      port: null,
      fixes: [],
      hint: 'Fine when you want the same look in two places; otherwise change one port.',
    });
  }

  // Unicast destinations nobody has ever answered from.
  const missing: Analysis['missing'] = [];
  const unicastTargets = new Map<string, Set<number>>();
  for (const route of routes) {
    if (route.mode !== 'unicast') continue;
    for (const address of route.addresses) {
      const universes = unicastTargets.get(address) ?? new Set<number>();
      universes.add(route.universe);
      unicastTargets.set(address, universes);
    }
  }
  if (input.pollsSent >= input.offlineAfterMissedPolls) {
    for (const [address, universes] of unicastTargets) {
      if (byAddress.has(address)) continue;
      const sorted = [...universes].sort((a, b) => a - b);
      missing.push({ address, universes: sorted });
      flags.push({
        id: `offline:${address}`,
        kind: 'node-offline',
        severity: 'warning',
        message: `No Art-Net device answers at ${address}; Beacon sends universe ${list(sorted)} to it`,
        deviceId: null,
        address,
        port: null,
        fixes: [{ kind: 'beacon-remove', address }],
        hint: 'A software receiver on this network may not answer ArtPoll; then this is fine.',
      });
    }
  }

  return { flags, missing };
}

function noRemoteHint(device: ArtNetDevice): string {
  return device.programmingAuthority === 'panel'
    ? 'This node is set on the device itself: change the universe there.'
    : 'This node does not say it can be set over the network: change the universe on the device, or in its own web page.';
}

// ---- changing Beacon's output configuration -------------------------------------------------

function entryFor(config: OutputConfig, universe: number): OutputConfig['universes'][number] {
  let entry = config.universes.find((u) => u.universe === universe);
  if (!entry) {
    entry = { universe, enabled: true, keepAlive: true, outputs: [] };
    config.universes.push(entry);
    config.universes.sort((a, b) => a.universe - b.universe);
  }
  return entry;
}

/**
 * Take `address` out of the unicast Art-Net outputs that `drop` picks (given the universe and the
 * effective Port-Address of an output); outputs left with no address go too.
 */
function removeAddress(
  config: OutputConfig,
  address: string,
  drop: (universe: number, portAddress: number) => boolean,
): void {
  for (const entry of config.universes) {
    entry.outputs = entry.outputs.filter((output) => {
      if (output.protocol !== 'artnet' || output.mode !== 'unicast') return true;
      if (!drop(entry.universe, output.portAddress ?? entry.universe - 1)) return true;
      output.unicastAddresses = output.unicastAddresses.filter((a) => a !== address);
      return output.unicastAddresses.length > 0;
    });
  }
}

/**
 * The output configuration after a `beacon` or `beacon-remove` assignment. Never mutates `config`.
 * `beacon`: Beacon universe N goes to the node's IP by unicast as Port-Address P (default N-1),
 * next to the other outputs the universe has. Afterwards N reaches that IP only as P, and P at that
 * IP comes only from N. `beacon-remove`: the address is dropped from the unicast outputs of the
 * universe (of every universe when none is named).
 */
export function applyBeaconAssignment(
  config: OutputConfig,
  assign: Extract<ArtnetAssign, { mode: 'beacon' | 'beacon-remove' }>,
): OutputConfig {
  const next = structuredClone(config);
  if (assign.mode === 'beacon-remove') {
    removeAddress(
      next,
      assign.address,
      (universe) => assign.universe === undefined || universe === assign.universe,
    );
    return outputConfigSchema.parse(next);
  }
  const portAddress = assign.portAddress ?? assign.universe - 1;
  removeAddress(
    next,
    assign.address,
    (universe, address) =>
      (universe === assign.universe && address !== portAddress) ||
      (universe !== assign.universe && address === portAddress),
  );
  const entry = entryFor(next, assign.universe);
  entry.enabled = true;
  const existing = entry.outputs.find(
    (output) =>
      output.protocol === 'artnet' &&
      output.mode === 'unicast' &&
      output.port === undefined &&
      (output.portAddress ?? assign.universe - 1) === portAddress,
  );
  if (existing && existing.protocol === 'artnet') {
    if (!existing.unicastAddresses.includes(assign.address)) {
      existing.unicastAddresses.push(assign.address);
    }
  } else {
    entry.outputs.push(
      outputTargetSchema.parse({
        protocol: 'artnet',
        mode: 'unicast',
        unicastAddresses: [assign.address],
        ...(portAddress !== assign.universe - 1 ? { portAddress } : {}),
      }),
    );
  }
  return outputConfigSchema.parse(next);
}

/** What ArtAddress must carry to move a port to `portAddress`. */
export interface NodeProgram {
  bindIndex: number;
  net: number | undefined;
  subNet: number | undefined;
  swOut: (number | undefined)[];
  /** Other ports of the same bind whose Port-Address moves with a net or sub-net change. */
  alsoMoved: number[];
}

/**
 * Plan the ArtAddress for putting one output port of `device` on `portAddress`. Net and sub-net
 * are shared by the ports of one bind index, so they are only sent when they differ from the
 * port's now, and the other ports of that bind are named in `alsoMoved`.
 */
export function planNodeProgram(
  device: ArtNetDevice,
  bindIndex: number,
  slot: number,
  portAddress: number,
): NodeProgram | null {
  const port = device.ports.find(
    (p) => p.direction === 'output' && p.bindIndex === bindIndex && p.slot === slot,
  );
  if (!port) return null;
  const from = splitPortAddress(port.portAddress);
  const to = splitPortAddress(portAddress);
  const netChanged = from.net !== to.net;
  const subChanged = from.subNet !== to.subNet;
  const swOut: (number | undefined)[] = [undefined, undefined, undefined, undefined];
  swOut[slot] = to.universe;
  return {
    bindIndex: bindIndex === 0 ? 1 : bindIndex,
    net: netChanged ? to.net : undefined,
    subNet: subChanged ? to.subNet : undefined,
    swOut,
    alsoMoved:
      netChanged || subChanged
        ? device.ports
            .filter((p) => p.bindIndex === bindIndex && p !== port && p.direction === 'output')
            .map((p) => p.number)
        : [],
  };
}
