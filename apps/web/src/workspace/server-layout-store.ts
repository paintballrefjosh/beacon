import { BeaconError } from '@beacon/core';
import type { JsonValue, Layout, Role } from '@beacon/core';
import type { BeaconClient } from '@beacon/client';
import {
  documentKey,
  isSnapshot,
  LAYOUT_FORMAT_VERSION,
  toDocument,
  withSharedId,
} from './layout-store.js';
import type {
  KeyValueStorage,
  LayoutDocument,
  LayoutSaveState,
  LayoutSnapshot,
  LayoutStore,
  PublishedDefaults,
  SharedLayout,
  StoredLayouts,
} from './layout-store.js';

/** The layout endpoints the store uses (a `BeaconClient`, or a test double). */
export type LayoutApi = Pick<
  BeaconClient,
  | 'listLayouts'
  | 'saveCurrentLayout'
  | 'createLayout'
  | 'createSharedLayout'
  | 'updateLayout'
  | 'deleteLayout'
  | 'publishLayout'
  | 'unpublishLayout'
>;

export interface ServerLayoutStoreOptions {
  client: LayoutApi;
  /**
   * Which computer this is (an id made up once and kept in the browser). The working layout is
   * kept per computer, so two computers signed in as one user do not overwrite each other. Without
   * one the working layout is the user's single one, as before.
   */
  computerId?: string;
  /**
   * Where layouts lived before they moved to the server (`LocalStorageLayoutStore`). On a
   * user's first load they are copied to the server, once.
   */
  legacy?: Pick<LayoutStore, 'load'>;
  /** Remembers which users were migrated (`localStorage`); without it nothing is migrated. */
  migrationMarks?: KeyValueStorage | null;
  /**
   * Where a change is kept while the page reloads (`sessionStorage`: this tab only). The new page
   * may read the layouts before the save of the old one has arrived.
   */
  leaving?: KeyValueStorage | null;
  /**
   * How long the working layout must be left alone before it is saved. Every save is an audit
   * entry, so this is deliberately slow (at least 2 s).
   */
  autosaveDelayMs?: number;
  /** Waits before retrying a failed autosave; the last one repeats. */
  retryDelaysMs?: readonly number[];
}

/** The shortest autosave delay a caller may ask for. */
export const MIN_AUTOSAVE_DELAY_MS = 2000;
export const DEFAULT_AUTOSAVE_DELAY_MS = 2500;
const DEFAULT_RETRY_DELAYS_MS = [5_000, 15_000, 60_000] as const;
const MIGRATION_MARK_PREFIX = 'beacon.layouts.migrated.';
const LEAVING_KEY = 'beacon.layouts.leaving';
/** A change kept for a reload is only good for the page that comes right after. */
const LEAVING_MAX_AGE_MS = 60_000;
/** Browsers refuse larger bodies (64 KiB) for a request that outlives its page. */
const KEEPALIVE_MAX_BYTES = 60_000;

/** Which layout to open at sign-in (SPEC §10.1). */
export interface StartupChoice {
  layouts: LayoutDocument;
  source: 'current' | 'roleDefault';
}

/**
 * The layout to open: the user's working layout, else the layout published for their role;
 * `null` means the built-in default. A user whose layout an Admin locked cannot change their
 * own layouts, so the published default comes first for them (what the Admin wants them to
 * see); their own working layout is only a fallback.
 */
export function pickStartupLayout(stored: StoredLayouts, locked: boolean): StartupChoice | null {
  const current = stored.current ? { layouts: stored.current, source: 'current' as const } : null;
  const published = stored.roleDefault
    ? { layouts: stored.roleDefault, source: 'roleDefault' as const }
    : null;
  return (locked ? (published ?? current) : (current ?? published)) ?? null;
}

/** Layouts are plain JSON (dockview state, numbers, strings): safe as a layout payload. */
function payload(layouts: LayoutSnapshot | LayoutDocument): JsonValue {
  return layouts as unknown as JsonValue;
}

