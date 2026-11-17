# @beacon/bench

Engine benchmark (SPEC §5.6). It measures frame time and jitter of `@beacon/engine` at 16, 64,
256 and 512 universes, with a synthetic workload that approximates the worst case of later
milestones (a fade and a sine effect on every channel, 16-bit encoded) and **real sACN
encoding and sending**.

```sh
pnpm bench                       # 10 s per universe count (about a minute)
pnpm bench --quick               # 2 s per universe count
pnpm bench --seconds 30 --universes 16,64
pnpm bench --no-output           # null sink: frame time is compute only
pnpm bench --receiver            # count packets on a loopback socket instead of dropping them
pnpm bench --help
```

It prints a Markdown table and writes `bench/results/<date>-<host>.json` (pass `--no-write` to
skip). Each row reports frame time (average, p50, p99, max), frame start lateness ("jitter",
p99 and max), overruns, achieved frames per second, process CPU as a percentage of one core
(engine worker plus main thread) and sACN packets per second.

## What is measured

- The engine runs in its worker thread exactly as in the server. The sink module
  (`src/sink.ts`) sends sACN **unicast to 127.0.0.1** on the UDP discard port, so nothing needs
  to be listening (`--receiver` adds a counting socket). Frame time is pipeline plus synthetic
  workload plus the sink's `send` calls, as the engine's own statistics define it.
- The workload (`syntheticLoad` in `EngineConfig`, default off, benchmarks only) is 32 fixtures
  by 16 channels per universe, i.e. every channel of every universe. For each channel and frame
  it crossfades between two preallocated Float32 states with a cubic ease-in-out curve whose
  phase depends on the fixture, adds a sine effect with a per-fixture phase offset, and writes
  the result as one half of a 16-bit value. Nothing allocates per frame. See
  `packages/engine/src/synthetic-load.ts`.
- Numbers include the first second of each run (JIT warm-up), so `max` is pessimistic. The
  rolling frame-time window covers the last 512 frames (about 11.6 s at 44 Hz), which is the
  whole run at the default length.

## Source or built mode

`pnpm bench` runs from TypeScript source through `tsx` and the `@beacon/source` condition
(source mode). The frame loop itself runs in a worker thread that Node loads from `.ts` files
with its built-in type stripping; after loading it is the same JavaScript that a built server
runs, so the numbers are representative. Reports record the mode. Treat results from different
machines or load levels as incomparable: run on an otherwise idle host.

The SPEC targets (jitter p99 under 2 ms at 16 universes, frame compute under 5 ms at 64) are
printed under the table. `src/sink.ts` and everything it imports run inside the worker, so keep
them to erasable TypeScript syntax.

`pnpm --filter @beacon/bench test` runs a single 1-second, 16-universe smoke pass; the full
benchmark is not part of `pnpm test`.
