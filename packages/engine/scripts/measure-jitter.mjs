// Measures frame jitter of the built engine.
//
//   pnpm --filter @beacon/engine build
//   node packages/engine/scripts/measure-jitter.mjs [universes=16] [seconds=10] [hz=44]
//
// Prints one JSON line with the host-side stats (p99/max jitter and frame compute time).
import process from 'node:process';
import { setTimeout } from 'node:timers/promises';
import { EngineHost, NULL_SINK_MODULE } from '../dist/index.js';

const universeCount = Number(process.argv[2] ?? 16);
const seconds = Number(process.argv[3] ?? 10);
const frameRateHz = Number(process.argv[4] ?? 44);

const host = new EngineHost({ universeCount, frameRateHz, sinkModule: NULL_SINK_MODULE });
await host.start();
host.setChannel(1, 1, 255);
await setTimeout(seconds * 1000);
const stats = host.stats();
await host.stop();
process.stdout.write(`${JSON.stringify({ universeCount, seconds, frameRateHz, ...stats })}\n`);
