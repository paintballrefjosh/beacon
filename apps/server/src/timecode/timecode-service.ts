import {
  BeaconError,
  INTERNAL_TIMECODE_SOURCE,
  formatFrames,
  formatTimecode,
  parseTimecodeFrames,
  rateFps,
  rateInfo,
  timecodeSourceStatusSchema,
} from '@beacon/core';
import type {
  Actor,
  CommandOutcome,
  TimecodeRate,
  TimecodeSourceStatus,
  Surface,
} from '@beacon/core';
import { MtcReader } from '@beacon/surfaces';
import type { MidiMessage, MtcUpdate } from '@beacon/surfaces';
import type { BusEvent, EventBus } from '../events/bus.js';
import type { PlaybackService } from '../playback/playback-service.js';
import type { ProgramService } from '../playback/program-service.js';
import type { SystemDb } from '../system/system-db.js';
import { CueTriggerEngine } from './cue-trigger.js';
import type { TimecodeAction, TimecodeUpdate } from './cue-trigger.js';

/** The WebSocket topic of timecode source status. */
const TIMECODE_ACTOR = 'timecode:';
/** Whether a cue was fired by timecode reaching it. */
export const isTimecodeActor = (actor: Pick<Actor, 'kind' | 'id'>): boolean =>
  actor.kind === 'surface' && actor.id.startsWith(TIMECODE_ACTOR);

export const TIMECODE_TOPIC = 'timecode';

export interface TimecodeServiceOptions {
  system: SystemDb;
  bus: EventBus;
  program: ProgramService;
  playback: PlaybackService;
  /** Run a command through the normal pipeline (permissions, Show Lock, audit). */
  run: (actor: Actor, name: string, input: unknown) => Promise<CommandOutcome>;
  /** Wall clock (ms), for `lastAt`. */
  now: () => number;
  logger: {
    debug(obj: object, msg?: string): void;
    warn(obj: object, msg?: string): void;
    error(obj: object, msg?: string): void;
  };
  /** Monotonic milliseconds (internal generator, MTC dropout). Default `performance.now`. */
  monotonicNow?: () => number;
  /** Poll interval for the internal generator and MTC dropout. Default 10 ms; 0 = no timer. */
  pollMs?: number;
  /** MTC with no quarter frame for this long counts as stopped. Default 100 ms. */
  dropoutMs?: number;
  /** Status events per source are at most this often while running. Default 100 ms (10 Hz). */
  publishIntervalMs?: number;
}

interface MtcSource {
  reader: MtcReader;
  lastAt: number | null;
  lastPublishAt: number;
  pending: NodeJS.Timeout | undefined;
}

interface InternalGenerator {
  running: boolean;
  rate: TimecodeRate;
  /** Frames (fractional) at `startedAt` while running, the position while stopped. */
  base: number;
  startedAt: number;
  lastFrame: number;
  lastAt: number | null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Timecode sources and timecode-triggered cues (M8-A1).
 *
 * Sources: every enabled MIDI surface with `mtcIn: true` (id = the surface id; the
 * `SurfaceManager` hands it the timeCode / full-frame messages) and the internal generator
 * (`timecode.internal.*`). Each source's position feeds a {@link CueTriggerEngine}, which decides
 * what the cuelists with timecode enabled on that source must do; the service runs the
 * resulting `cuelist.jump` / `cuelist.release` commands as a `surface` actor
 * (`timecode:<sourceId>`), so timing, tracking, audit and Show Lock apply as for any surface:
 * playback commands from a surface are allowed under Show Lock.
 *
 * Status goes out on the `timecode` topic: at most `publishIntervalMs` apart while running, and
 * at once on start / stop / locate.
 */
export class TimecodeService {
  readonly #o: TimecodeServiceOptions;
  readonly #engine: CueTriggerEngine;
  readonly #mtc = new Map<string, MtcSource>();
  readonly #publishState = new Map<string, { at: number; timer: NodeJS.Timeout | undefined }>();
  readonly #internal: InternalGenerator;
  #started = false;
  #timer: NodeJS.Timeout | undefined;
  #unsubscribers: (() => void)[] = [];

