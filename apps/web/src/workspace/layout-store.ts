import type { Role } from '@beacon/core';
import type { SerializedDockview } from 'dockview-react';
import type { PopoutPlacement } from './popout-placement.js';
import { isPageId } from './pages.js';
import type { PageId } from './pages.js';

/** One saved arrangement of panels (a dockview layout plus where pop-outs live). */
export interface LayoutSnapshot {
  /** `SerializedDockview` as produced by `api.toJSON()`. */
  dockview: SerializedDockview;
  popouts: PopoutPlacement[];
  savedAt: string;
  /**
   * The page a named layout was saved from; it is offered on that page only. Layouts saved before
   * there were pages have none and belong to Custom (`snapshotPage`).
   */
  page?: PageId;
  /**
   * Which revision of the built-in layouts the snapshot was saved under. A page saved before a
   * default changed (the Patch page lost its Add Fixtures tab) is brought along when it is loaded,
   * see `migrateOldDefaults`. Snapshots without one are revision 1.
   */
  defaultsRev?: number;
}

/** Version of the stored layout format: 2 holds one snapshot per page (1 held a single one). */
export const LAYOUT_FORMAT_VERSION = 2;

/**
 * The working layout of one user: a snapshot per page, and the page they were on. A page with no
 * entry has never been changed from its default. This is what a store keeps as the "current"
 * layout, and what an Admin publishes as a role default.
 */
export interface LayoutDocument {
  version: typeof LAYOUT_FORMAT_VERSION;
  pages: Partial<Record<PageId, LayoutSnapshot>>;
  activePage?: PageId;
}

/** Everything one user has saved: the working layout (all pages) and any named layouts. */
export interface StoredLayouts {
  version: typeof LAYOUT_FORMAT_VERSION;
  /** The layouts the user was last working in (restored at sign-in). */
  current: LayoutDocument | null;
  /** Named layouts ("Programming", "Service") by name; each belongs to one page. */
  named: Record<string, LayoutSnapshot>;
  /** The layout an Admin published for the user's role (server-backed stores only). */
  roleDefault?: LayoutDocument | null;
}

/** What a server-backed store knows about saving the working layout. */
export type LayoutSaveState = 'idle' | 'saving' | 'saved' | 'offline' | 'locked';

/** Role defaults an Admin has published: role -> the published layout's name. */
export type PublishedDefaults = Partial<Record<Role, { name: string; updatedAt: string }>>;

/**
 * Where layouts are kept: on the server per user (`ServerLayoutStore`, SPEC §10.1) or, for a
 * session without an account, in the browser (`LocalStorageLayoutStore`). The methods are
 * async; the optional ones exist only on stores that know about them.
 */
export interface LayoutStore {
  load(userId: string): Promise<StoredLayouts>;
  /**
   * The working layout changed. A server-backed store debounces and skips a layout that is
   * already saved, so callers can report every change.
   */
  saveCurrent(userId: string, layouts: LayoutDocument): Promise<void>;
  saveNamed(userId: string, name: string, snapshot: LayoutSnapshot): Promise<void>;
  renameNamed(userId: string, from: string, to: string): Promise<void>;
  deleteNamed(userId: string, name: string): Promise<void>;
  /** Forget the working layouts of every page so the role default applies next time. */
  clearCurrent(userId: string): Promise<void>;
  /** The layout on screen is already saved (just restored): do not save it again. */
  adopt?(layouts: LayoutDocument): void;
  /** Write a pending autosave now (before sign-out, when the page is hidden). */
  flush?(): Promise<void>;
  /** An Admin locked this user's layout: nothing is written while it is. */
  setLocked?(locked: boolean): void;
  /** Follow the autosave state ("not saved, retrying"); returns the unsubscribe function. */
  onSaveState?(listener: (state: LayoutSaveState) => void): () => void;
  /** Admins: publish the layouts on screen as the default of a role / withdraw it. */
  publish?(role: Role, layouts: LayoutDocument, name: string): Promise<void>;
  unpublish?(role: Role): Promise<void>;
  publishedDefaults?(): Promise<PublishedDefaults>;
  /** Stop timers (the workspace is going away). */
  dispose?(): void;
}

export const EMPTY_LAYOUTS: StoredLayouts = {
  version: LAYOUT_FORMAT_VERSION,
  current: null,
  named: {},
};

const STORAGE_PREFIX = 'beacon.layouts.v1.';

/** The storage slice we need (`window.localStorage` or a test double). */
export type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function isSnapshot(value: unknown): value is LayoutSnapshot {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<LayoutSnapshot>;
  return (
    typeof candidate.dockview === 'object' &&
    candidate.dockview !== null &&
    Array.isArray(candidate.popouts)
  );
}

/** The page a snapshot belongs to: the one it was saved from, else Custom (the single old layout). */
export function snapshotPage(snapshot: LayoutSnapshot): PageId {
  return snapshot.page ?? 'custom';
}

/**
 * Read a saved "current" or published layout in either format. A version 1 payload is one
 * snapshot (the single workspace of before pages existed): it becomes the Custom page, which is
 * what it was, and the user stays on it. Anything else that is not a version 2 document is
 * `null`, so a damaged entry falls back to the defaults instead of crashing.
 */
