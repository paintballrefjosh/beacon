import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { EngineHost, MEMORY_SINK_MODULE } from '../src/index.js';
import type { EngineConfig, MemorySinkMessage } from '../src/index.js';

/** Start a host with the memory sink and collect everything the sink reports. */
export function createMemoryHost(config: EngineConfig = {}): {
  host: EngineHost;
  messages: MemorySinkMessage[];
  /** Latest data reported for each universe (1-based key). */
  lastSeen: Map<number, Uint8Array>;
} {
  const host = new EngineHost({ universeCount: 4, sinkModule: MEMORY_SINK_MODULE, ...config });
  const messages: MemorySinkMessage[] = [];
  const lastSeen = new Map<number, Uint8Array>();
  host.on('sink', ({ payload }) => {
    const message = payload as MemorySinkMessage;
    messages.push(message);
    if (message.kind === 'memory-frame') {
      for (const u of message.universes) lastSeen.set(u.universe, u.data);
    }
  });
  return { host, messages, lastSeen };
}

/** Poll until `predicate` is true (real timers). */
export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5000,
  what = 'condition',
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

let gcFn: (() => void) | null = null;
function forceGc(): void {
  if (!gcFn) {
    setFlagsFromString('--expose-gc');
    gcFn = runInNewContext('gc') as () => void;
  }
  gcFn();
}

/**
 * Bytes of heap growth caused by `fn`, measured without a GC in between (the young generation
 * is far larger than the budgets used in tests, so per-frame garbage shows up as growth).
 *
 * `fn` runs three times and the smallest growth counts: garbage made per frame shows up in
 * every run, while one-off work on the same heap (the JIT compiling on a slow CI machine) does not.
 */
export function heapGrowth(fn: () => void): number {
  let smallest = Infinity;
  for (let run = 0; run < 3; run++) {
    forceGc();
    const before = process.memoryUsage().heapUsed;
    fn();
    smallest = Math.min(smallest, process.memoryUsage().heapUsed - before);
  }
  return smallest;
}
