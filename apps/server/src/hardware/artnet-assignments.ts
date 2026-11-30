import { outputConfigSchema, outputTargetSchema } from '@beacon/core';
import type {
  ArtnetAssign,
  ArtnetFlag,
  ArtnetOverride,
  ArtnetPortView,
  OutputConfig,
} from '@beacon/core';
import { splitPortAddress } from '@beacon/protocols';
import type { ArtNetDevice, ArtNetDevicePort } from '@beacon/protocols';
import { isDmxOutput, isExcluded, portKey, universeOfAddress } from './artnet-routing.js';
import type { PortRef, Routing } from './artnet-routing.js';

/**
 * The Art-Net device list laid against what Beacon sends: the port views, the flags
 * (SPEC §8.1.1) and the one-click changes of the output configuration. Pure: no sockets, no
 * clock.
 */

/** `net:sub-net:universe` of a Port-Address. */
export function formatPortAddress(portAddress: number): string {
  const { net, subNet, universe } = splitPortAddress(portAddress);
  return `${net}:${subNet}:${universe}`;
}

/** A device port as the API shows it, with its override and the universes that reach it. */
export function portView(
  device: ArtNetDevice,
  port: ArtNetDevicePort,
  routing: Routing,
  overrides: ReadonlyMap<string, ArtnetOverride>,
): ArtnetPortView {
  const output = port.direction === 'output';
  const override = output ? overrides.get(portKey(device, port)) : undefined;
  return {
    number: port.number,
    slot: port.slot,
    bindIndex: port.bindIndex,
    direction: port.direction,
    protocol: port.protocol,
    portAddress: port.portAddress,
    address: formatPortAddress(port.portAddress),
    universe: universeOfAddress(routing.routes, port.portAddress),
    override: override ? { universe: override.universe } : null,
    active: port.active,
    merging: port.merging,
    shortCircuit: port.shortCircuit,
    mergeMode: port.mergeMode,
    sacn: port.sacn,
    disabled: port.disabled,
    receiveErrors: port.receiveErrors,
    feeds: output ? (routing.feeds.get(portKey(device, port)) ?? []) : [],
  };
}

function deviceName(device: ArtNetDevice): string {
  return device.shortName || device.longName || device.ip;
}

function list(numbers: readonly (number | string)[]): string {
  return numbers.join(', ');
}

const sortedUnique = (numbers: Iterable<number>): number[] =>
  [...new Set(numbers)].sort((a, b) => a - b);

export interface AnalysisInput {
  devices: readonly ArtNetDevice[];
  routing: Routing;
  overrides: readonly ArtnetOverride[];
  /** This computer's addresses. */
  localAddresses: ReadonlySet<string>;
  /** Polls sent so far: nobody is "missing" before every device has had a fair chance to answer. */
  pollsSent: number;
  offlineAfterMissedPolls: number;
}

export interface Analysis {
  flags: ArtnetFlag[];
  /** Unicast addresses in the configuration that no device answers from. */
  missing: { address: string; universes: number[] }[];
}

type FlagInit = Pick<ArtnetFlag, 'id' | 'kind' | 'message' | 'params'> &
  Partial<Pick<ArtnetFlag, 'severity' | 'variant' | 'deviceId' | 'address' | 'port' | 'fixes'>>;

function flag(init: FlagInit): ArtnetFlag {
  return {
    severity: 'warning',
    deviceId: null,
    address: null,
    port: null,
    fixes: [],
    ...init,
  };
}

