/**
 * An in-memory UDP network and an Art-Net node simulator for exercising {@link ArtnetRdm} without
 * sockets (tests, and the server's hardware-free dev mode).
 *
 * The node behaves like a real RDM-capable Art-Net node: each port-address is backed by a
 * {@link SimulatedRdmLine}; the node runs discovery on it itself, publishes the TOD in
 * ArtTodData packets of at most `uidsPerPacket` UIDs, honours ArtTodRequest and the
 * ArtTodControl flush, and tunnels ArtRdm to the devices.
 */
import { ARTNET_PORT } from '../artnet-packet.js';
import {
  ARTNET_TOD_CONTROL_COMMAND,
  ARTNET_TOD_MAX_UIDS_PER_PACKET,
  ARTNET_TOD_RESPONSE,
  decodeArtNetRdmPacket,
  encodeArtRdm,
  encodeArtTodData,
  encodeTodDataBlocks,
} from '../artnet-rdm-packet.js';
import type { ArtnetRdmSocket } from './artnet-rdm.js';
import { runRdmDiscovery } from './discovery.js';
import { stripStartCode, withStartCode } from './packet.js';
import type { SimulatedRdmLine } from './simulator.js';
import type { RdmUid } from './uid.js';

type Listener = (data: Buffer, from: { address: string; port: number }) => void;

/**
 * Routes datagrams between sockets by `address:port`, delivered asynchronously like real UDP. A
 * datagram to an address ending in `.255` is a broadcast: every other socket bound to that port
 * gets it.
 */
export class FakeUdpNetwork {
  private readonly bound = new Map<string, Listener>();
  private nextPort = 49152;
  /** Every datagram sent, for assertions (`from`, `to`, bytes). */
  readonly sent: { from: string; to: string; data: Buffer }[] = [];
  /** Drop datagrams for which this returns true (simulates packet loss). */
  dropIf: ((datagram: { from: string; to: string; data: Buffer }) => boolean) | undefined;

  /** A socket whose local address is `address`. */
  createSocket(address: string): ArtnetRdmSocket {
    let listener: Listener | undefined;
    let localPort = 0;
    const key = (): string => `${address}:${localPort}`;
    return {
      bind: (port) => {
        localPort = port === 0 ? this.nextPort++ : port;
        if (this.bound.has(key())) return Promise.reject(new Error(`${key()} already in use`));
        this.bound.set(key(), (data, from) => listener?.(data, from));
        return Promise.resolve();
      },
      send: (data, port, destination) => {
        const copy = Buffer.from(data);
        const datagram = { from: address, to: `${destination}:${port}`, data: copy };
        this.sent.push(datagram);
        if (this.dropIf?.(datagram)) return Promise.resolve();
        if (destination.endsWith('.255')) {
          // A broadcast (255.255.255.255 or a directed one) reaches every other socket on the port.
          for (const [bound, target] of this.bound) {
            if (bound === key() || !bound.endsWith(`:${port}`)) continue;
            setImmediate(() => target(copy, { address, port: localPort }));
          }
          return Promise.resolve();
        }
        const target = this.bound.get(datagram.to);
        if (target) setImmediate(() => target(copy, { address, port: localPort }));
        return Promise.resolve();
      },
      onMessage: (l) => {
        listener = l;
      },
      close: () => {
        this.bound.delete(key());
        return Promise.resolve();
      },
    };
  }
}

export interface SimulatedArtnetNodeOptions {
  /** IPv4 address of the node on the fake network. */
  address: string;
  /** Port-address -> the DMX line behind it. */
  ports: Record<number, SimulatedRdmLine>;
  /** UIDs per ArtTodData packet (default 200, the maximum). Small values force multi-packet TODs. */
  uidsPerPacket?: number;
  /** Send an "ArtTodData: TOD not available" packet first when a flush starts (default false). */
  nakWhileDiscovering?: boolean;
  /** Where replies go: the controller's port. Default 6454 as real nodes do. */
  replyPort?: number;
  /** Discover each port once when the node starts (default true). */
  discoverOnStart?: boolean;
}

