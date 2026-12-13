import { randomInt } from 'node:crypto';
import { createSocket } from 'node:dgram';
import type { RemoteInfo, Socket } from 'node:dgram';
import {
  decodeControl,
  decodeRtpMidi,
  encodeFeedback,
  encodeRtpMidi,
  encodeSession,
  encodeSync,
} from '@beacon/surfaces';
import type { MidiBytesHandler, MidiInputHandle, MidiOutputHandle } from './midi-driver.js';

/** Port names of network peers start with this, so they never clash with a USB device. */
export const NETWORK_PORT_PREFIX = 'Network: ';
/** A peer that sent nothing (not even a clock sync) for this long is gone. */
export const PEER_TIMEOUT_MS = 60_000;
/** Most computers connected at once. */
export const MAX_PEERS = 16;
/** Most computers listed as waiting to be let in; the oldest makes room. */
export const MAX_WAITING = 8;
/** A computer that stopped trying leaves the waiting list after this long. */
export const WAITING_TIMEOUT_MS = 10 * 60_000;
/** Receiver feedback at most this often per peer, so it can trim its journal. */
const FEEDBACK_EVERY_MS = 1000;

export interface NetworkMidiOptions {
  /** The control port (the data port is the next one). 5004 is the usual RTP-MIDI port. */
  port: number;
  bindHost: string;
  /** The session name other computers see ("Beacon"). */
  name: string;
  now?: () => number;
  /** Whether a computer may connect. Default: any. */
  isAllowed?: (name: string, address: string) => boolean;
  /** Close the sockets of a test without timers keeping the process alive. */
  sweepEveryMs?: number;
}

export interface NetworkMidiPeer {
  /** The MIDI port name Beacon shows: "Network: ProPresenter". */
  portName: string;
  /** The session name the peer gave. */
  name: string;
  address: string;
}

interface Peer extends NetworkMidiPeer {
  ssrc: number;
  controlPort: number;
  /** Set once the peer has joined on the data port too: then it is a MIDI port. */
  dataPort: number | undefined;
  lastSeen: number;
  lastFeedback: number;
  lastSequence: number;
  sendSequence: number;
}

/** 100 µs units, the AppleMIDI session clock. */
const clock100us = (): bigint => process.hrtime.bigint() / 100_000n;

/**
 * An RTP-MIDI (AppleMIDI) session listener: other computers (ProPresenter, macOS Network MIDI,
 * rtpMIDI on Windows) invite Beacon, and each one that joins is a MIDI port named
 * "Network: <its session name>" that can be opened for input (and output, for feedback).
 * Beacon only answers invitations; it never invites. An invitation from a computer that is not
 * allowed gets no answer: the other side keeps trying for a while, so it connects by itself when
 * an Admin lets it in, and it is listed in {@link waiting} until then.
 */
export class NetworkMidiSession {
  readonly #options: NetworkMidiOptions;
  readonly #ssrc = randomInt(1, 0xffffffff);
  readonly #now: () => number;
  #control: Socket | undefined;
  #data: Socket | undefined;
  #sweep: ReturnType<typeof setInterval> | undefined;
  readonly #peers = new Map<number, Peer>();
  /** Computers not let in, by name and address, with when they last tried. */
  readonly #waiting = new Map<string, { name: string; address: string; at: number }>();
  readonly #inputs = new Map<string, Set<MidiBytesHandler>>();
  readonly #listeners = new Set<() => void>();

