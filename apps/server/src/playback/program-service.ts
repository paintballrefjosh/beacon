import { compileProgram, createProgramContext, buildVisualLayoutFromContext } from '@beacon/core';
import type {
  Cuelist,
  CueRecord,
  Diagnostic,
  FixtureValues,
  PlaybackProgram,
  ProgramContext,
  ProgramDiagnostics,
  ProgramTimecodeCuelist,
  ShowChangeEvent,
  ShowId,
  VenueId,
  VisualLayout,
} from '@beacon/core';
import type { FastifyBaseLogger } from 'fastify';
import { ProgramReader } from '../catalog/program.js';
import type { Catalog } from '../catalog/catalog.js';
import { RigReader } from '../catalog/rig.js';
import type { EngineFacade } from '../engine/facade.js';
import type { BusEvent, EventBus } from '../events/bus.js';
import type { SettingsStore } from '../system/settings-store.js';

/**
 * The show compiled for the engine (SPEC §5.5) together with everything derived from the same
 * data: the slot layout / value context, the visual layout, parked values and diagnostics.
 */
export interface CompiledShow {
  showId: ShowId | null;
  venueId: VenueId | null;
  /** Monotonic across the process; echoed in playback state and `state:fixtures`. */
  version: number;
  program: PlaybackProgram;
  /** Fixtures, profiles, presets and groups as of this compile (for value resolution). */
  ctx: ProgramContext;
  visual: VisualLayout;
  /** The venue's parked values (`fixture.park`). */
  parked: FixtureValues;
  diagnostics: Diagnostic[];
  /** Cuelists with timecode enabled and their timecode-triggered cues (timecode service). */
  timecode: ProgramTimecodeCuelist[];
  compiledAt: number;
  compileMs: number;
  /** Set when the latest compile attempt failed (this is then the previous program). */
  error: string | null;
}

export interface ProgramServiceOptions {
  engine: EngineFacade;
  catalog: Catalog;
  settings: SettingsStore;
  bus: EventBus;
  logger: FastifyBaseLogger;
  now: () => number;
  /** Quiet time after the last change before recompiling. Default 50 ms. */
  debounceMs?: number;
  /** A burst of changes never delays a recompile longer than this. Default 250 ms. */
  maxWaitMs?: number;
}

export type ProgramLoadedListener = (compiled: CompiledShow) => void;

/** Entities whose changes alter the compiled program. */
const PROGRAM_ENTITIES = new Set(['fixture', 'profile', 'group', 'preset', 'cuelist', 'cue']);

/** Whether a `show.changes` event can change the compiled program. */
export function affectsProgram(event: ShowChangeEvent): boolean {
  if (PROGRAM_ENTITIES.has(event.entity)) return true;
  switch (event.entity) {
    case 'settings':
      // Switching shows, and the playback settings the program carries.
      return event.ids.some(
        (id) =>
          id === 'currentShowId' ||
          id === 'playback.backTimeSec' ||
          id === 'playback.backFromFirst' ||
          id === 'playback.snapAt',
      );
    case 'venue':
      // Parked values live in the venue settings.
      return event.patch.length === 0 || event.patch.some((op) => op.path.startsWith('/settings'));
    case 'show':
      // A snapshot restore (empty patch) replaces everything; a rename does not matter.
      return (
        event.patch.length === 0 || event.patch.some((op) => !/^\/(name|updatedAt)$/.test(op.path))
      );
    default:
      return false;
  }
}

/**
 * Keeps the engine's program in step with the open show (SPEC §5.5):
 *
 * - on start, show open/close, snapshot restore and every relevant `show.changes` event it
 *   loads fixtures, profiles, groups, presets (venue and show), cuelists and cues, runs
 *   `compileProgram` and hands the result to `engine.loadProgram`;
 * - changes are **debounced** (default 50 ms of quiet, at most 250 ms of waiting) so a burst
 *   of edits (a bulk record, an undo of many steps) costs one compile;
 * - compiling is synchronous CPU work on the main thread (about 200 ms for 1000 fixtures x
 *   100 cues), which is why it is never done inside a command: commands call `invalidate()`
 *   (or just emit `show.changes`) and the compile happens a moment later. A reader that needs
 *   fresh data right now (preview of a cue that was just recorded) calls `ensureFresh()`;
 * - compile failures (corrupt data) keep the previous program running and are reported in the
 *   diagnostics;
 * - `diagnostics()` is the data behind `GET /program/diagnostics`.
 *
 * Listeners (`onLoaded`) run after every successful load: the programmer service resends
 * programmer and parked values compiled against the new slot layout.
 */
export class ProgramService {
  readonly #options: ProgramServiceOptions & { debounceMs: number; maxWaitMs: number };
  readonly #listeners = new Set<ProgramLoadedListener>();
  #unsubscribe: (() => void) | null = null;
  #timer: NodeJS.Timeout | null = null;
  #dirty = false;
  #firstDirtyAt = 0;
  #version = 0;
  #current: CompiledShow | null = null;
  #started = false;
  /** Parsed cues by their stored text, shared between compiles (see `ProgramReader`). */
  readonly #cueCache = new Map<string, { raw: string; cue: CueRecord }>();
  /** Number of compiles run (for tests and diagnostics). */
  compileCount = 0;

  constructor(options: ProgramServiceOptions) {
    this.#options = { debounceMs: 50, maxWaitMs: 250, ...options };
  }

