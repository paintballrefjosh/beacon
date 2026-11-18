import type { Role } from '@beacon/core';
import type { SerializedDockview } from 'dockview-react';
import type { PopoutPlacement } from './popout-placement.js';

/** One saved arrangement of panels (a dockview layout plus where pop-outs live). */
export interface LayoutSnapshot {
  /** `SerializedDockview` as produced by `api.toJSON()`. */
  dockview: SerializedDockview;
  popouts: PopoutPlacement[];
  savedAt: string;
}

/** Everything one user has saved: the working layout and any named layouts. */
export interface StoredLayouts {
  version: 1;
  /** The layout the user was last working in (restored at sign-in). */
  current: LayoutSnapshot | null;
  /** Named layouts ("Programming", "Service") by name. */
  named: Record<string, LayoutSnapshot>;
  /** The layout an Admin published for the user's role (server-backed stores only). */
  roleDefault?: LayoutSnapshot | null;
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
  saveCurrent(userId: string, snapshot: LayoutSnapshot): Promise<void>;
  saveNamed(userId: string, name: string, snapshot: LayoutSnapshot): Promise<void>;
  renameNamed(userId: string, from: string, to: string): Promise<void>;
  deleteNamed(userId: string, name: string): Promise<void>;
  /** Forget the working layout so the role default applies next time. */
  clearCurrent(userId: string): Promise<void>;
  /** The layout on screen is already saved (just restored): do not save it again. */
  adopt?(snapshot: LayoutSnapshot): void;
  /** Write a pending autosave now (before sign-out, when the page is hidden). */
  flush?(): Promise<void>;
  /** An Admin locked this user's layout: nothing is written while it is. */
  setLocked?(locked: boolean): void;
  /** Follow the autosave state ("not saved, retrying"); returns the unsubscribe function. */
  onSaveState?(listener: (state: LayoutSaveState) => void): () => void;
  /** Admins: publish a layout as the default of a role / withdraw it. */
  publish?(role: Role, snapshot: LayoutSnapshot, name: string): Promise<void>;
  unpublish?(role: Role): Promise<void>;
  publishedDefaults?(): Promise<PublishedDefaults>;
  /** Stop timers (the workspace is going away). */
  dispose?(): void;
}

export const EMPTY_LAYOUTS: StoredLayouts = { version: 1, current: null, named: {} };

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

/** Parse stored JSON defensively: a corrupt entry yields empty layouts instead of a crash. */
export function parseStoredLayouts(text: string | null): StoredLayouts {
  if (!text) return { ...EMPTY_LAYOUTS, named: {} };
  try {
    const raw = JSON.parse(text) as Partial<StoredLayouts> | null;
    if (!raw || raw.version !== 1) return { ...EMPTY_LAYOUTS, named: {} };
    const named: Record<string, LayoutSnapshot> = {};
    for (const [name, snapshot] of Object.entries(raw.named ?? {})) {
      if (isSnapshot(snapshot)) named[name] = snapshot;
    }
    return { version: 1, current: isSnapshot(raw.current) ? raw.current : null, named };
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

  saveCurrent(userId: string, snapshot: LayoutSnapshot): Promise<void> {
    this.#write(userId, { ...this.#read(userId), current: snapshot });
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
