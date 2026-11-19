import { createSocket } from 'node:dgram';
import type { Socket } from 'node:dgram';
import { arch, cpus, hostname, platform, release, totalmem } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { EngineHost, IS_SOURCE_MODE, NULL_SINK_MODULE } from '@beacon/engine';
import type { EngineStats, SyntheticLoadConfig } from '@beacon/engine';
import {
  SCENARIO_CUELISTS,
  SLOTS_PER_UNIVERSE,
  buildPlaybackProgram,
} from './playback-scenario.js';
import type { BenchSinkConfig, BenchSinkStats } from './sink.js';

/** The sink module run inside the engine worker (TypeScript in source mode, JS when built). */
export const SINK_MODULE = new URL(
  import.meta.url.endsWith('.ts') ? './sink.ts' : './sink.js',
  import.meta.url,
);

/** UDP "discard" service port: nothing listens, packets are simply dropped by the kernel. */
export const DISCARD_PORT = 9;

export const DEFAULT_UNIVERSES = [16, 64, 256, 512] as const;

/**
 * `synthetic`: the engine's synthetic per-channel fade + sine workload (worst case, 100 % of
 * the channels). `playback`: a real compiled program of moving heads and RGBW pars with three
 * cuelists crossfading the whole rig at once (the real playback pipeline, see
 * `playback-scenario.ts`).
 */
export type BenchScenario = 'synthetic' | 'playback';

export interface BenchOptions {
  /** Which workload to run (default `synthetic`). */
  scenario?: BenchScenario;
  /**
   * Seconds to run before measuring (default 0 for `synthetic`, 12 for `playback`). The frame
   * statistics are a rolling window of the last 512 frames (11.6 s at 44 Hz), so a warm-up of
   * at least that long keeps the one-off program load and the cold JIT out of p99; `max`
   * still includes them.
   */
  warmupSeconds?: number;
  /** Universe counts to measure, in order. */
  universes: readonly number[];
  /** Measurement time per universe count (after the engine is up). */
  seconds: number;
  frameRateHz?: number;
  /** Synthetic workload shape; default 32 fixtures x 16 channels = full universes. */
  fixturesPerUniverse?: number;
  channelsPerFixture?: number;
  /**
   * `playback` scenario only: every cue also carries effects (a dimmer sine across the rig, a
   * tempo-locked RGB chase on the pars, a circle on every mover; see `buildEffects`).
   */
  effects?: boolean;
  /** Disable the synthetic workload (measure only the framework + sACN output). */
  noLoad?: boolean;
  /** Use the engine's null sink instead of sACN: isolates frame compute from network sends. */
  noOutput?: boolean;
  /** Count the packets arriving on a loopback socket instead of letting the kernel drop them. */
  receiver?: boolean;
  /** Called with a one-line status before and after each pass. */
  log?: (line: string) => void;
}

export interface BenchRow {
  universes: number;
  channels: number;
  /** Seconds actually measured. */
  seconds: number;
  frames: number;
  /** Achieved frames per second over the measured window. */
  fps: number;
  frameMs: { avg: number; p50: number; p99: number; max: number };
  jitterMs: { p99: number; max: number };
  overruns: number;
  restarts: number;
  /** Process CPU (engine worker + main thread) as a percentage of one core. */
  cpuPercent: number;
  /** sACN packets handed to the OS per second. */
  packetsPerSec: number;
  sendErrors: number;
  /** Packets that arrived at the loopback receiver (only with `receiver`). */
  received: number | null;
}

export interface BenchReport {
  meta: {
    date: string;
    host: string;
    node: string;
    platform: string;
    arch: string;
    cpu: string;
    cpuCount: number;
    memoryGiB: number;
    /** `source` = TypeScript run through the `@beacon/source` condition; `built` = compiled. */
    mode: 'source' | 'built';
    seconds: number;
    frameRateHz: number;
    scenario: BenchScenario;
    workload: SyntheticLoadConfig | null;
    /** Playback scenario shape (only for `scenario: 'playback'`). */
    playback: { slotsPerUniverse: number; cuelists: number; effects: boolean } | null;
    receiver: boolean;
    /** True when the null sink was used (no network output). */
    noOutput: boolean;
  };
  rows: BenchRow[];
}

const round = (value: number, digits = 3): number => {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
};

async function openReceiver(): Promise<{ socket: Socket; port: number; received: () => number }> {
  const socket = createSocket({ type: 'udp4' });
  let received = 0;
  socket.on('message', () => {
    received++;
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, '127.0.0.1', resolve);
  });
  // A big buffer so bursts of a few hundred universes are not dropped by the kernel.
  try {
    socket.setRecvBufferSize(8 * 1024 * 1024);
  } catch {
    // Not fatal: the OS may cap the size.
  }
  return { socket, port: socket.address().port, received: () => received };
}