  constructor(options: TimecodeServiceOptions) {
    this.#o = options;
    this.#internal = {
      running: false,
      rate: 30,
      base: 0,
      startedAt: 0,
      lastFrame: 0,
      lastAt: null,
    };
    this.#engine = new CueTriggerEngine({
      isActive: (cuelistId, cueId) => this.#activeCueId(cuelistId) === cueId,
    });
  }

  // ---- lifecycle ---------------------------------------------------------------------------

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#engine.setCuelists(this.#o.program.current()?.timecode ?? []);
    this.#unsubscribers.push(
      this.#o.program.onLoaded((compiled) => this.#engine.setCuelists(compiled.timecode)),
      this.#o.bus.subscribe((event) => this.#onBusEvent(event)),
    );
    const pollMs = this.#o.pollMs ?? 10;
    if (pollMs > 0) {
      this.#timer = setInterval(() => this.poll(), pollMs);
      this.#timer.unref();
    }
  }

  stop(): void {
    if (!this.#started) return;
    this.#started = false;
    for (const off of this.#unsubscribers) off();
    this.#unsubscribers = [];
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    for (const state of this.#publishState.values()) if (state.timer) clearTimeout(state.timer);
    this.#publishState.clear();
    for (const source of this.#mtc.values()) source.pending = undefined;
    this.#mtc.clear();
  }

  #mono(): number {
    return this.#o.monotonicNow?.() ?? performance.now();
  }

  #onBusEvent(event: BusEvent): void {
    if (event.topic !== 'show.changes') return;
    const entity = (event.data as { entity?: string }).entity;
    if (entity !== 'surface') return;
    // Drop readers of surfaces that no longer read MTC.
    const live = new Set(this.#mtcSurfaces().map((s) => s.id as string));
    for (const id of [...this.#mtc.keys()]) {
      if (live.has(id)) continue;
      this.#mtc.delete(id);
      this.#engine.resetSource(id);
      const state = this.#publishState.get(id);
      if (state?.timer) clearTimeout(state.timer);
      this.#publishState.delete(id);
    }
  }

  // ---- sources -----------------------------------------------------------------------------

  #mtcSurfaces(): Surface[] {
    return this.#o.system.surfaces
      .list()
      .filter((s) => s.kind === 'midi' && s.mtcIn === true && s.enabled);
  }

  /** `GET /timecode`: the internal generator first, then every MTC surface. */
  sources(): TimecodeSourceStatus[] {
    return [this.#internalStatus(), ...this.#mtcSurfaces().map((s) => this.#mtcStatus(s))];
  }

  source(id: string): TimecodeSourceStatus | undefined {
    return this.sources().find((s) => s.id === id);
  }

  #mtcStatus(surface: Pick<Surface, 'id' | 'name'>): TimecodeSourceStatus {
    const source = this.#mtc.get(surface.id);
    const state = source?.reader.state;
    return timecodeSourceStatusSchema.parse({
      id: surface.id,
      kind: 'mtc',
      name: surface.name,
      running: state?.running ?? false,
      timecode: state?.timecode ? formatTimecode(state.timecode) : null,
      frames: state?.frames ?? null,
      rate: state?.rate ?? null,
      direction: state?.direction ?? null,
      lastAt: source?.lastAt != null ? new Date(source.lastAt).toISOString() : null,
    });
  }

  #internalStatus(): TimecodeSourceStatus {
    const g = this.#internal;
    const frames = this.#internalFrame();
    return timecodeSourceStatusSchema.parse({
      id: INTERNAL_TIMECODE_SOURCE,
      kind: 'internal',
      name: 'Internal generator',
      running: g.running,
      timecode: formatFrames(frames, g.rate),
      frames,
      rate: g.rate,
      direction: g.running ? 'forward' : null,
      lastAt: g.lastAt === null ? null : new Date(g.lastAt).toISOString(),
    });
  }

  // ---- MTC input ---------------------------------------------------------------------------

  /**
   * A MIDI message from a surface with `mtcIn` (a `timeCode` quarter frame or a SysEx that may
   * be an MTC full frame). `monoMs` is the arrival time on the monotonic clock.
   */
  handleMidi(surface: Pick<Surface, 'id' | 'name'>, message: MidiMessage, monoMs: number): void {
    if (!this.#started) return;
    let source = this.#mtc.get(surface.id);
    if (!source) {
      source = {
        reader: new MtcReader(
          this.#o.dropoutMs !== undefined ? { dropoutMs: this.#o.dropoutMs } : {},
        ),
        lastAt: null,
        lastPublishAt: 0,
        pending: undefined,
      };
      this.#mtc.set(surface.id, source);
    }
    const update = source.reader.push(message, monoMs);
    if (!update) return;
    source.lastAt = this.#o.now();
    this.#onMtcUpdate(surface, update);
  }

  /** The port of an MTC surface (re)opened: forget its position. */
  resetMidi(surfaceId: string): void {
    this.#mtc.get(surfaceId)?.reader.reset();
    this.#engine.resetSource(surfaceId);
  }

  #onMtcUpdate(surface: Pick<Surface, 'id' | 'name'>, update: MtcUpdate): void {
    const { state } = update;
    if (state.frames !== null && state.rate !== null) {
      this.#feed(
        surface,
        {
          sourceId: surface.id,
          frames: state.frames,
          rate: state.rate,
          running: state.running,
          direction: state.direction,
          locate: update.kind === 'locate',
        },
        `Timecode "${surface.name}"`,
      );
    }
    this.#publish(surface.id, update.kind !== 'position');
  }

  // ---- polling (internal generator, MTC dropout) -------------------------------------------

  /** Advance the internal generator and detect MTC dropouts. Runs on a timer; tests call it. */
  poll(): void {
    if (!this.#started) return;
    const mono = this.#mono();
    for (const surface of this.#mtcSurfaces()) {
      const source = this.#mtc.get(surface.id);
      const update = source?.reader.tick(mono);
      if (source && update) {
        source.lastAt = this.#o.now();
        this.#onMtcUpdate(surface, update);
      }
    }
    const g = this.#internal;
    if (g.running) {
      const frame = this.#internalFrame();
      if (frame !== g.lastFrame) {
        g.lastFrame = frame;
        g.lastAt = this.#o.now();
        this.#feedInternal(false);
        this.#publish(INTERNAL_TIMECODE_SOURCE, false);
      }
    }
  }

  // ---- internal generator ------------------------------------------------------------------

  #internalPosition(): number {
    const g = this.#internal;
    if (!g.running) return g.base;
    const elapsedMs = Math.max(0, this.#mono() - g.startedAt);
    return g.base + (elapsedMs * rateFps(g.rate)) / 1000;
  }

  #internalFrame(): number {
    const g = this.#internal;
    const day = rateInfo(g.rate).framesPerDay;
    return Math.floor(this.#internalPosition() + 1e-9) % day;
  }

  #feedInternal(locate: boolean): void {
    const g = this.#internal;
    this.#feed(
      { id: INTERNAL_TIMECODE_SOURCE, name: 'Internal generator' },
      {
        sourceId: INTERNAL_TIMECODE_SOURCE,
        frames: this.#internalFrame(),
        rate: g.rate,
        running: g.running,
        direction: g.running ? 'forward' : null,
        locate,
      },
      'Timecode "Internal generator"',
    );
  }

  #parseFrame(frame: string, rate: TimecodeRate): number {
    const frames = parseTimecodeFrames(frame, rate);
    if (frames === null) {
      throw BeaconError.validation(`Invalid timecode "${frame}" at ${rate} fps`, [
        { path: ['frame'], message: 'expected HH:MM:SS:FF valid for the frame rate' },
      ]);
    }
    return frames;
  }

  internalStart(input: {
    frame?: string | undefined;
    rate?: TimecodeRate | undefined;
  }): TimecodeSourceStatus {
    const g = this.#internal;
    const rate = input.rate ?? g.rate;
    let position = this.#internalPosition();
    if (rate !== g.rate && input.frame === undefined) position = 0;
    if (input.frame !== undefined) position = this.#parseFrame(input.frame, rate);
    g.rate = rate;
    g.base = Math.floor(position);
    g.startedAt = this.#mono();
    g.running = true;
    g.lastFrame = this.#internalFrame();
    g.lastAt = this.#o.now();
    this.#feedInternal(input.frame !== undefined);
    this.#publish(INTERNAL_TIMECODE_SOURCE, true);
    return this.#internalStatus();
  }

  internalStop(): TimecodeSourceStatus {
    const g = this.#internal;
    if (g.running) {
      g.base = this.#internalFrame();
      g.running = false;
      g.lastFrame = g.base;
      g.lastAt = this.#o.now();
      this.#feedInternal(false);
      this.#publish(INTERNAL_TIMECODE_SOURCE, true);
    }
    return this.#internalStatus();
  }

  internalLocate(input: { frame: string }): TimecodeSourceStatus {
    const g = this.#internal;
    g.base = this.#parseFrame(input.frame, g.rate);
    g.startedAt = this.#mono();
    g.lastFrame = this.#internalFrame();
    g.lastAt = this.#o.now();
    this.#feedInternal(true);
    this.#publish(INTERNAL_TIMECODE_SOURCE, true);
    return this.#internalStatus();
  }

  // ---- firing ------------------------------------------------------------------------------

  #activeCueId(cuelistId: string): string | null {
    const compiled = this.#o.program.current();
    const def = compiled?.program.cuelists.find((l) => l.id === cuelistId);
    if (!compiled || !def) return null;
    return this.#o.playback.cuelistState(def, compiled).activeCueId;
  }

  #actor(sourceId: string, displayName: string): Actor {
    return {
      kind: 'surface',
      id: `${TIMECODE_ACTOR}${sourceId}`,
      displayName,
      role: null,
      permissions: ['show.view', 'playback.run'],
      via: 'surface',
    };
  }

  #feed(source: { id: string; name: string }, update: TimecodeUpdate, displayName: string): void {
    let actions: TimecodeAction[];
    try {
      actions = this.#engine.update(update, this.#mono());
    } catch (error) {
      this.#o.logger.error({ err: error }, 'timecode trigger failed');
      return;
    }
    const actor = this.#actor(source.id, displayName);
    for (const action of actions) {
      const [name, input] =
        action.kind === 'jump'
          ? (['cuelist.jump', { cuelistId: action.cuelistId, cueId: action.cueId }] as const)
          : (['cuelist.release', { cuelistId: action.cuelistId }] as const);
      this.#o.run(actor, name, input).then(
        (outcome) => {
          if (!outcome.ok) {
            this.#o.logger.debug(
              { source: source.name, command: name, error: outcome.error.code },
              'timecode command failed',
            );
          }
        },
        (error: unknown) => {
          this.#o.logger.error(
            { err: errorText(error), command: name },
            'timecode command crashed',
          );
        },
      );
    }
  }

  // ---- events ------------------------------------------------------------------------------

  #statusOf(id: string): TimecodeSourceStatus | undefined {
    if (id === INTERNAL_TIMECODE_SOURCE) return this.#internalStatus();
    const surface = this.#mtcSurfaces().find((s) => s.id === id);
    return surface ? this.#mtcStatus(surface) : undefined;
  }

  #publish(id: string, immediate: boolean): void {
    const interval = this.#o.publishIntervalMs ?? 100;
    const state = this.#publishState.get(id) ?? { at: Number.NEGATIVE_INFINITY, timer: undefined };
    this.#publishState.set(id, state);
    const emit = (): void => {
      state.timer = undefined;
      state.at = this.#mono();
      const status = this.#statusOf(id);
      if (status) this.#o.bus.publish({ topic: TIMECODE_TOPIC, data: status });
    };
    const wait = state.at + interval - this.#mono();
    if (immediate || wait <= 0) {
      if (state.timer) clearTimeout(state.timer);
      emit();
    } else if (!state.timer) {
      state.timer = setTimeout(emit, Math.max(1, wait));
      state.timer.unref();
    }
  }
}
