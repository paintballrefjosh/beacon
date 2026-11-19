import { Pipeline } from '@beacon/engine';
import { buildPlaybackProgram } from './playback-scenario.js';

/**
 * In-process playback frame profiler (no worker, no sink). Drives the Pipeline with a virtual
 * clock at 44 Hz and reports the program-load frame, the first GO frame, the steady frames and
 * the frames in which a cue started (a transition frame rebases every claimed slot).
 *
 *   pnpm --filter @beacon/bench profile 64 60 [effects]
 *
 * For a CPU profile run `node --cpu-prof --conditions=@beacon/source --import tsx src/profile-playback.ts`
 * from `bench/` and open the `.cpuprofile` in Chrome DevTools.
 */
const universes = Number(process.argv[2] ?? 64);
const seconds = Number(process.argv[3] ?? 30);
const frameMs = 1000 / 44;

let started = 0;
const pipeline = new Pipeline(universes, undefined, {
  onCueEvent: (event) => {
    if (event.kind === 'started') started++;
  },
});
const pb = pipeline.state.playback;
const program = buildPlaybackProgram(universes, { effects: process.argv[4] === 'effects' });

let t = 1000;
let a = performance.now();
pb.loadProgram(program);
pipeline.run(t);
const loadFrame = performance.now() - a;
for (const id of ['A', 'B', 'C']) pb.go(id);
a = performance.now();
t += frameMs;
pipeline.run(t);
const goFrame = performance.now() - a;

const all: number[] = [];
const trans: number[] = [];
const frames = Math.round(seconds * 44);
for (let i = 0; i < frames; i++) {
  t += frameMs;
  const before = started;
  a = performance.now();
  pipeline.run(t);
  const d = performance.now() - a;
  if (i < 100) continue; // warm-up
  all.push(d);
  if (started !== before) trans.push(d);
}
const q = (arr: number[], p: number): number => {
  const s = [...arr].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? 0;
};
const f = (x: number): string => x.toFixed(3);
const transSet = new Set(trans);
const steady = all.filter((x) => !transSet.has(x));
console.log(
  `universes ${universes}: load frame ${f(loadFrame)} ms, first GO frame ${f(goFrame)} ms`,
);
console.log(
  `all frames (${all.length}): p50 ${f(q(all, 0.5))} p99 ${f(q(all, 0.99))} max ${f(Math.max(...all))}`,
);
console.log(
  `transition frames (${trans.length}): p50 ${f(q(trans, 0.5))} max ${f(Math.max(0, ...trans))}`,
);
console.log(`steady (${steady.length}): p50 ${f(q(steady, 0.5))} p99 ${f(q(steady, 0.99))}`);
