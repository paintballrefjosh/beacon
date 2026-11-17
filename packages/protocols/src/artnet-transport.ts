import { createSocket, type Socket } from 'node:dgram';
import {
  ARTNET_DMX_OFFSET,
  ARTNET_DMX_PACKET_LENGTH,
  ARTNET_PORT,
  ARTNET_SYNC_PACKET_LENGTH,
  DEFAULT_PORT_ADDRESS_OFFSET,
  encodeArtDmx,
  encodeArtSync,
  universeToPortAddress,
} from './artnet-packet.js';
import { broadcastForInterface } from './network.js';
import { DMX_SLOTS, StatsTracker, type OutputTransport, type TransportStats } from './transport.js';
import { bindSocket, closeSocket, flushPendingSends } from './udp.js';

export interface ArtNetTransportOptions {
  mode: 'broadcast' | 'unicast';
  /**
   * Broadcast destination. Default: the directed broadcast of `interfaceAddress`, otherwise
   * 255.255.255.255.
   */
  broadcastAddress?: string;
  /** Destinations per Beacon universe in unicast mode; universes without an entry are skipped. */
  unicastDestinations?: Record<number, string[]>;
  /** Local IPv4 address of the NIC to send from. */
  interfaceAddress?: string;
  /** Destination UDP port. Default 6454 (configurable for tests). */
  port?: number;
  /**
   * Added to the Beacon universe number to get the Art-Net port-address. Default -1: Beacon
   * universe 1 is port-address 0 (Net 0, Sub-Net 0, Universe 0).
   */
  portAddressOffset?: number;
}

interface UniverseState {
  readonly packet: Buffer;
  readonly destinations: readonly string[];
  /** Next sequence number to send, 1..255 (0 would disable sequencing). */
  sequence: number;
}

/**
 * Art-Net 4 sender. One preallocated 530-byte ArtDmx packet per universe is created on first use
 * (or via {@link prepareUniverses}); `send` writes slots and sequence in place and reuses the same
 * Buffer, so the steady-state path does not allocate.
 *
 * Constraint: Node's `dgram.send` reads the Buffer one event-loop tick after it is called, so call
 * `send` at most once per universe per tick (the engine's one-frame-per-universe loop does). A
 * second call for the same universe in the same tick overwrites the first frame before it leaves.
 */
export class ArtNetTransport implements OutputTransport {
  readonly kind = 'artnet';

  private readonly options: ArtNetTransportOptions;
  private readonly port: number;
  private readonly offset: number;
  private readonly broadcast: string;
  private readonly tracker = new StatsTracker();
  private readonly states = new Map<number, UniverseState>();
  private readonly unicast = new Map<number, readonly string[]>();
  private readonly syncDestinations: readonly string[];
  private readonly syncPacket = Buffer.alloc(ARTNET_SYNC_PACKET_LENGTH);
  private socket: Socket | null = null;

  constructor(options: ArtNetTransportOptions) {
    this.options = options;
    this.port = options.port ?? ARTNET_PORT;
    this.offset = options.portAddressOffset ?? DEFAULT_PORT_ADDRESS_OFFSET;
    this.broadcast = options.broadcastAddress ?? broadcastForInterface(options.interfaceAddress);
    for (const [universe, destinations] of Object.entries(options.unicastDestinations ?? {})) {
      universeToPortAddress(Number(universe), this.offset); // validates
      this.unicast.set(Number(universe), [...destinations]);
    }
    if (options.mode === 'unicast' && this.unicast.size === 0) {
      throw new RangeError('Art-Net unicast mode requires unicastDestinations');
    }
    this.syncDestinations =
      options.mode === 'broadcast'
        ? [this.broadcast]
        : [...new Set([...this.unicast.values()].flat())];
    encodeArtSync(this.syncPacket);
  }

  get stats(): TransportStats {
    return this.tracker.snapshot();
  }

  async open(): Promise<void> {
    if (this.socket) return;
    const socket = createSocket({ type: 'udp4' });
    socket.on('error', (error) => this.tracker.fail(error));
    try {
      await bindSocket(socket, 0, this.options.interfaceAddress);
      if (this.options.mode === 'broadcast') socket.setBroadcast(true);
    } catch (error) {
      await closeSocket(socket);
      throw error;
    }
    this.socket = socket;
    this.prepareUniverses(this.unicast.keys());
  }

  /** Preallocate packet buffers so the first frame of each universe does not allocate. */
  prepareUniverses(universes: Iterable<number>): void {
    for (const universe of universes) this.stateFor(universe);
  }

  send(universe: number, data: Uint8Array): void {
    const socket = this.socket;
    if (!socket) throw new Error('ArtNetTransport is not open');
    if (data.length !== DMX_SLOTS) throw new RangeError('DMX data must be exactly 512 slots');
    const state = this.states.get(universe) ?? this.stateFor(universe);
    const { packet, destinations } = state;
    packet.set(data, ARTNET_DMX_OFFSET.data);
    packet[ARTNET_DMX_OFFSET.sequence] = state.sequence;
    state.sequence = state.sequence === 255 ? 1 : state.sequence + 1;
    for (let i = 0; i < destinations.length; i++) {
      socket.send(packet, this.port, destinations[i], this.tracker.onSendDone);
      this.tracker.packetsSent++;
    }
  }

  /** Send ArtSync to the broadcast address, or to every unicast destination. */
  sync(): void {
    const socket = this.socket;
    if (!socket) return;
    for (let i = 0; i < this.syncDestinations.length; i++) {
      socket.send(this.syncPacket, this.port, this.syncDestinations[i], this.tracker.onSendDone);
      this.tracker.packetsSent++;
    }
  }

  async close(): Promise<void> {
    const socket = this.socket;
    if (!socket) return;
    this.socket = null;
    await flushPendingSends();
    await closeSocket(socket);
  }

  private stateFor(universe: number): UniverseState {
    const existing = this.states.get(universe);
    if (existing) return existing;
    const portAddress = universeToPortAddress(universe, this.offset);
    const packet = Buffer.alloc(ARTNET_DMX_PACKET_LENGTH);
    encodeArtDmx(packet, { portAddress, sequence: 1, data: new Uint8Array(DMX_SLOTS) });
    const destinations =
      this.options.mode === 'broadcast' ? [this.broadcast] : (this.unicast.get(universe) ?? []);
    const state: UniverseState = { packet, destinations, sequence: 1 };
    this.states.set(universe, state);
    return state;
  }
}
