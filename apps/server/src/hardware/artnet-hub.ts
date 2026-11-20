import { createDgramArtnetRdmSocket } from '@beacon/protocols';
import type { ArtnetRdmSocket } from '@beacon/protocols';

type Listener = (data: Buffer, from: { address: string; port: number }) => void;

export interface ArtnetHubOptions {
  /** Local port (default 6454: nodes send their replies there). */
  port?: number;
  /** Local NIC address to bind (default: all). */
  interfaceAddress?: string | undefined;
  /** Socket factory (tests use a fake network). Default: a real UDP socket with address reuse. */
  createSocket?: () => ArtnetRdmSocket;
}

/**
 * One UDP socket on the Art-Net port shared by everything that receives Art-Net on this
 * machine: ArtDmx input and the ArtRdm / ArtTodData traffic of RDM. Two sockets on port 6454
 * would each see broadcasts, but unicast replies reach only one of them, so they share this one.
 * Bound when the first user acquires it, closed when the last releases it.
 */
export class ArtnetHub {
  readonly #options: ArtnetHubOptions;
  readonly #listeners = new Set<Listener>();
  #socket: ArtnetRdmSocket | null = null;
  #opening: Promise<void> | null = null;
  #users = 0;

  constructor(options: ArtnetHubOptions = {}) {
    this.#options = options;
  }

  /** Subscribe to every datagram. Returns an unsubscribe function. */
  onMessage(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Bind the socket (once) and count one more user. Rejects when the port cannot be bound. */
  async acquire(): Promise<void> {
    this.#users++;
    try {
      this.#opening ??= this.#open();
      await this.#opening;
    } catch (error) {
      this.#users--;
      throw error;
    }
  }

  async release(): Promise<void> {
    if (this.#users === 0) return;
    this.#users--;
    if (this.#users > 0) return;
    const socket = this.#socket;
    this.#socket = null;
    this.#opening = null;
    if (socket) await socket.close();
  }

  async send(data: Uint8Array, port: number, address: string): Promise<void> {
    const socket = this.#socket;
    if (!socket) throw new Error('Art-Net socket is not open');
    await socket.send(data, port, address);
  }

  /** The hub as the socket `ArtnetRdm` wants: bind/close count as acquire/release. */
  rdmSocket(): ArtnetRdmSocket {
    let off: (() => void) | undefined;
    let held = false;
    return {
      bind: async () => {
        await this.acquire();
        held = true;
      },
      send: (data, port, address) => this.send(data, port, address),
      onMessage: (listener) => {
        off = this.onMessage(listener);
      },
      close: async () => {
        off?.();
        if (held) {
          held = false;
          await this.release();
        }
      },
    };
  }

  async #open(): Promise<void> {
    const socket = (this.#options.createSocket ?? createDgramArtnetRdmSocket)();
    socket.onMessage((data, from) => {
      for (const listener of [...this.#listeners]) {
        try {
          listener(data, from);
        } catch {
          // A faulty listener must not stop the others.
        }
      }
    });
    try {
      await socket.bind(this.#options.port ?? 6454, this.#options.interfaceAddress);
    } catch (error) {
      this.#opening = null;
      await socket.close().catch(() => undefined);
      throw error;
    }
    this.#socket = socket;
  }
}