/** The next `stats` event of a host, or its current statistics after 3 s. */
function nextStats(host: EngineHost): Promise<EngineStats> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      off();
      resolve(host.stats());
    }, 3000);
    const off = host.on('stats', (stats) => {
      clearTimeout(timer);
      off();
      resolve(stats);
    });
  });
}

/** Measure one universe count. */
export async function measure(
  universes: number,
  options: BenchOptions,
): Promise<{ row: BenchRow; workload: SyntheticLoadConfig | null }> {
  const frameRateHz = options.frameRateHz ?? 44;
  const scenario = options.scenario ?? 'synthetic';
  const workload: SyntheticLoadConfig | null =
    options.noLoad || scenario === 'playback'
      ? null
      : {
          fixturesPerUniverse: options.fixturesPerUniverse ?? 32,
          channelsPerFixture: options.channelsPerFixture ?? 16,
        };
  const receiver = options.receiver ? await openReceiver() : null;
  const sinkConfig: BenchSinkConfig = { universes, port: receiver?.port ?? DISCARD_PORT };

  const host = new EngineHost({
    universeCount: universes,
    frameRateHz,
    sinkModule: options.noOutput ? NULL_SINK_MODULE : SINK_MODULE,
    sinkConfig,
    ...(workload ? { syntheticLoad: workload } : {}),
  });
  const reports: { at: number; packetsSent: number; errors: number }[] = [];
  let final: BenchSinkStats | null = null;
  // The worker publishes its frame statistics about once per second; use the latest of those.
  let latestStats: EngineStats | null = null;
  host.on('stats', (stats) => {
    latestStats = stats;
  });
  host.on('sink', ({ payload }) => {
    const message = payload as BenchSinkStats;
    if (message.kind !== 'bench-sink') return;
    if (message.final) final = message;
    else reports.push({ at: performance.now(), ...message });
  });

  try {
    await host.start();
    if (scenario === 'playback' && !options.noLoad) {
      host.loadProgram(buildPlaybackProgram(universes, { effects: options.effects ?? false }));
      if (options.effects) host.setTempo(120);
      for (const id of SCENARIO_CUELISTS) host.go(id);
    }
    const warmup = options.warmupSeconds ?? (scenario === 'playback' ? 12 : 0);
    if (warmup > 0) await sleep(warmup * 1000);
    const cpuBefore = process.cpuUsage();
    const startedAt = performance.now();
    const framesBefore = host.frameCount;
    const receivedBefore = receiver?.received() ?? 0;

    await sleep(options.seconds * 1000);

    const elapsedMs = performance.now() - startedAt;
    const cpu = process.cpuUsage(cpuBefore);
    const frames = host.frameCount - framesBefore;
    const received = receiver ? receiver.received() - receivedBefore : null;
    // Very short runs may end before the first statistics event: wait for it.
    const stats = (latestStats as EngineStats | null) ?? (await nextStats(host));
    await host.stop();

    // Packet rate from the sink's own once-per-second reports (excludes the termination
    // packets sent on close); fall back to the final counter for very short runs.
    const first = reports[0];
    const last = reports[reports.length - 1];
    const finalReport = final as BenchSinkStats | null;
    let packetsPerSec = 0;
    if (first && last && last.at > first.at) {
      packetsPerSec = (last.packetsSent - first.packetsSent) / ((last.at - first.at) / 1000);
    } else if (finalReport) {
      packetsPerSec = Math.max(0, finalReport.packetsSent - 3 * universes) / (elapsedMs / 1000);
    }
    const sendErrors = finalReport?.errors ?? last?.errors ?? 0;

    const row: BenchRow = {
      universes,
      channels: universes * 512,
      seconds: round(elapsedMs / 1000, 2),
      frames,
      fps: round(frames / (elapsedMs / 1000), 2),
      frameMs: {
        avg: round(stats.avgFrameMs),
        p50: round(stats.p50FrameMs),
        p99: round(stats.p99FrameMs),
        max: round(stats.maxFrameMs),
      },
      jitterMs: { p99: round(stats.p99JitterMs), max: round(stats.maxJitterMs) },
      overruns: stats.overruns,
      restarts: stats.restarts,
      cpuPercent: round(((cpu.user + cpu.system) / 1000 / elapsedMs) * 100, 1),
      packetsPerSec: Math.round(packetsPerSec),
      sendErrors,
      received,
    };
    return { row, workload };
  } finally {
    await host.stop();
    if (receiver) {
      await new Promise<void>((resolve) => receiver.socket.close(() => resolve()));
    }
  }
}

