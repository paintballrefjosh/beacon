import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const packageRoot = fileURLToPath(new URL('..', import.meta.url));
const tscBin = fileURLToPath(new URL('../../../node_modules/typescript/bin/tsc', import.meta.url));
const dependencyBuilds = ['core', 'engine', 'protocols'].map((name) =>
  fileURLToPath(new URL(`../../../packages/${name}/dist/index.js`, import.meta.url)),
);
// Built mode needs the workspace dependencies' `dist` (the `default` export condition), which
// `pnpm build` produces. Without it there is nothing meaningful to test, so skip.
const dependenciesBuilt = dependencyBuilds.every((path) => existsSync(path));

let outDir = '';
afterAll(async () => {
  if (outDir) await rm(outDir, { recursive: true, force: true });
});

/**
 * Built mode: compile the server with `tsc` and run the real engine from plain JavaScript under
 * plain `node` (no TS loader, no `@beacon/source` condition). The engine worker then loads
 * `dist/worker.js` and the sink module `engine/sinks.js` with `@beacon/protocols` resolved
 * through its built `default` export. Needs `pnpm build` of the dependencies first.
 */
describe('built server (plain node)', () => {
  it.skipIf(!dependenciesBuilt)(
    'runs the real engine and sends sACN from compiled output',
    { timeout: 90_000 },
    async () => {
      // Inside the package so `@beacon/*` and `zod` resolve through apps/server/node_modules.
      outDir = await mkdtemp(join(packageRoot, '.built-smoke-'));
      await run(process.execPath, [tscBin, '-p', 'tsconfig.build.json', '--outDir', outDir], {
        cwd: packageRoot,
      });

      const realEngineUrl = pathToFileURL(join(outDir, 'engine', 'real-engine.js')).href;
      const script = join(outDir, 'smoke.mjs');
      await writeFile(
        script,
        `
        import { createSocket } from 'node:dgram';
        import { RealEngine, SINK_MODULE_URL } from ${JSON.stringify(realEngineUrl)};

        const received = { slot10: null, terminated: false };
        const socket = createSocket('udp4');
        socket.on('message', (msg) => {
          if (msg.length < 638) return;
          const options = msg[112];
          if (options & 0x40) received.terminated = true;
          else received.slot10 = msg[125 + 10];
        });
        await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));

        const engine = new RealEngine();
        await engine.start({
          frameRateHz: 44,
          universes: [{
            universe: 1, enabled: true, keepAlive: true,
            outputs: [{ protocol: 'sacn', mode: 'unicast', unicastAddresses: ['127.0.0.1'],
                        port: socket.address().port, priority: 100, sync: false, previewData: false }],
          }],
        });
        engine.setChannel(1, 10, 255);
        const deadline = Date.now() + 8000;
        while (received.slot10 !== 255 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        await engine.stop();
        await new Promise((r) => setTimeout(r, 100));
        socket.close();
        process.stdout.write(JSON.stringify({
          sinkModuleIsJs: SINK_MODULE_URL.pathname.endsWith('.js'),
          ...received,
        }));
        `,
      );

      const { stdout } = await run(process.execPath, [script], { timeout: 60_000 });
      expect(JSON.parse(stdout)).toEqual({ sinkModuleIsJs: true, slot10: 255, terminated: true });
    },
  );
});
