import {
  ArtNetMerger,
  SacnInput,
  ThresholdTriggerSet,
  decodeArtNetPacket,
} from '@beacon/protocols';
import {
  BeaconError,
  getCommandDefinition,
  inputChangesSchema,
  inputDraftSchema,
  inputSourceSchema,
  newId,
  summarizeActor,
} from '@beacon/core';
import type {
  Actor,
  InputChanges,
  InputSource,
  InputStatus,
  InputValues,
  InputView,
  JsonValue,
} from '@beacon/core';
import type { FastifyBaseLogger } from 'fastify';
import type { ChangeEmitter } from '../events/bus.js';
import type { EngineFacade, EngineInputOptions } from '../engine/facade.js';
import { planOutputs } from '../engine/output-plan.js';
import type { SettingsStore } from '../system/settings-store.js';
import type { ArtnetHub } from './artnet-hub.js';

/**
 * The actor trigger commands run as: a trusted control surface of kind `surface` with only
 * `show.view` and `playback.run`. Under Show Lock a surface may still run playback commands and
 * nothing else (SPEC §11.4); with no other permission, nothing else would be allowed anyway.
 */
export function inputActor(source: Pick<InputSource, 'id' | 'name'>): Actor {
  return {
    kind: 'surface',
    id: `input:${source.id}`,
    displayName: `DMX input "${source.name}"`,
    role: null,
    permissions: ['show.view', 'playback.run'],
    via: 'surface',
  };
}

/** Runs a registry command as `actor`; set by the server once the registry exists. */
export type InputCommandExecutor = (actor: Actor, name: string, input: unknown) => Promise<unknown>;

export interface InputServiceOptions {
  engine: EngineFacade;
  settings: SettingsStore;
  changes: ChangeEmitter;
  artnet: ArtnetHub;
  logger: FastifyBaseLogger;
  now: () => number;
  /** sACN receive port (default 5568) and NIC (default: all). */
  sacn?: { port?: number; interfaceAddress?: string };
  /** Art-Net NIC address for receiving is the hub's; the Art-Net port-address offset is fixed. */
}

interface SeenSource {
  name: string;
  ip?: string;
  priority?: number;
}

interface Runtime {
  source: InputSource;
  /** Why it cannot listen or deliver (port in use, universe beyond the engine, ...). */
  error: string | null;
  /** Partial failure that leaves the input working (multicast join failed). */
  warning: string | null;
  lastFrameAt: number | null;
  /** Art-Net / Enttec senders by key with the time last seen (sACN uses the merger). */
  seen: Map<string, { info: SeenSource; at: number }>;
  triggers: ThresholdTriggerSet;
  sacn: SacnInput | null;
  stop: () => Promise<void>;
}

const FIRST = <T>(list: readonly T[]): T => list[0] as T;

function openError(error: unknown, what: string): string {
  const code = (error as { code?: string } | null)?.code;
  const text = error instanceof Error ? error.message : String(error);
  if (code === 'EADDRINUSE') return `${what} is already in use by another application`;
  if (code === 'EACCES') return `Not allowed to listen on ${what}`;
  return `Cannot listen on ${what}: ${text}`;
}

/** The Beacon universe an input's source universe feeds (`mapTo` plus the offset from the first). */
export function beaconUniverseOf(source: InputSource, sourceUniverse: number): number {
  return source.mapTo + (sourceUniverse - FIRST(source.universes));
}

/**
 * External DMX input (SPEC §8.2): sACN and Art-Net receivers and Enttec widget input feed the
 * engine's input merge layer; channel-threshold triggers run playback commands.
 *
 * Art-Net shares one socket (the {@link ArtnetHub}) with RDM; sACN binds its own port (5568)
 * with address reuse. A port that cannot be bound is reported in the input's status `error`
 * and retried the next time inputs are reconfigured.
 */
export class InputService {
  readonly #o: InputServiceOptions;
  readonly #runtimes = new Map<string, Runtime>();
  #execute: InputCommandExecutor | null = null;
  #offSink: (() => void) | null = null;
  #started = false;
  /** Serialises reconfiguration. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(options: InputServiceOptions) {
    this.#o = options;
  }

  setExecutor(execute: InputCommandExecutor): void {
    this.#execute = execute;
  }

  // ---- configuration ------------------------------------------------------------------------

  sources(): InputSource[] {
    return this.#o.settings.get('inputs');
  }

  source(id: string): InputSource {
    const found = this.sources().find((s) => s.id === id);
    if (!found) throw BeaconError.notFound('Input not found', { inputId: id });
    return found;
  }

  /** Which enabled Enttec inputs the engine's sinks must read. */
  enttecBindings(): { outputId: string; universe: number }[] {
    return this.sources()
      .filter((s) => s.enabled && s.kind === 'enttec' && s.outputId !== undefined)
      .map((s) => ({ outputId: s.outputId as string, universe: s.mapTo }));
  }

