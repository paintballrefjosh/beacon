import type { ArtNetPortInfo, ArtPollReplyPacket } from './artnet-packet.js';

/** Art-Net 4 asks controllers to poll every 2.5 to 3 seconds. */
export const ARTNET_POLL_INTERVAL_MS = 3000;
/** A device that missed this many polls in a row is offline. */
export const ARTNET_OFFLINE_AFTER_MISSED_POLLS = 4;

/** A port of a merged device. `number` counts the physical ports of the whole device from 1. */
export interface ArtNetDevicePort extends ArtNetPortInfo {
  number: number;
  bindIndex: number;
  /** The IP address of the bind the port belongs to. */
  ip: string;
}

/** One Art-Net node, merged from the ArtPollReply of every one of its bind indexes. */
export interface ArtNetDevice {
  /** The MAC address, or the IP address when the node reports no MAC. */
  id: string;
  ip: string;
  mac: string;
  shortName: string;
  longName: string;
  /** A name given in Beacon (set by the server, not heard from the node). */
  alias?: string;
  nodeReport: string;
  versionInfo: number;
  oem: number;
  estaManufacturer: number;
  style: number;
  rdmCapable: boolean;
  supports15Bit: boolean;
  webConfig: boolean;
  dhcp: boolean;
  /** The bind indexes that answer (nodes without binding report 0). */
  bindIndexes: number[];
  ports: ArtNetDevicePort[];
  online: boolean;
  /** Epoch ms of the latest reply of any bind. */
  lastSeen: number;
  /** Polls sent since the latest reply. */
  missedPolls: number;
}

interface BindRecord {
  reply: ArtPollReplyPacket;
  ip: string;
  lastSeen: number;
  missed: number;
  heard: boolean;
}

interface DeviceRecord {
  id: string;
  binds: Map<number, BindRecord>;
}

export interface ArtNetDeviceRegistryOptions {
  /** Missed polls before a device is offline. Default {@link ARTNET_OFFLINE_AFTER_MISSED_POLLS}. */
  offlineAfterMissedPolls?: number;
}

const ZERO_MAC = '00:00:00:00:00:00';

/**
 * The continuous-discovery state: devices keyed by MAC address, one ArtPollReply per bind index
 * merged into one device, and the count of polls each device has not answered. Pure: the caller
 * feeds replies (`ingest`) and poll ticks (`pollSent`).
 *
 * A poll is "missed" when no reply (solicited or not) arrived between it and the previous poll.
 */
export class ArtNetDeviceRegistry {
  readonly #offlineAfter: number;
  readonly #devices = new Map<string, DeviceRecord>();
  /** Devices remembered from an earlier run, until they answer: offline, with their last ports. */
  readonly #restored = new Map<string, ArtNetDevice>();
  #pollsSent = 0;

  constructor(options: ArtNetDeviceRegistryOptions = {}) {
    this.#offlineAfter = options.offlineAfterMissedPolls ?? ARTNET_OFFLINE_AFTER_MISSED_POLLS;
  }

  /** Polls sent so far. */
  get pollsSent(): number {
    return this.#pollsSent;
  }

  get offlineAfterMissedPolls(): number {
    return this.#offlineAfter;
  }

  /**
   * Take one ArtPollReply. `sourceAddress` is where the datagram came from, used when the node
   * advertises 0.0.0.0. Returns the id of the device it belongs to.
   */
  ingest(reply: ArtPollReplyPacket, sourceAddress: string, now: number): string {
    const ip = reply.ip === '0.0.0.0' ? sourceAddress : reply.ip;
    const id = reply.mac === ZERO_MAC ? ip : reply.mac;
    let device = this.#devices.get(id);
    if (!device) {
      device = { id, binds: new Map() };
      this.#devices.set(id, device);
    }
    device.binds.set(reply.bindIndex, { reply, ip, lastSeen: now, missed: 0, heard: true });
    this.#restored.delete(id);
    return id;
  }

  /**
   * A poll went out. Binds that did not answer since the previous poll count one more missed
   * poll; the ones that did start from zero again.
   */
  pollSent(): void {
    this.#pollsSent++;
    for (const device of this.#devices.values()) {
      for (const bind of device.binds.values()) {
        bind.missed = bind.heard ? 0 : bind.missed + 1;
        bind.heard = false;
      }
    }
  }

