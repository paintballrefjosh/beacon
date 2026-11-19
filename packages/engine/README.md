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
│  watchdog (frame counter)     │◄───────────►│      Pipeline: defaults → cuelists → …   │
│  stats() / events             │             │        → encode → testLayer (dirty)      │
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

### Playback (M3)

The host takes a compiled `PlaybackProgram` (`@beacon/core`, produced by `compileProgram`:
slots plus cuelists of fully resolved cues as slot-index/value typed arrays) and plays it.

```ts
engine.loadProgram(program); // safe while running (see "Reloading")
engine.go('list-1'); // next cue (first when idle/released); back(), jump(id, cueIndex)
engine.release('list-1', 2); // fade intensity out over 2 s (default releaseTimeSec), then deactivate
engine.releaseAll();
engine.setCuelistMaster('list-1', 0.5); // scales that list's intensity before merging
engine.setProgrammer({ slots, values }, 0.5); // sparse; fades in; overrides cuelists
engine.clearProgrammer(1); // fades out
engine.setParked({ slots, values }); // replaces the parked set; empty = unpark all
engine.on('playback', ({ states, programVersion }) => ...); // CuelistRuntimeState[]
engine.on('cueEvent', ({ kind, cuelistId, cueId, at }) => ...); // started | completed | released
engine.on('slotBuffer', ({ slotCount }) => ...);
const slots = engine.getSlotValues(); // Float32Array | null, live, for `state:fixtures`
```

Commands are queued and applied **at the start of the next frame, with that frame's time** (the
scheduler's `scheduled` time, never `Date.now`), so a GO changes the DMX output on the very next
frame (zero fade) and tests drive the pipeline with a virtual clock (`pipeline.run(timeMs)`; see
`test/program-helper.ts`).

**Frame pipeline** (SPEC 5.1): normalized per-slot values inside `PlaybackEngine`
(`src/playback.ts`), then bytes.

`defaults → cuelists → programmer → parked → masters → virtualDimmer → outputTransform → encode → input → testLayer`

- `defaults`: slot defaults. Also where queued commands, follow/wait/link timers and release
  completions are processed for this frame.
- `cuelists`: active lists merged in ascending (priority, last manual GO/back/jump) order.
  Higher priority wins. At equal priority, intensity is HTP or LTP per cuelist
  (`intensityMerge`) and everything else is LTP (most recent activation wins). The cuelist
  master scales that list's intensity before the merge.
- `programmer`: overrides the cuelist result for the slots it holds; `setProgrammer` fades the
  override in, `clearProgrammer` fades it out (a blend, so it follows a moving cuelist). Discrete
  (snap) slots switch at the end of the fade.
- `parked`: absolute override (still scaled by the masters, which come next).
- `masters`: Grand Master x Blackout scale every intensity slot, virtual ones included. The
  result is copied to the shared slot buffer (see below).
- `virtualDimmer`: slots with `scaledBy` are multiplied by their virtual dimmer slot.
- `outputTransform`: per slot `value + offset` (the pan/tilt offset, `ProgramSlot.offset`, a
  normalized amount computed from `panOffsetDeg`/`tiltOffsetDeg` and the profile's pan/tilt
  range), clamp to 0..1, invert, then the dimmer curve (square = v^2, s-curve = smoothstep) for
  intensity slots. The offset therefore moves the axis in its own direction and an inverted
  axis is inverted last. The published slot values are before all of this.
- `encode`: 8/16/24-bit big-endian into the private `base` buffers; virtual slots (universe 0)
  and slots addressing outside the engine are skipped (the latter are reported once).
- `input`: external DMX merged with the encoded result, see "External input" below. Leaves
  `base` alone; selects the buffer `testLayer` commits.
