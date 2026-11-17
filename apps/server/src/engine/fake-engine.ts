import type { OutputConfig } from '@beacon/core';
import { DMX_CHANNELS } from './facade.js';
import type { EngineFacade, EngineFacadeEvent, EngineStats } from './facade.js';

/**
 * In-memory stand-in for the real engine. It applies channel overrides, Grand Master and
 * blackout so the output monitor and tests see believable data, and records calls for assertions.
 */
export class FakeEngine implements EngineFacade {
  readonly #overrides = new Map<number, Map<number, number>>();
  readonly #startedAt = Date.now();
  #grandMaster = 1;
  #blackout = false;
  #changes = 0;

  /** Output configurations passed to `start` / `applyOutputConfig`, in order (for tests). */
  readonly appliedConfigs: OutputConfig[] = [];
  /** Set to make the next `applyOutputConfig` reject (for tests). */
  failNextApply: Error | null = null;
  /** Set to make the next `start` reject (for tests). */
  failNextStart: Error | null = null;
  started = false;
  stopped = false;
  readonly #listeners = new Set<(event: EngineFacadeEvent) => void>();

  start(outputs: OutputConfig): Promise<void> {
    if (this.failNextStart) {
      const error = this.failNextStart;
      this.failNextStart = null;
      return Promise.reject(error);
    }
    this.started = true;
    this.appliedConfigs.push(outputs);
    return Promise.resolve();
  }

  stop(): Promise<void> {
    this.stopped = true;
    return Promise.resolve();
  }

  applyOutputConfig(outputs: OutputConfig): Promise<void> {
    if (this.failNextApply) {
      const error = this.failNextApply;
      this.failNextApply = null;
      return Promise.reject(error);
    }
    this.appliedConfigs.push(outputs);
    return Promise.resolve();
  }

  onEvent(listener: (event: EngineFacadeEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Deliver an engine event to the server (for tests). */
  emitEvent(event: EngineFacadeEvent): void {
    for (const listener of [...this.#listeners]) listener(event);
  }

  /** Every `setChannel` call, in order (for tests). */
  readonly channelCalls: { universe: number; channel: number; value: number | null }[] = [];

  setChannel(universe: number, channel: number, value: number | null): void {
    this.channelCalls.push({ universe, channel, value });
    this.#changes++;
    let channels = this.#overrides.get(universe);
    if (value === null) {
      channels?.delete(channel);
      if (channels?.size === 0) this.#overrides.delete(universe);
      return;
    }
    if (!channels) {
      channels = new Map();
      this.#overrides.set(universe, channels);
    }
    channels.set(channel, value);
  }

  setGrandMaster(level: number): void {
    this.#grandMaster = level;
    this.#changes++;
  }

  setBlackout(on: boolean): void {
    this.#blackout = on;
    this.#changes++;
  }

  stats(): EngineStats {
    let overrides = 0;
    for (const channels of this.#overrides.values()) overrides += channels.size;
    return {
      engine: 'fake',
      running: true,
      uptimeMs: Date.now() - this.#startedAt,
      grandMaster: this.#grandMaster,
      blackout: this.#blackout,
      channelOverrides: overrides,
      changes: this.#changes,
    };
  }

  getUniverse(universe: number): Uint8Array {
    const frame = new Uint8Array(DMX_CHANNELS);
    if (this.#blackout) return frame;
    const channels = this.#overrides.get(universe);
    if (!channels) return frame;
    for (const [channel, value] of channels) {
      frame[channel - 1] = Math.round(value * this.#grandMaster);
    }
    return frame;
  }
}