/** Run every requested universe count and describe the machine. */
export async function runBenchmark(options: BenchOptions): Promise<BenchReport> {
  const log = options.log ?? (() => undefined);
  const rows: BenchRow[] = [];
  let workload: SyntheticLoadConfig | null = null;
  for (const universes of options.universes) {
    log(`measuring ${universes} universes for ${options.seconds} s ...`);
    const result = await measure(universes, options);
    workload = result.workload;
    rows.push(result.row);
    log(
      `  ${universes} universes: frame p99 ${result.row.frameMs.p99} ms, ` +
        `jitter p99 ${result.row.jitterMs.p99} ms, cpu ${result.row.cpuPercent}%`,
    );
  }
  const cpu = cpus();
  return {
    meta: {
      date: new Date().toISOString(),
      host: hostname(),
      node: process.version,
      platform: `${platform()} ${release()}`,
      arch: arch(),
      cpu: cpu[0]?.model.trim() ?? 'unknown',
      cpuCount: cpu.length,
      memoryGiB: round(totalmem() / 1024 ** 3, 1),
      mode: IS_SOURCE_MODE ? 'source' : 'built',
      seconds: options.seconds,
      frameRateHz: options.frameRateHz ?? 44,
      scenario: options.scenario ?? 'synthetic',
      workload,
      playback:
        (options.scenario ?? 'synthetic') === 'playback' && !options.noLoad
          ? {
              slotsPerUniverse: SLOTS_PER_UNIVERSE,
              cuelists: SCENARIO_CUELISTS.length,
              effects: options.effects ?? false,
            }
          : null,
      receiver: options.receiver ?? false,
      noOutput: options.noOutput ?? false,
    },
    rows,
  };
}

/** SPEC §5.6 targets that a report can be checked against. */
export function checkTargets(report: BenchReport): { name: string; ok: boolean; value: string }[] {
  const out: { name: string; ok: boolean; value: string }[] = [];
  // The targets are defined for a workload that fades everything (synthetic or playback).
  if (!report.meta.workload && !report.meta.playback) return out;
  const row16 = report.rows.find((r) => r.universes === 16);
  if (row16) {
    out.push({
      name: 'Frame jitter, 16 universes, p99 < 2 ms',
      ok: row16.jitterMs.p99 < 2,
      value: `${row16.jitterMs.p99} ms`,
    });
  }
  const row64 = report.rows.find((r) => r.universes === 64);
  if (row64) {
    out.push({
      name: `${report.meta.noOutput ? 'Frame compute' : 'Frame time including the sACN send'}, 64 universes, everything fading, p99 < 5 ms`,
      ok: row64.frameMs.p99 < 5,
      value: `${row64.frameMs.p99} ms`,
    });
  }
  return out;
}

/** Render a report as Markdown (what `pnpm bench` prints). */
export function formatMarkdown(report: BenchReport): string {
  const { meta } = report;
  const load = meta.playback
    ? `playback program: ${meta.playback.slotsPerUniverse} slots per universe (24 moving heads + 62 RGBW pars), ${meta.playback.cuelists} cuelists crossfading the whole rig continuously${meta.playback.effects ? ', every cue running a dimmer sine on all fixtures, a tempo-locked RGB chase on the pars and a circle on every mover (all three on each cuelist)' : ''}`
    : meta.workload
      ? `${meta.workload.fixturesPerUniverse} fixtures x ${meta.workload.channelsPerFixture} channels per universe, fade + sine FX on every channel`
      : 'none';
  const lines = [
    `Beacon engine benchmark, ${meta.date}`,
    '',
    `- Host: ${meta.host}, ${meta.cpu} x${meta.cpuCount}, ${meta.memoryGiB} GiB, ${meta.platform} (${meta.arch})`,
    `- Node ${meta.node}, ${meta.mode} mode, ${meta.frameRateHz} Hz, ${meta.seconds} s per row`,
    `- Workload (${meta.scenario}): ${load}`,
    meta.noOutput
      ? '- Output: none (null sink; frame time is compute only)'
      : `- Output: real sACN unicast to 127.0.0.1${meta.receiver ? ' (loopback receiver counts packets)' : ' (discard port, nothing listening)'}`,
    '',
    '| Universes | Channels | Frame avg / p50 / p99 / max (ms) | Jitter p99 / max (ms) | Overruns | fps | CPU (% of 1 core) | Packets/s |' +
      (meta.receiver ? ' Received |' : ''),
    '| ---: | ---: | :---: | :---: | ---: | ---: | ---: | ---: |' +
      (meta.receiver ? ' ---: |' : ''),
  ];
  for (const r of report.rows) {
    lines.push(
      `| ${r.universes} | ${r.channels.toLocaleString('en-US')} | ` +
        `${r.frameMs.avg} / ${r.frameMs.p50} / ${r.frameMs.p99} / ${r.frameMs.max} | ` +
        `${r.jitterMs.p99} / ${r.jitterMs.max} | ${r.overruns} | ${r.fps} | ${r.cpuPercent} | ` +
        `${r.packetsPerSec.toLocaleString('en-US')} |` +
        (meta.receiver ? ` ${r.received?.toLocaleString('en-US') ?? '-'} |` : ''),
    );
  }
  const targets = checkTargets(report);
  if (targets.length > 0) {
    lines.push('', 'SPEC section 5.6 targets:');
    for (const t of targets) lines.push(`- ${t.ok ? 'PASS' : 'FAIL'}: ${t.name} (${t.value})`);
  }
  return lines.join('\n');
}
