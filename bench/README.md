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
pnpm bench --scenario playback   # real cuelist playback (3 crossfading cuelists) instead of the synthetic load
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
- `--scenario playback` replaces the synthetic load with the real playback pipeline: a compiled
  program (24 moving heads of 9 slots plus 62 RGBW pars with a virtual dimmer per universe, 526
  slots, about 33,700 at 64 universes) and three looping cuelists crossfading the whole rig at
  once (`src/playback-scenario.ts`: A 3 s, B 4 s with 6 s moves, C a higher-priority LTP list
  of head positions and colours). The program is loaded and GO is sent to each list before
  measuring; a 12 s warm-up (`--warmup`) keeps the program load and JIT out of the rolling
  window, so `max` still shows them. Frame time is the full pipeline (defaults, cuelists,
  programmer, parked, masters, virtual dimmer, transform, encode, test layer) plus the sink.
- `--scenario playback --effects` additionally gives every cue of every list effects that
  continue across GO (same ids): a sine on every dimmer, a tempo-locked RGB colour chase on the pars,
  and a pan/tilt circle on every moving head (about 20,000 effect
  entries at 64 universes, all running at once on top of the crossfades). The target for 64
  universes is p99 < 5 ms. Effect evaluation is a share of the frame, so on a busy or
  frequency-scaling machine the p99 of this scenario varies more between runs than the plain
  playback one; compare against a run without `--effects` taken at the same time.
- Numbers include the first second of each run (JIT warm-up), so `max` is pessimistic. The
  rolling frame-time window covers the last 512 frames (about 11.6 s at 44 Hz), which is the
  whole run at the default length.

## Profiling cue transitions

`pnpm --filter @beacon/bench profile 64 60` drives the same playback scenario in-process (no
worker, no sink, virtual 44 Hz clock) and prints the `loadProgram()` call and load-frame times, the
first GO frame, the steady frames and the frames in which a cue started. The p99 of the playback
scenario comes from those transition frames (a GO rebases every claimed slot, about 33,700 at 64
universes, and cues of different lists coincide), so look there first. Run
`node --cpu-prof --conditions=@beacon/source --import tsx src/profile-playback.ts` from `bench/`
for a CPU profile.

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