export class SimulatedArtnetNode {
  readonly address: string;
  readonly lines: Map<number, SimulatedRdmLine>;
  /** Packets handled, by type, for assertions. */
  readonly received: Record<string, number> = {};
  private readonly tods = new Map<number, RdmUid[]>();
  private readonly options: SimulatedArtnetNodeOptions;
  private socket: ArtnetRdmSocket | undefined;

  private readonly network: FakeUdpNetwork;

  constructor(network: FakeUdpNetwork, options: SimulatedArtnetNodeOptions) {
    this.network = network;
    this.options = options;
    this.address = options.address;
    this.lines = new Map(Object.entries(options.ports).map(([pa, line]) => [Number(pa), line]));
  }

  async start(): Promise<void> {
    const socket = this.network.createSocket(this.address);
    this.socket = socket;
    socket.onMessage((data, from) => void this.onMessage(data, from));
    await socket.bind(ARTNET_PORT);
    if (this.options.discoverOnStart ?? true) {
      for (const pa of this.lines.keys()) await this.discover(pa);
    }
  }

  async stop(): Promise<void> {
    await this.socket?.close();
    this.socket = undefined;
  }

  /** The node's current table of devices for a port-address. */
  tod(portAddress: number): RdmUid[] {
    return [...(this.tods.get(portAddress) ?? [])];
  }

  /** Run full discovery on a port (what a flush triggers). */
  async discover(portAddress: number): Promise<RdmUid[]> {
    const line = this.lines.get(portAddress);
    if (!line) return [];
    const result = await runRdmDiscovery({ link: line });
    this.tods.set(portAddress, result.uids);
    return result.uids;
  }

  private async reply(to: { address: string }, packet: Uint8Array): Promise<void> {
    await this.socket?.send(packet, this.options.replyPort ?? ARTNET_PORT, to.address);
  }

  private async sendTod(to: { address: string }, portAddress: number): Promise<void> {
    const packets = encodeTodDataBlocks({
      portAddress,
      uids: this.tod(portAddress),
      uidsPerPacket: Math.min(
        this.options.uidsPerPacket ?? ARTNET_TOD_MAX_UIDS_PER_PACKET,
        ARTNET_TOD_MAX_UIDS_PER_PACKET,
      ),
    });
    for (const p of packets) await this.reply(to, p);
  }

  private async onMessage(data: Buffer, from: { address: string; port: number }): Promise<void> {
    const packet = decodeArtNetRdmPacket(data);
    if (!packet) return;
    this.received[packet.type] = (this.received[packet.type] ?? 0) + 1;
    switch (packet.type) {
      case 'todRequest':
        for (const pa of packet.portAddresses) {
          if (this.lines.has(pa)) await this.sendTod(from, pa);
        }
        break;
      case 'todControl':
        if (
          packet.command !== ARTNET_TOD_CONTROL_COMMAND.flush ||
          !this.lines.has(packet.portAddress)
        ) {
          break;
        }
        if (this.options.nakWhileDiscovering) {
          await this.reply(
            from,
            encodeArtTodData({
              portAddress: packet.portAddress,
              uids: [],
              uidTotal: 0,
              commandResponse: ARTNET_TOD_RESPONSE.todNak,
            }),
          );
        }
        await this.discover(packet.portAddress);
        await this.sendTod(from, packet.portAddress);
        break;
      case 'rdm': {
        const line = this.lines.get(packet.portAddress);
        if (!line) break;
        const response = line.requestSync(withStartCode(packet.payload));
        if (response) {
          await this.reply(
            from,
            encodeArtRdm({ portAddress: packet.portAddress, payload: stripStartCode(response) }),
          );
        }
        break;
      }
      default:
        break;
    }
  }
}
