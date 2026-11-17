# @beacon/engine

The Beacon engine skeleton (SPEC §3.1, §5.1, §5.5, §5.6): a worker-thread frame loop that
merges layers into universe buffers, hands them to pluggable output sinks, and is supervised by
a watchdog. Playback, cues and effects arrive in later milestones; the pipeline is built so they
slot in as stages.

```
main thread                                   engine worker (worker_threads)
┌───────────────────────────────┐             ┌──────────────────────────────────────────┐
│ EngineHost                    │  workerData │ EngineRuntime                            │
│  setChannel / GM / blackout   │────────────►│  FrameScheduler (drift-corrected, 44 Hz) │
│  mirrors control state        │ postMessage │   └ per frame:                           │
│  watchdog (frame counter)     │◄───────────►│      Pipeline: defaults → testLayer →    │
│  stats() / events             │             │        masters → encode (dirty tracking) │
│  onHoldFrame while down       │             │      sinks: send(u, data) ×N, frameEnd   │
└──────────────┬────────────────┘             │      Atomics.add(frameCounter)           │
               │ SharedArrayBuffer            │  heartbeat (~4 Hz) · stats (~1 Hz)       │
               └─ universes (N × 512 B) ──────┴──────────────────────────────────────────┘
                  header Int32Array (frame counter, state, dirty count)
```

## Public API

```ts
import { EngineHost, MEMORY_SINK_MODULE } from '@beacon/engine';

const engine = new EngineHost({
  universeCount: 16, // 1..63999, default 16
  frameRateHz: 44, // 1..44, default 44
  sinkModule: new URL('file:///…/sinks.js'), // exports createSinks(config, context); omit = no sinks
  sinkConfig: {}, // structured-cloneable, passed to createSinks
  watchdogTimeoutMs: 1000,
  onHoldFrame: (universes) => fallbackSender.refresh(universes),
});
engine.on('stats', (s) => log(s.p99JitterMs));
await engine.start();
engine.setChannel(1, 1, 255); // universe 1-based, channel 1..512, value 0..255 | null (release)
await engine.stop();
```

- Universes are **1-based** (as in `@beacon/core`); `getUniverse(1)` is the first universe.
- `getUniverse(u)` returns a live, read-only view of shared memory (the last frame). It keeps its
  contents while the worker is down.
- `stats()` returns frames, fps target, last/avg/p50/p99/max frame time, p99/max jitter, overruns,
  restarts, uptime. avg/p50/p99 use a rolling window of the last 512 frames; max is since the
  current worker started. `'stats'` is emitted about once per second, `'frame'` a few times per
  second (a heartbeat, not per frame), `'restart'` when a replacement worker is running,
  `'error'` for sink/worker errors, `'sink'` for messages a sink posts with `context.emit`.
- `waitForFrames(n)` resolves after `n` more frames (polls the shared counter).
- `injectFault('throw' | 'exit' | 'stall')` is a test hook for the watchdog.

### Merge pipeline

`defaults → testLayer → masters → encode`, each a stage over preallocated typed arrays
(`PipelineState`). `masters` (Grand Master, Blackout) scales **only** channels flagged in the
intensity mask (`setIntensityMask(universe, mask512)`). In M1 there is no patch, so the mask is
empty and GM/Blackout are a deliberate no-op for raw test channels; the stage and its tests are
in place for M2/M3. `Pipeline.insertBefore(name, stage)` is the extension point for cuelists,
programmer, parked values and FX.

The hot path does not allocate objects: universe views, the `FrameInfo` handed to sinks, the
stats ring buffers and all pipeline arrays are created once. (Node's own timer objects are the
one per-frame allocation, and V8 may box the doubles from `performance.now()`.) Tests assert
that heap does not grow over thousands of frames.

**Dirty tracking:** `encode` compares each universe with the previous frame and sets
`dirty[u - 1]`. Sinks still receive every universe on every frame (DMX needs continuous
refresh); `frameEnd(info)` exposes `info.dirty` / `info.dirtyCount` for future use.

### Output sinks

```ts
interface OutputSink {
  open(): Promise<void>;
  send(universe: number, data: Uint8Array): void; // data is a live view; copy to keep
  frameEnd?(info: FrameInfo): void;
  close(): Promise<void>; // graceful stop: send termination packets here
}
// sink module: export function createSinks(config: unknown, context: SinkContext)
//   : OutputSink[] | Promise<OutputSink[]>
```

The module is loaded with a dynamic `import()` **inside the worker**, so transports (sACN,
Art-Net, USB) live in other packages and the engine depends on none of them. The server's sink module (`apps/server/src/engine/sinks.ts`) adapts the sACN and Art-Net
transports from `@beacon/protocols`; the benchmark has its own (`bench/src/sink.ts`). Built-in modules:
`MEMORY_SINK_MODULE` (records frames, reports changes to the host as `'sink'` events) and
`NULL_SINK_MODULE`.

