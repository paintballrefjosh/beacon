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
  /**
   * Broadcast mode: broadcast a universe that routing has not given destinations. Default true;
   * Beacon passes false unless an Admin turned broadcast on, so it never broadcasts by itself.
   */
  broadcastUnrouted?: boolean;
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
  destinations: readonly string[];
  /** Destination UDP port. */
  port: number;
  /** Next sequence number to send, 1..255 (0 would disable sequencing). */
  sequence: number;
}

/** Where a universe goes instead of its configured destinations (see `setRouting`). */
export interface ArtNetDestinations {
  /** May be empty: the universe is then not sent. */
  addresses: readonly string[];
  /** Destination UDP port. Default: the transport's. */
  port?: number | undefined;
}

/** An extra stream: the data of `source` sent as another Port-Address. */
export interface ArtNetRemap extends ArtNetDestinations {
  /** The key passed to `sendRemapped` for the data to send. */
  source: number;
  /** The 15-bit Port-Address written into the packet. */
  portAddress: number;
}

/** Routing that can change while the transport runs. An empty object restores the configuration. */
export interface ArtNetRouting {
  /** By universe (the argument of `send`): replaces that universe's destinations. */
  destinations?: Readonly<Record<number, ArtNetDestinations>>;
  remaps?: readonly ArtNetRemap[];
}

interface SyncTarget {
  readonly address: string;
  readonly port: number;
}

interface RemapState extends UniverseState {
  readonly portAddress: number;
}

/**
 * Art-Net 4 sender. One preallocated 530-byte ArtDmx packet per universe is created on first use
 * (or via {@link prepareUniverses}); `send` writes slots and sequence in place and reuses the same
 * Buffer, so the steady-state path does not allocate.
 *
 * `setRouting` changes where universes go while the transport runs (discovery-based unicast and
 * per-port overrides): packet buffers and sequence numbers survive it, and sending still does not
 * allocate.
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
  private syncTargets: readonly SyncTarget[] = [];
  private routed: Readonly<Record<number, ArtNetDestinations>> = {};
  /** Remapped streams by source key; each keeps its own packet and sequence. */
  private remaps = new Map<number, RemapState[]>();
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
    this.updateSyncTargets();
    encodeArtSync(this.syncPacket);
  }

  /**
   * Replace where universes go, from the next send on. Universes without an entry go to their
   * configured destinations (the broadcast address, or their unicast addresses).
   */
  setRouting(routing: ArtNetRouting): void {
    this.routed = routing.destinations ?? {};
    for (const [universe, state] of this.states) this.route(universe, state);
    const previous = new Map<string, RemapState>();
    for (const [source, list] of this.remaps) {
      for (const state of list) previous.set(`${source}/${state.portAddress}`, state);
    }
    const next = new Map<number, RemapState[]>();
    for (const remap of routing.remaps ?? []) {
      const state = previous.get(`${remap.source}/${remap.portAddress}`) ?? {
        ...newState(remap.portAddress),
        portAddress: remap.portAddress,
      };
      state.destinations = [...remap.addresses];
      state.port = remap.port ?? this.port;
      const list = next.get(remap.source) ?? [];
      list.push(state);
      next.set(remap.source, list);
    }
    this.remaps = next;
    this.updateSyncTargets();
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
    this.transmit(socket, this.states.get(universe) ?? this.stateFor(universe), data);
  }

  /** Send the remapped streams that carry the data of `source` (nothing when it has none). */
  sendRemapped(source: number, data: Uint8Array): void {
    const list = this.remaps.get(source);
    if (list === undefined) return;
    const socket = this.socket;
    if (!socket) throw new Error('ArtNetTransport is not open');
    if (data.length !== DMX_SLOTS) throw new RangeError('DMX data must be exactly 512 slots');
    for (let i = 0; i < list.length; i++) this.transmit(socket, list[i] as RemapState, data);
  }

  /** Send ArtSync to the broadcast address, or to every unicast destination. */
  sync(): void {
    const socket = this.socket;
    if (!socket) return;
    for (let i = 0; i < this.syncTargets.length; i++) {
      const target = this.syncTargets[i] as SyncTarget;
      socket.send(this.syncPacket, target.port, target.address, this.tracker.onSendDone);
      this.tracker.packetsSent++;
    }
  }

  private transmit(socket: Socket, state: UniverseState, data: Uint8Array): void {
    const { packet, destinations, port } = state;
    if (destinations.length === 0) return;
    packet.set(data, ARTNET_DMX_OFFSET.data);
    packet[ARTNET_DMX_OFFSET.sequence] = state.sequence;
    state.sequence = state.sequence === 255 ? 1 : state.sequence + 1;
    for (let i = 0; i < destinations.length; i++) {
      socket.send(packet, port, destinations[i], this.tracker.onSendDone);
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
    const state = newState(universeToPortAddress(universe, this.offset));
    this.route(universe, state);
    this.states.set(universe, state);
    return state;
  }

  /** Give a universe its current destinations. */
  private route(universe: number, state: UniverseState): void {
    const routed = this.routed[universe];
    if (routed) state.destinations = [...routed.addresses];
    else if (this.options.mode === 'broadcast') {
      state.destinations = this.options.broadcastUnrouted === false ? [] : [this.broadcast];
    } else state.destinations = this.unicast.get(universe) ?? [];
    state.port = routed?.port ?? this.port;
  }

  /** Broadcast mode syncs by broadcast; unicast mode syncs everyone that receives data. */
  private updateSyncTargets(): void {
    if (this.options.mode === 'broadcast') {
      this.syncTargets = [{ address: this.broadcast, port: this.port }];
      return;
    }
    const targets = new Map<string, SyncTarget>();
    const add = (address: string, port: number): void => {
      targets.set(`${address}:${port}`, { address, port });
    };
    for (const [universe, configured] of this.unicast) {
      const routed = this.routed[universe];
      for (const address of routed?.addresses ?? configured) {
        add(address, routed?.port ?? this.port);
      }
    }
    for (const list of this.remaps.values()) {
      for (const state of list) {
        for (const address of state.destinations) add(address, state.port);
      }
    }
    this.syncTargets = [...targets.values()];
  }
}

/** A preallocated ArtDmx packet for one Port-Address, with no destination yet. */
function newState(portAddress: number): UniverseState {
  const packet = Buffer.alloc(ARTNET_DMX_PACKET_LENGTH);
  encodeArtDmx(packet, { portAddress, sequence: 1, data: new Uint8Array(DMX_SLOTS) });
  return { packet, destinations: [], port: ARTNET_PORT, sequence: 1 };
}
