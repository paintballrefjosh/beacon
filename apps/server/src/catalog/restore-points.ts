import type { ShowId, Snapshot, SnapshotReason, WritableSettings } from '@beacon/core';
import type { Catalog } from './catalog.js';
import type { SnapshotSource } from './snapshot-repo.js';

/**
 * Automatic restore points (SPEC §13): snapshots Beacon takes by itself so that a bad Sunday can
 * be undone in one step.
 *
 * - **Start of a service** (`service`): the first GO or jump of a (non-House) cuelist after the show
 *   saw no playback for {@link SERVICE_IDLE_MS}, and Show Lock being turned on. A show data copy
 *   does not change when a service starts, so these are taken in the background and never delay
 *   the GO.
 * - **Before a Planning Center plan load or sync** (`import`): taken, and waited for, before the
 *   import changes anything.
 *
 * A restore point is skipped when one of the same reason was taken a short while ago
 * ({@link SERVICE_DEDUPE_MS}, {@link IMPORT_DEDUPE_MS}), which also makes Show Lock followed by the
 * first GO (or the other way round) one restore point, not two. Concurrent requests share one
 * snapshot. A failed snapshot is logged and never fails the command that asked for it.
 *
 * Retention: only the newest {@link MAX_RESTORE_POINTS} automatic restore points per show are
 * kept (service and import ones; the safety copy before a restore and manual snapshots are never
 * pruned). The one just taken is the newest, so it is never the one pruned.
 */

/** No GO or jump for this long (per show) and the next one starts a service. */
export const SERVICE_IDLE_MS = 2 * 60 * 60 * 1000;
/** No second service restore point within this long of the last one. */
export const SERVICE_DEDUPE_MS = 30 * 60 * 1000;
/** No second import restore point within this long of the last one. */
export const IMPORT_DEDUPE_MS = 5 * 60 * 1000;
/** Automatic restore points kept per show. */
export const MAX_RESTORE_POINTS = 60;

/** The reasons this service takes snapshots for (`restore` ones are taken by `snapshot.restore`). */
export type RestorePointReason = Extract<SnapshotReason, 'service' | 'import'>;

/** Every trigger on: what `RestorePointService` uses without a settings source. */
export const DEFAULT_RESTORE_POINT_SETTINGS: RestorePointSettings = {
  'restorePoints.showLock.enabled': true,
  'restorePoints.showLock.onlyIfChanged': false,
  'restorePoints.service.enabled': true,
  'restorePoints.service.idleHours': SERVICE_IDLE_MS / (60 * 60 * 1000),
  'restorePoints.pco.enabled': true,
};

/** The venue cuelist number a house look lives in (SPEC §4.1): starting it is not a service. */
const HOUSE_CUELIST_NUMBER = 1000;

/** `Sun 9:02 AM`, in the server's time zone (the web UI shows its own, in the browser's). */
export function formatRestorePointTime(at: number): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(new Date(at));
  const get = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? '';
  return `${get('weekday')} ${get('hour')}:${get('minute')} ${get('dayPeriod').toUpperCase()}`;
}

/** The name of an automatic restore point: `Before service · Sun 9:02 AM`. */
export function restorePointName(reason: RestorePointReason, at: number): string {
  return reason === 'service'
    ? `Before service · ${formatRestorePointTime(at)}`
    : 'Before Planning Center import';
}

/** What a snapshot copies: the show and its venue, as they are right now. */
export function snapshotSourceOf(catalog: Catalog, showId: string): SnapshotSource {
  const show = catalog.shows.require(showId);
  const venue = catalog.venues.require(show.venueId);
  return {
    show: { id: show.id, name: show.name, venueId: venue.id, db: catalog.shows.handle(show.id) },
    venue: { id: venue.id, name: venue.name, db: catalog.venues.handle(venue.id) },
  };
}

/** The Admin settings that switch the restore point triggers (Settings, "Restore points"). */
export type RestorePointSettings = Pick<
  WritableSettings,
  | 'restorePoints.showLock.enabled'
  | 'restorePoints.showLock.onlyIfChanged'
  | 'restorePoints.service.enabled'
  | 'restorePoints.service.idleHours'
  | 'restorePoints.pco.enabled'
>;

export interface RestorePointOptions {
  catalog: Catalog;
  /** The open show, or null. */
  currentShowId: () => ShowId | null;
  now: () => number;
  logger: { warn: (object: object, message: string) => void };
  /**
   * The trigger settings, read when a trigger fires so a change applies at once. Default: every
   * trigger on, a service starts after 2 hours without playback, Show Lock only if changed.
   */
  settings?: () => RestorePointSettings;
  /**
   * Whether the open show or its venue was changed since the last snapshot of any kind (Auto-save's
   * counter). Default: always.
   */
  hasChanges?: () => boolean;
  /** Timings (tests). */
  idleMs?: number;
  serviceDedupeMs?: number;
  importDedupeMs?: number;
  maxRestorePoints?: number;
}