### Watchdog and hold frames

The worker increments a shared frame counter after each frame. The host checks it every
`min(watchdogTimeoutMs / 4, 250)` ms; if the worker exits, throws, fails to start, or the counter
does not advance for `watchdogTimeoutMs`, the host terminates it and spawns a replacement with
the mirrored state (test channels, intensity masks, GM, Blackout). Repeated start failures back
off exponentially (100 ms .. 5 s). The universe buffers are owned by the host, so the last frame
is held, not cleared.

`onHoldFrame(universes)` is called immediately when a failure is detected and then every
`holdFrameIntervalMs` (default one frame period) until the replacement is running. A future
fallback sender uses it to keep refreshing DMX. For a hung worker, the time before detection
(up to `watchdogTimeoutMs`) is not covered, because the host cannot know yet.

### Synthetic benchmark workload

`EngineConfig.syntheticLoad?: { fixturesPerUniverse, channelsPerFixture }` (default off) appends a
`syntheticLoad` stage after `encode` that, every frame and for every channel, crossfades between
two preallocated Float32 states with a cubic ease-in-out curve, adds a sine effect (per-fixture
phase offset) and writes a 16-bit encoded byte into the universe buffers. It approximates
fades plus effects on every channel (the worst case of M3 and M6) and exists only for
`bench/`. It overwrites output data, allocates nothing per frame, and rejects configurations
that do not fit a universe (`fixturesPerUniverse * channelsPerFixture <= 512`).

## Worker loading (source, built, tsx)

Worker threads do not run through Vitest's transform, and Node 24's built-in type stripping runs
`.ts` files but does **not** map the `./x.js` imports our NodeNext convention requires onto
`./x.ts`. `src/paths.ts` therefore picks the entry by looking at its own `import.meta.url`:

| Mode                                                | `import.meta.url` | Worker entry                                         |
| --------------------------------------------------- | ----------------- | ---------------------------------------------------- |
| Source (vitest, tsx, `--conditions=@beacon/source`) | `.ts`             | `src/worker-bootstrap.mjs` → `import('./worker.ts')` |
| Built (`dist`, plain `node`)                        | `.js`             | `dist/worker.js`                                     |

`worker-bootstrap.mjs` is plain JS (no transform needed): it installs a synchronous
`module.registerHooks` resolve hook that retries a relative `./x.js` specifier as `./x.ts` when
the former does not exist, then imports `worker.ts`, which Node strips types from natively. In
source mode the worker is started with `--conditions=@beacon/source` (so future `@beacon/*`
imports resolve to sources) and `--disable-warning=ExperimentalWarning`. Under `tsx` (not exercised in this
package's tests) the same bootstrap is used; the hook only acts when normal resolution fails.
The worker sources must stay within erasable TypeScript syntax (no enums, namespaces or
constructor parameter properties); `tsconfig.json` enforces this with `erasableSyntaxOnly`.

Tests cover both: everything runs in source mode under Vitest, and `test/built-smoke.test.ts`
compiles the package with `tsc` into a temp directory and runs a plain `node` script against the
output.

## Measured frame jitter

Linux, 32 cores, idle machine, built output, `NULL_SINK_MODULE`, 44 Hz, 10 s runs
(`node packages/engine/scripts/measure-jitter.mjs <universes> <seconds> <hz>`):

| Universes | frame compute p50 / p99 / max (ms) | jitter p99 / max (ms) |
| --------- | ---------------------------------- | --------------------- |
| 16        | 0.05 / 0.30 / 1.49                 | 0.25 / 0.98           |
| 64        | 0.17 / 0.60 / 2.17                 | 0.24 / 0.29           |
| 256       | 0.65 / 2.20 / 4.14                 | 0.27 / 1.81           |
| 512       | 1.32 / 4.73 / 9.09                 | 0.18 / 0.81           |

The coarse `setTimeout` alone gives p99 jitter ≈ 1.1 ms (max 2.4 ms); waking 1.5 ms early and
finishing with a `setImmediate` polling tail brings it to p99 ≈ 0.14 ms in isolation. The tail
costs a little CPU (at most 1.5 ms of polling per 22.7 ms frame). The SPEC target (16 universes,
p99 < 2 ms) is met with a wide margin on an idle machine; a loaded host will do worse, which is
why tests only assert generous bounds.

## Testing

`pnpm --filter @beacon/engine test` — pipeline units, scheduler (virtual clock plus a short real
run), in-process runtime (allocation checks), worker integration, watchdog (exit, throw, stall),
stats, and the built-mode smoke test (runs `tsc`, a few seconds).