  async create(draft: unknown, actor: Actor): Promise<InputSource> {
    const parsed = inputDraftSchema.parse(draft);
    const source = inputSourceSchema.parse({ ...parsed, id: newId() });
    this.#validate(source);
    await this.#save([...this.sources(), source], actor);
    return source;
  }

  async update(id: string, changes: InputChanges, actor: Actor): Promise<InputSource> {
    const current = this.source(id);
    const parsedChanges = inputChangesSchema.parse(changes);
    const draft: Record<string, unknown> = { ...current };
    for (const [key, value] of Object.entries(parsedChanges)) {
      if (value === undefined) continue;
      if (value === null) delete draft[key];
      else draft[key] = value;
    }
    const result = inputSourceSchema.safeParse(draft);
    if (!result.success) {
      throw BeaconError.validation(
        'The changes would make the input invalid',
        result.error.issues.map((i) => ({
          path: i.path.filter((p): p is string | number => typeof p !== 'symbol'),
          message: i.message,
        })),
      );
    }
    this.#validate(result.data);
    await this.#save(
      this.sources().map((s) => (s.id === id ? result.data : s)),
      actor,
    );
    return result.data;
  }

  async delete(id: string, actor: Actor): Promise<void> {
    this.source(id);
    await this.#save(
      this.sources().filter((s) => s.id !== id),
      actor,
    );
  }

  #validate(source: InputSource): void {
    if (source.kind === 'enttec') {
      const plan = planOutputs(this.#o.settings.outputs);
      if (!plan.enttec.some((e) => e.id === source.outputId)) {
        throw BeaconError.validation(
          'The Enttec output is not in the (enabled) output configuration',
          [{ path: ['outputId'], message: `no Enttec output "${source.outputId}"` }],
        );
      }
    }
    source.triggers.forEach((trigger, i) => {
      const def = getCommandDefinition(trigger.command);
      const issue = (message: string) =>
        BeaconError.validation('Invalid trigger', [{ path: ['triggers', i, 'command'], message }]);
      if (!def) throw issue(`unknown command "${trigger.command}"`);
      if (def.category !== 'playback' || def.permission !== 'playback.run') {
        throw issue(
          `"${trigger.command}" is not a playback command: triggers can only run playback commands`,
        );
      }
      const args = def.input.safeParse(trigger.args);
      if (!args.success) {
        throw BeaconError.validation(
          'Invalid trigger',
          args.error.issues.map((e) => ({
            path: [
              'triggers',
              i,
              'args',
              ...e.path.filter((p): p is string | number => typeof p !== 'symbol'),
            ],
            message: e.message,
          })),
        );
      }
    });
  }

  async #save(next: InputSource[], actor: Actor): Promise<void> {
    this.#o.settings.set('inputs', next);
    this.#o.changes.emit({
      entity: 'settings',
      op: 'update',
      ids: ['inputs'],
      patch: [
        { op: 'replace', path: '/value', value: JSON.parse(JSON.stringify(next)) as JsonValue },
      ],
      actor: summarizeActor(actor),
    });
    await this.reconfigure();
  }

  // ---- lifecycle ----------------------------------------------------------------------------

  /** Start listening for every enabled input. Never rejects: failures become the input's status. */
  async start(): Promise<void> {
    this.#started = true;
    this.#offSink ??= this.#o.engine.onSinkMessage((payload) => this.#onSink(payload));
    await this.reconfigure();
  }

  async stop(): Promise<void> {
    this.#started = false;
    this.#offSink?.();
    this.#offSink = null;
    await this.#enqueue(async () => {
      for (const runtime of [...this.#runtimes.values()]) await this.#teardown(runtime, false);
      this.#runtimes.clear();
    });
  }

  /** Rebuild the receivers for the current configuration. */
  reconfigure(): Promise<void> {
    return this.#enqueue(async () => {
      if (!this.#started) return;
      const wanted = new Map(this.sources().map((s) => [s.id, s]));
      for (const [id, runtime] of [...this.#runtimes]) {
        const next = wanted.get(id);
        const same =
          next?.enabled === true &&
          JSON.stringify(next) === JSON.stringify(runtime.source) &&
          runtime.error === null;
        if (same) continue;
        await this.#teardown(runtime, true);
        this.#runtimes.delete(id);
      }
      for (const source of wanted.values()) {
        if (!source.enabled || this.#runtimes.has(source.id)) continue;
        this.#runtimes.set(source.id, await this.#open(source));
      }
      try {
        await this.#o.engine.setEnttecInputs(this.enttecBindings());
      } catch (error) {
        this.#o.logger.warn({ err: error }, 'could not apply the Enttec inputs');
      }
    });
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#queue.then(task, task);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  async #teardown(runtime: Runtime, clear: boolean): Promise<void> {
    try {
      await runtime.stop();
    } catch (error) {
      this.#o.logger.warn({ err: error, input: runtime.source.id }, 'input did not stop cleanly');
    }
    if (clear) this.#o.engine.clearInput(runtime.source.id);
  }

  // ---- receivers ----------------------------------------------------------------------------

  async #open(source: InputSource): Promise<Runtime> {
    const runtime: Runtime = {
      source,
      error: null,
      warning: null,
      lastFrameAt: null,
      seen: new Map(),
      triggers: new ThresholdTriggerSet(),
      sacn: null,
      stop: () => Promise.resolve(),
    };
    this.#bindTriggers(runtime);
    try {
      if (source.kind === 'sacn') await this.#openSacn(runtime);
      else if (source.kind === 'artnet') await this.#openArtnet(runtime);
      // Enttec: frames arrive as sink messages (see #onSink); the widget is the engine's.
    } catch (error) {
      runtime.error = openError(
        error,
        source.kind === 'sacn' ? `sACN port ${this.#o.sacn?.port ?? 5568}` : 'the Art-Net port',
      );
      this.#o.logger.warn({ input: source.id, err: error }, 'input could not start');
    }
    return runtime;
  }

  #engineOptions(source: InputSource, priority?: number): EngineInputOptions {
    const p = source.priority ?? priority;
    return {
      mode: source.mode,
      ...(p !== undefined ? { priority: p } : {}),
      timeoutMs: Math.round(source.timeoutSec * 1000),
      applyMasters: source.applyMasters,
    };
  }

  /** One merged frame of `source`'s `sourceUniverse` arrived. */
  #deliver(runtime: Runtime, sourceUniverse: number, data: Uint8Array, priority?: number): void {
    const { source } = runtime;
    runtime.lastFrameAt = this.#o.now();
    try {
      this.#o.engine.setInput(
        source.id,
        beaconUniverseOf(source, sourceUniverse),
        data,
        this.#engineOptions(source, priority),
      );
      runtime.error = null;
    } catch (error) {
      runtime.error = error instanceof Error ? error.message : String(error);
    }
    runtime.triggers.feed(sourceUniverse, data);
  }

  #lost(runtime: Runtime, sourceUniverse: number): void {
    this.#o.engine.clearInput(runtime.source.id, beaconUniverseOf(runtime.source, sourceUniverse));
    runtime.triggers.reset(sourceUniverse, 'silent');
  }

  async #openSacn(runtime: Runtime): Promise<void> {
    const { source } = runtime;
    const sacn = new SacnInput({
      ...(this.#o.sacn?.port !== undefined ? { port: this.#o.sacn.port } : {}),
      ...(this.#o.sacn?.interfaceAddress !== undefined
        ? { interfaceAddress: this.#o.sacn.interfaceAddress }
        : {}),
    });
    sacn.on('universe', (merged) => {
      this.#deliver(
        runtime,
        merged.universe,
        merged.data.subarray(0, Math.max(1, merged.length)),
        merged.priority,
      );
    });
    sacn.on('sourceLost', (merged) => {
      if (merged.sources === 0) this.#lost(runtime, merged.universe);
    });
    sacn.on('error', (error) => {
      runtime.error = error.message;
    });
    await sacn.open();
    runtime.sacn = sacn;
    runtime.stop = () => sacn.close();
    // Multicast needs a NIC with a multicast route; unicast sACN works without, so a failed join
    // is a warning, not an error.
    const failed: number[] = [];
    for (const universe of source.universes) {
      try {
        sacn.join(universe);
      } catch {
        failed.push(universe);
      }
    }
    if (failed.length > 0) {
      runtime.warning = `Could not join the multicast group of universe ${failed.join(', ')}: only unicast sACN is received`;
    }
  }

  async #openArtnet(runtime: Runtime): Promise<void> {
    const { source } = runtime;
    const merger = new ArtNetMerger({
      // Source universe N is port-address N-1 (the same mapping as Beacon's Art-Net output).
      portAddresses: source.universes.map((u) => u - 1),
      sourceTimeoutMs: Math.round(source.timeoutSec * 1000),
    });
    const off = this.#o.artnet.onMessage((data, from) => {
      const packet = decodeArtNetPacket(data);
      if (packet?.type !== 'dmx') return;
      const merged = merger.ingest(packet, from.address, performance.now());
      if (!merged) return;
      runtime.seen.set(from.address, {
        info: { name: from.address, ip: from.address },
        at: this.#o.now(),
      });
      this.#deliver(runtime, merged.universe, merged.data.subarray(0, Math.max(1, merged.length)));
    });
    const timer = setInterval(() => {
      for (const merged of merger.expire(performance.now())) {
        if (merged.sources === 0) this.#lost(runtime, merged.universe);
      }
    }, 1000);
    timer.unref();
    runtime.stop = async () => {
      off();
      clearInterval(timer);
      await this.#o.artnet.release();
    };
    try {
      await this.#o.artnet.acquire();
    } catch (error) {
      off();
      clearInterval(timer);
      runtime.stop = () => Promise.resolve();
      throw error;
    }
  }

  #onSink(payload: unknown): void {
    const message = payload as {
      kind?: string;
      outputId?: string;
      data?: Uint8Array;
      universe?: number;
    } | null;
    if (message?.kind !== 'enttec-input' || !message.data) return;
    for (const runtime of this.#runtimes.values()) {
      const { source } = runtime;
      if (source.kind !== 'enttec' || source.outputId !== message.outputId) continue;
      runtime.seen.set('widget', { info: { name: 'Enttec USB DMX input' }, at: this.#o.now() });
      this.#deliver(runtime, FIRST(source.universes), message.data);
    }
  }

  // ---- triggers -----------------------------------------------------------------------------

  #bindTriggers(runtime: Runtime): void {
    const { source } = runtime;
    for (const trigger of source.triggers) {
      const hysteresis = trigger.hysteresis ?? 16;
      const up = trigger.direction === 'up';
      runtime.triggers.add({
        universe: trigger.universe,
        channel: trigger.channel,
        high: up ? trigger.threshold : Math.min(255, trigger.threshold + hysteresis),
        low: up ? Math.max(0, trigger.threshold - hysteresis) : trigger.threshold,
        // Only real crossings fire: a fader already high when Beacon starts does nothing.
        initial: 'silent',
        onCross: (direction) => {
          if (direction === trigger.direction) this.#run(source, trigger.command, trigger.args);
        },
      });
    }
  }

  #run(source: InputSource, command: string, args: unknown): void {
    const execute = this.#execute;
    if (!execute) return;
    execute(inputActor(source), command, args).catch((error: unknown) => {
      this.#o.logger.warn(
        { err: error, input: source.id, command },
        'input trigger command failed',
      );
    });
  }

  // ---- status -------------------------------------------------------------------------------

  status(id: string): InputStatus {
    const runtime = this.#runtimes.get(id);
    const source = this.source(id);
    if (!runtime) return { active: false, sources: [], lastFrameAt: null };
    const now = this.#o.now();
    const windowMs = source.timeoutSec * 1000;
    const sources: InputStatus['sources'] = [];
    if (runtime.sacn) {
      for (const u of source.universes) {
        for (const s of runtime.sacn.merger.sources(u)) {
          if (!sources.some((x) => x.name === s.name)) {
            sources.push({ name: s.name, priority: s.priority });
          }
        }
      }
    } else {
      for (const { info, at } of runtime.seen.values()) {
        if (now - at <= windowMs) {
          sources.push({
            name: info.name,
            ...(info.ip !== undefined ? { ip: info.ip } : {}),
            ...(info.priority !== undefined ? { priority: info.priority } : {}),
          });
        }
      }
    }
    const active = runtime.lastFrameAt !== null && now - runtime.lastFrameAt <= windowMs;
    return {
      active,
      sources: active ? sources : [],
      lastFrameAt:
        runtime.lastFrameAt === null ? null : new Date(runtime.lastFrameAt).toISOString(),
      ...(runtime.error !== null ? { error: runtime.error } : {}),
      ...(runtime.warning !== null ? { warning: runtime.warning } : {}),
    };
  }

  list(): InputView[] {
    return this.sources().map((source) => ({ ...source, status: this.status(source.id) }));
  }

  view(id: string): InputView {
    const source = this.source(id);
    return { ...source, status: this.status(id) };
  }

  /** The 512 values of a source universe (all zero while the source is not delivering it). */
  values(id: string, universe?: number): InputValues {
    const source = this.source(id);
    const sourceUniverse = universe ?? FIRST(source.universes);
    if (!source.universes.includes(sourceUniverse)) {
      throw BeaconError.validation(
        `Universe ${sourceUniverse} is not one of this input's universes`,
      );
    }
    const beaconUniverse = beaconUniverseOf(source, sourceUniverse);
    const frame = this.#o.engine.getInputUniverse(id, beaconUniverse);
    return {
      inputId: id,
      universe: sourceUniverse,
      beaconUniverse,
      at: new Date(this.#o.now()).toISOString(),
      active: frame !== null,
      values: [...(frame ?? new Uint8Array(512))],
    };
  }
}
