import { hashForPage, pageFromHash } from './pages.js';
import type { PageId } from './pages.js';

/** The part of `window` the store uses (a test double in unit tests). */
export interface HashWindow {
  location: { hash: string };
  history: { replaceState(data: unknown, unused: string, url?: string | URL | null): void };
  addEventListener(type: 'hashchange', listener: () => void): void;
  removeEventListener(type: 'hashchange', listener: () => void): void;
}

/**
 * The page the workspace shows, kept in the URL hash (`#/2d`) so a bookmark, a reload and a new
 * window open the right page, and the browser's back button steps between pages. It is an
 * external store (`useSyncExternalStore`): `get` is the page, `subscribe` follows both `set` and
 * the user editing the address by hand.
 *
 * The store does not decide which pages exist: the workspace passes the ones the user may see to
 * `resolve`, and a hash that names a hidden or unknown page falls back to `fallback`.
 */
export class PageStore {
  readonly #window: HashWindow;
  readonly #listeners = new Set<() => void>();
  #allowed: readonly PageId[];
  #fallback: PageId;
  #current: PageId;

  constructor(win: HashWindow, allowed: readonly PageId[], fallback: PageId) {
    this.#window = win;
    this.#allowed = allowed;
    this.#fallback = fallback;
    this.#current = this.#fromHash();
    win.addEventListener('hashchange', this.#onHashChange);
  }

  /** The page the URL names (when the user may see it), else the fallback. */
  #fromHash(): PageId {
    const named = pageFromHash(this.#window.location.hash);
    return named && this.#allowed.includes(named) ? named : this.#fallback;
  }

  readonly #onHashChange = (): void => {
    this.#update(this.#fromHash());
  };

  #update(next: PageId): void {
    if (next === this.#current) return;
    this.#current = next;
    for (const listener of [...this.#listeners]) listener();
  }

  readonly get = (): PageId => this.#current;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Go to a page: the hash changes (a new history entry) and subscribers hear about it. */
  set(page: PageId): void {
    if (!this.#allowed.includes(page)) return;
    if (pageFromHash(this.#window.location.hash) !== page) {
      this.#window.location.hash = hashForPage(page);
    }
    this.#update(page);
  }

  /**
   * The pages the user may see, or the page to start on, changed (the saved layouts arrived, a
   * permission changed). The URL still wins when it names an allowed page.
   */
  configure(allowed: readonly PageId[], fallback: PageId): void {
    this.#allowed = allowed;
    this.#fallback = fallback;
    this.#update(this.#fromHash());
  }

  /** Make the hash show the page being shown (a first visit to `/` becomes `/#/2d`). */
  syncHash(): void {
    if (pageFromHash(this.#window.location.hash) !== this.#current) {
      // A fragment-only URL keeps the path and query as they are.
      this.#window.history.replaceState(null, '', hashForPage(this.#current));
    }
  }

  dispose(): void {
    this.#window.removeEventListener('hashchange', this.#onHashChange);
    this.#listeners.clear();
  }
}
