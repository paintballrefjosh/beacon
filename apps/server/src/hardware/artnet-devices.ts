import { BeaconError } from '@beacon/core';
import type { ArtnetDeviceView, ArtnetSnapshot } from '@beacon/core';
import {
  ARTNET_OFFLINE_AFTER_MISSED_POLLS,
  ARTNET_POLL_INTERVAL_MS,
  ARTNET_POLL_PACKET_LENGTH,
  ARTNET_PORT,
  ARTNET_ADDRESS_PACKET_LENGTH,
  ArtNetDeviceRegistry,
  artnetManufacturerName,
  artnetStyleName,
  decodeArtNetPacket,
  encodeArtAddress,
  encodeArtPoll,
} from '@beacon/protocols';
import type { ArtNetDevice } from '@beacon/protocols';
import type { FastifyBaseLogger } from 'fastify';
import { resolveInterface } from '../engine/output-plan.js';
import type { EventBus } from '../events/bus.js';
import type { NetworkServices } from '../services.js';
import type { SettingsStore } from '../system/settings-store.js';
import type { ArtnetHub } from './artnet-hub.js';
import { analyze, beaconRoutes, planNodeProgram, portView } from './artnet-assignments.js';

/** The WebSocket topic of the Art-Net device list. */
export const ARTNET_TOPIC = 'artnet';

export interface ArtnetDeviceServiceOptions {
  hub: ArtnetHub;
  settings: SettingsStore;
  network: NetworkServices;
  bus: EventBus;
  logger: FastifyBaseLogger;
  /** Default 3000 ms, as Art-Net 4 suggests. */
  pollIntervalMs?: number;
  offlineAfterMissedPolls?: number;
  /** How long a one-off poll waits for replies (default 1000 ms). */
  settleMs?: number;
  /** How long to wait for a node to report a new address after ArtAddress (default 1500 ms). */
  verifyMs?: number;
  now?: () => number;
}

/**
 * Continuous Art-Net discovery (SPEC §8.1.1). While anyone watches (a client subscribed to the
 * `artnet` topic) it sends ArtPoll every few seconds on the output interface(s), merges the
 * ArtPollReply packets into devices (one device per MAC, one reply per bind index), and pushes a
 * snapshot with the port assignments and mismatch flags whenever something changed and every
 * poll. Nothing goes on the network while nobody watches.
 *
 * It shares the Art-Net socket (the {@link ArtnetHub}) with DMX input and RDM, so ArtPollReply
 * packets, which nodes broadcast to port 6454, reach it.
 */
export class ArtnetDeviceService {
  readonly #o: ArtnetDeviceServiceOptions;
  readonly #registry: ArtNetDeviceRegistry;
  readonly #now: () => number;
  readonly #intervalMs: number;
  readonly #offBus: () => void;
  #watching = false;
  #holds = 0;
  #opening: Promise<void> | null = null;
  #offMessages: (() => void) | null = null;
  #timer: NodeJS.Timeout | null = null;
  #pushTimer: NodeJS.Timeout | null = null;
  #error: string | null = null;
  #targets: string[] = [];
  #closed = false;

  constructor(options: ArtnetDeviceServiceOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#intervalMs = options.pollIntervalMs ?? ARTNET_POLL_INTERVAL_MS;
    this.#registry = new ArtNetDeviceRegistry({
      offlineAfterMissedPolls: options.offlineAfterMissedPolls ?? ARTNET_OFFLINE_AFTER_MISSED_POLLS,
    });
    // A changed output configuration changes every assignment and flag.
    this.#offBus = options.bus.subscribe((event) => {
      if (event.topic !== 'show.changes') return;
      const data = event.data as { entity?: string; ids?: string[] } | null;
      if (data?.entity === 'settings' && data.ids?.includes('outputs')) this.#push();
    });
  }

  // ---- watching ----------------------------------------------------------------------------

  /** Start or stop continuous polling. The hub calls this as clients subscribe and leave. */
  setWatching(active: boolean): void {
    if (this.#closed || active === this.#watching) return;
    this.#watching = active;
    if (active) {
      void this.#open()
        .then(() => {
          if (!this.#watching) return;
          this.#timer = setInterval(() => this.#tick(), this.#intervalMs);
          this.#timer.unref();
          this.#tick();
        })
        .catch(() => undefined); // #open recorded the error
      this.#holds++;
    } else {
      if (this.#timer) clearInterval(this.#timer);
      this.#timer = null;
      void this.#release();
    }
  }

  get watching(): boolean {
    return this.#watching;
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#offBus();
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = null;
    if (this.#pushTimer) clearTimeout(this.#pushTimer);
    this.#pushTimer = null;
    if (this.#watching) {
      this.#watching = false;
      await this.#release();
    }
  }

  // ---- socket ------------------------------------------------------------------------------

  async #open(): Promise<void> {
    this.#opening ??= (async () => {
      try {
        await this.#o.hub.acquire();
      } catch (error) {
        this.#error = `Cannot listen for Art-Net devices: ${error instanceof Error ? error.message : String(error)}`;
        this.#opening = null;
        this.#push();
        throw error;
      }
      this.#error = null;
      this.#offMessages = this.#o.hub.onMessage((data, from) =>
        this.#onMessage(data, from.address),
      );
    })();
    await this.#opening;
  }

  async #release(): Promise<void> {
    this.#holds = Math.max(0, this.#holds - 1);
    if (this.#holds > 0) return;
    this.#offMessages?.();
    this.#offMessages = null;
    const opening = this.#opening;
    this.#opening = null;
    if (!opening) return;
    try {
      await opening;
      await this.#o.hub.release();
    } catch {
      // never opened
    }
  }

  /** Hold the socket for the duration of `work` (a one-off poll or an ArtAddress). */
  async #withSocket<T>(work: () => Promise<T>): Promise<T> {
    this.#holds++;
    try {
      await this.#open();
      return await work();
    } finally {
      await this.#release();
    }
  }

  #onMessage(data: Buffer, sourceAddress: string): void {
    const packet = decodeArtNetPacket(data);
    if (packet?.type !== 'pollReply') return;
    this.#registry.ingest(packet, sourceAddress, this.#now());
    this.#schedulePush();
  }

  // ---- polling -----------------------------------------------------------------------------

  /** The broadcast addresses ArtPoll goes to: the configured Art-Net interfaces, else every NIC. */
  pollTargets(): string[] {
    const interfaces = this.#o.network.listInterfaces();
    const targets = new Set<string>();
    for (const entry of this.#o.settings.outputs.universes) {
      if (!entry.enabled) continue;
      for (const output of entry.outputs) {
        if (output.protocol !== 'artnet' || !output.interface) continue;
        const nic = resolveInterface(output.interface, interfaces);
        const match = interfaces.find((i) => i.address === nic.address);
        if (match) targets.add(match.broadcast);
      }
    }
    if (targets.size === 0) {
      for (const nic of interfaces) if (!nic.internal) targets.add(nic.broadcast);
    }
    return targets.size > 0 ? [...targets] : ['255.255.255.255'];
  }

  #sendPoll(): void {
    this.#targets = this.pollTargets();
    const poll = Buffer.alloc(ARTNET_POLL_PACKET_LENGTH);
    encodeArtPoll(poll);
    for (const target of this.#targets) {
      this.#o.hub.send(poll, ARTNET_PORT, target).catch((error: unknown) => {
        this.#o.logger.debug({ err: error, target }, 'ArtPoll could not be sent');
      });
    }
  }

  #tick(): void {
    this.#registry.pollSent();
    this.#sendPoll();
    this.#push();
  }

  /** Poll now and wait a moment for the replies (the Poll button). */
  async pollNow(): Promise<ArtnetSnapshot> {
    await this.#withSocket(async () => {
      if (!this.#watching) this.#registry.pollSent(); // while watching, the ticks count the polls
      this.#sendPoll();
      await sleep(this.#o.settleMs ?? 1000);
    });
    return this.snapshot();
  }

  // ---- ArtAddress --------------------------------------------------------------------------

  /**
   * Program a node's output port with ArtAddress, then poll and report whether the node now says
   * the port has the new Port-Address. Refuses a node that is offline or does not say it accepts
   * network programming.
   */
  async programPort(
    deviceId: string,
    bindIndex: number,
    slot: number,
    portAddress: number,
  ): Promise<boolean> {
    const device = this.#registry.device(deviceId);
    if (!device) throw BeaconError.notFound(`No Art-Net device ${deviceId}`);
    if (!device.online) throw BeaconError.conflict(`${device.shortName || device.ip} is offline`);
    if (device.programmingAuthority !== 'network') {
      throw BeaconError.conflict(
        `${device.shortName || device.ip} does not accept universe changes over the network: set it on the device`,
      );
    }
    const plan = planNodeProgram(device, bindIndex, slot, portAddress);
    if (!plan)
      throw BeaconError.notFound(
        `Device ${deviceId} has no output port ${slot + 1} on bind ${bindIndex}`,
      );
    const packet = Buffer.alloc(ARTNET_ADDRESS_PACKET_LENGTH);
    encodeArtAddress(packet, {
      bindIndex: plan.bindIndex,
      net: plan.net,
      subNet: plan.subNet,
      swOut: plan.swOut,
    });
    return this.#withSocket(async () => {
      try {
        await this.#o.hub.send(packet, ARTNET_PORT, device.ip);
      } catch (error) {
        throw BeaconError.conflict(
          `Could not reach ${device.ip}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      // Ask everyone again (the node answers an ArtAddress with an ArtPollReply too), then look.
      const verifyMs = this.#o.verifyMs ?? 1500;
      const step = Math.min(250, Math.max(10, verifyMs / 6));
      // Count rounds rather than read a clock: the injected clock may stand still in tests.
      const rounds = Math.max(1, Math.ceil(verifyMs / (2 * step)));
      for (let round = 0; round < rounds; round++) {
        await sleep(step);
        this.#sendPoll(); // not a counted poll: it must not make quiet devices look missing
        await sleep(step);
        const now = this.#registry.device(deviceId);
        const port = now?.ports.find(
          (p) => p.direction === 'output' && p.bindIndex === bindIndex && p.slot === slot,
        );
        if (port?.portAddress === portAddress) {
          this.#push();
          return true;
        }
      }
      this.#push();
      return false;
    });
  }

  forget(deviceId: string): boolean {
    const removed = this.#registry.forget(deviceId);
    if (removed) this.#push();
    return removed;
  }

  // ---- views -------------------------------------------------------------------------------

  snapshot(): ArtnetSnapshot {
    const now = this.#now();
    const devices = this.#registry.devices();
    const interfaces = this.#o.network.listInterfaces();
    const routes = beaconRoutes(this.#o.settings.outputs, interfaces);
    const { flags, missing } = analyze({
      devices,
      routes,
      pollsSent: this.#registry.pollsSent,
      offlineAfterMissedPolls: this.#registry.offlineAfterMissedPolls,
    });
    const unicast = new Set(routes.flatMap((r) => (r.mode === 'unicast' ? r.addresses : [])));
    return {
      at: new Date(now).toISOString(),
      polling: this.#watching,
      pollIntervalMs: this.#intervalMs,
      offlineAfterMissedPolls: this.#registry.offlineAfterMissedPolls,
      pollsSent: this.#registry.pollsSent,
      targets: this.#watching ? this.#targets : this.pollTargets(),
      error: this.#error,
      devices: devices.map((device) => deviceView(device, routes, unicast, now)),
      flags,
      missing,
    };
  }

  #push(): void {
    if (this.#closed) return;
    if (this.#pushTimer) {
      clearTimeout(this.#pushTimer);
      this.#pushTimer = null;
    }
    this.#o.bus.publish({
      topic: ARTNET_TOPIC,
      data: this.snapshot(),
      requires: 'output.configure',
    });
  }

  /** Replies of one poll arrive in a burst: one push for the lot. */
  #schedulePush(): void {
    if (this.#pushTimer || this.#closed) return;
    this.#pushTimer = setTimeout(() => {
      this.#pushTimer = null;
      this.#push();
    }, 80);
    this.#pushTimer.unref();
  }
}

function deviceView(
  device: ArtNetDevice,
  routes: ReturnType<typeof beaconRoutes>,
  unicast: ReadonlySet<string>,
  now: number,
): ArtnetDeviceView {
  return {
    id: device.id,
    ip: device.ip,
    mac: device.mac,
    shortName: device.shortName,
    longName: device.longName,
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
    remoteConfig: device.programmingAuthority,
    rdmCapable: device.rdmCapable,
    supports15Bit: device.supports15Bit,
    webConfig: device.webConfig,
    dhcp: device.dhcp,
    bindIndexes: device.bindIndexes,
    ports: device.ports.map((port) => portView(port, routes, device.ip)),
    configuredInBeacon: unicast.has(device.ip),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
