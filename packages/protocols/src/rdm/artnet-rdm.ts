/**
 * RDM over Art-Net. Art-Net nodes run RDM discovery themselves and publish the result as a Table
 * of Devices (TOD); the controller only reads the TOD (ArtTodRequest / ArtTodData), can force a
 * rediscovery (ArtTodControl flush) and tunnels ordinary RDM messages through ArtRdm.
 *
 * {@link ArtnetRdm} keeps the TOD per node + port-address and hands out an {@link RdmLink} and a
 * ready-made {@link RdmController} for each of them.
 */
import { createSocket } from 'node:dgram';
import type { ArtNetNode } from '../artnet-discovery.js';
import { ARTNET_PORT } from '../artnet-packet.js';
import {
  ARTNET_TOD_CONTROL_COMMAND,
  ARTNET_TOD_RESPONSE,
  decodeArtNetRdmPacket,
  encodeArtRdm,
  encodeArtTodControl,
  encodeArtTodRequest,
  type ArtTodDataPacket,
} from '../artnet-rdm-packet.js';
import { bindSocket, closeSocket, sendDatagram } from '../udp.js';
import { RdmController, RdmError, type RdmControllerOptions } from './controller.js';
import type { RdmLink } from './link.js';
import {
  RDM_START_CODE,
  decodeRdmFrame,
  isRdmResponse,
  stripStartCode,
  withStartCode,
  type RdmFrame,
} from './packet.js';
import { isBroadcastUid, type RdmUid } from './uid.js';

/** The slice of a UDP socket {@link ArtnetRdm} needs (a fake one is used by the simulator). */
export interface ArtnetRdmSocket {
  bind(port: number, address?: string): Promise<void>;
  send(data: Uint8Array, port: number, address: string): Promise<void>;
  onMessage(listener: (data: Buffer, from: { address: string; port: number }) => void): void;
  close(): Promise<void>;
}

/** The real thing: a UDP socket (address reuse enabled, since Art-Net apps share port 6454). */
export function createDgramArtnetRdmSocket(): ArtnetRdmSocket {
  const socket = createSocket({ type: 'udp4', reuseAddr: true });
  return {
    bind: async (port, address) => {
      await bindSocket(socket, port, address);
      socket.setBroadcast(true); // ArtPoll for device discovery goes to the broadcast address
    },
    send: (data, port, address) => sendDatagram(socket, data, port, address),
    onMessage: (listener) => {
      socket.on('message', (msg, rinfo) =>
        listener(msg, { address: rinfo.address, port: rinfo.port }),
      );
    },
    close: () => closeSocket(socket),
  };
}

export interface ArtnetRdmOptions {
  /** Local NIC address to bind. */
  interfaceAddress?: string;
  /** Local port (default 6454: nodes send their replies to port 6454). */
  localPort?: number;
  /** Destination port on the nodes (default 6454). */
  port?: number;
  createSocket?: () => ArtnetRdmSocket;
  /** Wait for the reply to one ArtRdm (default 1000 ms). */
  requestTimeoutMs?: number;
  /** Wait for ArtTodData after an ArtTodRequest (default 3000 ms). */
  todTimeoutMs?: number;
  /** Wait for ArtTodData after a flush: the node is running full discovery (default 30000 ms). */
  discoveryTimeoutMs?: number;
  /**
   * After the first complete TOD of a node port-address, keep listening this long for the others
   * (default 250 ms). A node whose ports share one port-address answers a request once per port,
   * and the devices may be behind any of them.
   */
  todSettleMs?: number;
}

/** The TOD one physical port (bind index + port) of a node is assembling or has published. */
interface PortTod {
  uids: RdmUid[] | undefined;
  blocks: Map<number, RdmUid[]>;
  total: number;
}

interface TodState {
  /** The union of the last complete TOD of every port that answered for this port-address. */
  uids: RdmUid[] | undefined;
  ports: Map<string, PortTod>;
  /** The node answered "TOD not available" (discovery in progress). */
  busy: boolean;
  /** Set while waiting for the other ports' TODs to arrive after the first complete one. */
  settle: ReturnType<typeof setTimeout> | undefined;
}

