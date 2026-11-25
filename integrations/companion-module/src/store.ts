import type {
  MastersEvent,
  PlaybackEvent,
  PlaybackState,
  ShowLockState,
  TempoEvent,
} from '@beacon/core';

/** What the module knows about one cuelist (REST snapshot plus WebSocket events). */
export interface CuelistInfo {
  cuelistId: string;
  number: number;
  name: string;
  activeCueNumber: string | null;
  activeCueName: string | null;
  nextCueNumber: string | null;
  nextCueName: string | null;
  /** 0..1 progress of the running transition (1 when complete). */
  progress: number;
  /** 0..1. */
  master: number;
  releasing: boolean;
  /** Fades and timers are frozen (Pause). */
  paused: boolean;
}

export type ConnectionPhase = 'idle' | 'connecting' | 'connected' | 'disconnected' | 'error';

/** Which parts of the store changed; listeners decide what to refresh. */
export interface StoreChange {
  /** The set of cuelists (or their number/name) changed: variable definitions need a rebuild. */
  structure: boolean;
  cuelists: boolean;
  masters: boolean;
  tempo: boolean;
  /** Only the beat phase moved (not the BPM). */
  beat: boolean;
  show: boolean;
  connection: boolean;
}

export type StoreListener = (change: StoreChange) => void;

const NO_CHANGE: StoreChange = {
  structure: false,
  cuelists: false,
  masters: false,
  tempo: false,
  beat: false,
  show: false,
  connection: false,
};

export type EventResult = 'applied' | 'unknown-cuelist' | 'program-changed';

/** Is the cuelist fading in/out right now? (the "running" feedback) */
export function isRunning(info: CuelistInfo): boolean {
  return info.releasing || (info.activeCueNumber !== null && info.progress < 1);
}

/** Is the cuelist on a cue (and not on its way out)? (the "active" feedback) */
export function isActive(info: CuelistInfo): boolean {
  return info.activeCueNumber !== null && !info.releasing;
}

/**
 * The module's copy of Beacon's live state. It is fed by the connection (REST resync and
 * WebSocket events) and read by actions, feedbacks and variables. No Companion types here.
 */
export class BeaconStore {
  readonly #listeners = new Set<StoreListener>();
  readonly #byId = new Map<string, CuelistInfo>();
  /** cuelist id -> cue number -> cue name, for the "next cue name" variable. */
  #cueNames = new Map<string, Map<string, string>>();

  phase: ConnectionPhase = 'idle';
  /** Human readable connection status ("Connected", "Token rejected", ...). */
  statusText = 'Not connected';
  grandMaster = 1;
  blackout = false;
  bpm: number | null = null;
  beatPhase = 0;
  programVersion = -1;
  showName = '';
  showLock: ShowLockState = { locked: false, by: null, at: null };
  /** Permissions of the token (for the "Run command" list). Empty until known. */
  permissions: readonly string[] = [];