/** The flags of one port that has an override. */
function overrideFlags(ref: PortRef, override: ArtnetOverride, routing: Routing): ArtnetFlag[] {
  const status = routing.overrides.get(override.id);
  const { device, port } = ref;
  const name = deviceName(device);
  const base = { deviceId: device.id, address: port.ip, port: port.number };
  const params = { name, port: port.number, universe: override.universe };
  const clear = {
    kind: 'override-clear' as const,
    deviceId: override.deviceId,
    bindIndex: override.bindIndex,
    slot: override.slot,
    port: port.number,
  };
  const target = routing.targets.find((t) => t.ports.some((r) => r.port === port));
  if (status === 'no-output') {
    return [
      flag({
        ...base,
        id: `override-no-output:${override.id}`,
        kind: 'override-no-output',
        message: `${name} port ${port.number}: Beacon has no Art-Net output for universe ${override.universe}, so the port gets nothing`,
        params,
        fixes: [{ kind: 'add-output', universe: override.universe }, clear],
      }),
    ];
  }
  if (status === 'unreachable') {
    return [
      flag({
        ...base,
        id: `override-unreachable:${override.id}`,
        kind: 'override-unreachable',
        message: `${name} port ${port.number}: the Art-Net outputs of universe ${override.universe} use a network interface that does not reach this node`,
        params,
        fixes: [clear],
      }),
    ];
  }
  if (!target?.override) return [];
  const winner = target.override;
  if (status === 'shadowed') {
    return [
      flag({
        ...base,
        id: `override-conflict:${override.id}`,
        kind: 'override-conflict',
        message: `${name}: ports ${winner.ref.port.number} and ${port.number} listen to the same address, so port ${port.number} gets universe ${winner.override.universe}, not ${override.universe}`,
        params: {
          ...params,
          other: winner.ref.port.number,
          otherUniverse: winner.override.universe,
        },
        fixes: [clear],
      }),
    ];
  }
  if (winner.override.id !== override.id) return [];
  const flags: ArtnetFlag[] = [];
  const overridden = new Set(
    target.ports.filter((r) => routing.overrides.has(portKey(r.device, r.port))),
  );
  const shared = target.ports.filter((r) => r.port !== port && !overridden.has(r));
  if (shared.length > 0) {
    const ports = list(shared.map((r) => r.port.number));
    flags.push(
      flag({
        ...base,
        id: `override-shared:${override.id}`,
        kind: 'override-shared',
        severity: 'notice',
        message: `${name}: port ${ports} listens to the same address as port ${port.number}, so the override applies there too`,
        params: { ...params, ports },
      }),
    );
  }
  for (const universe of sortedUnique(target.replaced)) {
    flags.push(
      flag({
        ...base,
        id: `override-replaces:${override.id}:${universe}`,
        kind: 'override-replaces-unicast',
        severity: 'notice',
        message: `${name} port ${port.number}: the override replaces universe ${universe}, which a unicast output sends to this node`,
        params: { ...params, replaced: universe },
        fixes: [{ kind: 'beacon-remove', universe, address: port.ip }],
      }),
    );
  }
  return flags;
}

/**
 * Compare the devices with what Beacon sends. Rules:
 * - an offline node that Beacon sends to (a unicast output, an override or discovery) is
 *   `node-offline`, as is a unicast address nothing has ever answered from;
 * - a port override that cannot work as stored is `override-no-output`, `override-unreachable` or
 *   `override-conflict`; `override-shared` and `override-replaces-unicast` are notices;
 * - an output port that gets nothing is `port-unfed`; a unicast output to a node none of whose
 *   ports listens to it is `route-unheard`;
 * - an automatic output kept silent so as not to fight another universe is `universe-held`;
 * - a universe two ports of the network output is a `duplicate-output` notice.
 * Excluded devices, ports that do not output DMX and universes of disabled outputs are left out.
 */