interface TodWaiter {
  key: string;
  resolve(uids: RdmUid[]): void;
  reject(error: Error): void;
}

interface PendingRequest {
  node: string;
  portAddress: number;
  match(frame: RdmFrame): boolean;
  resolve(frame: Uint8Array | null): void;
}

const keyOf = (node: string, portAddress: number): string => `${node}/${portAddress}`;

/** `(node address, port-address)` pairs of DMX output ports found by ArtPoll: where RDM devices live. */
export function artnetRdmTargets(
  nodes: readonly Pick<ArtNetNode, 'sourceAddress' | 'outputPortAddresses'>[],
): { node: string; portAddress: number }[] {
  const out: { node: string; portAddress: number }[] = [];
  for (const n of nodes) {
    for (const portAddress of new Set(n.outputPortAddresses)) {
      out.push({ node: n.sourceAddress, portAddress });
    }
  }
  return out;
}

export class ArtnetRdm {
  private readonly options: ArtnetRdmOptions;
  private readonly port: number;
  private readonly requestTimeoutMs: number;
  private readonly todTimeoutMs: number;
  private readonly discoveryTimeoutMs: number;
  private readonly todSettleMs: number;
  private socket: ArtnetRdmSocket | null = null;
  private readonly tods = new Map<string, TodState>();
  private readonly flushed = new Set<string>();
  private readonly waiters = new Set<TodWaiter>();
  private readonly pending = new Set<PendingRequest>();
  private readonly controllers = new Map<string, RdmController>();
  private readonly todListeners = new Set<
    (event: { node: string; portAddress: number; uids: RdmUid[] }) => void
  >();

  constructor(options: ArtnetRdmOptions = {}) {
    this.options = options;
    this.port = options.port ?? ARTNET_PORT;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 1000;
    this.todTimeoutMs = options.todTimeoutMs ?? 3000;
    this.discoveryTimeoutMs = options.discoveryTimeoutMs ?? 30_000;
    this.todSettleMs = options.todSettleMs ?? 250;
  }

  async open(): Promise<void> {
    if (this.socket) return;
    const socket = (this.options.createSocket ?? createDgramArtnetRdmSocket)();
    socket.onMessage((data, from) => this.onMessage(data, from));
    try {
      await socket.bind(this.options.localPort ?? ARTNET_PORT, this.options.interfaceAddress);
    } catch (error) {
      await socket.close();
      throw error;
    }
    this.socket = socket;
  }

  async close(): Promise<void> {
    const socket = this.socket;
    this.socket = null;
    const error = new RdmError('ArtnetRdm closed');
    for (const state of this.tods.values()) clearTimeout(state.settle);
    for (const w of [...this.waiters]) w.reject(error);
    for (const p of [...this.pending]) p.resolve(null);
    if (socket) await socket.close();
  }

  /** Be told whenever a complete TOD has been received. Returns an unsubscribe function. */
  onTod(
    listener: (event: { node: string; portAddress: number; uids: RdmUid[] }) => void,
  ): () => void {
    this.todListeners.add(listener);
    return () => this.todListeners.delete(listener);
  }

  /** The last complete TOD received for this node port, if any. */
  tod(node: string, portAddress: number): RdmUid[] | undefined {
    return this.tods.get(keyOf(node, portAddress))?.uids;
  }

  /** Ask the node for its current TOD without starting discovery. */
  async requestTod(node: string, portAddress: number, signal?: AbortSignal): Promise<RdmUid[]> {
    const wait = this.waitForTod(keyOf(node, portAddress), this.todTimeoutMs, signal);
    try {
      await this.sendTo(node, encodeArtTodRequest({ portAddresses: [portAddress] }));
    } catch (error) {
      wait.cancel();
      throw error;
    }
    return wait.promise;
  }