  subscribe(listener: StoreListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #emit(change: Partial<StoreChange>): void {
    const full = { ...NO_CHANGE, ...change };
    for (const listener of [...this.#listeners]) {
      try {
        listener(full);
      } catch {
        // A faulty listener must not break the store.
      }
    }
  }

  get connected(): boolean {
    return this.phase === 'connected';
  }

  /** Cuelists ordered by number. */
  cuelists(): CuelistInfo[] {
    return [...this.#byId.values()].sort((a, b) => a.number - b.number);
  }

  byNumber(number: number): CuelistInfo | undefined {
    for (const info of this.#byId.values()) if (info.number === number) return info;
    return undefined;
  }

  byId(cuelistId: string): CuelistInfo | undefined {
    return this.#byId.get(cuelistId);
  }

  setConnection(phase: ConnectionPhase, statusText: string): void {
    if (this.phase === phase && this.statusText === statusText) return;
    this.phase = phase;
    this.statusText = statusText;
    this.#emit({ connection: true });
  }

  setPermissions(permissions: readonly string[]): void {
    this.permissions = permissions;
  }

  /** Replace everything from `GET /playback`. */
  applyPlaybackState(state: PlaybackState): void {
    const before = this.#structureKey();
    const seen = new Set<string>();
    for (const list of state.cuelists) {
      seen.add(list.cuelistId);
      const previous = this.#byId.get(list.cuelistId);
      const next: CuelistInfo = {
        cuelistId: list.cuelistId,
        number: list.number,
        name: list.name,
        activeCueNumber: list.activeCueNumber,
        activeCueName: list.activeCueName,
        nextCueNumber: list.nextCueNumber,
        nextCueName: this.#nextName(list.cuelistId, list.nextCueNumber),
        progress: list.progress,
        master: list.master,
        releasing: list.releasing,
        paused: list.paused,
      };
      this.#byId.set(list.cuelistId, { ...previous, ...next });
    }
    for (const id of [...this.#byId.keys()]) if (!seen.has(id)) this.#byId.delete(id);
    this.grandMaster = state.grandMaster;
    this.blackout = state.blackout;
    this.bpm = state.tempo.bpm;
    this.beatPhase = state.tempo.beatPhase;
    this.programVersion = state.programVersion;
    this.#emit({
      structure: this.#structureKey() !== before,
      cuelists: true,
      masters: true,
      tempo: true,
    });
  }

  /** Cue names (for next-cue names) from `GET /cuelists?include=cues`. */
  setCueNames(names: Map<string, Map<string, string>>): void {
    this.#cueNames = names;
    for (const info of this.#byId.values()) {
      info.nextCueName = this.#nextName(info.cuelistId, info.nextCueNumber);
    }
    this.#emit({ cuelists: true });
  }

  #nextName(cuelistId: string, cueNumber: string | null): string | null {
    if (cueNumber === null) return null;
    return this.#cueNames.get(cuelistId)?.get(cueNumber) ?? null;
  }

  #structureKey(): string {
    return this.cuelists()
      .map((c) => `${String(c.number)}:${c.name}`)
      .join('|');
  }

  /**
   * A `playback` event for one cuelist. `unknown-cuelist` / `program-changed` tell the caller
   * to resync from REST (the event is still applied when the cuelist is known).
   */
  applyCuelistEvent(event: PlaybackEvent): EventResult {
    const info = this.#byId.get(event.cuelistId);
    if (!info) return 'unknown-cuelist';
    const activeChanged = event.activeCue !== info.activeCueNumber;
    info.activeCueNumber = event.activeCue;
    info.progress = event.progress;
    if (event.activeCueName !== undefined) info.activeCueName = event.activeCueName;
    else if (activeChanged) info.activeCueName = null;
    if (event.nextCue !== undefined) {
      info.nextCueNumber = event.nextCue;
      info.nextCueName = this.#nextName(info.cuelistId, event.nextCue);
    }
    if (event.master !== undefined) info.master = event.master;
    if (event.releasing !== undefined) info.releasing = event.releasing;
    if (event.paused !== undefined) info.paused = event.paused;
    this.#emit({ cuelists: true });
    if (
      event.programVersion !== undefined &&
      this.programVersion >= 0 &&
      event.programVersion !== this.programVersion
    ) {
      return 'program-changed';
    }
    return 'applied';
  }

  applyMasters(event: MastersEvent): void {
    if (event.grandMaster === this.grandMaster && event.blackout === this.blackout) return;
    this.grandMaster = event.grandMaster;
    this.blackout = event.blackout;
    this.#emit({ masters: true });
  }

  applyTempo(event: TempoEvent): void {
    const bpmChanged = event.tempo.bpm !== this.bpm;
    this.bpm = event.tempo.bpm;
    this.beatPhase = event.tempo.beatPhase;
    this.#emit(bpmChanged ? { tempo: true, beat: true } : { beat: true });
  }

  /** Optimistic update after a successful `cuelist.setMaster`. */
  setCuelistMaster(cuelistId: string, level: number): void {
    const info = this.#byId.get(cuelistId);
    if (!info || info.master === level) return;
    info.master = level;
    this.#emit({ cuelists: true });
  }

  setGrandMaster(level: number): void {
    if (this.grandMaster === level) return;
    this.grandMaster = level;
    this.#emit({ masters: true });
  }

  setShow(name: string, showLock: ShowLockState): void {
    const changed =
      name !== this.showName ||
      showLock.locked !== this.showLock.locked ||
      showLock.by?.displayName !== this.showLock.by?.displayName;
    this.showName = name;
    this.showLock = showLock;
    if (changed) this.#emit({ show: true });
  }
}
