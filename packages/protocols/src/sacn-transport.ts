import { createSocket, type Socket } from 'node:dgram';
import {
  SACN_DATA_OFFSET,
  SACN_DATA_PACKET_LENGTH,
  SACN_DEFAULT_PRIORITY,
  SACN_MULTICAST_TTL,
  SACN_PORT,
  SACN_SYNC_OFFSET,
  SACN_SYNC_PACKET_LENGTH,
  assertPriority,
  assertUniverse,
  cidToBytes,
  encodeSacnDataPacket,
  encodeSacnSyncPacket,
  generateCid,
  sacnMulticastAddress,
  setSacnDataSequence,
  setSacnDataTerminated,
} from './sacn-packet.js';
import { DMX_SLOTS, StatsTracker, type OutputTransport, type TransportStats } from './transport.js';
import { bindSocket, closeSocket, flushPendingSends, sendDatagram } from './udp.js';

export interface SacnTransportOptions {
  /** Component identifier as a UUID string. Generated when absent (stable for this instance). */
  cid?: string;
  /** Shown by receivers; UTF-8, at most 63 bytes. */
  sourceName: string;
  /** Default priority 0..200. Default 100. */
  priority?: number;
  /** Overrides `priority` for individual Beacon universes. */
  universePriorities?: Record<number, number>;
  /** Local IPv4 address of the NIC to send from (multicast egress and unicast source). */
  interfaceAddress?: string;
  mode: 'multicast' | 'unicast';
  /** Required destinations per universe in unicast mode; universes without an entry are skipped. */
  unicastDestinations?: Record<number, string[]>;
  /** Set the Preview_Data option bit on every packet (for preview/visualiser streams). */
  preview?: boolean;
  /** Synchronisation universe. When set, data packets carry it and `sync()` becomes active. */
  syncUniverse?: number;
  /** Set the Force_Synchronization option bit (only meaningful with `syncUniverse`). */
  forceSync?: boolean;
  /** Destination UDP port. Default 5568 (configurable for tests). */
  port?: number;
}

interface UniverseState {
  readonly universe: number;
  readonly packet: Buffer;
  readonly destinations: readonly string[];
  sequence: number;
  active: boolean;
}

/** Stream_Terminated packets sent per universe on close (E1.31 section 6.7.1). */
const TERMINATION_PACKETS = 3;

/**
 * sACN sender. One preallocated 638-byte packet per universe is created on first use (or via
 * {@link prepareUniverses}); `send` copies the slots and sequence number into it and hands the same
 * Buffer to the socket, so the steady-state path does not allocate.
 *
 * Beacon universe N is sACN universe N (1..63999).
 *
 * Constraint: Node's `dgram.send` reads the Buffer one event-loop tick after it is called, so call
 * `send` at most once per universe per tick (the engine's one-frame-per-universe loop does). A
 * second call for the same universe in the same tick overwrites the first frame before it leaves.
 */
export class SacnTransport implements OutputTransport {
  readonly kind = 'sacn';
  readonly cid: string;

  private readonly options: SacnTransportOptions;
  private readonly cidBytes: Uint8Array;
  private readonly port: number;
  private readonly tracker = new StatsTracker();
  private readonly states = new Map<number, UniverseState>();
  private readonly unicast = new Map<number, readonly string[]>();
  private readonly syncDestinations: readonly string[];
  private readonly syncPacket: Buffer | null;
  private syncSequence = 0;
  private socket: Socket | null = null;