  /**
   * Make the node forget its TOD and run full discovery (ArtTodControl AtcFlush); resolves when
   * the node publishes the new TOD (a repeated ArtTodRequest is sent halfway as a poll in case the
   * unsolicited ArtTodData was lost).
   */
  async flushTod(node: string, portAddress: number, signal?: AbortSignal): Promise<RdmUid[]> {
    const key = keyOf(node, portAddress);
    clearTimeout(this.tods.get(key)?.settle);
    this.tods.delete(key);
    this.flushed.add(key);
    const wait = this.waitForTod(key, this.discoveryTimeoutMs, signal);
    const poll = setInterval(
      () => {
        void this.sendTo(node, encodeArtTodRequest({ portAddresses: [portAddress] })).catch(
          () => undefined,
        );
      },
      Math.max(250, Math.floor(this.discoveryTimeoutMs / 4)),
    );
    try {
      await this.sendTo(
        node,
        encodeArtTodControl({ portAddress, command: ARTNET_TOD_CONTROL_COMMAND.flush }),
      );
      return await wait.promise;
    } catch (error) {
      wait.cancel();
      throw error;
    } finally {
      clearInterval(poll);
    }
  }

  /** An {@link RdmLink} that tunnels frames through ArtRdm to one node port. */
  link(node: string, portAddress: number): RdmLink {
    return {
      request: (frame, timeoutMs) => this.requestRdm(node, portAddress, frame, timeoutMs),
      // The node does the discovery on the DMX line; there is nothing to send.
      discoveryBranch: () => Promise.resolve(null),
    };
  }

  /**
   * A controller for one node port. Discovery reads (or, for `full`, flushes) the node's TOD
   * instead of searching the bus; every other operation goes through ArtRdm.
   */
  controller(node: string, portAddress: number, options: RdmControllerOptions = {}): RdmController {
    const key = keyOf(node, portAddress);
    const existing = this.controllers.get(key);
    if (existing) return existing;
    const controller = new RdmController(this.link(node, portAddress), {
      ...options,
      uidSource: {
        discoverUids: async ({ full, signal }) => {
          try {
            if (full) return { uids: await this.flushTod(node, portAddress, signal) };
            const uids = await this.requestTod(node, portAddress, signal);
            if (uids.length === 0 && !this.flushed.has(key)) {
              return { uids: await this.flushTod(node, portAddress, signal) };
            }
            return { uids };
          } catch (error) {
            if (signal?.aborted) return { uids: [], aborted: true };
            throw error;
          }
        },
      },
    });
    this.controllers.set(key, controller);
    return controller;
  }

  // --- internals -----------------------------------------------------------------------------

  private async sendTo(node: string, packet: Uint8Array): Promise<void> {
    const socket = this.socket;
    if (!socket) throw new RdmError('ArtnetRdm is not open');
    await socket.send(packet, this.port, node);
  }

