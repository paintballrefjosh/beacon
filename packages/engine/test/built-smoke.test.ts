import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const packageRoot = fileURLToPath(new URL('..', import.meta.url));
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
      outDir = await mkdtemp(join(tmpdir(), 'beacon-engine-build-'));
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
      await host.stop();
      process.stdout.write(JSON.stringify({
        value,
        sourceMode: MEMORY_SINK_MODULE.pathname.endsWith('.ts'),
        closed: seen.some((m) => m.kind === 'memory-closed'),
        sinkSawValue: seen.some((m) => m.kind === 'memory-frame' && m.universes.some((u) => u.universe === 2 && u.data[2] === 42)),
      }));
      `,
      );

      const { stdout } = await run(process.execPath, [script], { timeout: 30_000 });
      expect(JSON.parse(stdout)).toEqual({
        value: 42,
        sourceMode: false,
        closed: true,
        sinkSawValue: true,
      });
    },
  );
});
