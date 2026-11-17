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
}

/**
 * Where layouts are kept. v1 stores them in the browser (`LocalStorageLayoutStore`); the
 * methods are async so a server-backed store (SPEC §10.1 "saved per user", published role
 * defaults) can replace it without changing callers.
 */
export interface LayoutStore {
  load(userId: string): Promise<StoredLayouts>;
  saveCurrent(userId: string, snapshot: LayoutSnapshot): Promise<void>;
  saveNamed(userId: string, name: string, snapshot: LayoutSnapshot): Promise<void>;
  deleteNamed(userId: string, name: string): Promise<void>;
  /** Forget the working layout so the role default applies next time. */
  clearCurrent(userId: string): Promise<void>;
}

export const EMPTY_LAYOUTS: StoredLayouts = { version: 1, current: null, named: {} };

const STORAGE_PREFIX = 'beacon.layouts.v1.';

/** The storage slice we need (`window.localStorage` or a test double). */
export type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function isSnapshot(value: unknown): value is LayoutSnapshot {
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