export class RestorePointService {
  readonly #catalog: Catalog;
  readonly #currentShowId: () => ShowId | null;
  readonly #now: () => number;
  readonly #logger: RestorePointOptions['logger'];
  readonly #idleMs: number | undefined;
  readonly #settings: () => RestorePointSettings;
  readonly #hasChanges: () => boolean;
  readonly #dedupeMs: Record<RestorePointReason, number>;
  readonly #max: number;
  /** When each show last saw a GO or jump (this server run). */
  readonly #lastGo = new Map<string, number>();
  /** Snapshots being taken, by `showId:reason`. */
  readonly #inflight = new Map<string, Promise<Snapshot | null>>();

  constructor(options: RestorePointOptions) {
    this.#catalog = options.catalog;
    this.#currentShowId = options.currentShowId;
    this.#now = options.now;
    this.#logger = options.logger;
    this.#idleMs = options.idleMs;
    this.#settings = options.settings ?? (() => DEFAULT_RESTORE_POINT_SETTINGS);
    this.#hasChanges = options.hasChanges ?? (() => true);
    this.#dedupeMs = {
      service: options.serviceDedupeMs ?? SERVICE_DEDUPE_MS,
      import: options.importDedupeMs ?? IMPORT_DEDUPE_MS,
    };
    this.#max = options.maxRestorePoints ?? MAX_RESTORE_POINTS;
  }

  /**
   * A cuelist got a GO or a jump. When the open show has seen no playback for the idle time (or
   * since the server started), a service is starting: take its restore point in the background.
   * The House cuelist does not count: restoring the house look is not a service.
   */
  noteGo(cuelist: { number: number; name: string }): void {
    if (cuelist.number === HOUSE_CUELIST_NUMBER || /^house\b/i.test(cuelist.name.trim())) return;
    const showId = this.#currentShowId();
    if (!showId) return;
    const now = this.#now();
    const last = this.#lastGo.get(showId);
    this.#lastGo.set(showId, now);
    const settings = this.#settings();
    const idleMs = this.#idleMs ?? settings['restorePoints.service.idleHours'] * 60 * 60 * 1000;
    if (last !== undefined && now - last < idleMs) return;
    if (!settings['restorePoints.service.enabled']) return;
    void this.take('service');
  }

  /** Show Lock went on: the service is about to run, so keep a restore point of how it began. */
  noteShowLock(): void {
    const settings = this.#settings();
    if (!settings['restorePoints.showLock.enabled']) return;
    // "Only if something changed": nothing counted since the last snapshot of any kind.
    if (settings['restorePoints.showLock.onlyIfChanged'] && !this.#hasChanges()) return;
    void this.take('service');
  }

  /** Before a Planning Center plan is loaded or synced into the open show. Waits for the copy. */
  beforeImport(): Promise<Snapshot | null> {
    if (!this.#settings()['restorePoints.pco.enabled']) return Promise.resolve(null);
    return this.take('import');
  }

  /** Resolves when every restore point being taken has been written (tests). */
  async settled(): Promise<void> {
    while (this.#inflight.size > 0) await Promise.allSettled([...this.#inflight.values()]);
  }

  /**
   * Take a restore point of the open show unless one of that reason is recent. Resolves to the
   * snapshot, or `null` when there was no open show, a recent one exists or the copy failed.
   */
  take(reason: RestorePointReason): Promise<Snapshot | null> {
    const showId = this.#currentShowId();
    if (!showId) return Promise.resolve(null);
    const key = `${showId}:${reason}`;
    const running = this.#inflight.get(key);
    if (running) return running;
    const run = this.#take(showId, reason)
      .catch((error: unknown) => {
        this.#logger.warn({ err: error, reason }, 'automatic restore point failed');
        return null;
      })
      .finally(() => {
        this.#inflight.delete(key);
      });
    this.#inflight.set(key, run);
    return run;
  }

  async #take(showId: ShowId, reason: RestorePointReason): Promise<Snapshot | null> {
    const { snapshots } = this.#catalog;
    const now = this.#now();
    const latest = snapshots
      .list(showId)
      .find((snapshot) => snapshot.kind === 'auto' && snapshot.reason === reason);
    if (latest && now - Date.parse(latest.createdAt) < this.#dedupeMs[reason]) return null;
    const snapshot = await snapshots.create(
      snapshotSourceOf(this.#catalog, showId),
      restorePointName(reason, now),
      'auto',
      reason,
    );
    this.#prune(showId);
    return snapshot;
  }

  /** Keep the newest {@link MAX_RESTORE_POINTS} service and import restore points of a show. */
  #prune(showId: string): void {
    const { snapshots } = this.#catalog;
    const points = snapshots
      .list(showId)
      .filter(
        (snapshot) =>
          snapshot.kind === 'auto' &&
          (snapshot.reason === 'service' || snapshot.reason === 'import'),
      );
    // `list` is newest first.
    for (const old of points.slice(this.#max)) snapshots.delete(old.id);
  }
}