  constructor(options: NetworkMidiOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  get port(): number {
    return this.#options.port;
  }

  /** Bind the control and data ports; rejects (EADDRINUSE, ...) when either cannot be bound. */
  async open(): Promise<void> {
    try {
      this.#control = await this.#bind(this.#options.port, (data, from) =>
        this.#onControl(data, from),
      );
      this.#data = await this.#bind(this.#options.port + 1, (data, from) =>
        this.#onData(data, from),
      );
    } catch (error) {
      this.close();
      throw error;
    }
    this.#sweep = setInterval(() => this.#dropSilent(), this.#options.sweepEveryMs ?? 10_000);
    this.#sweep.unref();
  }

  /** Say goodbye to every peer and release the ports. */
  close(): void {
    if (this.#sweep) clearInterval(this.#sweep);
    this.#sweep = undefined;
    for (const peer of this.#peers.values()) this.#bye(peer);
    const had = this.#peers.size > 0;
    this.#peers.clear();
    for (const socket of [this.#control, this.#data]) {
      try {
        socket?.close();
      } catch {
        // already closed
      }
    }
    this.#control = undefined;
    this.#data = undefined;
    if (had) this.#changed();
  }

  /** The peers that joined, as MIDI ports. */
  peers(): NetworkMidiPeer[] {
    return [...this.#peers.values()]
      .filter((peer) => peer.dataPort !== undefined)
      .map(({ portName, name, address }) => ({ portName, name, address }));
  }

  /** The computers that tried to connect lately and are not allowed. */
  waiting(): { name: string; address: string }[] {
    const since = this.#now() - WAITING_TIMEOUT_MS;
    return [...this.#waiting.values()]
      .filter((entry) => entry.at >= since)
      .map(({ name, address }) => ({ name, address }));
  }

  /** The allowed computers changed: disconnect the ones that no longer are. */
  applyAllowed(): void {
    for (const [key, entry] of this.#waiting) {
      if (this.#isAllowed(entry.name, entry.address)) this.#waiting.delete(key);
    }
    let changed = false;
    for (const [ssrc, peer] of this.#peers) {
      if (this.#isAllowed(peer.name, peer.address)) continue;
      this.#bye(peer);
      this.#peers.delete(ssrc);
      changed = true;
    }
    if (changed) this.#changed();
  }

  #isAllowed(name: string, address: string): boolean {
    return this.#options.isAllowed?.(name, address) ?? true;
  }

  #addWaiting(name: string, address: string): void {
    const key = `${address} ${name}`;
    this.#waiting.delete(key); // re-added at the end: the order is by last try
    this.#waiting.set(key, { name, address, at: this.#now() });
    if (this.#waiting.size > MAX_WAITING) {
      const [oldest] = this.#waiting.keys();
      if (oldest !== undefined) this.#waiting.delete(oldest);
    }
  }

  portNames(): string[] {
    return this.peers().map((peer) => peer.portName);
  }

  /** Call `listener` when a peer joins or leaves. Returns a stop function. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  openInput(portName: string, onBytes: MidiBytesHandler): MidiInputHandle {
    let handlers = this.#inputs.get(portName);
    if (!handlers) {
      handlers = new Set();
      this.#inputs.set(portName, handlers);
    }
    handlers.add(onBytes);
    return {
      close: () => {
        handlers.delete(onBytes);
      },
    };
  }

  openOutput(portName: string): MidiOutputHandle {
    return {
      send: (bytes) => {
        const peer = [...this.#peers.values()].find((p) => p.portName === portName);
        if (!peer?.dataPort || !this.#data) throw new Error(`${portName} is not connected`);
        peer.sendSequence = (peer.sendSequence + 1) & 0xffff;
        const packet = encodeRtpMidi({
          ssrc: this.#ssrc,
          sequence: peer.sendSequence,
          timestamp: Number(clock100us() & 0xffffffffn),
          message: bytes,
        });
        this.#data.send(packet, peer.dataPort, peer.address);
      },
      close: () => {},
    };
  }

  // ---- sockets -----------------------------------------------------------------------------

  #bind(port: number, onMessage: (data: Uint8Array, from: RemoteInfo) => void): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = createSocket({ type: 'udp4', reuseAddr: false });
      let bound = false;
      socket.on('error', (error) => {
        if (!bound) {
          socket.close();
          reject(error);
        }
      });
      socket.on('message', (data, from) => {
        try {
          onMessage(new Uint8Array(data), from);
        } catch {
          // a malformed packet: ignore
        }
      });
      socket.bind(port, this.#options.bindHost, () => {
        bound = true;
        resolve(socket);
      });
    });
  }

  #onControl(data: Uint8Array, from: RemoteInfo): void {
    const packet = decodeControl(data);
    if (packet?.type !== 'session') return;
    if (packet.command === 'IN') {
      const name = (packet.name || from.address).slice(0, 200);
      if (!this.#isAllowed(name, from.address)) {
        this.#addWaiting(name, from.address);
        return;
      }
      const existing = this.#peers.get(packet.ssrc);
      // Another computer cannot take over a connection by using its id.
      if (existing && existing.address !== from.address) return;
      if (!existing && this.#peers.size >= MAX_PEERS) return;
      const peer: Peer = existing ?? {
        ssrc: packet.ssrc,
        name,
        portName: this.#portNameFor(name, from.address),
        address: from.address,
        controlPort: from.port,
        dataPort: undefined,
        lastSeen: this.#now(),
        lastFeedback: 0,
        lastSequence: 0,
        sendSequence: 0,
      };
      peer.controlPort = from.port;
      peer.lastSeen = this.#now();
      this.#peers.set(packet.ssrc, peer);
      this.#control?.send(this.#answer(packet.token), from.port, from.address);
    } else if (packet.command === 'BY') {
      const peer = this.#peers.get(packet.ssrc);
      if (peer?.address === from.address) {
        this.#peers.delete(packet.ssrc);
        if (peer.dataPort !== undefined) this.#changed();
      }
    }
  }

  #onData(data: Uint8Array, from: RemoteInfo): void {
    const control = decodeControl(data);
    if (control?.type === 'session' && control.command === 'IN') {
      const peer = this.#peers.get(control.ssrc);
      if (peer?.address !== from.address) {
        // Invited on the data port without the control port first: refuse.
        this.#data?.send(
          encodeSession({
            command: 'NO',
            token: control.token,
            ssrc: this.#ssrc,
            name: this.#options.name,
          }),
          from.port,
          from.address,
        );
        return;
      }
      const joined = peer.dataPort === undefined;
      peer.dataPort = from.port;
      peer.lastSeen = this.#now();
      this.#data?.send(this.#answer(control.token), from.port, from.address);
      if (joined) this.#changed();
      return;
    }
    if (control?.type === 'sync') {
      const peer = this.#peers.get(control.ssrc);
      if (peer?.address !== from.address) return;
      peer.lastSeen = this.#now();
      if (control.count === 0) {
        const [first] = control.timestamps;
        this.#data?.send(
          encodeSync({ ssrc: this.#ssrc, count: 1, timestamps: [first, clock100us(), 0n] }),
          from.port,
          from.address,
        );
      }
      return;
    }
    if (control) return; // RS from the peer: nothing to keep
    const midi = decodeRtpMidi(data);
    if (!midi) return;
    const peer = this.#peers.get(midi.ssrc);
    if (peer?.address !== from.address || peer.dataPort === undefined) return;
    peer.lastSeen = this.#now();
    peer.lastSequence = midi.sequence;
    const handlers = this.#inputs.get(peer.portName);
    if (handlers) {
      for (const message of midi.messages) for (const handler of handlers) handler(message);
    }
    if (peer.lastSeen - peer.lastFeedback >= FEEDBACK_EVERY_MS) {
      peer.lastFeedback = peer.lastSeen;
      this.#control?.send(
        encodeFeedback({ ssrc: this.#ssrc, sequence: peer.lastSequence }),
        peer.controlPort,
        peer.address,
      );
    }
  }

  #answer(token: number): Uint8Array {
    return encodeSession({ command: 'OK', token, ssrc: this.#ssrc, name: this.#options.name });
  }

  #bye(peer: Peer): void {
    try {
      this.#control?.send(
        encodeSession({ command: 'BY', token: 0, ssrc: this.#ssrc, name: '' }),
        peer.controlPort,
        peer.address,
      );
    } catch {
      // the socket is going away anyway
    }
  }

  /** "Network: ProPresenter"; a second peer with the same name gets its address added. */
  #portNameFor(name: string, address: string): string {
    const base = `${NETWORK_PORT_PREFIX}${name}`;
    const taken = new Set([...this.#peers.values()].map((p) => p.portName));
    return taken.has(base) ? `${base} (${address})` : base;
  }

  #dropSilent(): void {
    const now = this.#now();
    let changed = false;
    for (const [ssrc, peer] of this.#peers) {
      if (now - peer.lastSeen > PEER_TIMEOUT_MS) {
        this.#peers.delete(ssrc);
        if (peer.dataPort !== undefined) changed = true;
      }
    }
    if (changed) this.#changed();
  }

  /** For tests: run the silence check now. */
  sweepNow(): void {
    this.#dropSilent();
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }
}