- `testLayer`: **last**. Copies `base` (or the input layer's merged buffer) into the shared output and overlays the raw DMX test
  channels (`setChannel`), so a channel test wins over everything including Blackout. It also
  computes the per-universe dirty flags. Stages appended after it (the benchmark's synthetic
  load) write straight into the output.

`Pipeline.insertBefore(name, stage)` remains the extension point for FX.

The hot path does not allocate objects: universe views, the `FrameInfo` handed to sinks, the
stats ring buffers and all pipeline arrays are created once, and the playback arrays when a
program loads (re-created when the slot count changes). Tests assert that heap does not grow over
thousands of frames. (Node's own timer objects are the one per-frame allocation, and V8 boxes
fractional `performance.now()` doubles passed as call arguments, about 16 B per call.) When
nothing moves and nothing changed, the whole slot pipeline is skipped for the frame
(`computedLastFrame`), so an idle rig costs one pass over the output bytes. Playback state is
posted to the host on every transition and at most every 100 ms while something fades or a trigger
is pending.

**Dirty tracking:** `testLayer` compares each universe with the previous frame and sets
`dirty[u - 1]`. Sinks still receive every universe on every frame (DMX needs continuous
refresh); `frameEnd(info)` exposes `info.dirty` / `info.dirtyCount` for future use.

**Cue transitions.** Per slot: from = the cuelist's current value, to = the cue value. Intensity
going up uses fade-in/delay-in, going down fade-out/delay-out; other categories use
`byCategory[category]` or fade-in/delay-in (a `byCategory.Intensity` override is ignored).
Curves: linear, ease (smoothstep), snap (jumps at the end of the delay). Discrete slots
(`snap: true`) jump at the end of the delay (`snapAt` 0) or at `snapAt` of the fade. Slots that do
not change still count towards the cue's nominal completion time. Slots that share timing share a
_transition group_, so a frame does one progress calculation per group plus an add/multiply per
slot. Group ids are static per timing key (selector x discrete), which is what lets a cue that
sets every slot of its cuelist be rebased in bulk: when the previous transition has finished,
a GO swaps the cuelist's `from`/`to` arrays (the old targets are the new start values), copies
the cue's values (kept in the cuelist's local slot order) into `to` and assigns the non-intensity
groups by range; only intensity slots (fade direction depends on the values) and mark presets
still in flight are handled per slot. Anything else (first GO, GO mid-fade, partial cues, release
leftovers) takes the per-slot path with identical results (`PlaybackOptions.fastRebase: false`
forces it, and a test compares the two on randomised scenarios).

- A slot the cuelist does not hold yet starts from the value of the stack below (what is
  visible), except HTP intensity, which starts from 0.
- **Unrecorded slots** (held by the cuelist, not set by the new cue): `release` fades intensity
  to 0 with the cue's fade-out timing and then **drops the cuelist's claim**, so lower layers or
  the slot default show again; non-intensity values are held until the end of their fade and
  then the claim is dropped. `hold` freezes the slot at its current value.
- **Release**: intensity fades to 0 over `releaseTimeSec`, non-intensity is held, and at the end
  all claims are removed and the list is idle (`activeCueIndex -1`, next GO fires cue 0). A
  `released` cue event is emitted when the release finishes. GO during a release re-activates the
  list from the current values.
- **Back**: the previous cue, with the program's `backTimeSec` for all categories when set, else
  that cue's own timing; wraps from the first cue when `wrap`. At the end of the list GO does
  nothing unless `wrap`.
- **Triggers**: the next cue's `follow` fires `waitSec` after the current cue's transition
  completes, `wait` fires `waitSec` after it starts; chains run through at their exact scheduled
  times (at most 64 automatic cues per cuelist per frame). A `link` fires at completion, taking
  `loopCount` jumps (null = forever) before continuing normally; while a link is pending the
  next cue's follow/wait is not armed.
- **Mark / move-in-black**: when a cue completes, for each fixture that is dark in this cuelist
  (every intensity slot it claims is 0) and that the cuelist controls (it claims an intensity
  slot of the fixture, or the next cue sets one), the next cue's non-intensity values are preset
  using that cue's per-category fade (without its delay), if the next cue has `markEnabled`. A
  colour-only cuelist never moves fixtures it does not light.

**Loading cost.** `loadProgram` does the heavy work when the message arrives (between frames):
the per-slot tables, all arrays at the program's size, and a fresh runtime with per-cue lookups
(local slot order, cue values in local order, per-fixture lists for marks) for every cuelist.
The frame that applies the program only swaps these in and carries the programmer, parked values
and active cuelists over, so the frame after a load costs a few milliseconds instead of 40-75
(64 universes: the handler takes about 10 ms warm and 25-55 ms for a first or cold load, the
applying frame 2-10 ms). The handler time is a stall of the worker's event loop (frame start
lateness), not frame time. `EngineRuntime` also runs a one-off JIT warm-up on a small synthetic
show (`warmUpPlayback`, about 30 ms at worker start, before the first frame) so that the stages,
cue transitions and program preparation are already optimized when the real program arrives.

