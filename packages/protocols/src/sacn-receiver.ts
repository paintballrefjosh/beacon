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

// ---------------------------------------------------------------------------------------------
// Input: merging several sACN sources per universe (E1.31 sections 6.2.3 and 6.7)

/** E1.31 "network data loss" timeout: a source silent this long is gone. */
export const SACN_SOURCE_TIMEOUT_MS = 2500;
/** Per-address priority (start code 0xDD) older than this is ignored (E1.31 section 6.2.3.1). */
const SACN_PER_ADDRESS_TIMEOUT_MS = 1500;
const SACN_START_CODE_PER_ADDRESS = 0xdd;

interface SacnSource {
  cid: string;
  sourceName: string;
  priority: number;
  sequence: number;
  lastSeen: number;
  data: Uint8Array;
  length: number;
  /** Per-address priority (0 = this source does not control the slot). */
  perAddress: Uint8Array;
  perAddressSeen: number;
}

/** The merge result of one universe. `data` is reused: copy it to keep it. */
export interface SacnMergedUniverse {
  universe: number;
  /** 512 slots; slots beyond `length` are zero. */
  data: Uint8Array;
  /** Highest slot count any source sent. */
  length: number;
  /** Highest universe priority among the live sources. */
  priority: number;
  /** Number of live sources. */
  sources: number;
}

export interface SacnMergerOptions {
  /** Default 2500 ms. */
  sourceTimeoutMs?: number;
  /** Ignore streams flagged "preview data" (default true). */
  ignorePreview?: boolean;
}

/**
 * Pure sACN input state (no sockets, the clock is a parameter): tracks sources per universe, drops
 * out-of-order packets, times sources out and merges them. Per slot the source with the highest
 * priority wins (its per-address priority when it sends start code 0xDD, else its universe
 * priority; per-address 0 means "not mine"), equal priorities merge highest-takes-precedence.
 */
export class SacnMerger {
  private readonly timeoutMs: number;
  private readonly ignorePreview: boolean;
  private readonly universes = new Map<number, Map<string, SacnSource>>();
  private readonly outputs = new Map<number, SacnMergedUniverse>();
  private readonly best = new Uint8Array(512);

  constructor(options: SacnMergerOptions = {}) {
    this.timeoutMs = options.sourceTimeoutMs ?? SACN_SOURCE_TIMEOUT_MS;
    this.ignorePreview = options.ignorePreview ?? true;
  }

  /**
   * Take one data packet. Returns the merged universe when the packet changed or refreshed the
   * picture (a level-0 or per-address packet, or a terminated stream), null when it was ignored
   * (other start code, preview, out of sequence).
   */
  ingest(packet: SacnDataPacket, now: number): SacnMergedUniverse | null {
    if (this.ignorePreview && packet.preview) return null;
    let sources = this.universes.get(packet.universe);
    if (!sources) {
      sources = new Map();
      this.universes.set(packet.universe, sources);
    }
    let source = sources.get(packet.cid);

    if (packet.terminated) {
      if (!source) return null;
      sources.delete(packet.cid);
      return this.merge(packet.universe, sources, now);
    }
    if (packet.startCode !== 0 && packet.startCode !== SACN_START_CODE_PER_ADDRESS) return null;

    if (source) {
      // E1.31 6.7.2: a packet 0 to 19 behind the last accepted one is out of order.
      const diff = ((packet.sequence - source.sequence + 128) & 0xff) - 128;
      if (diff <= 0 && diff > -20) return null;
    } else {
      source = {
        cid: packet.cid,
        sourceName: packet.sourceName,
        priority: packet.priority,
        sequence: packet.sequence,
        lastSeen: now,
        data: new Uint8Array(512),
        length: 0,
        perAddress: new Uint8Array(512),
        perAddressSeen: Number.NEGATIVE_INFINITY,
      };
      sources.set(packet.cid, source);
    }
    source.sequence = packet.sequence;
    source.lastSeen = now;
    source.sourceName = packet.sourceName;
    source.priority = packet.priority;

    if (packet.startCode === SACN_START_CODE_PER_ADDRESS) {
      source.perAddress.fill(0);
      source.perAddress.set(packet.data.subarray(0, 512));
      source.perAddressSeen = now;
    } else {
      source.data.fill(0);
      source.data.set(packet.data.subarray(0, 512));
      source.length = Math.min(512, packet.data.length);
    }
    return this.merge(packet.universe, sources, now);
  }