  /** Subscribe to `show.changes` and compile the open show (if any). */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#unsubscribe = this.#options.bus.subscribe((event) => this.#onBusEvent(event));
    this.#compileNow();
  }

  stop(): void {
    this.#started = false;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#dirty = false;
  }

  /** The latest compiled show, or null before `start()`. */
  current(): CompiledShow | null {
    return this.#current;
  }

  /** Whether a change is waiting to be compiled. */
  get pending(): boolean {
    return this.#dirty;
  }

  onLoaded(listener: ProgramLoadedListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Something that affects the program changed: recompile after the debounce. */
  invalidate(): void {
    if (!this.#started) return;
    const now = this.#options.now();
    if (!this.#dirty) this.#firstDirtyAt = now;
    this.#dirty = true;
    if (this.#timer) clearTimeout(this.#timer);
    const waited = now - this.#firstDirtyAt;
    const delay = Math.max(0, Math.min(this.#options.debounceMs, this.#options.maxWaitMs - waited));
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#compileNow();
    }, delay);
    this.#timer.unref();
  }

  /** Compile now if a change is pending (readers that need current data call this). */
  ensureFresh(): CompiledShow | null {
    if (this.#dirty) this.#compileNow();
    return this.#current;
  }

  diagnostics(): ProgramDiagnostics {
    const c = this.#current;
    return {
      showId: c?.showId ?? null,
      version: c?.version ?? 0,
      compiledAt: c ? new Date(c.compiledAt).toISOString() : null,
      compileMs: c?.compileMs ?? 0,
      slotCount: c?.program.slots.length ?? 0,
      cuelistCount: c?.program.cuelists.length ?? 0,
      error: c?.error ?? null,
      diagnostics: c?.diagnostics ?? [],
    };
  }

  #onBusEvent(event: BusEvent): void {
    if (event.topic !== 'show.changes') return;
    if (affectsProgram(event.data as ShowChangeEvent)) this.invalidate();
  }

  #compileNow(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#dirty = false;
    const { logger, now } = this.#options;
    const started = performance.now();
    this.compileCount++;
    try {
      const compiled = this.#build(this.#version + 1);
      compiled.compileMs = performance.now() - started;
      compiled.compiledAt = now();
      this.#version = compiled.version;
      this.#current = compiled;
      this.#options.engine.loadProgram(compiled.program);
      for (const listener of [...this.#listeners]) {
        try {
          listener(compiled);
        } catch (error) {
          logger.error({ err: error }, 'program listener failed');
        }
      }
    } catch (error) {
      logger.error({ err: error }, 'show compile failed; the previous program keeps running');
      const message = error instanceof Error ? error.message : String(error);
      if (this.#current) this.#current = { ...this.#current, error: message };
      else {
        this.#version += 1;
        this.#current = this.#empty(this.#version, message);
        this.#options.engine.loadProgram(this.#current.program);
      }
    }
  }

  #empty(version: number, error: string | null = null): CompiledShow {
    const { settings } = this.#options;
    const { ctx } = createProgramContext({ fixtures: [], profiles: [] });
    return {
      showId: null,
      venueId: null,
      version,
      program: {
        version,
        slots: [],
        cuelists: [],
        settings: {
          backTimeSec: settings.get('playback.backTimeSec'),
          backFromFirst: settings.get('playback.backFromFirst'),
          snapAt: settings.get('playback.snapAt'),
        },
      },
      ctx,
      visual: buildVisualLayoutFromContext(ctx),
      parked: {},
      diagnostics: [],
      timecode: [],
      compiledAt: this.#options.now(),
      compileMs: 0,
      error,
    };
  }

  #build(version: number): CompiledShow {
    const { catalog, settings } = this.#options;
    const showId = settings.currentShowId;
    if (!showId || !catalog.shows.exists(showId)) return this.#empty(version);
    const show = catalog.shows.require(showId);
    const venue = catalog.venues.require(show.venueId);
    const venueDb = catalog.venues.handle(show.venueId);
    const showDb = catalog.shows.handle(showId);
    const rig = new RigReader(venueDb);
    const reader = new ProgramReader(venueDb, showDb, this.#cueCache);

    const fixtures = rig.fixtures();
    const profiles = rig.profiles();
    const groups = reader.groups();
    const presets = reader.presets();
    const cuelists: Cuelist[] = reader
      .cuelists()
      .map((list) => ({ ...list, cues: reader.cues(list.id) }));

    for (const key of [...this.#cueCache.keys()]) {
      if (!reader.usedCueKeys.has(key)) this.#cueCache.delete(key);
    }

    const input = {
      version,
      fixtures,
      profiles,
      groups,
      presets,
      cuelists,
      settings: {
        backTimeSec: settings.get('playback.backTimeSec'),
        backFromFirst: settings.get('playback.backFromFirst'),
        snapAt: settings.get('playback.snapAt'),
      },
    };
    const { program, diagnostics, timecode } = compileProgram(input);
    const { ctx } = createProgramContext(input);
    return {
      showId,
      venueId: show.venueId,
      version,
      program,
      ctx,
      visual: buildVisualLayoutFromContext(ctx),
      parked: venue.settings.parked,
      diagnostics,
      timecode,
      compiledAt: 0,
      compileMs: 0,
      error: null,
    };
  }
}