**Reloading** (`loadProgram` while running). Cuelists are matched by id: an active list stays on
the same cue **id** (if it was deleted, it stays at the nearest index and the engine reports a
non-fatal error); the active cue's values **snap** to the new targets (no fade), claims for
slots the new cue does not set are dropped (kept for `hold` lists), pending follow/wait timers
restart from "now", and cuelist masters are kept. The programmer and parked values already held
are remapped by slot key (dropped if the slot is gone). Messages are applied in order, so
`setProgrammer`/`setParked` sent after `loadProgram` refer to the _new_ program's slot indexes;
the host's restart mirror is remapped by key too, so callers need not resend after a load.

**Slot buffer** (`getSlotValues()`): the worker allocates a new `SharedArrayBuffer`
(`slotCount` floats) for every loaded program and announces it with a `slotBuffer` message; the
host exposes it as a `Float32Array` and emits `'slotBuffer'`. Values are normalized 0..1, after
the masters and **before** the virtual dimmer, curves and encoding. It is updated on every frame
that computes and keeps its last values while the worker restarts; re-read `getSlotValues()`
after `'slotBuffer'`.

**Worker restart.** The host mirrors the program, the Grand Master/Blackout, cuelist masters,
the programmer and the parked values, and keeps the last `playback` states the worker reported
(at most ~100 ms old). A replacement worker reloads the program, puts every cuelist that was
active on its last reported cue **without fading** (a fade in flight snaps to its target; pending
follow/wait timers restart from "now"; no cue events), re-applies masters, and sets the
programmer (no fade) and parked values. Equal-priority LTP precedence between lists falls back to
program order after a restart.

**M1 `setIntensityMask` was removed.** Raw-channel Grand Master was a placeholder for "masks
arrive with the patch"; with slots, GM/Blackout scale slot intensity, and the test layer is a raw
byte override that is deliberately not scaled (a channel test must win over everything).

### Effects and tempo (M6)

Cues carry compiled `ProgramEffect`s (`cue.effects`, see `@beacon/core`); the value maths
(waveforms, position shapes, chases, relative/absolute modes, fade level) lives in
`@beacon/core` `fx-eval` and is shared with the web preview. The engine adds _when_ an effect
runs (`src/effects.ts`) and the global tempo (`src/tempo.ts`).

- **Where they run.** Effects run inside the cuelist's layer, before that list is merged: the
  effect output is scaled by the cuelist master (intensity slots) and merged HTP/LTP by the
  list's priority like any cue value. Effects stack in the order of the cue's effect array.
  A slot an effect drives that the cue does not set is driven on top of what the lists below
  show (intensity effects start from 0). Effects keep the frame loop computing (no idle skip).