  /** Drop sources silent for longer than the timeout. Returns the universes that changed. */
  expire(now: number): SacnMergedUniverse[] {
    const changed: SacnMergedUniverse[] = [];
    for (const [universe, sources] of this.universes) {
      let removed = false;
      for (const [cid, source] of sources) {
        if (now - source.lastSeen > this.timeoutMs) {
          sources.delete(cid);
          removed = true;
        }
      }
      if (removed) changed.push(this.merge(universe, sources, now));
    }
    return changed;
  }

  /** Forget every source of a universe (e.g. after leaving its multicast group). */
  drop(universe: number): void {
    this.universes.delete(universe);
    this.outputs.delete(universe);
  }

  /** Live sources of a universe, for diagnostics. */
  sources(universe: number): { cid: string; name: string; priority: number }[] {
    const sources = this.universes.get(universe);
    if (!sources) return [];
    return [...sources.values()].map((s) => ({
      cid: s.cid,
      name: s.sourceName,
      priority: s.priority,
    }));
  }

  private merge(
    universe: number,
    sources: Map<string, SacnSource>,
    now: number,
  ): SacnMergedUniverse {
    let out = this.outputs.get(universe);
    if (!out) {
      out = { universe, data: new Uint8Array(512), length: 0, priority: 0, sources: 0 };
      this.outputs.set(universe, out);
    }
    const data = out.data;
    const best = this.best; // highest priority seen per slot (0 = none yet)
    data.fill(0);
    best.fill(0);
    let length = 0;
    let priority = 0;
    for (const source of sources.values()) {
      length = Math.max(length, source.length);
      priority = Math.max(priority, source.priority);
      const usePa = now - source.perAddressSeen < SACN_PER_ADDRESS_TIMEOUT_MS;
      for (let i = 0; i < source.length; i++) {
        const p = usePa ? (source.perAddress[i] as number) : source.priority;
        if (p === 0) continue;
        const b = best[i] as number;
        const v = source.data[i] as number;
        if (p > b) {
          best[i] = p;
          data[i] = v;
        } else if (p === b && v > (data[i] as number)) {
          data[i] = v;
        }
      }
    }
    out.length = length;
    out.priority = priority;
    out.sources = sources.size;
    return out;
  }
}

export interface SacnInputOptions extends SacnReceiverOptions, SacnMergerOptions {
  /** How often silent sources are looked for, ms. Default 500. */
  expireIntervalMs?: number;
  /** Clock in ms. Default `performance.now()`. */
  now?: () => number;
}

export type SacnInputEvents = {
  /**
   * A universe's merged picture changed or was refreshed by a packet. `merged.data` is reused: copy
   * it (or hand it to `EngineHost.setInput`, which copies) within the call.
   */
  universe: [merged: SacnMergedUniverse];
  /** A source stopped (timeout or terminated stream); `merged.sources` is how many remain, 0 = silent. */
  sourceLost: [merged: SacnMergedUniverse];
  error: [error: Error];
};

/**
 * sACN input for Beacon: joins multicast groups per universe, merges all sources by priority then
 * HTP ({@link SacnMerger}) and emits the merged universes. Feed `'universe'` into the engine's
 * input layer; the engine's own timeout releases the input after the last source is gone.
 */
export class SacnInput extends EventEmitter<SacnInputEvents> {
  readonly receiver: SacnReceiver;
  readonly merger: SacnMerger;

  private readonly now: () => number;
  private readonly expireIntervalMs: number;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: SacnInputOptions = {}) {
    super();
    this.now = options.now ?? (() => performance.now());
    this.expireIntervalMs = options.expireIntervalMs ?? 500;
    this.merger = new SacnMerger(options);
    this.receiver = new SacnReceiver(options);
    this.receiver.on('data', (packet) => {
      const merged = this.merger.ingest(packet, this.now());
      if (!merged) return;
      if (packet.terminated) this.emit('sourceLost', merged);
      else this.emit('universe', merged);
    });
    this.receiver.on('error', (error) => {
      if (this.listenerCount('error') > 0) this.emit('error', error);
    });
  }

  get port(): number {
    return this.receiver.port;
  }

  async open(): Promise<void> {
    await this.receiver.open();
    this.timer ??= setInterval(() => {
      for (const merged of this.merger.expire(this.now())) this.emit('sourceLost', merged);
    }, this.expireIntervalMs);
    this.timer.unref();
  }

  join(universe: number): void {
    this.receiver.join(universe);
  }

  leave(universe: number): void {
    this.receiver.leave(universe);
    this.merger.drop(universe);
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.receiver.close();
  }
}
