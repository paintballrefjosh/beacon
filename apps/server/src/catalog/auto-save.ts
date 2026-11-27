import type { ShowId, Snapshot, WritableSettings } from '@beacon/core';
import type { Catalog } from './catalog.js';
import { formatRestorePointTime, snapshotSourceOf } from './restore-points.js';

/**
 * Auto-save (SPEC §13): automatic snapshots of the open show (and its venue) that an Admin
 * configures in Settings. Beacon writes every edit immediately, so this is not "saving"; it keeps
 * versions to go back to.
 *
 * Two triggers, either or both:
 *  - **Every N minutes** (one timer; optionally skipped when nothing changed since the last
 *    snapshot);
 *  - **After N changes**: `noteChange()` is called once per successful command that edited the
 *    open show or its venue (see `autoSaveMiddleware`), so a burst inside one command (a paste of
 *    many cues) is one change, and undo and redo count.
 *
 * Any snapshot of the open show (manual, a restore point, the safety copy before a restore, or an
 * Auto-save itself) resets the change counter and restarts the timer, so the two triggers never
 * double up. The counter lives in memory: it starts at 0 with the server and whenever a show is
 * opened. The copy is made in the background (`noteChange` never waits for it); a failure is
 * logged and never reaches the editor.
 *
 * Retention: the newest `autosave.keep` Auto-saves per show are kept. Other snapshots are never
 * pruned here.
 */

export type AutoSaveSettings = Pick<
  WritableSettings,
  | 'autosave.enabled'
  | 'autosave.intervalEnabled'
  | 'autosave.intervalMinutes'
  | 'autosave.onlyIfChanged'
  | 'autosave.changesEnabled'
  | 'autosave.changes'
  | 'autosave.keep'
>;

/** The name of an Auto-save: `Auto-save · Thu 10:29 PM`. */
export function autoSaveName(at: number): string {
  return `Auto-save · ${formatRestorePointTime(at)}`;
}

export interface AutoSaveOptions {
  catalog: Catalog;
  /** The open show, or null. */
  currentShowId: () => ShowId | null;
  /** Reads the Auto-save settings (called on construction and when `reload()` is). */
  readSettings: () => AutoSaveSettings;
  now: () => number;
  logger: { warn: (object: object, message: string) => void };
}

const MINUTE_MS = 60_000;

export class AutoSaveService {
  readonly #catalog: Catalog;
  readonly #currentShowId: () => ShowId | null;
  readonly #readSettings: () => AutoSaveSettings;
  readonly #now: () => number;
  readonly #logger: AutoSaveOptions['logger'];
  #settings: AutoSaveSettings;
  #running = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** The show the counters belong to. */
  #showId: ShowId | null;
  #changes = 0;
  /** Set while an Auto-save is being written (its own snapshot must not reset the counters again). */
  #inflight: Promise<Snapshot | null> | null = null;
  #unsubscribe: (() => void) | undefined;

  constructor(options: AutoSaveOptions) {
    this.#catalog = options.catalog;
    this.#currentShowId = options.currentShowId;
    this.#readSettings = options.readSettings;
    this.#now = options.now;
    this.#logger = options.logger;
    this.#settings = options.readSettings();
    this.#showId = options.currentShowId();
  }

  /** Start the timer and listen for other snapshots. */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#unsubscribe = this.#catalog.snapshots.onCreated((snapshot) => {
      if (this.#inflight === null && snapshot.showId === this.#currentShowId()) this.reset();
    });
    this.#schedule();
  }

  stop(): void {
    this.#running = false;
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** Changes counted since the last snapshot of the open show (tests, diagnostics). */
  get changes(): number {
    return this.#changes;
  }

  /** The Auto-save settings changed: apply them now (no restart). The timer restarts. */
  reload(): void {
    this.#settings = this.#readSettings();
    this.#schedule();
  }

  /** A show was opened (or closed): counters and timer start over. */
  reset(): void {
    this.#showId = this.#currentShowId();
    this.#changes = 0;
    this.#schedule();
  }

  /**
   * A command changed the open show or its venue. Cheap and synchronous: it bumps a counter and,
   * when the change threshold is reached, starts an Auto-save in the background.
   */
  noteChange(): void {
    if (this.#showId !== this.#currentShowId()) this.reset();
    if (this.#showId === null) return;
    this.#changes += 1;
    const s = this.#settings;
    if (
      s['autosave.enabled'] &&
      s['autosave.changesEnabled'] &&
      this.#changes >= s['autosave.changes']
    ) {
      void this.#take();
    }
  }

  /** Resolves when the Auto-save being written (if any) is done (tests). */
  async settled(): Promise<void> {
    while (this.#inflight) await this.#inflight;
  }

  #schedule(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    const s = this.#settings;
    if (!this.#running || !s['autosave.enabled'] || !s['autosave.intervalEnabled']) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#onTimer();
    }, s['autosave.intervalMinutes'] * MINUTE_MS);
    this.#timer.unref();
  }

  #onTimer(): void {
    const s = this.#settings;
    if (this.#showId !== this.#currentShowId()) this.reset();
    if (this.#showId !== null && (!s['autosave.onlyIfChanged'] || this.#changes > 0)) {
      void this.#take();
    } else {
      this.#schedule();
    }
  }

  /** Reset the counters and restart the timer, then copy the open show in the background. */
  #take(): Promise<Snapshot | null> {
    if (this.#inflight) return this.#inflight;
    const showId = this.#currentShowId();
    if (!showId) return Promise.resolve(null);
    this.#changes = 0;
    this.#schedule();
    const run = this.#write(showId)
      .catch((error: unknown) => {
        this.#logger.warn({ err: error }, 'auto-save failed');
        return null;
      })
      .finally(() => {
        this.#inflight = null;
      });
    this.#inflight = run;
    return run;
  }

  async #write(showId: ShowId): Promise<Snapshot> {
    const { snapshots } = this.#catalog;
    const snapshot = await snapshots.create(
      snapshotSourceOf(this.#catalog, showId),
      autoSaveName(this.#now()),
      'auto',
      'auto',
    );
    this.#prune(showId);
    return snapshot;
  }

  /** Keep the newest `autosave.keep` Auto-saves of a show; nothing else is touched. */
  #prune(showId: string): void {
    const { snapshots } = this.#catalog;
    const saves = snapshots
      .list(showId)
      .filter((snapshot) => snapshot.kind === 'auto' && snapshot.reason === 'auto');
    // `list` is newest first; the one just taken is the newest, so it is never pruned.
    for (const old of saves.slice(this.#settings['autosave.keep'])) snapshots.delete(old.id);
  }
}