  constructor(options: SacnTransportOptions) {
    this.options = options;
    this.cid = options.cid ?? generateCid();
    this.cidBytes = cidToBytes(this.cid);
    this.port = options.port ?? SACN_PORT;
    if (options.priority !== undefined) assertPriority(options.priority);
    for (const [universe, priority] of Object.entries(options.universePriorities ?? {})) {
      assertUniverse(Number(universe));
      assertPriority(priority);
    }
    for (const [universe, destinations] of Object.entries(options.unicastDestinations ?? {})) {
      assertUniverse(Number(universe));
      this.unicast.set(Number(universe), [...destinations]);
    }
    if (options.mode === 'unicast' && this.unicast.size === 0) {
      throw new RangeError('sACN unicast mode requires unicastDestinations');
    }
    if (options.syncUniverse !== undefined) {
      assertUniverse(options.syncUniverse);
      this.syncPacket = Buffer.alloc(SACN_SYNC_PACKET_LENGTH);
      encodeSacnSyncPacket(this.syncPacket, {
        cid: this.cidBytes,
        syncAddress: options.syncUniverse,
      });
      this.syncDestinations =
        options.mode === 'multicast'
          ? [sacnMulticastAddress(options.syncUniverse)]
          : [...new Set([...this.unicast.values()].flat())];
    } else {
      this.syncPacket = null;
      this.syncDestinations = [];
    }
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
      if (this.options.mode === 'multicast') {
        socket.setMulticastTTL(SACN_MULTICAST_TTL);
        socket.setMulticastLoopback(true);
        if (this.options.interfaceAddress) {
          socket.setMulticastInterface(this.options.interfaceAddress);
        }
      }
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
    if (!socket) throw new Error('SacnTransport is not open');
    if (data.length !== DMX_SLOTS) throw new RangeError('DMX data must be exactly 512 slots');
    const state = this.states.get(universe) ?? this.stateFor(universe);
    const { packet, destinations } = state;
    packet.set(data, SACN_DATA_OFFSET.slots);
    setSacnDataSequence(packet, state.sequence);
    state.sequence = (state.sequence + 1) & 0xff;
    state.active = true;
    for (let i = 0; i < destinations.length; i++) {
      socket.send(packet, this.port, destinations[i], this.tracker.onSendDone);
      this.tracker.packetsSent++;
    }
  }

  /** Send an E1.31 synchronisation packet; a no-op unless `syncUniverse` is configured. */
  sync(): void {
    const socket = this.socket;
    const packet = this.syncPacket;
    const syncUniverse = this.options.syncUniverse;
    if (!socket || !packet || syncUniverse === undefined) return;
    packet[SACN_SYNC_OFFSET.sequence] = this.syncSequence;
    this.syncSequence = (this.syncSequence + 1) & 0xff;
    for (let i = 0; i < this.syncDestinations.length; i++) {
      socket.send(packet, this.port, this.syncDestinations[i], this.tracker.onSendDone);
      this.tracker.packetsSent++;
    }
  }

  /** Sends Stream_Terminated (3x) for every universe that has been active, then closes the socket. */
  async close(): Promise<void> {
    const socket = this.socket;
    if (!socket) return;
    this.socket = null;
    await flushPendingSends();
    try {
      for (const state of this.states.values()) {
        if (!state.active) continue;
        setSacnDataTerminated(state.packet, true);
        for (let n = 0; n < TERMINATION_PACKETS; n++) {
          setSacnDataSequence(state.packet, state.sequence);
          state.sequence = (state.sequence + 1) & 0xff;
          for (const destination of state.destinations) {
            this.tracker.packetsSent++;
            await sendDatagram(socket, state.packet, this.port, destination).catch((error) =>
              this.tracker.fail(error as Error),
            );
          }
        }
        state.active = false;
      }
    } finally {
      await closeSocket(socket);
    }
  }

  private stateFor(universe: number): UniverseState {
    assertUniverse(universe);
    const existing = this.states.get(universe);
    if (existing) return existing;
    const { options } = this;
    const destinations =
      options.mode === 'multicast'
        ? [sacnMulticastAddress(universe)]
        : (this.unicast.get(universe) ?? []);
    const packet = Buffer.alloc(SACN_DATA_PACKET_LENGTH);
    encodeSacnDataPacket(packet, {
      cid: this.cidBytes,
      sourceName: options.sourceName,
      priority: options.universePriorities?.[universe] ?? options.priority ?? SACN_DEFAULT_PRIORITY,
      syncAddress: options.syncUniverse ?? 0,
      sequence: 0,
      preview: options.preview,
      forceSync: options.forceSync,
      universe,
      data: new Uint8Array(DMX_SLOTS),
    });
    const state: UniverseState = { universe, packet, destinations, sequence: 0, active: false };
    this.states.set(universe, state);
    return state;
  }
}
