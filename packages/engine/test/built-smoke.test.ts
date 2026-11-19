import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const coreRoot = fileURLToPath(new URL('../../core', import.meta.url));
const tscBin = fileURLToPath(new URL('../../../node_modules/typescript/bin/tsc', import.meta.url));

let outDir = '';
afterAll(async () => {
  if (outDir) await rm(outDir, { recursive: true, force: true });
});

/**
 * Built mode: compile with `tsc` to a temp directory and run a plain `node` script against the
 * emitted JavaScript. This is the path the production server uses (no TS loader, no
 * bootstrap shim): the worker is `dist/worker.js`.
 */
describe('built output (plain node)', () => {
  it(
    'compiles and runs the engine in a worker with the memory sink',
    { timeout: 90_000 },
    async () => {
      // Inside the package so the emitted JavaScript resolves `@beacon/core` (the shared effect
      // evaluator is a runtime import of the worker).
      outDir = await mkdtemp(join(packageRoot, '.built-smoke-'));
      // The engine's type imports resolve to `@beacon/core`'s declarations (built mode).
      await run(process.execPath, [tscBin, '-p', 'tsconfig.build.json'], { cwd: coreRoot });
      await run(process.execPath, [tscBin, '-p', 'tsconfig.build.json', '--outDir', outDir], {
        cwd: packageRoot,
      });

      const script = join(outDir, 'smoke.mjs');
      const indexUrl = pathToFileURL(join(outDir, 'index.js')).href;
      await writeFile(
        script,
        `
      import { EngineHost, MEMORY_SINK_MODULE } from ${JSON.stringify(indexUrl)};
      const host = new EngineHost({ universeCount: 2, sinkModule: MEMORY_SINK_MODULE });
      const seen = [];
      host.on('sink', ({ payload }) => seen.push(payload));
      await host.start();
      host.setChannel(2, 3, 42);
      const deadline = Date.now() + 5000;
      while (host.getUniverse(2)[2] !== 42 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const value = host.getUniverse(2)[2];
      // Playback in built mode (the worker imports the evaluator from the built @beacon/core).
      host.loadProgram({
        version: 1,
        settings: { backTimeSec: null, snapAt: 0 },
        slots: [{ key: 'f/Dimmer', fixtureId: 'f', attribute: 'Dimmer', category: 'Intensity',
          universe: 1, address: 7, resolution: 8, default: 0, intensity: true, snap: false,
          invert: false, offset: 0, curve: 0, scaledBy: -1 }],
        cuelists: [{ id: 'L', number: 1, name: 'L', priority: 0, intensityMerge: 'HTP',
          unrecordedFixtures: 'release', releaseTimeSec: 1, wrap: false, masterLevel: 1,
          cues: [{ id: 'c1', number: '1', name: 'c1', slots: new Int32Array([0]),
            values: new Float32Array([1]),
            timing: { fadeInSec: 0, delayInSec: 0, fadeOutSec: 0, delayOutSec: 0, byCategory: {}, curve: 'linear' },
            trigger: { kind: 'go' }, link: null, markEnabled: true, effects: [] }] }],
      });
      host.go('L');
      while (host.getUniverse(1)[6] !== 255 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const playbackValue = host.getUniverse(1)[6];
      await host.stop();
      process.stdout.write(JSON.stringify({
        value,
        playbackValue,
        sourceMode: MEMORY_SINK_MODULE.pathname.endsWith('.ts'),
        closed: seen.some((m) => m.kind === 'memory-closed'),
        sinkSawValue: seen.some((m) => m.kind === 'memory-frame' && m.universes.some((u) => u.universe === 2 && u.data[2] === 42)),
      }));
      `,
      );

      const { stdout } = await run(process.execPath, [script], { timeout: 30_000 });
      expect(JSON.parse(stdout)).toEqual({
        value: 42,
        playbackValue: 255,
        sourceMode: false,
        closed: true,
        sinkSawValue: true,
      });
    },
  );
});