export function toDocument(value: unknown): LayoutDocument | null {
  if (isSnapshot(value)) {
    return { version: LAYOUT_FORMAT_VERSION, pages: { custom: value }, activePage: 'custom' };
  }
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as { version?: unknown; pages?: unknown; activePage?: unknown };
  if (raw.version !== LAYOUT_FORMAT_VERSION) return null;
  const pages: LayoutDocument['pages'] = {};
  if (typeof raw.pages === 'object' && raw.pages !== null) {
    for (const [key, snapshot] of Object.entries(raw.pages)) {
      if (isPageId(key) && isSnapshot(snapshot)) pages[key] = snapshot;
    }
  }
  return {
    version: LAYOUT_FORMAT_VERSION,
    pages,
    ...(isPageId(raw.activePage) ? { activePage: raw.activePage } : {}),
  };
}

/** A copy of the document with one page's layout replaced (`null`: back to its default). */
export function withPage(
  document: LayoutDocument | null,
  page: PageId,
  snapshot: LayoutSnapshot | null,
): LayoutDocument {
  const pages = { ...document?.pages };
  if (snapshot) pages[page] = snapshot;
  else delete pages[page];
  return {
    version: LAYOUT_FORMAT_VERSION,
    pages,
    ...(document?.activePage ? { activePage: document.activePage } : {}),
  };
}

/** A copy of the document that remembers which page the user is on. */
export function withActivePage(document: LayoutDocument | null, page: PageId): LayoutDocument {
  return { version: LAYOUT_FORMAT_VERSION, pages: { ...document?.pages }, activePage: page };
}

/** What identifies a set of layouts apart from when it was saved. */
export function documentKey(document: LayoutDocument): string {
  const pages = Object.entries(document.pages).map(([page, snapshot]) => [
    page,
    snapshot?.dockview,
    snapshot?.popouts,
  ]);
  return JSON.stringify({ pages, activePage: document.activePage ?? null });
}

/** Parse stored JSON defensively: a corrupt entry yields empty layouts instead of a crash. */
export function parseStoredLayouts(text: string | null): StoredLayouts {
  if (!text) return { ...EMPTY_LAYOUTS, named: {} };
  try {
    const raw = JSON.parse(text) as
      (Omit<Partial<StoredLayouts>, 'version'> & { version?: unknown }) | null;
    // Version 1 stored one snapshot as `current`; version 2 stores a document. `toDocument`
    // reads both, and the next save writes version 2.
    if (!raw || (raw.version !== 1 && raw.version !== LAYOUT_FORMAT_VERSION)) {
      return { ...EMPTY_LAYOUTS, named: {} };
    }
    const named: Record<string, LayoutSnapshot> = {};
    for (const [name, snapshot] of Object.entries(raw.named ?? {})) {
      if (isSnapshot(snapshot)) named[name] = snapshot;
    }
    return { version: LAYOUT_FORMAT_VERSION, current: toDocument(raw.current), named };
  } catch {
    return { ...EMPTY_LAYOUTS, named: {} };
  }
}

/** Layouts in `localStorage`, one entry per user id. */
export class LocalStorageLayoutStore implements LayoutStore {
  readonly #storage: KeyValueStorage | null;

  constructor(storage?: KeyValueStorage) {
    this.#storage = storage ?? LocalStorageLayoutStore.#defaultStorage();
  }

  static #defaultStorage(): KeyValueStorage | null {
    try {
      return globalThis.localStorage;
    } catch {
      return null; // blocked (private mode, disabled storage)
    }
  }

  #read(userId: string): StoredLayouts {
    try {
      return parseStoredLayouts(this.#storage?.getItem(STORAGE_PREFIX + userId) ?? null);
    } catch {
      return { ...EMPTY_LAYOUTS, named: {} };
    }
  }

  #write(userId: string, layouts: StoredLayouts): void {
    try {
      this.#storage?.setItem(STORAGE_PREFIX + userId, JSON.stringify(layouts));
    } catch {
      // Quota or blocked storage: layouts just are not remembered.
    }
  }

  load(userId: string): Promise<StoredLayouts> {
    return Promise.resolve(this.#read(userId));
  }

  saveCurrent(userId: string, layouts: LayoutDocument): Promise<void> {
    this.#write(userId, { ...this.#read(userId), current: layouts });
    return Promise.resolve();
  }

  saveNamed(userId: string, name: string, snapshot: LayoutSnapshot): Promise<void> {
    const layouts = this.#read(userId);
    this.#write(userId, { ...layouts, named: { ...layouts.named, [name]: snapshot } });
    return Promise.resolve();
  }

  renameNamed(userId: string, from: string, to: string): Promise<void> {
    const layouts = this.#read(userId);
    const snapshot = layouts.named[from];
    if (!snapshot || from === to) return Promise.resolve();
    const named = { ...layouts.named };
    delete named[from];
    this.#write(userId, { ...layouts, named: { ...named, [to]: snapshot } });
    return Promise.resolve();
  }

  deleteNamed(userId: string, name: string): Promise<void> {
    const layouts = this.#read(userId);
    const named = { ...layouts.named };
    delete named[name];
    this.#write(userId, { ...layouts, named });
    return Promise.resolve();
  }

  clearCurrent(userId: string): Promise<void> {
    this.#write(userId, { ...this.#read(userId), current: null });
    return Promise.resolve();
  }
}