- **Continuity.** An effect is identified by `ProgramEffect.id`. When the next cue has an
  effect with the same id it keeps running (no phase reset); if its rate changed, the start
  time is re-anchored so the phase does not jump. An id that is gone fades out over its
  `fadeOutSec` (or the cue's fade-out time when 0); a new id fades in over `fadeInSec` (or the
  cue's fade-in time when 0). A fade-out that is interrupted turns around from its current
  level. The fade level blends linearly from the underlying value toward the effect.
- **Release.** `release`/`releaseAll` fade the list's effects out over the release time; a
  list snapping off (time 0) stops them at once.
- **Programmer effects.** `setProgrammerEffects(effects)` (host) / `setProgrammerEffects`
  message replaces the set (same ids continue). They run after the programmer values, in place
  on the programmer layer (the base is the programmer's value, or the cuelist value for a slot
  the programmer does not hold). Slot indexes bind to the loaded program and are remapped by
  slot key on `loadProgram`. Their fades use their own `fadeInSec`/`fadeOutSec` only (0 = at once).
- **Reload.** `loadProgram` carries running effects over by id (definitions replaced by the
  new program's, entries whose slot is gone dropped).
- **Tempo.** One global clock (`TempoClock`): a beat counter integrated each frame from the
  BPM, so a BPM change never jumps the phase. `tempo`-mode effects use `beats * multiplier` and
  are therefore locked to the beat grid regardless of when they started; `hz` effects use time
  since they started. `setTempo(bpm)` clamps to 1..999. `tap(at?)` is tap tempo: the mean of the
  last 8 intervals (a gap over 3 s starts a new series), and the beat counter is re-anchored to
  the nearest whole beat so a tap lands "on the beat" without a phase jump of more than half a
  beat. `getTempo()` returns `{ bpm, beatPhase }`; the same pair is on every `playback` event
  (every tempo change, and at most 10 Hz while anything moves). The host mirrors the tempo and
  programmer effects, so a restarted worker comes back with both.
- **Zero allocation.** The evaluator works on preallocated typed arrays in bulk loops, and the
  frame loop hands it the elapsed cycles and fade level in a typed array (`applyEffectArgs`)
  instead of as call arguments (V8 boxes a fractional number passed to a call it does not
  inline: 16 B per argument per effect per frame). The allocation test in
  `test/effects-alloc.test.ts` guards the per-frame budget (under 64 B a frame in total, about
  23 B today, none of it per effect).
- **Cost.** `sine` and `circle` read a 1024-point sine table with linear interpolation instead
  of calling `Math.cos`/`Math.sin` (about 20 ns each, 25 ns of a 30 ns entry); the error is below
  5e-6, under a 16-bit DMX step. Generator and blend run as one loop for those two, and chase
  entries that share a phase (the R, G, B of one fixture) share the position-in-cycle work. At 64
  universes with three cuelists each running a dimmer sine, RGB chase and a circle (about 60,000
  entries a frame) the effects take about 0.9 ms hot. The remaining cost of the frame is
  memory-bound passes over the slot arrays.
- **Worker start.** The worker imports `@beacon/core/fx-eval` (a subpath export that only
  needs `types.ts` for type imports, erased at runtime) and not the `@beacon/core` index, which
  would load zod and uuid (about 330 ms of worker start in source mode, and on every watchdog
  restart). Keep runtime imports from `@beacon/core` in this package on that subpath; type
  imports from the index are free.

### External input (M7)

SPEC 8.2: an existing console (sACN, Art-Net or a USB DMX widget) feeds Beacon as a merge
source.

```ts
const engine = new EngineHost({ universeCount: 16, input: { timeoutMs: 5000 } });
engine.setInput('console-1', 3, slots512, { mode: 'htp' }); // call for every received frame
engine.setInput('desk', 1, slots, { mode: 'priority', priority: 150, applyMasters: 'intensity' });
engine.clearInput('console-1'); // all its universes (or pass the universe)
engine.getInputUniverse('console-1', 3); // 512-slot read-only view, null when gone: visualization/triggers
engine.on('input', (e) => ...); // { kind: 'active' | 'lost', sourceId, universe }
```

A source is a `(sourceId, universe)` pair; `data` is 1..512 slots (slot 1 first) and is copied.
The host mirrors the latest data (for `getInputUniverse`, and to re-apply live sources after a
worker restart) and posts it to the worker as a 512-byte message; the worker copies it into a
preallocated entry. The frame loop itself (`InputLayer.run`) allocates nothing; entries are
allocated the first time a pair is seen and pooled afterwards.

**Where it merges.** After `encode`, before `testLayer`. The feed is raw bytes, so it merges with
Beacon's _encoded_ output (cuelists, programmer, parked, masters, curves, 16-bit encoding all
already applied), not with slot values. `base` is only recomputed when something moves, so it is
never edited in place: while any source is active the merged frame is built in a second buffer
that `testLayer` commits. Raw DMX test channels still win over everything.

**Merge modes** (per source, applied in ascending priority order, oldest first on ties):

- `htp`: per channel, `max(Beacon, input)`.
- `ltp`: per channel, whoever changed last. A Beacon change (fade, GO) takes the channel back;
  the console moving a fader takes it again. A source's first frame counts as changed only for
  non-zero channels, so a console sitting at zero does not black out Beacon.
- `priority` (0..200, default 100): compared with `input.beaconPriority` (default 100, like
  sACN). Higher replaces Beacon on the channels the source covers, lower is ignored, equal merges HTP.

Channels past the end of a short frame are untouched.

**Masters.** An external console has its own faders, so Grand Master and Blackout do **not**
scale the feed by default. `applyMasters` (layer default in `EngineConfig.input`, overridable per
source) is `'none'`, `'intensity'` (scale the channels Beacon's patch knows as intensity, the
coarse byte of 16-bit dimmers) or `'all'` (every channel the source covers: for a plain dimmer
rig only).

**Loss.** No data for `timeoutMs` (default 5000, per source overridable) releases the source:
`release: 'snap'` removes it at once, `'fade'` fades it out over `fadeMs` (the merged value
blends back to Beacon's). Data arriving during the fade restores the source. The `'input'`
event reports `active` and `lost`. The receivers in `@beacon/protocols` (`SacnInput`,
`ArtNetReceiver`) emit merged per-universe frames to pass to `setInput`, and `ThresholdTrigger`
turns channel levels into commands (hysteresis).

### Output sinks

```ts
interface OutputSink {
  open(): Promise<void>;
  send(universe: number, data: Uint8Array): void; // data is a live view; copy to keep
  frameEnd?(info: FrameInfo): void;
  onCommand?(payload: unknown): void; // EngineHost.sendSinkCommand(payload); answer via context.emit
  close(): Promise<void>; // graceful stop: send termination packets here
}
// sink module: export function createSinks(config: unknown, context: SinkContext)
//   : OutputSink[] | Promise<OutputSink[]>
```

The module is loaded with a dynamic `import()` **inside the worker**, so transports (sACN,
Art-Net, USB) live in other packages and the engine depends on none of them. The server's sink module (`apps/server/src/engine/sinks.ts`) adapts the sACN and Art-Net
transports from `@beacon/protocols`; the benchmark has its own (`bench/src/sink.ts`). Built-in modules:
`EngineHost.sendSinkCommand(payload)` delivers an opaque command to every sink's `onCommand`
(between frames); the sink answers with `context.emit`, which surfaces as a `'sink'` event. The
Enttec sink uses it to run RDM transactions on a widget the worker owns.
`MEMORY_SINK_MODULE` (records frames, reports changes to the host as `'sink'` events) and
`NULL_SINK_MODULE`.

### Watchdog and hold frames

The worker increments a shared frame counter after each frame. The host checks it every
`min(watchdogTimeoutMs / 4, 250)` ms; if the worker exits, throws, fails to start, or the counter
does not advance for `watchdogTimeoutMs`, the host terminates it and spawns a replacement with
the mirrored state (test channels, GM, Blackout and the playback state below). Repeated start failures back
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

**Idle CPU states and p99.** On a shared or power-managed host, work that starts after the core
has been idle for more than about 5 ms can run 2 to 2.5 times slower (a low P-state that takes
several ms of load to leave). A frame loop that computes 2 ms every 22.7 ms hits this in 10 to
25 % of frames: the same 64-universe frame measures 2.2 ms back to back and 5 to 6 ms paced. A
fixed 2 ms compute loop shows the same bimodal 1.9 / 4.7 ms after sleeps, so it is the CPU, not
the code or cold caches (flushing 48 MB of cache before each frame changes nothing). Longer
polling tails (up to 5 ms) and periodic keep-alive wakeups did not help measurably; only
spinning for most of the frame does, which is not worth a core. Frame compute is therefore
what to minimise: p99 on such a host is about 2.4 times the hot frame time.

## Testing

`pnpm --filter @beacon/engine test` — pipeline units, playback (`test/playback.test.ts`: fades,
merge, programmer/parked, masters, release, back/jump/wrap, triggers, link, mark, reload, restore,
all on a virtual clock), scheduler (virtual clock plus a short real
run), in-process runtime (allocation checks), worker integration, watchdog (exit, throw, stall),
stats, host playback integration (GO within 1-2 frames through the worker and `MemorySink`), and
the built-mode smoke test (runs `tsc` for `@beacon/core` and the engine, a few seconds).