  /** Drop a device (an operator forgets one that is gone for good). */
  forget(id: string): boolean {
    const restored = this.#restored.delete(id);
    return this.#devices.delete(id) || restored;
  }

  /**
   * Remember a device from an earlier run (a mapped node), so it can be sent to before it answers.
   * It is shown offline until a reply arrives. Ignored when the device has been heard.
   */
  restore(device: ArtNetDevice): void {
    if (this.#devices.has(device.id)) return;
    this.#restored.set(device.id, {
      ...device,
      online: false,
      missedPolls: this.#offlineAfter,
    });
  }

  /** The devices, sorted by IP address. */
  devices(): ArtNetDevice[] {
    return [
      ...[...this.#devices.values()].map((device) => this.#view(device)),
      ...this.#restored.values(),
    ].sort((a, b) => compareIp(a.ip, b.ip) || a.id.localeCompare(b.id));
  }

  device(id: string): ArtNetDevice | undefined {
    const record = this.#devices.get(id);
    return record ? this.#view(record) : this.#restored.get(id);
  }

  #view(device: DeviceRecord): ArtNetDevice {
    const all = [...device.binds.entries()].sort((a, b) => a[0] - b[0]);
    const fresh = all.filter(([, bind]) => bind.missed < this.#offlineAfter);
    // A bind that went quiet while the others answer is gone (the node was reconfigured); with
    // none answering, keep them all so an offline device still shows what it last reported.
    const shown = fresh.length > 0 ? fresh : all;
    const missed = Math.min(...all.map(([, bind]) => bind.missed));
    const lastSeen = Math.max(...all.map(([, bind]) => bind.lastSeen));
    const latest = shown.reduce((a, b) => (b[1].lastSeen >= a[1].lastSeen ? b : a))[1];
    const reply = latest.reply;
    const ports: ArtNetDevicePort[] = [];
    let offset = 0;
    for (const [bindIndex, bind] of shown) {
      for (const port of bind.reply.ports) {
        ports.push({ ...port, number: offset + port.slot + 1, bindIndex, ip: bind.ip });
      }
      offset += bind.reply.numPorts;
    }
    return {
      id: device.id,
      ip: latest.ip,
      mac: reply.mac,
      shortName: reply.shortName,
      longName: reply.longName,
      nodeReport: reply.nodeReport,
      versionInfo: reply.versionInfo,
      oem: reply.oem,
      estaManufacturer: reply.estaManufacturer,
      style: reply.style,
      rdmCapable: reply.rdmCapable,
      supports15Bit: reply.supports15Bit,
      webConfig: reply.webConfig,
      dhcp: reply.dhcp,
      bindIndexes: shown.map(([bindIndex]) => bindIndex),
      ports,
      online: missed < this.#offlineAfter,
      lastSeen,
      missedPolls: missed,
    };
  }
}

function compareIp(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 4; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Manufacturer names for the ESTA codes nodes put in their ArtPollReply. A short list on purpose:
 * only codes that are certain are listed; anything else shows as the code itself.
 */
const MANUFACTURERS: Readonly<Record<number, string>> = {
  0x454e: 'ENTTEC',
  0x6574: 'ETC',
  0x414c: 'Artistic Licence',
};

/**
 * The manufacturer of an ESTA code, or null when it is unknown. The code is two ASCII initials; the
 * Art-Net field order is ambiguous in the wild, so the swapped order is tried too.
 */
export function artnetManufacturerName(estaManufacturer: number): string | null {
  const swapped = ((estaManufacturer & 0xff) << 8) | (estaManufacturer >> 8);
  return MANUFACTURERS[estaManufacturer] ?? MANUFACTURERS[swapped] ?? null;
}

const STYLES = ['node', 'controller', 'media', 'route', 'backup', 'config', 'visual'] as const;
export type ArtNetStyle = (typeof STYLES)[number] | 'unknown';

/** The Style byte of an ArtPollReply as a word. */
export function artnetStyleName(style: number): ArtNetStyle {
  return STYLES[style] ?? 'unknown';
}