  private waitForTod(
    key: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): { promise: Promise<RdmUid[]>; cancel(): void } {
    let waiter: TodWaiter | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const cleanup = (): void => {
      if (timer) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
      if (waiter) this.waiters.delete(waiter);
    };
    const promise = new Promise<RdmUid[]>((resolve, reject) => {
      waiter = {
        key,
        resolve: (uids) => {
          cleanup();
          resolve(uids);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
      this.waiters.add(waiter);
      timer = setTimeout(
        () => waiter?.reject(new RdmError(`No ArtTodData from ${key}`)),
        timeoutMs,
      );
      if (signal) {
        onAbort = () => waiter?.reject(new RdmError('Aborted'));
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    // A cancelled wait must not surface as an unhandled rejection.
    promise.catch(() => undefined);
    return { promise, cancel: cleanup };
  }

  private requestRdm(
    node: string,
    portAddress: number,
    frame: Uint8Array,
    timeoutMs?: number,
  ): Promise<Uint8Array | null> {
    const decoded = decodeRdmFrame(frame);
    if (!decoded.ok) return Promise.reject(new RdmError(`Invalid RDM frame (${decoded.reason})`));
    if (frame[0] !== RDM_START_CODE) return Promise.reject(new RdmError('Missing start code'));
    const request = decoded.frame;
    const packet = encodeArtRdm({ portAddress, payload: stripStartCode(frame) });

    if (isBroadcastUid(request.destination)) {
      return this.sendTo(node, packet).then(() => null);
    }
    return new Promise<Uint8Array | null>((resolve, reject) => {
      const entry: PendingRequest = {
        node,
        portAddress,
        match: (f) =>
          isRdmResponse(f) &&
          f.source === request.destination &&
          f.destination === request.source &&
          f.transactionNumber === request.transactionNumber,
        resolve: (reply) => {
          clearTimeout(timer);
          this.pending.delete(entry);
          resolve(reply);
        },
      };
      const timer = setTimeout(() => entry.resolve(null), timeoutMs ?? this.requestTimeoutMs);
      this.pending.add(entry);
      this.sendTo(node, packet).catch((error: unknown) => {
        clearTimeout(timer);
        this.pending.delete(entry);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  private onMessage(data: Buffer, from: { address: string; port: number }): void {
    const packet = decodeArtNetRdmPacket(data);
    if (!packet) return;
    if (packet.type === 'todData') {
      this.onTodData(from.address, packet);
    } else if (packet.type === 'rdm') {
      const decoded = decodeRdmFrame(packet.payload, { startCode: false });
      if (!decoded.ok) return;
      for (const p of this.pending) {
        if (
          p.node === from.address &&
          p.portAddress === packet.portAddress &&
          p.match(decoded.frame)
        ) {
          p.resolve(withStartCode(packet.payload));
          break;
        }
      }
    }
  }

  private onTodData(node: string, packet: ArtTodDataPacket): void {
    const key = keyOf(node, packet.portAddress);
    let state = this.tods.get(key);
    if (!state) {
      state = { uids: undefined, ports: new Map(), busy: false, settle: undefined };
      this.tods.set(key, state);
    }
    if (packet.commandResponse === ARTNET_TOD_RESPONSE.todNak) {
      state.busy = true;
      return;
    }
    state.busy = false;
    // A node with several ports on one port-address sends a TOD per port: keep them apart while
    // they assemble, or one port's (possibly empty) table clobbers another's.
    const portKey = `${packet.bindIndex}:${packet.port}`;
    let port = state.ports.get(portKey);
    if (!port) {
      port = { uids: undefined, blocks: new Map(), total: 0 };
      state.ports.set(portKey, port);
    }
    // A repeated block index or a different total means a new transmission started; blocks may
    // otherwise arrive in any order.
    if (port.blocks.has(packet.blockCount) || port.total !== packet.uidTotal) port.blocks.clear();
    port.total = packet.uidTotal;
    port.blocks.set(packet.blockCount, packet.uids);
    let received = 0;
    for (const uids of port.blocks.values()) received += uids.length;
    // Complete when every announced UID has arrived and the blocks are contiguous from 0.
    if (received < packet.uidTotal || !port.blocks.has(0)) return;
    for (let i = 0; i < port.blocks.size; i++) if (!port.blocks.has(i)) return;
    port.uids = [...port.blocks.entries()].sort((a, b) => a[0] - b[0]).flatMap(([, u]) => u);
    port.blocks = new Map();
    this.publishTod(node, packet.portAddress, key, state);
  }

  /** Merge the ports' TODs; waiters get the result once the other ports had time to answer. */
  private publishTod(node: string, portAddress: number, key: string, state: TodState): void {
    const merged = new Set<RdmUid>();
    for (const p of state.ports.values()) for (const uid of p.uids ?? []) merged.add(uid);
    state.uids = [...merged];
    if (state.settle !== undefined) return; // already waiting; the timer reads the latest merge
    state.settle = setTimeout(() => {
      state.settle = undefined;
      const uids = state.uids ?? [];
      for (const w of [...this.waiters]) if (w.key === key) w.resolve(uids);
      for (const l of this.todListeners) l({ node, portAddress, uids });
    }, this.todSettleMs);
  }
}
