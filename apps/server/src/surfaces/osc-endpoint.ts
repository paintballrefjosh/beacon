import { createSocket } from 'node:dgram';
import type { Socket } from 'node:dgram';
import { decodeOsc, encodeOsc, flattenOsc } from '@beacon/surfaces';
import type { OscArg, OscMessage } from '@beacon/surfaces';

export interface OscEndpointOptions {
  /** UDP port to listen on. */
  port: number;
  /** Interface to bind: loopback while the server is loopback-only, else all interfaces. */
  bindHost: string;
  /** Where feedback goes (both needed). */
  feedback?: { host: string; port: number } | undefined;
  onMessage(message: OscMessage): void;
  /** A socket error after binding (a failed bind rejects `open` instead). */
  onError(error: Error): void;
}

/**
 * One OSC surface's UDP socket: receives OSC messages and bundles (decoded with the
 * `@beacon/surfaces` codec) and sends feedback messages to the configured host and port.
 * Malformed datagrams are dropped silently.
 */
export class OscEndpoint {
  readonly #options: OscEndpointOptions;
  #socket: Socket | undefined;

  constructor(options: OscEndpointOptions) {
    this.#options = options;
  }

  /** Bind the socket; rejects (EADDRINUSE, ...) when it cannot. */
  open(): Promise<void> {
    return new Promise((resolve, reject) => {
      const socket = createSocket({ type: 'udp4', reuseAddr: false });
      let bound = false;
      socket.once('error', (error) => {
        if (!bound) {
          socket.close();
          reject(error);
        }
      });
      socket.on('error', (error) => {
        if (bound) this.#options.onError(error);
      });
      socket.on('message', (data) => {
        try {
          for (const message of flattenOsc(decodeOsc(new Uint8Array(data)))) {
            this.#options.onMessage(message);
          }
        } catch {
          // not OSC: ignore
        }
      });
      socket.bind(this.#options.port, this.#options.bindHost, () => {
        bound = true;
        this.#socket = socket;
        resolve();
      });
    });
  }

  get isOpen(): boolean {
    return this.#socket !== undefined;
  }

  /** The port actually bound (useful when 0 was asked for). */
  get port(): number | undefined {
    return this.#socket?.address().port;
  }

  get canSend(): boolean {
    return this.#socket !== undefined && this.#options.feedback !== undefined;
  }

  /** Send one message to the feedback target; no-op without one. */
  send(address: string, args: readonly OscArg[]): void {
    const { feedback } = this.#options;
    if (!this.#socket || !feedback) return;
    const bytes = encodeOsc({ address, args: [...args] });
    this.#socket.send(bytes, feedback.port, feedback.host, () => undefined);
  }

  close(): void {
    const socket = this.#socket;
    this.#socket = undefined;
    if (!socket) return;
    try {
      socket.close();
    } catch {
      // already closed
    }
  }
}
