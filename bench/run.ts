import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_UNIVERSES, checkTargets, formatMarkdown, runBenchmark } from './src/benchmark.js';

/**
 * Engine benchmark (SPEC §5.6). Run it with `pnpm bench` from the repository root.
 *
 * It runs the engine (worker thread, real sACN unicast output to 127.0.0.1) at 16/64/256/512
 * universes with a synthetic fade + effect workload on every channel, then prints a Markdown
 * table and writes `bench/results/<date>-<host>.json`. It runs from TypeScript source through
 * `tsx` (the `@beacon/source` condition); the frame loop runs in a worker thread and is plain
 * JavaScript after loading, so this measures the same code as a built server.
 */

const USAGE = `Usage: pnpm bench [options]

  --seconds <n>       Seconds to measure per universe count (default 10)
  --quick             2 seconds per universe count
  --universes <list>  Comma-separated universe counts (default 16,64,256,512)
  --scenario <name>   'synthetic' (default: fade + sine on every channel) or 'playback'
                      (real program: moving heads + RGBW pars, 3 cuelists crossfading)
  --effects           'playback' scenario: every cue also runs effects (dimmer sine on all
                      fixtures, RGB chase on the pars, circle on the movers)
  --warmup <n>        Seconds to run before measuring (default 0, or 12 for 'playback')
  --fixtures <n>      Synthetic fixtures per universe (default 32)
  --channels <n>      Synthetic channels per fixture (default 16)
  --no-load           Disable the synthetic workload
  --no-output         Use the null sink (no network): frame time is compute only
  --receiver          Count packets on a loopback socket instead of dropping them
  --no-write          Do not write bench/results/*.json
  -h, --help          Show this help
`;

function positiveInt(raw: string, name: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a positive integer`);
  return value;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      seconds: { type: 'string' },
      quick: { type: 'boolean' },
      universes: { type: 'string' },
      scenario: { type: 'string' },
      warmup: { type: 'string' },
      effects: { type: 'boolean' },
      fixtures: { type: 'string' },
      channels: { type: 'string' },
      'no-load': { type: 'boolean' },
      'no-output': { type: 'boolean' },
      receiver: { type: 'boolean' },
      'no-write': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const seconds = values.seconds ? positiveInt(values.seconds, '--seconds') : values.quick ? 2 : 10;
  const universes = values.universes
    ? values.universes.split(',').map((v) => positiveInt(v.trim(), '--universes'))
    : [...DEFAULT_UNIVERSES];

  if (
    values.scenario !== undefined &&
    values.scenario !== 'synthetic' &&
    values.scenario !== 'playback'
  ) {
    throw new Error("--scenario must be 'synthetic' or 'playback'");
  }
  if (values.effects && values.scenario !== 'playback') {
    throw new Error('--effects needs --scenario playback');
  }
  const report = await runBenchmark({
    ...(values.scenario ? { scenario: values.scenario } : {}),
    universes,
    seconds,
    ...(values.effects ? { effects: true } : {}),
    ...(values.warmup ? { warmupSeconds: Number(values.warmup) } : {}),
    ...(values.fixtures ? { fixturesPerUniverse: positiveInt(values.fixtures, '--fixtures') } : {}),
    ...(values.channels ? { channelsPerFixture: positiveInt(values.channels, '--channels') } : {}),
    ...(values['no-load'] ? { noLoad: true } : {}),
    ...(values['no-output'] ? { noOutput: true } : {}),
    ...(values.receiver ? { receiver: true } : {}),
    log: (line) => process.stderr.write(`${line}\n`),
  });

  process.stdout.write(`\n${formatMarkdown(report)}\n`);

  if (!values['no-write']) {
    const dir = fileURLToPath(new URL('./results/', import.meta.url));
    mkdirSync(dir, { recursive: true });
    const stamp = report.meta.date.replace(/[:.]/g, '-').slice(0, 19);
    const host = hostname().replace(/[^A-Za-z0-9_-]/g, '_');
    const file = join(dir, `${stamp}-${host}.json`);
    writeFileSync(
      file,
      `${JSON.stringify({ ...report, targets: checkTargets(report) }, null, 2)}\n`,
    );
    process.stderr.write(`wrote ${file}\n`);
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
