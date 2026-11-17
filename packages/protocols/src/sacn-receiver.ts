import { createSocket, type Socket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import {
  SACN_PORT,
  decodeSacnPacket,
  sacnMulticastAddress,
  type SacnDataPacket,
  type SacnSyncPacket,
} from './sacn-packet.js';
import { bindSocket, closeSocket } from './udp.js';

export interface SacnReceiverOptions {
  /** UDP port to listen on. Default 5568; use 0 for an ephemeral port (see `port`). */
  port?: number;
  /** Local address to bind. Default 0.0.0.0 (use 127.0.0.1 for loopback-only unicast). */
  bindAddress?: string;
  /** NIC address used to join multicast groups. */
  interfaceAddress?: string;
  /** Universes whose multicast groups are joined on `open()`. Unicast needs none. */
  universes?: Iterable<number>;
}

export type SacnReceiverEvents = {
  data: [packet: SacnDataPacket];
  sync: [packet: SacnSyncPacket];
  error: [error: Error];
};

/**
 * Minimal sACN receiver for tests and future input. Emits decoded data and sync packets; datagrams
 * that fail validation are counted in `invalidPackets` and dropped. No merging or source tracking.
 */
export class SacnReceiver extends EventEmitter<SacnReceiverEvents> {
  invalidPackets = 0;

  private readonly options: SacnReceiverOptions;
  private readonly joined = new Set<number>();
  private socket: Socket | null = null;
  private boundPort = 0;

  constructor(options: SacnReceiverOptions = {}) {
    super();
    this.options = options;
  }

  /** The bound port (valid after `open()`). */
  get port(): number {
    return this.boundPort;
  }

  async open(): Promise<void> {
    if (this.socket) return;
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('message', (msg) => {
      const packet = decodeSacnPacket(msg);
      if (!packet) {
        this.invalidPackets++;
      } else if (packet.type === 'data') {
        this.emit('data', packet);
      } else {
        this.emit('sync', packet);
      }
    });
    socket.on('error', (error) => {
      if (this.listenerCount('error') > 0) this.emit('error', error);
    });
    try {
      await bindSocket(socket, this.options.port ?? SACN_PORT, this.options.bindAddress);
    } catch (error) {
      await closeSocket(socket);
      throw error;
    }
    this.socket = socket;
    this.boundPort = socket.address().port;
    for (const universe of this.options.universes ?? []) this.join(universe);
  }

  /** Join a universe's multicast group. */
  join(universe: number): void {
    if (!this.socket) throw new Error('SacnReceiver is not open');
    if (this.joined.has(universe)) return;
    this.socket.addMembership(sacnMulticastAddress(universe), this.options.interfaceAddress);
    this.joined.add(universe);
  }

  leave(universe: number): void {
    if (!this.socket || !this.joined.delete(universe)) return;
    this.socket.dropMembership(sacnMulticastAddress(universe), this.options.interfaceAddress);
  }

  async close(): Promise<void> {
    const socket = this.socket;
    if (!socket) return;
    this.socket = null;
    this.joined.clear();
    await closeSocket(socket);
  }
}
