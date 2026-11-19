/**
 * The wire an RDM controller talks over: one DMX line (an Enttec port, a simulated line, an
 * Art-Net node port). Implementations own the physical timing (break, MAB, turnaround).
 */

/** A wire that carries raw E1.20 frames (start code 0xCC included) to one DMX line. */
export interface RdmLink {
  /** Send one request frame; resolve the raw reply frame, or null on timeout/no reply. */
  request(frame: Uint8Array, timeoutMs?: number): Promise<Uint8Array | null>;
  /** Send a DISC_UNIQUE_BRANCH frame; resolve the raw (possibly collided/garbled) response bytes, or null when nothing answered. */
  discoveryBranch(frame: Uint8Array, timeoutMs?: number): Promise<Uint8Array | null>;
}
