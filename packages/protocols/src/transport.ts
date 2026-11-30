/** Number of DMX slots in one universe (start code excluded). */
export const DMX_SLOTS = 512;

/** Counters exposed by every transport. */
export interface TransportStats {
  /** Datagrams handed to the OS (one per destination). */
  readonly packetsSent: number;
  /** Datagrams the OS reported as failed. */
  readonly errors: number;
  /** Most recent send/socket error, or null. */
  readonly lastError: Error | null;
}

/**
 * A network DMX output. The engine's output layer calls `send` once per universe per frame with a
 * 512-byte `Uint8Array` (slots 1..512; the encoder adds the start code). `send` never allocates on
 * the steady-state path and never throws for network failures (they are counted in `stats`).
 */
export interface OutputTransport {
  readonly kind: 'sacn' | 'artnet';
  /** Counters since construction. A getter: reading it allocates, sending does not. */
  readonly stats: TransportStats;
  open(): Promise<void>;
  /** Send one universe. Throws RangeError for an invalid universe or data length. */
  send(universe: number, data: Uint8Array): void;
  /** Send the extra streams that carry `source`'s data (Art-Net port overrides). */
  sendRemapped?(source: number, data: Uint8Array): void;
  /** Release synchronised output (E1.31 sync / ArtSync), if the transport is configured for it. */
  sync?(): void;
  close(): Promise<void>;
}

/**
 * Mutable counters shared by the transports. `onSendDone` is a preallocated callback so the send
 * path does not create a closure per datagram.
 */
export class StatsTracker {
  packetsSent = 0;
  errors = 0;
  lastError: Error | null = null;

  readonly onSendDone = (error: Error | null): void => {
    if (error) this.fail(error);
  };

  fail(error: Error): void {
    this.errors++;
    this.lastError = error;
  }

  snapshot(): TransportStats {
    return { packetsSent: this.packetsSent, errors: this.errors, lastError: this.lastError };
  }
}
