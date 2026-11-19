import { createSocket } from 'node:dgram';
import type { Socket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import {
  ARTNET_PORT,
  DEFAULT_PORT_ADDRESS_OFFSET,
  decodeArtNetPacket,
  portAddressToUniverse,
} from './artnet-packet.js';
import type { ArtDmxPacket } from './artnet-packet.js';
import { bindSocket, closeSocket } from './udp.js';

/** Art-Net nodes resend at least every 4 s; a source silent for longer is gone. */
export const ARTNET_SOURCE_TIMEOUT_MS = 5000;

export type ArtNetMergeMode = 'htp' | 'ltp';

export interface ArtNetMergerOptions {
  /**
   * Beacon universe = port-address - `portAddressOffset`. Default -1 (Beacon universe 1 is Art-Net
   * 0:0:0), the same mapping the Art-Net output uses.
   */
  portAddressOffset?: number;
  /** Only these 15-bit port-addresses are accepted (default: all that map to a Beacon universe >= 1). */
  portAddresses?: Iterable<number>;
  /** How sources on the same port-address combine: highest value per slot, or the latest packet. Default `htp`. */
  merge?: ArtNetMergeMode;
  /** Default 5000 ms. */
  sourceTimeoutMs?: number;
  /**
   * After this long without an accepted packet from a source, its next packet is accepted whatever
   * its sequence number (sources restart their counters). Default 1000 ms.
   */
  resyncMs?: number;
}

/** The merge result of one universe. `data` is reused: copy it to keep it. */
export interface ArtNetMergedUniverse {
  /** Beacon universe (1-based). */
  universe: number;
  portAddress: number;
  /** 512 slots; slots beyond `length` are zero. */
  data: Uint8Array;
  /** Highest slot count any source sent. */
  length: number;
  /** Number of live sources. */
  sources: number;
}

interface ArtNetSource {
  key: string;
  sequence: number;
  lastSeen: number;
  lastAccepted: number;
  data: Uint8Array;
  length: number;
}

/**
 * Pure Art-Net input state: maps port-addresses to Beacon universes, applies ArtDmx sequence
 * numbers (0 = sequencing off; otherwise packets that are not ahead of the last one by 1..127 are
 * dropped until the source has been quiet for `resyncMs`), tracks sources per universe and merges
 * them (HTP or LTP). The clock is a parameter.
 */
export class ArtNetMerger {
  private readonly offset: number;
  private readonly accept: ReadonlySet<number> | null;
  private readonly mode: ArtNetMergeMode;
  private readonly timeoutMs: number;
  private readonly resyncMs: number;
  private readonly universes = new Map<number, Map<string, ArtNetSource>>();
  private readonly outputs = new Map<number, ArtNetMergedUniverse>();

  constructor(options: ArtNetMergerOptions = {}) {
    this.offset = options.portAddressOffset ?? DEFAULT_PORT_ADDRESS_OFFSET;
    this.accept = options.portAddresses ? new Set(options.portAddresses) : null;
    this.mode = options.merge ?? 'htp';
    this.timeoutMs = options.sourceTimeoutMs ?? ARTNET_SOURCE_TIMEOUT_MS;
    this.resyncMs = options.resyncMs ?? 1000;
  }

  /**
   * Take one ArtDmx packet from `sourceKey` (the sender's address). Returns the merged universe, or
   * null when the packet was ignored (port-address not accepted/mappable, or out of sequence).
   */
  ingest(packet: ArtDmxPacket, sourceKey: string, now: number): ArtNetMergedUniverse | null {
    if (this.accept && !this.accept.has(packet.portAddress)) return null;
    const universe = portAddressToUniverse(packet.portAddress, this.offset);
    if (!Number.isInteger(universe) || universe < 1) return null;
    let sources = this.universes.get(universe);
    if (!sources) {
      sources = new Map();
      this.universes.set(universe, sources);
    }
    let source = sources.get(sourceKey);
    if (!source) {
      source = {
        key: sourceKey,
        sequence: 0,
        lastSeen: now,
        lastAccepted: Number.NEGATIVE_INFINITY,
        data: new Uint8Array(512),
        length: 0,
      };
      sources.set(sourceKey, source);
    }
    source.lastSeen = now;
    if (packet.sequence !== 0 && source.sequence !== 0) {
      const ahead = (packet.sequence - source.sequence) & 0xff;
      if ((ahead === 0 || ahead > 127) && now - source.lastAccepted < this.resyncMs) return null;
    }
    source.sequence = packet.sequence;
    source.lastAccepted = now;
    source.data.fill(0);
    source.data.set(packet.data.subarray(0, 512));
    source.length = Math.min(512, packet.data.length);
    return this.merge(universe, packet.portAddress, sources, source);
  }

  /** Drop sources silent for longer than the timeout. Returns the universes that changed. */
  expire(now: number): ArtNetMergedUniverse[] {
    const changed: ArtNetMergedUniverse[] = [];
    for (const [universe, sources] of this.universes) {
      let removed = false;
      for (const [key, source] of sources) {
        if (now - source.lastSeen > this.timeoutMs) {
          sources.delete(key);
          removed = true;
        }
      }
      if (removed) {
        const out = this.outputs.get(universe);
        if (out) changed.push(this.merge(universe, out.portAddress, sources, null));
      }
    }
    return changed;
  }

  private merge(
    universe: number,
    portAddress: number,
    sources: Map<string, ArtNetSource>,
    latest: ArtNetSource | null,
  ): ArtNetMergedUniverse {
    let out = this.outputs.get(universe);
    if (!out) {
      out = { universe, portAddress, data: new Uint8Array(512), length: 0, sources: 0 };
      this.outputs.set(universe, out);
    }
    const data = out.data;
    data.fill(0);
    let length = 0;
    if (this.mode === 'ltp' && latest) {
      data.set(latest.data);
      length = latest.length;
    } else {
      for (const source of sources.values()) {
        length = Math.max(length, source.length);
        for (let i = 0; i < source.length; i++) {
          const v = source.data[i] as number;
          if (v > (data[i] as number)) data[i] = v;
        }
      }
    }
    out.length = length;
    out.sources = sources.size;
    return out;
  }
}

export interface ArtNetReceiverOptions extends ArtNetMergerOptions {
  /** UDP port. Default 6454; 0 picks an ephemeral port (see `port`). */
  port?: number;
  /** Local address to bind. Default 0.0.0.0 (receives broadcasts). */
  bindAddress?: string;
  /** How often silent sources are looked for, ms. Default 1000. */
  expireIntervalMs?: number;
  /** Clock in ms. Default `performance.now()`. */
  now?: () => number;
}

export type ArtNetReceiverEvents = {
  /**
   * A universe's merged picture was refreshed by a packet. `merged.data` is reused: copy it (or hand
   * it to `EngineHost.setInput`, which copies) within the call.
   */
  universe: [merged: ArtNetMergedUniverse];
  /** Every accepted ArtDmx packet before merging, with the sender's address. */
  dmx: [packet: ArtDmxPacket, from: string];
  /** A source timed out; `merged.sources` is how many remain, 0 = silent. */
  sourceLost: [merged: ArtNetMergedUniverse];
  error: [error: Error];
};

/**
 * Art-Net input (receive side only): ArtDmx in, mapped to Beacon universes and merged by
 * {@link ArtNetMerger}. Other opcodes (ArtPoll, ArtSync, ...) are ignored here.
 */
export class ArtNetReceiver extends EventEmitter<ArtNetReceiverEvents> {
  invalidPackets = 0;
  readonly merger: ArtNetMerger;

  private readonly options: ArtNetReceiverOptions;
  private readonly now: () => number;
  private socket: Socket | null = null;
  private boundPort = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: ArtNetReceiverOptions = {}) {
    super();
    this.options = options;
    this.now = options.now ?? (() => performance.now());
    this.merger = new ArtNetMerger(options);
  }

  /** The bound port (valid after `open()`). */
  get port(): number {
    return this.boundPort;
  }

  async open(): Promise<void> {
    if (this.socket) return;
    const socket = createSocket({ type: 'udp4', reuseAddr: true });
    socket.on('message', (msg, rinfo) => {
      const packet = decodeArtNetPacket(msg);
      if (!packet) {
        this.invalidPackets++;
        return;
      }
      if (packet.type !== 'dmx') return;
      const merged = this.merger.ingest(packet, rinfo.address, this.now());
      if (!merged) return;
      this.emit('dmx', packet, rinfo.address);
      this.emit('universe', merged);
    });
    socket.on('error', (error) => {
      if (this.listenerCount('error') > 0) this.emit('error', error);
    });
    try {
      await bindSocket(socket, this.options.port ?? ARTNET_PORT, this.options.bindAddress);
    } catch (error) {
      await closeSocket(socket);
      throw error;
    }
    this.socket = socket;
    this.boundPort = socket.address().port;
    this.timer = setInterval(() => {
      for (const merged of this.merger.expire(this.now())) this.emit('sourceLost', merged);
    }, this.options.expireIntervalMs ?? 1000);
    this.timer.unref();
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const socket = this.socket;
    if (!socket) return;
    this.socket = null;
    await closeSocket(socket);
  }
}