/** A named layout's payload: one page's snapshot. */
function toSnapshot(layout: Layout): LayoutSnapshot | null {
  return isSnapshot(layout.payload) ? layout.payload : null;
}

/** The working or published layout's payload: a version 2 document, or an old single snapshot. */
function toLayoutDocument(layout: Layout): LayoutDocument | null {
  return toDocument(layout.payload);
}

function isCode(error: unknown, ...codes: string[]): boolean {
  return BeaconError.is(error) && codes.includes(error.code);
}

const lower = (name: string) => name.toLowerCase();

/**
 * Layouts on the server (SPEC §10.1, §9.2): each user's working layout and named layouts, and
 * the role defaults Admins publish. The payload is the {@link LayoutSnapshot}, so the pop-out
 * screen placements travel with it.
 *
 * - The working layout is saved at most once per `autosaveDelayMs` of quiet, and only when its
 *   content differs from what was last saved (each save is audited). A failed save is retried
 *   quietly with a growing delay; the newest layout always wins.
 * - A user whose layout is locked never writes.
 * - The first load copies layouts found in the browser's `localStorage` to the server.
 */
export class ServerLayoutStore implements LayoutStore {
  readonly #client: LayoutApi;
  readonly #computerId: string | undefined;
  readonly #legacy: Pick<LayoutStore, 'load'> | undefined;
  readonly #marks: KeyValueStorage | null;
  readonly #leaving: KeyValueStorage | null;
  #userId: string | null = null;
  readonly #delay: number;
  readonly #retryDelays: readonly number[];

  #locked = false;
  #pending: LayoutDocument | null = null;
  #savedKey: string | null = null;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #saving: Promise<void> | null = null;
  #failures = 0;
  #disposed = false;
  #state: LayoutSaveState = 'idle';
  readonly #listeners = new Set<(state: LayoutSaveState) => void>();
  /** The caller's layouts as last read: ids are needed to rename, update and delete. */
  #layouts: Layout[] = [];

  constructor(options: ServerLayoutStoreOptions) {
    this.#client = options.client;
    this.#computerId = options.computerId;
    this.#legacy = options.legacy;
    this.#marks = options.migrationMarks ?? null;
    this.#leaving = options.leaving ?? null;
    this.#delay = Math.max(
      MIN_AUTOSAVE_DELAY_MS,
      options.autosaveDelayMs ?? DEFAULT_AUTOSAVE_DELAY_MS,
    );
    this.#retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  }

  // ---- state -------------------------------------------------------------------------------

  get saveState(): LayoutSaveState {
    return this.#state;
  }

