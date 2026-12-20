/**
 * Per-output sending status (SPEC §8.1): which kinds of output are configured and whether each
 * is sending right now. The server measures it and puts it, flattened, into the `engine.stats`
 * payload (about 1 Hz, which only carries plain scalars); the status bar reads it back with
 * {@link readOutputStatus}. Both sides use the key names defined here.
 */

/** The kinds of output, in the order the status bar shows them. */
export const OUTPUT_KINDS = ['usb', 'artnet', 'sacn'] as const;
export type OutputKind = (typeof OUTPUT_KINDS)[number];

/**
 * `sending`: data went out in the last interval and nothing failed. `idle`: configured but
 * nothing is going out (the engine is stopped, starting, or no universe is routed to it).
 * `error`: the output could not send (send errors, a USB widget that is not connected, or the
 * engine could not start).
 */
export const OUTPUT_STATES = ['sending', 'idle', 'error'] as const;
export type OutputState = (typeof OUTPUT_STATES)[number];

export interface OutputStatus {
  kind: OutputKind;
  /** How many outputs of this kind are configured. Kinds with none are left out. */
  count: number;
  state: OutputState;
  /** DMX frames per second sent per universe, when measured (network outputs). */
  fps: number | null;
  /** Packets per second (Art-Net, sACN); `null` for USB. */
  pps: number | null;
  /** Why the output is in `error` (the latest error text), else `null`. */
  error: string | null;
}

type Scalar = number | string | null;

const cap = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** The `engine.stats` key of one field of one kind: `outputArtnetState`, `outputSacnFps`, ... */
export function outputStatKey(
  kind: OutputKind,
  field: 'count' | 'state' | 'fps' | 'pps' | 'error',
): string {
  return `output${cap(kind)}${cap(field)}`;
}

/** The status as flat scalars for `engine.stats`. */
export function flattenOutputStatus(list: readonly OutputStatus[]): Record<string, Scalar> {
  const out: Record<string, Scalar> = {};
  for (const status of list) {
    out[outputStatKey(status.kind, 'count')] = status.count;
    out[outputStatKey(status.kind, 'state')] = status.state;
    out[outputStatKey(status.kind, 'fps')] = status.fps;
    out[outputStatKey(status.kind, 'pps')] = status.pps;
    out[outputStatKey(status.kind, 'error')] = status.error;
  }
  return out;
}

const finite = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

/** Read the status back from an `engine.stats` payload (any engine: missing keys mean none). */
export function readOutputStatus(
  stats: Readonly<Record<string, unknown>> | null | undefined,
): OutputStatus[] {
  if (!stats) return [];
  const result: OutputStatus[] = [];
  for (const kind of OUTPUT_KINDS) {
    const count = finite(stats[outputStatKey(kind, 'count')]);
    if (count === null || count < 1) continue;
    const state = stats[outputStatKey(kind, 'state')];
    const error = stats[outputStatKey(kind, 'error')];
    result.push({
      kind,
      count,
      state: OUTPUT_STATES.find((s) => s === state) ?? 'idle',
      fps: finite(stats[outputStatKey(kind, 'fps')]),
      pps: finite(stats[outputStatKey(kind, 'pps')]),
      error: typeof error === 'string' && error ? error : null,
    });
  }
  return result;
}

/**
 * Art-Net nodes as the status bar shows them (SPEC §8.1.1): how many mapped nodes there are, how
 * many of them answer, and how many discovered nodes are not mapped. In `engine.stats` as
 * `artnetNodesMapped`, `artnetNodesOnline` and `artnetNodesUnmapped`.
 */
export interface ArtnetNodeStatus {
  mapped: number;
  online: number;
  unmapped: number;
}

export function flattenArtnetNodes(status: ArtnetNodeStatus): Record<string, number> {
  return {
    artnetNodesMapped: status.mapped,
    artnetNodesOnline: status.online,
    artnetNodesUnmapped: status.unmapped,
  };
}

/** The node counts of an `engine.stats` payload (`null` from a server that has none). */
export function readArtnetNodes(
  stats: Readonly<Record<string, unknown>> | null | undefined,
): ArtnetNodeStatus | null {
  if (!stats) return null;
  const mapped = finite(stats['artnetNodesMapped']);
  const online = finite(stats['artnetNodesOnline']);
  const unmapped = finite(stats['artnetNodesUnmapped']);
  if (mapped === null || online === null || unmapped === null) return null;
  return { mapped, online, unmapped };
}
