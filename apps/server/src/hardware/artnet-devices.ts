import { BeaconError, artnetOverrideId } from '@beacon/core';
import type {
  ArtnetDeviceView,
  ArtnetMappedNode,
  ArtnetNodeStatus,
  ArtnetOverride,
  ArtnetPortKey,
  ArtnetSnapshot,
  OutputConfig,
} from '@beacon/core';
import {
  ARTNET_OFFLINE_AFTER_MISSED_POLLS,
  ARTNET_POLL_INTERVAL_MS,
  ARTNET_POLL_PACKET_LENGTH,
  ARTNET_PORT,
  ArtNetDeviceRegistry,
  artnetManufacturerName,
  artnetStyleName,
  decodeArtNetPacket,
  encodeArtPoll,
} from '@beacon/protocols';
import type { ArtNetDevice } from '@beacon/protocols';
import type { FastifyBaseLogger } from 'fastify';
import type { EngineFacade } from '../engine/facade.js';
import { resolveInterface } from '../engine/output-plan.js';
import type { ArtnetRouteTable } from '../engine/output-plan.js';
import type { EventBus } from '../events/bus.js';
import type { NetworkServices } from '../services.js';
import type { ArtnetAliasStore } from '../system/artnet-alias-store.js';
import type { ArtnetMappedStore } from '../system/artnet-mapped-store.js';
import type { ArtnetOverrideStore } from '../system/artnet-override-store.js';
import type { SettingsStore } from '../system/settings-store.js';
import type { ArtnetHub } from './artnet-hub.js';
import { analyze, portView } from './artnet-assignments.js';
import { computeRouting, isDmxOutput, isExcluded } from './artnet-routing.js';
import type { Routing } from './artnet-routing.js';

/** The WebSocket topic of the Art-Net device list. */
export const ARTNET_TOPIC = 'artnet';

export interface ArtnetDeviceServiceOptions {
  hub: ArtnetHub;
  engine: Pick<EngineFacade, 'setArtnetRouter' | 'refreshArtnetRoutes'>;
  settings: SettingsStore;
  overrides: ArtnetOverrideStore;
  mapped: ArtnetMappedStore;
  aliases: ArtnetAliasStore;
  network: NetworkServices;
  bus: EventBus;
  logger: FastifyBaseLogger;
  /** Default 3000 ms, as Art-Net 4 suggests. */
  pollIntervalMs?: number;
  offlineAfterMissedPolls?: number;
  /** How long a one-off poll waits for replies (default 1000 ms). */
  settleMs?: number;
  /** UDP port DMX is sent to on discovered nodes (tests). Default 6454. */
  nodePort?: number;
  now?: () => number;
}

/**
 * Art-Net discovery and routing (SPEC §8.1.1). Beacon sends only to the nodes an Admin has mapped
 * (they are remembered, with their last ports, so they are sent to again right after a restart
 * and while they are offline). While Art-Net output is in use (discovery routing
 * on and an enabled Art-Net output), or while anyone watches the `artnet` topic, it sends ArtPoll
 * every few seconds on the output interface(s) and merges the ArtPollReply packets into devices
 * (one device per MAC, one reply per bind index). From the devices, the output configuration and
 * the port overrides it tells the engine where Art-Net goes, and pushes a snapshot with the port
 * assignments and flags to watchers. It never changes a node.
 *
 * It shares the Art-Net socket (the {@link ArtnetHub}) with DMX input and RDM, so ArtPollReply
 * packets, which nodes send to port 6454, reach it.
 */
export class ArtnetDeviceService {
  readonly #o: ArtnetDeviceServiceOptions;
  readonly #registry: ArtNetDeviceRegistry;
  readonly #now: () => number;
  readonly #intervalMs: number;
  readonly #offBus: () => void;
  readonly #offMessages: () => void;
  #started = false;
  #watching = false;
  #closed = false;
  /** Set while polling. Only nodes heard since `#since` take part in routing. */
  #timer: NodeJS.Timeout | null = null;
  #since = 0;
  /** The hold on the shared socket while polling. */
  #socket: Promise<boolean> | null = null;
  #releasing: Promise<void> = Promise.resolve();
  #changeTimer: NodeJS.Timeout | null = null;
  #error: string | null = null;

  constructor(options: ArtnetDeviceServiceOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#intervalMs = options.pollIntervalMs ?? ARTNET_POLL_INTERVAL_MS;
    this.#registry = new ArtNetDeviceRegistry({
      offlineAfterMissedPolls: options.offlineAfterMissedPolls ?? ARTNET_OFFLINE_AFTER_MISSED_POLLS,
    });
    this.#offMessages = options.hub.onMessage((data, from) => this.#onMessage(data, from.address));
    // Mapped nodes are known from the start, before any of them has answered.
    for (const node of options.mapped.list()) {
      const device = restorable(node);
      if (device) this.#registry.restore(device);
    }
    // A changed output configuration or override changes the routing and every flag.
    this.#offBus = options.bus.subscribe((event) => {
      if (event.topic !== 'show.changes') return;
      const data = event.data as { entity?: string; ids?: string[] } | null;
      const outputs = data?.entity === 'settings' && data.ids?.includes('outputs');
      if (
        !outputs &&
        data?.entity !== 'artnetOverride' &&
        data?.entity !== 'artnetMapped' &&
        data?.entity !== 'artnetAlias'
      )
        return;
      this.#update();
      this.#changed();
    });
  }

  // ---- lifecycle ---------------------------------------------------------------------------

  /** Take part in output: give the engine the router and poll if Art-Net output is in use. */
  start(): void {
    if (this.#closed || this.#started) return;
    this.#started = true;
    this.#o.engine.setArtnetRouter?.((config) => this.routes(config));
    this.#update();
  }

  /** Someone subscribed to the topic, or the last one left. */
  setWatching(active: boolean): void {
    if (this.#closed || active === this.#watching) return;
    this.#watching = active;
    this.#update();
  }

  get watching(): boolean {
    return this.#watching;
  }

  /** Is discovery needed to send the saved output configuration? */
  #inUse(): boolean {
    const config = this.#o.settings.outputs;
    return (
      config.artnetDiscovery &&
      config.universes.some((u) => u.enabled && u.outputs.some((o) => o.protocol === 'artnet'))
    );
  }

  /** Start or stop polling to match who needs it. */
  #update(): void {
    if (this.#closed) return;
    const wanted = this.#watching || (this.#started && this.#inUse());
    if (wanted && !this.#timer) {
      this.#since = this.#now();
      this.#timer = setInterval(() => void this.#tick(), this.#intervalMs);
      this.#timer.unref();
      void this.#tick();
    } else if (!wanted && this.#timer) {
      this.#stopPolling();
    }
  }

  #stopPolling(): void {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    const held = this.#socket;
    this.#socket = null;
    if (held) {
      this.#releasing = held.then((open) => (open ? this.#o.hub.release() : undefined));
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#offBus();
    this.#offMessages();
    if (this.#changeTimer) clearTimeout(this.#changeTimer);
    this.#changeTimer = null;
    this.#stopPolling();
    await this.#releasing;
  }

  // ---- polling -----------------------------------------------------------------------------

  async #acquire(): Promise<boolean> {
    try {
      await this.#o.hub.acquire();
    } catch (error) {
      const message = `Cannot listen for Art-Net devices: ${error instanceof Error ? error.message : String(error)}`;
      if (message !== this.#error) this.#o.logger.warn({ err: error }, message);
      this.#error = message;
      throw error;
    }
    this.#error = null;
    return true;
  }

  /** One poll round. A socket that cannot be bound is tried again on the next one. */
  async #tick(): Promise<void> {
    const holding = (this.#socket ??= this.#acquire().catch(() => false));
    const open = await holding;
    if (holding !== this.#socket) return; // stopped meanwhile
    if (!open) {
      this.#socket = null;
      this.#push();
      return;
    }
    this.#registry.pollSent();
    this.#sendPoll();
    this.#changed();
  }

  /**
   * The broadcast addresses ArtPoll goes to: the interfaces Art-Net outputs name, and every NIC
   * when some output names none (or there is no output).
   */
  pollTargets(): string[] {
    const interfaces = this.#o.network.listInterfaces();
    const targets = new Set<string>();
    let unnamed = false;
    for (const entry of this.#o.settings.outputs.universes) {
      if (!entry.enabled) continue;
      for (const output of entry.outputs) {
        if (output.protocol !== 'artnet') continue;
        const nic = resolveInterface(output.interface, interfaces);
        const match = interfaces.find((i) => i.address === nic.address);
        if (match) targets.add(match.broadcast);
        else unnamed = true;
      }
    }
    if (unnamed || targets.size === 0) {
      for (const nic of interfaces) if (!nic.internal) targets.add(nic.broadcast);
    }
    return targets.size > 0 ? [...targets] : ['255.255.255.255'];
  }

  #sendPoll(): void {
    const poll = Buffer.alloc(ARTNET_POLL_PACKET_LENGTH);
    encodeArtPoll(poll);
    for (const target of this.pollTargets()) {
      this.#o.hub.send(poll, ARTNET_PORT, target).catch((error: unknown) => {
        this.#o.logger.debug({ err: error, target }, 'ArtPoll could not be sent');
      });
    }
  }

  /** Poll now and wait a moment for the replies (the Poll button). */
  async pollNow(): Promise<ArtnetSnapshot> {
    await this.#acquire();
    try {
      // While polling, the timer's rounds are the counted ones.
      if (!this.#timer) this.#registry.pollSent();
      this.#sendPoll();
      await new Promise((resolve) => setTimeout(resolve, this.#o.settleMs ?? 1000));
    } finally {
      await this.#o.hub.release();
    }
    return this.snapshot();
  }

  #onMessage(data: Buffer, sourceAddress: string): void {
    const packet = decodeArtNetPacket(data);
    if (packet?.type !== 'pollReply') return;
    this.#registry.ingest(packet, sourceAddress, this.#now());
    this.#scheduleChanged();
  }

  // ---- routing -----------------------------------------------------------------------------

  /**
   * The devices routing may use: while polling, those heard since it started, and the mapped
   * ones whether or not they have answered (an offline one is sent to at its last address).
   */
  #devices(): ArtNetDevice[] {
    const aliases = this.#o.aliases.map();
    const devices = this.#registry.devices().map((d) => withAlias(d, aliases));
    if (!this.#timer) return devices;
    const mapped = this.#mappedIds();
    return devices.filter((d) => d.lastSeen >= this.#since || mapped.has(d.id));
  }

  /** One device, under the name Beacon gives it. */
  #device(id: string): ArtNetDevice | undefined {
    const device = this.#registry.device(id);
    return device ? withAlias(device, this.#o.aliases.map()) : undefined;
  }

  #mappedIds(): Set<string> {
    return new Set(this.#o.mapped.list().map((node) => node.id));
  }

  #routing(config: OutputConfig, devices: readonly ArtNetDevice[]): Routing {
    return computeRouting({
      config,
      interfaces: this.#o.network.listInterfaces(),
      devices,
      mapped: this.#mappedIds(),
      overrides: this.#o.overrides.list(),
      nodePort: this.#o.nodePort,
    });
  }

  /** Where Art-Net goes for `config` right now (the engine's router). */
  routes(config: OutputConfig): ArtnetRouteTable {
    try {
      return this.#routing(config, this.#devices()).table;
    } catch (error) {
      this.#o.logger.error({ err: error }, 'Art-Net routing failed');
      return {};
    }
  }

  // ---- overrides ---------------------------------------------------------------------------

  /** The override `artnet.setOverride` would store. Refuses what cannot work. */
  planOverride(input: ArtnetPortKey & { universe: number }): ArtnetOverride {
    const id = artnetOverrideId(input);
    const existing = this.#o.overrides.get(id);
    const device = this.#device(input.deviceId);
    const port = device?.ports.find(
      (p) => p.direction === 'output' && p.bindIndex === input.bindIndex && p.slot === input.slot,
    );
    if (!device || !port) {
      // The override of a node that is away can still be changed.
      if (existing) return { ...existing, universe: input.universe };
      throw BeaconError.notFound(
        device
          ? `Device ${input.deviceId} has no output port ${input.slot + 1} on bind ${input.bindIndex}`
          : `No Art-Net device ${input.deviceId}`,
      );
    }
    const name = device.alias || device.shortName || device.longName || device.ip;
    const local = new Set(this.#o.network.listInterfaces().map((i) => i.address));
    if (isExcluded(device, local)) {
      throw BeaconError.conflict(`Beacon does not send to ${name}: it is not a node`);
    }
    if (!isDmxOutput(port)) {
      throw BeaconError.conflict(`Port ${port.number} of ${name} does not output Art-Net as DMX`);
    }
    for (const other of device.ports) {
      if (other === port || !isDmxOutput(other)) continue;
      if (other.ip !== port.ip || other.portAddress !== port.portAddress) continue;
      const theirs = this.#o.overrides.get(
        artnetOverrideId({ ...input, bindIndex: other.bindIndex, slot: other.slot }),
      );
      if (theirs && theirs.universe !== input.universe) {
        throw BeaconError.conflict(
          `Ports ${other.number} and ${port.number} of ${name} listen to the same address, so they cannot get different universes (port ${other.number} is overridden to universe ${theirs.universe})`,
        );
      }
    }
    return {
      id,
      deviceId: input.deviceId,
      bindIndex: input.bindIndex,
      slot: input.slot,
      universe: input.universe,
      deviceName: name.slice(0, 100),
      port: port.number,
    };
  }

  /** The mapped node `artnet.mapNode` would store. Refuses what cannot work. */
  planMap(deviceId: string): ArtnetMappedNode {
    const existing = this.#o.mapped.get(deviceId);
    const device = this.#device(deviceId);
    if (!device) {
      if (existing) return existing;
      throw BeaconError.notFound(`No Art-Net device ${deviceId}`);
    }
    const name = device.alias || device.shortName || device.longName || device.ip;
    const local = new Set(this.#o.network.listInterfaces().map((i) => i.address));
    if (isExcluded(device, local)) {
      throw BeaconError.conflict(`Beacon does not send to ${name}: it is not a node`);
    }
    return {
      id: device.id,
      deviceName: name.slice(0, 100),
      ip: device.ip,
      snapshot: snapshotOf(device),
    };
  }

  /**
   * Forget a node that is gone. A mapped node is unmapped with it, so it must be mapped again if
   * it turns up.
   */
  forget(deviceId: string): boolean {
    const removed = this.#registry.forget(deviceId);
    const unmapped = this.#o.mapped.delete(deviceId);
    if (removed || unmapped) this.#changed();
    return removed || unmapped;
  }

  /** What the status bar shows (SPEC §8.1.1). */
  nodeStats(): ArtnetNodeStatus {
    const mapped = this.#mappedIds();
    const local = new Set(this.#o.network.listInterfaces().map((i) => i.address));
    let online = 0;
    let unmapped = 0;
    for (const device of this.#devices()) {
      if (mapped.has(device.id)) {
        if (device.online) online++;
      } else if (device.online && !isExcluded(device, local)) {
        unmapped++;
      }
    }
    return { mapped: mapped.size, online, unmapped };
  }

  /** Keep what mapped nodes last reported, for the next start. */
  #refreshMapped(): void {
    for (const node of this.#o.mapped.list()) {
      const device = this.#device(node.id);
      if (!device?.online) continue;
      const snapshot = snapshotOf(device);
      if (JSON.stringify(snapshot) === JSON.stringify(node.snapshot) && node.ip === device.ip) {
        continue;
      }
      this.#o.mapped.refresh({ ...node, ip: device.ip, snapshot });
    }
  }

  // ---- views -------------------------------------------------------------------------------

  snapshot(): ArtnetSnapshot {
    const now = this.#now();
    const config = this.#o.settings.outputs;
    const devices = this.#devices();
    const stored = this.#o.overrides.list();
    const routing = this.#routing(config, devices);
    const status = this.nodeStats();
    const localAddresses = new Set(this.#o.network.listInterfaces().map((i) => i.address));
    const { flags, missing } = analyze({
      devices,
      routing,
      overrides: stored,
      localAddresses,
      pollsSent: this.#registry.pollsSent,
      offlineAfterMissedPolls: this.#registry.offlineAfterMissedPolls,
    });
    const overrides = new Map(stored.map((o) => [o.id, o]));
    const present = new Set(
      devices.flatMap((device) =>
        device.ports
          .filter((p) => p.direction === 'output')
          .map((p) =>
            artnetOverrideId({ deviceId: device.id, bindIndex: p.bindIndex, slot: p.slot }),
          ),
      ),
    );
    return {
      at: new Date(now).toISOString(),
      polling: this.#timer !== null,
      routing: config.artnetDiscovery,
      pollIntervalMs: this.#intervalMs,
      offlineAfterMissedPolls: this.#registry.offlineAfterMissedPolls,
      pollsSent: this.#registry.pollsSent,
      targets: this.pollTargets(),
      error: this.#error,
      universes: [...new Set(routing.routes.map((r) => r.universe))].sort((a, b) => a - b),
      devices: devices.map((device): ArtnetDeviceView => {
        const ports = device.ports.map((port) => portView(device, port, routing, overrides));
        return {
          id: device.id,
          ip: device.ip,
          mac: device.mac,
          shortName: device.shortName,
          longName: device.longName,
          alias: device.alias ?? null,
          nodeReport: device.nodeReport,
          firmware: `${device.versionInfo >> 8}.${device.versionInfo & 0xff}`,
          oem: device.oem,
          estaManufacturer: device.estaManufacturer,
          manufacturer: artnetManufacturerName(device.estaManufacturer),
          style: artnetStyleName(device.style),
          online: device.online,
          lastSeenAt: new Date(device.lastSeen).toISOString(),
          ageMs: Math.max(0, now - device.lastSeen),
          missedPolls: device.missedPolls,
          rdmCapable: device.rdmCapable,
          supports15Bit: device.supports15Bit,
          webConfig: device.webConfig,
          dhcp: device.dhcp,
          bindIndexes: device.bindIndexes,
          ports,
          excluded: isExcluded(device, localAddresses),
          mapped: routing.mapped.has(device.id),
          receivesUnicast:
            device.online &&
            (ports.some((p) => p.feeds.some((f) => f.via !== 'broadcast')) ||
              routing.routes.some((r) => r.addresses.includes(device.ip))),
        };
      }),
      overrides: stored.map((o) => ({ ...o, present: present.has(o.id) })),
      unmapped: status.unmapped,
      flags,
      missing,
    };
  }

  /** Something changed: re-route the engine and tell the watchers. */
  #changed(): void {
    if (this.#closed) return;
    if (this.#changeTimer) {
      clearTimeout(this.#changeTimer);
      this.#changeTimer = null;
    }
    this.#refreshMapped();
    if (this.#started) this.#o.engine.refreshArtnetRoutes?.();
    this.#push();
  }

  #push(): void {
    if (this.#closed || !this.#watching) return;
    this.#o.bus.publish({
      topic: ARTNET_TOPIC,
      data: this.snapshot(),
      requires: 'output.configure',
    });
  }

  /** Replies of one poll arrive in a burst: one update for the lot. */
  #scheduleChanged(): void {
    if (this.#changeTimer || this.#closed) return;
    this.#changeTimer = setTimeout(() => {
      this.#changeTimer = null;
      this.#changed();
    }, 80);
    this.#changeTimer.unref();
  }
}

/** What of a device is kept for a mapped node: everything but how recently it answered. */
function snapshotOf(device: ArtNetDevice): Record<string, unknown> {
  const { online: _online, lastSeen: _lastSeen, missedPolls: _missed, ...rest } = device;
  return rest;
}

/** A mapped node's stored snapshot as a device (offline, until it answers), if it is usable. */
function restorable(node: ArtnetMappedNode): ArtNetDevice | null {
  const s = node.snapshot;
  if (!s || typeof s['id'] !== 'string' || !Array.isArray(s['ports'])) return null;
  return { ...(s as unknown as ArtNetDevice), online: false, lastSeen: 0, missedPolls: 0 };
}

/** The device with the name an Admin gave it in Beacon, if any. */
function withAlias(device: ArtNetDevice, aliases: ReadonlyMap<string, string>): ArtNetDevice {
  const alias = aliases.get(device.id);
  return alias ? { ...device, alias } : device;
}