  onSaveState(listener: (state: LayoutSaveState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #setState(state: LayoutSaveState): void {
    if (state === this.#state) return;
    this.#state = state;
    for (const listener of [...this.#listeners]) listener(state);
  }

  setLocked(locked: boolean): void {
    this.#locked = locked;
    if (locked) {
      clearTimeout(this.#timer);
      this.#pending = null;
      this.#setState('locked');
    } else if (this.#state === 'locked') {
      this.#setState('idle');
    }
  }

  // ---- reading -----------------------------------------------------------------------------

  async load(userId: string): Promise<StoredLayouts> {
    let layouts = await this.#client.listLayouts();
    if (await this.#migrate(userId, layouts)) layouts = await this.#client.listLayouts();
    this.#layouts = layouts;
    this.#userId = userId;

    const mine = layouts.filter((layout) => layout.scope === 'user');
    // This computer's working layout; a computer that has none yet starts from the one made
    // before computers had their own (it is saved under this computer with the next change).
    const own = mine.find((layout) => layout.current && layout.computerId === this.#ownId());
    const seed = own
      ? undefined
      : mine.find((layout) => layout.current && layout.computerId === null);
    const current = own ?? seed;
    let currentLayouts = current ? toLayoutDocument(current) : null;
    // An old single-snapshot payload is read as the Custom page. It is saved back in the new
    // format on the next change; until then what is on the server counts as "saved".
    this.#savedKey = own && currentLayouts ? documentKey(currentLayouts) : null;

    const kept = this.#takeKept(userId);
    if (kept && !this.#locked) {
      currentLayouts = kept;
      void this.saveCurrent(userId, kept);
    }

    const named: Record<string, LayoutSnapshot> = {};
    for (const layout of mine) {
      const snapshot = layout.current ? null : toSnapshot(layout);
      if (snapshot) named[layout.name] = snapshot;
    }
    const published = layouts.find((layout) => layout.scope === 'role');
    return {
      version: LAYOUT_FORMAT_VERSION,
      current: currentLayouts,
      named,
      roleDefault: published ? toLayoutDocument(published) : null,
    };
  }

  /** The computer id as the server stores it (`null`: no computer). */
  #ownId(): string | null {
    return this.#computerId ?? null;
  }

  /** Copy layouts from the browser to the server, once per user. `true` when anything moved. */
  async #migrate(userId: string, existing: readonly Layout[]): Promise<boolean> {
    const legacy = this.#legacy;
    const marks = this.#marks;
    if (!legacy || !marks || this.#locked) return false;
    const mark = MIGRATION_MARK_PREFIX + userId;
    try {
      if (marks.getItem(mark)) return false;
    } catch {
      return false; // blocked storage: cannot remember, so do not risk re-uploading every time
    }
    let moved = false;
    try {
      const local = await legacy.load(userId);
      const own = existing.filter((layout) => layout.scope === 'user');
      if (local.current && !own.some((layout) => layout.current)) {
        await this.#client.saveCurrentLayout(payload(local.current));
        moved = true;
      }
      for (const [name, snapshot] of Object.entries(local.named)) {
        if (own.some((layout) => !layout.current && lower(layout.name) === lower(name))) continue;
        try {
          await this.#client.createLayout(name, payload(snapshot));
          moved = true;
        } catch (error) {
          if (!isCode(error, 'CONFLICT', 'VALIDATION')) throw error;
        }
      }
      marks.setItem(mark, new Date().toISOString());
    } catch {
      // Offline or refused: the browser copy stays and the next sign-in tries again.
    }
    return moved;
  }

  // ---- the working layout ------------------------------------------------------------------

  /** The layout on screen is what is saved (it was just restored): save only later changes. */
  adopt(layouts: LayoutDocument): void {
    this.#savedKey = documentKey(layouts);
    if (this.#pending && documentKey(this.#pending) === this.#savedKey) {
      this.#pending = null;
      clearTimeout(this.#timer);
    }
  }

  saveCurrent(_userId: string, layouts: LayoutDocument): Promise<void> {
    if (this.#locked || this.#disposed) return Promise.resolve();
    if (this.#pending === null && documentKey(layouts) === this.#savedKey) return Promise.resolve();
    this.#pending = layouts;
    this.#schedule(this.#delay);
    return Promise.resolve();
  }

  #schedule(delayMs: number): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#write(), delayMs);
  }

  /** Save the pending layout now, if it differs from what is saved. */
  async #write(keepalive = false): Promise<void> {
    clearTimeout(this.#timer);
    if (this.#saving) {
      await this.#saving;
      if (!this.#pending) return;
    }
    const snapshot = this.#pending;
    if (!snapshot || this.#locked) return;
    const key = documentKey(snapshot);
    if (key === this.#savedKey) {
      this.#pending = null;
      return;
    }
    this.#setState('saving');
    const run = (async () => {
      try {
        const saved = await this.#client.saveCurrentLayout(
          payload(snapshot),
          this.#computerId,
          keepalive ? { keepalive } : undefined,
        );
        this.#savedKey = key;
        this.#failures = 0;
        if (this.#pending === snapshot) this.#pending = null;
        this.#remember(saved);
        this.#setState('saved');
      } catch (error) {
        this.#failed(error);
      }
    })();
    this.#saving = run;
    await run;
    this.#saving = null;
  }

  #failed(error: unknown): void {
    if (isCode(error, 'FORBIDDEN')) {
      // An Admin locked this layout while we were editing: stop writing.
      this.#locked = true;
      this.#pending = null;
      this.#setState('locked');
      return;
    }
    if (isCode(error, 'UNAUTHORIZED')) {
      this.#pending = null; // signed out: nothing more to say to the server
      this.#setState('idle');
      return;
    }
    if (isCode(error, 'VALIDATION')) {
      this.#pending = null; // the server will never accept this payload (too large): give up
      this.#setState('offline');
      return;
    }
    this.#setState('offline');
    if (this.#disposed) return;
    const delay =
      this.#retryDelays[Math.min(this.#failures, this.#retryDelays.length - 1)] ?? 60_000;
    this.#failures++;
    if (this.#pending) this.#schedule(delay);
  }

  #remember(layout: Layout): void {
    this.#layouts = [...this.#layouts.filter((l) => l.id !== layout.id), layout];
  }

  async flush(): Promise<void> {
    if (this.#pending && !this.#locked) await this.#write();
    else if (this.#saving) await this.#saving;
  }

  /**
   * The page is going away. The change goes to the server in a request that outlives the page (if
   * it is small enough), and is kept in this tab for the page that a reload opens.
   */
  leave(): void {
    const pending = this.#pending;
    if (!pending || this.#locked || documentKey(pending) === this.#savedKey) return;
    const kept = { userId: this.#userId, computerId: this.#ownId(), at: Date.now(), pending };
    const text = JSON.stringify(kept);
    try {
      this.#leaving?.setItem(LEAVING_KEY, text);
    } catch {
      // Blocked or full: the request below is all there is.
    }
    const bytes = new TextEncoder().encode(text).length;
    void this.#write(bytes < KEEPALIVE_MAX_BYTES);
  }

  /** The change this tab kept while it reloaded, once. */
  #takeKept(userId: string): LayoutDocument | null {
    try {
      const text = this.#leaving?.getItem(LEAVING_KEY);
      if (!text) return null;
      this.#leaving?.removeItem(LEAVING_KEY);
      const kept = JSON.parse(text) as Record<string, unknown>;
      const age = Date.now() - Number(kept['at']);
      const mine = kept['userId'] === userId && kept['computerId'] === this.#ownId();
      return mine && age >= 0 && age < LEAVING_MAX_AGE_MS ? toDocument(kept['pending']) : null;
    } catch {
      return null;
    }
  }

  // ---- named layouts -----------------------------------------------------------------------

  #named(name: string): Layout | undefined {
    return this.#layouts.find(
      (layout) => layout.scope === 'user' && !layout.current && lower(layout.name) === lower(name),
    );
  }

  #assertWritable(): void {
    if (this.#locked) throw BeaconError.forbidden('Your layout is locked by an administrator');
  }

  async saveNamed(_userId: string, name: string, snapshot: LayoutSnapshot): Promise<void> {
    this.#assertWritable();
    const existing = this.#named(name);
    try {
      this.#remember(
        existing
          ? await this.#client.updateLayout(existing.id, { payload: payload(snapshot) })
          : await this.#client.createLayout(name, payload(snapshot)),
      );
    } catch (error) {
      if (existing || !isCode(error, 'CONFLICT')) throw error;
      // Created elsewhere since we last looked: update that one instead.
      this.#layouts = await this.#client.listLayouts();
      const created = this.#named(name);
      if (!created) throw error;
      this.#remember(await this.#client.updateLayout(created.id, { payload: payload(snapshot) }));
    }
  }

  async renameNamed(_userId: string, from: string, to: string): Promise<void> {
    this.#assertWritable();
    const layout = this.#named(from);
    if (!layout || from === to) return;
    this.#remember(await this.#client.updateLayout(layout.id, { name: to }));
  }

  async deleteNamed(_userId: string, name: string): Promise<void> {
    this.#assertWritable();
    const layout = this.#named(name);
    if (!layout) return;
    await this.#client.deleteLayout(layout.id);
    this.#layouts = this.#layouts.filter((l) => l.id !== layout.id);
  }

  async clearCurrent(): Promise<void> {
    this.#assertWritable();
    clearTimeout(this.#timer);
    this.#pending = null;
    this.#savedKey = null;
    const current = this.#layouts.find(
      (layout) => layout.scope === 'user' && layout.current && layout.computerId === this.#ownId(),
    );
    if (!current) return;
    await this.#client.deleteLayout(current.id);
    this.#layouts = this.#layouts.filter((l) => l.id !== current.id);
  }

  // ---- shared layouts -----------------------------------------------------------------------

  #shared(id: string): Layout | undefined {
    return this.#layouts.find((layout) => layout.scope === 'shared' && layout.id === id);
  }

  #toShared(layout: Layout): SharedLayout | null {
    const document = toLayoutDocument(layout);
    return document
      ? { id: layout.id, name: layout.name, document, updatedAt: layout.updatedAt }
      : null;
  }

  async listShared(): Promise<SharedLayout[]> {
    this.#layouts = await this.#client.listLayouts();
    return this.#layouts
      .filter((layout) => layout.scope === 'shared')
      .flatMap((layout) => this.#toShared(layout) ?? [])
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async createShared(name: string, layouts: LayoutDocument): Promise<SharedLayout> {
    this.#assertWritable();
    const created = await this.#client.createSharedLayout(
      name,
      payload(withSharedId(layouts, null)),
    );
    this.#remember(created);
    const shared = this.#toShared(created);
    if (!shared) throw BeaconError.validation('The layout could not be read back');
    return shared;
  }

  async updateShared(id: string, layouts: LayoutDocument): Promise<SharedLayout> {
    this.#assertWritable();
    const updated = await this.#client.updateLayout(id, {
      payload: payload(withSharedId(layouts, null)),
    });
    this.#remember(updated);
    const shared = this.#toShared(updated);
    if (!shared) throw BeaconError.validation('The layout could not be read back');
    return shared;
  }

  async renameShared(id: string, name: string): Promise<void> {
    this.#assertWritable();
    this.#remember(await this.#client.updateLayout(id, { name }));
  }

  async deleteShared(id: string): Promise<void> {
    this.#assertWritable();
    if (!this.#shared(id)) return;
    await this.#client.deleteLayout(id);
    this.#layouts = this.#layouts.filter((layout) => layout.id !== id);
  }

  // ---- Admin: role defaults ----------------------------------------------------------------

  /** Publish `snapshot` (the layouts on screen, every page) as the default layout of `role`. */
  async publish(role: Role, snapshot: LayoutDocument, name: string): Promise<void> {
    this.#assertWritable();
    clearTimeout(this.#timer);
    this.#pending = null;
    // The server publishes a saved layout: save the one on screen as the working layout first.
    const saved = await this.#client.saveCurrentLayout(
      payload(withSharedId(snapshot, null)),
      this.#computerId,
    );
    this.#savedKey = documentKey(withSharedId(snapshot, null));
    this.#remember(saved);
    await this.#client.publishLayout(saved.id, role, name);
  }

  async unpublish(role: Role): Promise<void> {
    await this.#client.unpublishLayout(role);
  }

  async publishedDefaults(): Promise<PublishedDefaults> {
    const all = await this.#client.listLayouts({ all: true });
    const result: PublishedDefaults = {};
    for (const layout of all) {
      if (layout.scope === 'role' && layout.role) {
        result[layout.role] = { name: layout.name, updatedAt: layout.updatedAt };
      }
    }
    return result;
  }

  dispose(): void {
    this.#disposed = true;
    clearTimeout(this.#timer);
    this.#listeners.clear();
  }
}
