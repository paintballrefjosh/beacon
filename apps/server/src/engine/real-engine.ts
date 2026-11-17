import { BeaconError } from '@beacon/core';
import type { OutputConfig } from '@beacon/core';
import { EngineHost } from '@beacon/engine';
import type { EngineConfig } from '@beacon/engine';
import { DMX_CHANNELS } from './facade.js';
import type { EngineFacade, EngineFacadeEvent, EngineStats } from './facade.js';
import { outputUniverseCount } from './output-plan.js';
import type { OutputStatsMessage } from './sinks.js';

/**
 * The sink module the engine worker loads: `sinks.ts` next to this file in source mode (Vitest,
 * tsx, `--conditions=@beacon/source`), `sinks.js` in the built server.
 */
export const SINK_MODULE_URL = new URL(
  import.meta.url.endsWith('.ts') ? './sinks.ts' : './sinks.js',
  import.meta.url,
);

export interface RealEngineOptions {
  /** Override the sink module (tests). Default {@link SINK_MODULE_URL}. */
  sinkModule?: string | URL;
  /** Extra `EngineHost` settings (e.g. `watchdogTimeoutMs`). */
  hostOptions?: Omit<
    EngineConfig,
    'universeCount' | 'frameRateHz' | 'sinkModule' | 'sinkConfig' | 'syntheticLoad'
  >;
}

/** One running `EngineHost` and the bookkeeping that belongs to it. */
interface Running {
  host: EngineHost;
  universeCount: number;
  /** Latest `output-stats` per transport index, reported by this host's sinks. */
  outputs: Map<number, OutputStatsMessage>;
  detach(): void;
}

function isOutputStats(payload: unknown): payload is OutputStatsMessage {
  return (
    typeof payload === 'object' &&
    payload !== null &&
    (payload as { kind?: unknown }).kind === 'output-stats'
  );
}

/**
 * {@link EngineFacade} over `@beacon/engine`'s `EngineHost`, wired to the sACN / Art-Net sinks
 * of {@link SINK_MODULE_URL}.
 *
 * Reconfiguring (`applyOutputConfig`) is make-before-break: a new `EngineHost` is started with
 * the new sinks, the facade switches to it, and only then is the old host stopped (which sends
 * sACN stream-terminated packets for its universes). There is therefore no output gap. For a
 * moment both hosts send the same values (two sACN sources with different CIDs, or duplicate
 * Art-Net packets), which receivers merge harmlessly; and if the new configuration cannot be
 * started (a socket will not bind, ...) the old host simply keeps running. Control state
 * (test channels, Grand Master, Blackout) is mirrored here and replayed into each new host.
 * A new host is needed anyway because the universe count and frame rate of an `EngineHost` are
 * fixed at construction.
 */
export class RealEngine implements EngineFacade {
  readonly #sinkModule: string | URL;
  readonly #hostOptions: NonNullable<RealEngineOptions['hostOptions']>;
  readonly #listeners = new Set<(event: EngineFacadeEvent) => void>();

  // Mirrored control state.
  readonly #channels = new Map<number, number>();
  #grandMaster = 1;
  #blackout = false;

