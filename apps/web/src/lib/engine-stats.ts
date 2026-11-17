/** What the status bar shows about the engine, read defensively from `engine.stats`. */
export interface EngineSummary {
  running: boolean;
  /** Target frame rate, Hz. */
  fps: number | null;
  /** 99th percentile frame jitter, ms. */
  jitterMs: number | null;
  /** Average frame time, ms. */
  frameMs: number | null;
  outputs: number | null;
  sendErrors: number;
  /** Why the engine could not start, if it could not. */
  startError: string | null;
  restarts: number;
}

type Stats = Readonly<Record<string, unknown>>;

function num(stats: Stats, key: string): number | null {
  const value = stats[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function summarizeEngine(stats: Stats | null | undefined): EngineSummary | null {
  if (!stats) return null;
  const startError = stats['startError'];
  return {
    running: stats['running'] === true,
    fps: num(stats, 'frameRateHz'),
    jitterMs: num(stats, 'p99JitterMs'),
    frameMs: num(stats, 'avgFrameMs'),
    outputs: num(stats, 'outputs'),
    sendErrors: num(stats, 'sendErrors') ?? 0,
    startError: typeof startError === 'string' && startError ? startError : null,
    restarts: num(stats, 'restarts') ?? 0,
  };
}

/** Output health for the status bar: `ok`, `warn` (errors/restarts) or `off`. */
export function outputHealth(summary: EngineSummary | null): 'ok' | 'warn' | 'off' | 'unknown' {
  if (!summary) return 'unknown';
  if (!summary.running) return 'off';
  if (summary.sendErrors > 0 || summary.startError) return 'warn';
  return 'ok';
}
