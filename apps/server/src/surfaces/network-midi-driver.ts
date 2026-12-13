import { createSocket } from 'node:dgram';
import type { NetworkMidiAllowedPeer } from '@beacon/core';
import type {
  MidiBytesHandler,
  MidiDriver,
  MidiDriverStatus,
  MidiInputHandle,
  MidiOutputHandle,
  MidiPortList,
} from './midi-driver.js';
import { NetworkMidiSession } from './network-midi.js';
import type { NetworkMidiOptions, NetworkMidiPeer } from './network-midi.js';

export interface NetworkMidiConfig {
  enabled: boolean;
  port: number;
  name: string;
  bindHost: string;
  /** The computers that may connect (this computer always may). */
  allowed?: readonly NetworkMidiAllowedPeer[];
}

export interface NetworkMidiStatus {
  enabled: boolean;
  /** The session is open on `port` (and `port + 1`). */
  listening: boolean;
  port: number;
  name: string;
  /** Why it is not listening (the port is taken, ...). */
  error?: string;
  /**
   * While off: another program already listens on `port` or `port + 1` (the computer's own
   * network MIDI, rtpMIDI, ...), so turning this on would fail. Checked by `checkPort`.
   */
  portInUse?: boolean;
  peers: NetworkMidiPeer[];
  /** Computers that tried to connect and were not let in. */
  waiting: NetworkMidiAllowedPeer[];
}

/** Whether a UDP port can be bound on every interface right now (bound and released at once). */
export function udpPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createSocket({ type: 'udp4', reuseAddr: false });
    socket.once('error', () => {
      socket.close();
      resolve(false);
    });
    socket.bind(port, '0.0.0.0', () => {
      socket.close();
      resolve(true);
    });
  });
}

/**
 * Network MIDI (SPEC §12.1): runs the RTP-MIDI session listener while it is turned on, and
 * reopens it when its settings change. Peers that join are MIDI ports through
 * {@link withNetworkMidi}.
 */
export class NetworkMidiService {
  readonly #create: (options: NetworkMidiOptions) => NetworkMidiSession;
  #session: NetworkMidiSession | undefined;
  #config: NetworkMidiConfig = {
    enabled: false,
    port: 5004,
    name: 'Beacon',
    bindHost: '127.0.0.1',
  };
  #error: string | undefined;
  #stopSession: (() => void) | undefined;
  readonly #listeners = new Set<() => void>();
  #applying: Promise<void> = Promise.resolve();
  readonly #portFree: (port: number) => Promise<boolean>;
  #portInUse: { port: number; inUse: boolean; at: number } | undefined;

  constructor(
    create: (options: NetworkMidiOptions) => NetworkMidiSession = (o) => new NetworkMidiSession(o),
    portFree: (port: number) => Promise<boolean> = udpPortFree,
  ) {
    this.#create = create;
    this.#portFree = portFree;
  }

  /**
   * While the session is off, check whether another program holds its ports (at most once a
   * second; the result is in {@link status}). Never rejects.
   */
  async checkPort(): Promise<void> {
    await this.#applying;
    if (this.#session) {
      this.#portInUse = undefined;
      return;
    }
    const { port } = this.#config;
    const now = Date.now();
    if (this.#portInUse?.port === port && now - this.#portInUse.at < 1000) return;
    const free = (await this.#portFree(port)) && (await this.#portFree(port + 1));
    this.#portInUse = { port, inUse: !free, at: now };
  }

  get session(): NetworkMidiSession | undefined {
    return this.#session;
  }

  status(): NetworkMidiStatus {
    return {
      enabled: this.#config.enabled,
      listening: this.#session !== undefined,
      port: this.#config.port,
      name: this.#config.name,
      ...(this.#error !== undefined ? { error: this.#error } : {}),
      ...(!this.#session && this.#portInUse?.port === this.#config.port
        ? { portInUse: this.#portInUse.inUse }
        : {}),
      peers: this.#session?.peers() ?? [],
      waiting: this.#session?.waiting() ?? [],
    };
  }

  /** Called when peers join or leave, and when the session opens or closes. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Apply settings: open, reopen or close the session. Resolves once done (never rejects). */
  configure(config: NetworkMidiConfig): Promise<void> {
    this.#applying = this.#applying.then(() => this.#apply(config));
    return this.#applying;
  }

  close(): void {
    this.#closeSession();
  }

  async #apply(config: NetworkMidiConfig): Promise<void> {
    const same =
      config.enabled === this.#config.enabled &&
      config.port === this.#config.port &&
      config.name === this.#config.name &&
      config.bindHost === this.#config.bindHost;
    this.#config = config;
    if (same && (this.#session !== undefined || !config.enabled) && this.#error === undefined) {
      this.#session?.applyAllowed();
      return;
    }
    this.#closeSession();
    this.#error = undefined;
    if (config.enabled) {
      const session = this.#create({
        port: config.port,
        bindHost: config.bindHost,
        name: config.name,
        isAllowed: (name, address) => this.#isAllowed(name, address),
      });
      try {
        await session.open();
        this.#session = session;
        this.#stopSession = session.onChange(() => this.#changed());
      } catch (error) {
        this.#error = error instanceof Error ? error.message : String(error);
      }
    }
    this.#changed();
  }

  #isAllowed(name: string, address: string): boolean {
    if (address === '127.0.0.1') return true;
    return (this.#config.allowed ?? []).some((p) => p.name === name && p.address === address);
  }

  #closeSession(): void {
    this.#stopSession?.();
    this.#stopSession = undefined;
    const had = this.#session !== undefined;
    this.#session?.close();
    this.#session = undefined;
    if (had) this.#changed();
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }
}

/**
 * The MIDI driver the surfaces use: the machine's ports (USB) plus the network peers of
 * `network`, which are named "Network: ..." and opened through the session. MIDI counts as
 * available while either works.
 */
export function withNetworkMidi(base: MidiDriver, network: NetworkMidiService): MidiDriver {
  const networkPorts = (): string[] => network.session?.portNames() ?? [];
  const isNetwork = (name: string): boolean => networkPorts().includes(name);
  return {
    kind: base.kind,
    base,
    status(): MidiDriverStatus {
      const own = base.status();
      if (own.available || !network.status().listening) return own;
      return { available: true };
    },
    listPorts(): MidiPortList {
      const own = base.listPorts();
      const peers = networkPorts();
      if (peers.length === 0 && !network.status().listening) return own;
      return {
        available: own.available || network.status().listening,
        inputs: [...(own.available ? own.inputs : []), ...peers],
        outputs: [...(own.available ? own.outputs : []), ...peers],
      };
    },
    openInput(name: string, onBytes: MidiBytesHandler): MidiInputHandle {
      const session = network.session;
      if (session && isNetwork(name)) return session.openInput(name, onBytes);
      return base.openInput(name, onBytes);
    },
    openOutput(name: string): MidiOutputHandle {
      const session = network.session;
      if (session && isNetwork(name)) return session.openOutput(name);
      return base.openOutput(name);
    },
    watchPorts(onChange: () => void): () => void {
      const stopBase = base.watchPorts(onChange);
      const stopNetwork = network.onChange(onChange);
      return () => {
        stopBase();
        stopNetwork();
      };
    },
    close(): void {
      network.close();
      base.close();
    },
  };
}