  #running: Running | null = null;
  #config: OutputConfig | null = null;
  #started = false;
  #startError: string | null = null;
  /** Serialises start / apply / stop. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: RealEngineOptions = {}) {
    this.#sinkModule = options.sinkModule ?? SINK_MODULE_URL;
    this.#hostOptions = options.hostOptions ?? {};
  }

  // ---- lifecycle ---------------------------------------------------------------------------

  start(outputs: OutputConfig): Promise<void> {
    return this.#enqueue(async () => {
      if (this.#started) return;
      this.#started = true;
      this.#config = outputs;
      try {
        await this.#switchTo(outputs);
        this.#startError = null;
      } catch (error) {
        this.#startError = errorText(error);
        throw error;
      }
    });
  }

  stop(): Promise<void> {
    return this.#enqueue(async () => {
      this.#started = false;
      const running = this.#running;
      this.#running = null;
      running?.detach();
      await running?.host.stop();
    });
  }

  applyOutputConfig(outputs: OutputConfig): Promise<void> {
    return this.#enqueue(async () => {
      if (!this.#started) {
        this.#config = outputs;
        return;
      }
      try {
        await this.#switchTo(outputs);
      } catch (error) {
        throw BeaconError.conflict(`Could not apply the output configuration: ${errorText(error)}`);
      }
      this.#config = outputs;
      this.#startError = null;
    });
  }

  onEvent(listener: (event: EngineFacadeEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  // ---- control -----------------------------------------------------------------------------

  setChannel(universe: number, channel: number, value: number | null): void {
    const count = this.#universeCount();
    if (!Number.isInteger(universe) || universe < 1 || universe > count) {
      throw BeaconError.validation(
        `Universe ${universe} is not available: the engine runs universes 1 to ${count}`,
      );
    }
    const key = (universe - 1) * DMX_CHANNELS + (channel - 1);
    if (value === null) this.#channels.delete(key);
    else this.#channels.set(key, value);
    this.#running?.host.setChannel(universe, channel, value);
  }

  setGrandMaster(level: number): void {
    this.#grandMaster = level;
    this.#running?.host.setGrandMaster(level);
  }

  setBlackout(on: boolean): void {
    this.#blackout = on;
    this.#running?.host.setBlackout(on);
  }

  getUniverse(universe: number): Uint8Array {
    const running = this.#running;
    if (
      !running ||
      !Number.isInteger(universe) ||
      universe < 1 ||
      universe > running.universeCount
    ) {
      return new Uint8Array(DMX_CHANNELS);
    }
    // `slice` copies out of shared memory.
    return running.host.getUniverse(universe).slice();
  }

  stats(): EngineStats {
    const running = this.#running;
    const s = running?.host.stats();
    let packetsSent = 0;
    let sendErrors = 0;
    let lastSendError: string | null = null;
    for (const o of running?.outputs.values() ?? []) {
      packetsSent += o.packetsSent;
      sendErrors += o.errors;
      lastSendError = o.lastError ?? lastSendError;
    }
    return {
      engine: 'real',
      running: s?.running ?? false,
      startError: this.#startError,
      universeCount: running?.universeCount ?? 0,
      frameRateHz: s?.frameRateHz ?? this.#config?.frameRateHz ?? 0,
      frames: s?.frames ?? 0,
      lastFrameMs: s?.lastFrameMs ?? 0,
      avgFrameMs: s?.avgFrameMs ?? 0,
      p50FrameMs: s?.p50FrameMs ?? 0,
      p99FrameMs: s?.p99FrameMs ?? 0,
      maxFrameMs: s?.maxFrameMs ?? 0,
      p99JitterMs: s?.p99JitterMs ?? 0,
      maxJitterMs: s?.maxJitterMs ?? 0,
      overruns: s?.overruns ?? 0,
      restarts: s?.restarts ?? 0,
      uptimeMs: s?.uptimeMs ?? 0,
      grandMaster: this.#grandMaster,
      blackout: this.#blackout,
      channelOverrides: this.#channels.size,
      outputs: running?.outputs.size ?? 0,
      packetsSent,
      sendErrors,
      lastSendError,
    };
  }

  // ---- internals ---------------------------------------------------------------------------

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task, task);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  #universeCount(): number {
    return this.#running?.universeCount ?? (this.#config ? outputUniverseCount(this.#config) : 16);
  }

  #emit(event: EngineFacadeEvent): void {
    for (const listener of [...this.#listeners]) {
      try {
        listener(event);
      } catch {
        // A faulty listener must not disturb the engine.
      }
    }
  }

  /** Start a host for `config`, make it current, then stop the previous one. */
  async #switchTo(config: OutputConfig): Promise<void> {
    const next = this.#createHost(config);
    try {
      await next.host.start();
    } catch (error) {
      next.detach();
      await next.host.stop().catch(() => undefined);
      throw error;
    }
    const previous = this.#running;
    this.#running = next;
    if (previous) {
      previous.detach();
      try {
        await previous.host.stop();
      } catch (error) {
        this.#emit({
          type: 'error',
          message: `previous engine did not stop cleanly: ${errorText(error)}`,
          fatal: false,
        });
      }
    }
  }

  #createHost(config: OutputConfig): Running {
    const universeCount = outputUniverseCount(config);
    const host = new EngineHost({
      ...this.#hostOptions,
      universeCount,
      frameRateHz: config.frameRateHz,
      sinkModule: this.#sinkModule,
      sinkConfig: config,
    });
    // Replay the mirrored control state before the worker starts.
    for (const [key, value] of this.#channels) {
      const universe = Math.floor(key / DMX_CHANNELS) + 1;
      if (universe <= universeCount) host.setChannel(universe, (key % DMX_CHANNELS) + 1, value);
    }
    if (this.#grandMaster !== 1) host.setGrandMaster(this.#grandMaster);
    if (this.#blackout) host.setBlackout(true);

    const outputs = new Map<number, OutputStatsMessage>();
    const offs = [
      host.on('error', ({ message, fatal }) => {
        this.#emit({ type: 'error', message, fatal });
      }),
      host.on('restart', ({ restarts, reason, downMs }) => {
        this.#emit({ type: 'restart', restarts, reason, downMs });
      }),
      host.on('sink', ({ payload }) => {
        if (isOutputStats(payload)) outputs.set(payload.index, payload);
      }),
    ];
    return {
      host,
      universeCount,
      outputs,
      detach() {
        for (const off of offs) off();
      },
    };
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