export function analyze(input: AnalysisInput): Analysis {
  const { devices, routing, localAddresses } = input;
  const { routes } = routing;
  const flags: ArtnetFlag[] = [];
  const overrides = new Map(input.overrides.map((o) => [o.id, o]));
  const byAddress = new Set(devices.map((d) => d.ip));
  const hasOutput = new Set(routes.map((r) => r.universe));
  const outputsOf = new Map<number, { device: ArtNetDevice; port: ArtNetDevicePort }[]>();

  for (const device of devices) {
    const name = deviceName(device);
    const excluded = isExcluded(device, localAddresses);
    const unicast = routes.filter((r) => r.mode === 'unicast' && r.addresses.includes(device.ip));
    if (!device.online) {
      const manual = sortedUnique(unicast.map((r) => r.universe));
      const mine = input.overrides.filter((o) => o.deviceId === device.id);
      const addresses = new Set(
        excluded ? [] : device.ports.filter(isDmxOutput).map((p) => p.portAddress),
      );
      const automatic = sortedUnique([
        ...routes
          .filter((r) => r.mode === 'broadcast' && addresses.has(r.portAddress))
          .map((r) => r.universe),
        ...mine.map((o) => o.universe),
      ]);
      const universes = manual.length > 0 ? manual : routing.enabled ? automatic : [];
      if (universes.length === 0) continue;
      flags.push(
        flag({
          id: `offline:${device.id}`,
          kind: 'node-offline',
          variant: manual.length > 0 ? 'unicast' : 'auto',
          message:
            manual.length > 0
              ? `${name} (${device.ip}) is offline; Beacon sends universe ${list(manual)} to it`
              : `${name} (${device.ip}) is offline; Beacon no longer unicasts universe ${list(universes)} to it`,
          params: { name, ip: device.ip, universes: list(universes) },
          deviceId: device.id,
          address: device.ip,
          fixes: manual.length > 0 ? [{ kind: 'beacon-remove', address: device.ip }] : [],
        }),
      );
      continue;
    }
    if (excluded) continue;

    const outputs = device.ports.filter(isDmxOutput).sort((a, b) => a.number - b.number);
    for (const port of outputs) {
      const ref = { device, port };
      const override = overrides.get(portKey(device, port));
      const feeds = routing.feeds.get(portKey(device, port)) ?? [];
      for (const feed of feeds) {
        const group = outputsOf.get(feed.universe) ?? [];
        group.push(ref);
        outputsOf.set(feed.universe, group);
      }
      if (override && routing.enabled) {
        flags.push(...overrideFlags(ref, override, routing));
        continue;
      }
      if (feeds.length > 0) continue;
      const target = routing.targets.find((t) => t.ports.some((r) => r.port === port));
      if (target?.override) continue; // another port's override decides, and is flagged
      const universe = universeOfAddress(routes, port.portAddress);
      if (universe > 32768) continue;
      flags.push(
        flag({
          id: `unfed:${device.id}:${port.bindIndex}:${port.slot}`,
          kind: 'port-unfed',
          message: `${name} port ${port.number} listens to universe ${universe}; Beacon sends it nothing`,
          params: { name, port: port.number, universe },
          deviceId: device.id,
          address: port.ip,
          port: port.number,
          fixes: [
            hasOutput.has(universe)
              ? {
                  kind: 'beacon-send',
                  universe,
                  address: port.ip,
                  ...(port.portAddress !== universe - 1 ? { portAddress: port.portAddress } : {}),
                }
              : { kind: 'add-output', universe },
          ],
        }),
      );
    }

    const heard = new Set(outputs.map((p) => p.portAddress));
    for (const route of unicast
      .filter((r) => !heard.has(r.portAddress))
      .sort((a, b) => a.universe - b.universe)) {
      const id = `unheard:${device.id}:${route.universe}`;
      if (flags.some((f) => f.id === id)) continue;
      flags.push(
        flag({
          id,
          kind: 'route-unheard',
          message: `Beacon sends universe ${route.universe} to ${name}, but none of its ports listens to it`,
          params: { name, universe: route.universe, address: formatPortAddress(route.portAddress) },
          deviceId: device.id,
          address: device.ip,
          fixes: [{ kind: 'beacon-remove', universe: route.universe, address: device.ip }],
        }),
      );
    }
  }

  for (const held of routing.held) {
    const { device, port } = held.ref;
    const name = deviceName(device);
    flags.push(
      flag({
        id: `held:${held.universe}`,
        kind: 'universe-held',
        severity: 'notice',
        message: `Universe ${held.universe} is not broadcast: ${name} port ${port.number} listens to its address and gets universe ${held.instead}`,
        params: { name, port: port.number, universe: held.universe, other: held.instead },
        deviceId: device.id,
        address: port.ip,
        port: port.number,
      }),
    );
  }

  for (const [universe, group] of [...outputsOf].sort((a, b) => a[0] - b[0])) {
    if (group.length < 2) continue;
    const ports = group
      .map(({ device, port }) => `${deviceName(device)} ${port.number}`)
      .join(', ');
    flags.push(
      flag({
        id: `duplicate:${universe}`,
        kind: 'duplicate-output',
        severity: 'notice',
        message: `Universe ${universe} is output by more than one port: ${ports}`,
        params: { universe, ports },
      }),
    );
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
      const sorted = sortedUnique(universes);
      missing.push({ address, universes: sorted });
      flags.push(
        flag({
          id: `offline:${address}`,
          kind: 'node-offline',
          variant: 'missing',
          message: `No Art-Net device answers at ${address}; Beacon sends universe ${list(sorted)} to it`,
          params: { ip: address, universes: list(sorted) },
          address,
          fixes: [{ kind: 'beacon-remove', address }],
        }),
      );
    }
  }

  return { flags, missing };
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
 * The output configuration after an assignment. Never mutates `config`.
 * `add-output`: the universe is enabled and gets an Art-Net output in broadcast (automatic) mode,
 * unless it already has an enabled Art-Net output.
 * `beacon`: Beacon universe N goes to the node's IP by unicast as Port-Address P (default N-1),
 * next to the other outputs the universe has. Afterwards N reaches that IP only as P, and P at that
 * IP comes only from N. `beacon-remove`: the address is dropped from the unicast outputs of the
 * universe (of every universe when none is named).
 */
export function applyBeaconAssignment(config: OutputConfig, assign: ArtnetAssign): OutputConfig {
  const next = structuredClone(config);
  if (assign.mode === 'add-output') {
    const entry = entryFor(next, assign.universe);
    const has = entry.outputs.some((output) => output.protocol === 'artnet');
    if (!has) entry.outputs.push(outputTargetSchema.parse({ protocol: 'artnet' }));
    entry.enabled = true;
    return outputConfigSchema.parse(next);
  }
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
