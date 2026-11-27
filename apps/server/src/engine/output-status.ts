import type { EnttecOutputStatus, OutputKind, OutputStatus } from '@beacon/core';

/**
 * Turns the counters the output sinks report into the per-output status of SPEC §8.1 (sending,
 * idle, error, with a frame rate). Pure functions: the real engine feeds them the sink reports,
 * the fake engine fabricates plausible ones, and the unit tests feed them whatever they like.
 *
 * Network sinks (Art-Net, sACN) report cumulative counters about once a second. A rate needs two
 * reports, so the engine keeps the latest two per transport. USB widgets report their connection
 * instead (`enttec-status`).
 */

/** What a network sink reports about once a second (`OutputStatsMessage` without the tags). */
export interface OutputSample {
  /** Packets handed to the network since the sink opened. */
  packetsSent: number;
  /** Send failures since the sink opened. */
  errors: number;
  /** Engine frames the sink has seen since it opened. */
  frames: number;
  /** Message of the latest send failure, if any. */
  lastError: string | null;
  /** Epoch milliseconds when the sink took the sample. */
  at: number;
}

/** The latest sample of one transport and the one before it. */
export interface TransportReading {
  prev?: OutputSample | undefined;
  cur?: OutputSample | undefined;
}

/** A transport that has reported nothing for this long is not sending (reports come every ~1 s). */
export const STALE_AFTER_MS = 3500;

export interface StatusContext {
  /** The engine is running. */
  running: boolean;
  /** Why the engine could not start, if it could not. */
  startError: string | null;
  /** Epoch milliseconds now (injectable for tests). */
  now: number;
}

const round1 = (value: number): number => Math.round(value * 10) / 10;

/**
 * The status of the Art-Net or sACN transports, `configured` of them. `null` when none is
 * configured (the status bar shows only what is configured).
 *
 * - `error`: the engine could not start, or a transport's send failures grew in the latest
 *   interval (the text is the latest failure).
 * - `sending`: packets went out in the latest interval.
 * - `idle`: otherwise (the engine is stopped, the transports have not reported yet or have gone
 *   quiet).
 */
export function transportStatus(
  kind: Extract<OutputKind, 'artnet' | 'sacn'>,
  configured: number,
  readings: readonly TransportReading[],
  context: StatusContext,
): OutputStatus | null {
  if (configured < 1) return null;
  const base = { kind, count: configured, fps: null, pps: null };
  if (context.startError) return { ...base, state: 'error', error: context.startError };
  if (!context.running) return { ...base, state: 'idle', error: null };

  let pps = 0;
  let fps = 0;
  let measured = false;
  let error: string | null = null;
  for (const { prev, cur } of readings) {
    if (!cur || context.now - cur.at > STALE_AFTER_MS) continue;
    const seconds = prev && cur.at > prev.at ? (cur.at - prev.at) / 1000 : 0;
    const newErrors = prev ? cur.errors - prev.errors : cur.errors;
    if (newErrors > 0) error = cur.lastError ?? 'Send errors';
    if (prev && seconds > 0) {
      measured = true;
      pps += Math.max(0, cur.packetsSent - prev.packetsSent) / seconds;
      fps = Math.max(fps, Math.max(0, cur.frames - prev.frames) / seconds);
    }
  }
  if (error !== null) {
    return { ...base, state: 'error', error, ...(measured ? rates(fps, pps) : {}) };
  }
  if (measured && pps > 0) return { ...base, state: 'sending', error: null, ...rates(fps, pps) };
  return { ...base, state: 'idle', error: null };
}

function rates(fps: number, pps: number): { fps: number; pps: number } {
  return { fps: round1(fps), pps: round1(pps) };
}

/**
 * The status of the USB DMX widgets: `sending` when the engine runs and every widget is
 * connected (the engine hands each of them a frame every tick), `error` when one is not (with
 * its reason), `idle` when the engine is stopped. `null` when no widget is configured.
 */
export function usbStatus(
  widgets: readonly Pick<EnttecOutputStatus, 'connected' | 'error'>[],
  context: StatusContext,
): OutputStatus | null {
  if (widgets.length < 1) return null;
  const base = { kind: 'usb' as const, count: widgets.length, fps: null, pps: null };
  if (context.startError) return { ...base, state: 'error', error: context.startError };
  const down = widgets.filter((widget) => !widget.connected);
  if (down.length > 0) {
    const reason = down.find((widget) => widget.error)?.error ?? 'Not connected';
    return { ...base, state: 'error', error: reason };
  }
  if (!context.running) return { ...base, state: 'idle', error: null };
  return { ...base, state: 'sending', error: null };
}
